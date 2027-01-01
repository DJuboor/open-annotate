"""What a server holds: datasets, items, projects, tasks, exports, models and jobs.

Every object has the fields that the API returns, also those that are not listed here.
"""

import json
import tempfile
import time
import warnings
import zipfile
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, TypeVar, overload

from pydantic import BaseModel, ConfigDict, PrivateAttr

from openannotate import data as adding
from openannotate import lance_table
from openannotate.data import Added
from openannotate.errors import JobFailed, NotFound, OpenAnnotateError, not_there
from openannotate.http import Connection
from openannotate.labels import Label, as_labels
from openannotate.progress import Progress
from openannotate.schema import Schema

if TYPE_CHECKING:
    from lance import LanceDataset

    from openannotate.client import Client

R = TypeVar("R", bound="Resource")
State = Literal["todo", "review", "done", "skipped"]


class Resource(BaseModel):
    """Something with an id on the server."""

    model_config = ConfigDict(extra="allow")

    id: str
    _client: "Client" = PrivateAttr()

    @classmethod
    def of(cls: type[R], client: "Client", data: dict[str, Any]) -> R:
        """Return the object for an answer of the API."""
        made = cls.model_validate(data)
        made._client = client
        return made

    @property
    def connection(self) -> Connection:
        """The connection it came from."""
        return self._client.connection

    def _take(self: R, data: dict[str, Any]) -> R:
        """Show what the server says now."""
        new = type(self).of(self._client, data)
        self.__dict__.update(new.__dict__)
        self.__pydantic_extra__ = new.__pydantic_extra__
        return self

    def __str__(self) -> str:
        return getattr(self, "name", None) or self.id


class Job(Resource):
    """Work that the server does in the background."""

    kind: str
    state: Literal["queued", "running", "succeeded", "failed", "cancelled"]
    progress: float = 0
    message: str | None = None
    error: str | None = None
    result: dict[str, Any] | None = None

    def refresh(self) -> "Job":
        """Ask how far it is."""
        return self._take(self.connection.call("GET", f"/jobs/{self.id}"))

    def wait(self, *, timeout: float | None = None, progress: bool | None = None) -> "Job":
        """Wait until it has finished. When you stop waiting, it goes on.

        Raises:
            JobFailed: If it failed or was cancelled.
            TimeoutError: If it is not finished after this many seconds.
        """
        until, pause = time.monotonic() + (timeout or float("inf")), 0.1
        name = self.kind.rpartition(".")[2].capitalize()
        with Progress(name, show=progress) as bar:
            while self.state in ("queued", "running"):
                if time.monotonic() > until:
                    raise TimeoutError(f"{name} is not finished yet: {self.message or self.state}")
                time.sleep(pause)
                pause = min(pause * 1.5, 2)
                self.refresh()
                bar.set(self.progress, self.message)
        if self.state != "succeeded":
            raise JobFailed(self.error or f"{name} was cancelled", code=f"job_{self.state}")
        return self

    def cancel(self) -> "Job":
        """Stop it."""
        return self._take(self.connection.call("POST", f"/jobs/{self.id}/cancel", again=True))


class Item(Resource):
    """One thing to label: a picture, a text, a recording, a chat."""

    key: str
    modality: str
    dataset_id: str
    state: str = "ready"
    error: str | None = None
    preview: str | None = None
    metadata: dict[str, Any] = {}
    tags: list[str] = []

    def details(self) -> dict[str, Any]:
        """Return everything about it: content, url of the file, and the projects that use it."""
        return self.connection.call("GET", f"/items/{self.id}")

    def update(
        self, *, metadata: Mapping[str, Any] | None = None, tags: Sequence[str] | None = None
    ) -> "Item":
        """Replace its metadata or its tags."""
        body = {"metadata": metadata, "tags": tags}
        body = {k: v for k, v in body.items() if v is not None}
        return self._take(self.connection.call("PATCH", f"/items/{self.id}", body))

    def download(self, to: str | Path) -> Path:
        """Save its file, in a folder or under a name."""
        return _download(self.connection, self.details()["url"], self.key, to)


class Dataset(Resource):
    """Data to label. Many projects can use the same."""

    name: str
    description: str | None = None
    item_count: int = 0
    modalities: dict[str, int] = {}

    @property
    def url(self) -> str:
        """Where people see it."""
        return f"{self.connection.url}/datasets/{self.id}"

    def refresh(self) -> "Dataset":
        """Read it again, for example for item_count."""
        return self._take(self.connection.call("GET", f"/datasets/{self.id}"))

    def add(
        self,
        things: Any,
        *,
        columns: Mapping[str, str] | None = None,
        metadata: Mapping[str, Any] | None = None,
        modality: str | None = None,
        replace: bool = False,
        workers: int = 16,
        progress: bool | None = None,
        limit: int | None = None,
    ) -> Added:
        """Add data: texts, chats, files, addresses, or rows with any of these.

        Give a list or generator of them, a DataFrame, a folder, a JSONL, CSV, Excel, Parquet, ZIP
        or TAR file, or a Lance table: an open one or its address, like "s3://bucket/clips.lance".
        Rows are recognized by the usual names of columns (text, messages, prompt, chosen, image,
        url, id, tags, …), and what is left becomes metadata.

        A table that names items which are here, or files beside it in a folder, says more about
        them: its columns become metadata, and a column with classes becomes tags.

        In a folder with medical images, the DICOM files of a series become one item together.
        Names, numbers, dates and hospitals are taken out of them before anything is stored.

        The folder of a dataset of LeRobot becomes an item for each episode, with the videos of its
        cameras beside it. The same works for recordings of your own, with a file that has a row for
        each moment: {"file": "walk.csv", "beside": [{"name": "Front", "uri": "front.mp4"}]}.

        Every item has a key: "id" or "key" of its row, the path of its file, or else a number made
        from its content. So adding the same again adds nothing twice, and an upload that was
        interrupted goes on where it stopped.

        >>> data = client.datasets.create("Reviews")
        >>> data.add(["Where is my parcel?", "Thank you!"]).created
        2
        >>> data.add([{"id": "t-17", "text": "It broke after a day.", "stars": 1}]).created
        1
        >>> data.add("photos/").created  # a folder, with everything in it
        3
        >>> data.add("photos/").skipped  # they are there already
        3
        >>> data.add(pd.DataFrame({"review": ["Fits well"]}), columns={"text": "review"}).created
        1

        Args:
            things: What to add.
            columns: Which column holds what, for uncommon names, as in {"text": "review"}.
            metadata: Added to that of every item, except those of tables and archives.
            modality: "series" when each table is one recording of measurements over time, with a
                row for each moment. Otherwise the rows of a table become items.
            replace: Upload files again that are there under the same name with the same size.
            workers: How many files to send at once.
            progress: Show a line with the progress. By default in terminals and notebooks.
            limit: Of a dataset of LeRobot, take only the first episodes.

        Raises:
            OpenAnnotateError: If nothing could be added. When only some could not, there is a
                warning, and errors of the result says why.
            FileNotFoundError: If a path leads to no file or folder.
        """
        found = adding.add(
            self,
            things,
            columns=columns,
            metadata=metadata,
            modality=modality,
            replace=replace,
            workers=workers,
            progress=progress,
            limit=limit,
        )
        self.refresh()
        return found

    def add_huggingface(
        self,
        repo: str,
        *,
        split: str = "train",
        config: str = "default",
        limit: int = 10_000,
        columns: Mapping[str, str] | None = None,
    ) -> Job:
        """Add rows of a public dataset on the Hugging Face Hub, in the background.

        One of LeRobot needs only its name, and limit counts its episodes.
        """
        body = {"source": "huggingface", "repo": repo, "split": split, "config": config}
        return self.start_import(body | {"limit": limit, "columns": dict(columns or {})})

    def add_bucket(self, path: str = "", *, pattern: str = "*") -> Job:
        """Add files of the bucket that this dataset is connected to, in the background."""
        return self.start_import({"source": "bucket", "path": path, "pattern": pattern})

    def start_import(self, body: dict[str, Any]) -> Job:
        """Start any import that POST /datasets/{id}/imports knows."""
        made = self.connection.call("POST", f"/datasets/{self.id}/imports", body)
        return Job.of(self._client, made)

    def items(
        self,
        search: str | None = None,
        *,
        tags: Sequence[str] = (),
        metadata: Mapping[str, Any] | None = None,
        state: str | None = None,
        limit: int | None = None,
        **more: Any,
    ) -> Iterator[Item]:
        """Go through the items, newest first.

        >>> [item.metadata["stars"] for item in data.items(metadata={"stars": 1})]
        [1]

        Args:
            search: Part of the key, or of what a text, a chat or a PDF says.
            tags: Only items with all of these.
            metadata: Only items with these values.
            state: processing, ready or failed.
            limit: Stop after this many.
            more: Other conditions of the API, such as without_tags, signals, not_in_project.
        """
        found = {"q": search, "tags": list(tags), "metadata": dict(metadata or {}), "state": state}
        path = f"/datasets/{self.id}/items/query"
        for row in _pages(self.connection, path, found | more, limit, 500):
            yield Item.of(self._client, row)

    def search(
        self,
        text: str | None = None,
        *,
        like: Item | None = None,
        by: str | None = None,
        limit: int = 50,
    ) -> list[tuple[float, Item]]:
        """Find items by meaning: by a description, or those like another item.

        Built-in models do this, or connected ones that make embeddings. Numbers can only be
        compared with others that were found by the same.

        Args:
            text: What one sees, hears or reads in them.
            like: An item of this dataset, instead of a description.
            by: look, words, voice, sound or shape. Without it, a description looks everywhere it
                can, and an item is compared by what says most about it: recordings by who speaks.
            limit: At most this many, the closest first.
        """
        body = {"text": text, "item_id": like.id if like else None, "way": by, "limit": limit}
        hits = self.connection.call("POST", f"/datasets/{self.id}/search", body, again=True)
        return [(hit["score"], Item.of(self._client, hit["item"])) for hit in hits]

    def wait(self, *, timeout: float | None = None) -> "Dataset":
        """Wait until the server has measured all files. Labeling can start before that."""
        until = time.monotonic() + (timeout or float("inf"))
        path = f"/datasets/{self.id}/items/count"
        while count := self.connection.call("POST", path, {"state": "processing"}, again=True)[
            "count"
        ]:
            if time.monotonic() > until:
                raise TimeoutError(f"{count:,} files are still being processed")
            time.sleep(0.5)
        return self.refresh()

    def update(self, **changes: Any) -> "Dataset":
        """Change its name or description."""
        return self._take(self.connection.call("PATCH", f"/datasets/{self.id}", changes))

    def delete(self, *, confirm: str) -> None:
        """Delete it with its items and all of their labels. confirm is its name."""
        self.connection.call("DELETE", f"/datasets/{self.id}", params={"confirm": confirm})


class LabelSet(BaseModel):
    """The labels that one person or model gave an item."""

    model_config = ConfigDict(extra="allow")

    by: str
    is_person: bool
    is_final: bool
    stage: str
    labels: list[Label]

    @property
    def answers(self) -> dict[str, Any]:
        """The answers about the whole item, by question."""
        return _answers(self.labels)


class Task(Resource):
    """An item of a project, with the work on it."""

    key: str
    item_id: str
    state: State
    labels: list[Label] = []
    content: dict[str, Any] | None = None
    metadata: dict[str, Any] = {}
    tags: list[str] = []
    media_type: str = ""
    file_url: str | None = None
    agreement: float | None = None
    is_gold: bool = False
    finished_by: str | None = None
    completed_at: datetime | None = None

    @classmethod
    def of(cls, client: "Client", data: dict[str, Any]) -> "Task":
        """Return the object for a task of tasks/read."""
        data = dict(data)
        data["file_url"], data["key"] = data.pop("url"), data.pop("item_key")
        data["labels"] = as_labels(data["labels"])
        made = cls.model_validate(data)
        made._client = client
        return made

    @property
    def url(self) -> str:
        """Where people see and label it."""
        return f"{self.connection.url}/tasks/{self.id}"

    @property
    def text(self) -> str | None:
        """The text to label. None for everything that is not a text."""
        return (self.content or {}).get("text")

    @property
    def answers(self) -> dict[str, Any]:
        """The final answers about the whole item, by question."""
        return _answers(self.labels)

    def label_sets(self) -> list[LabelSet]:
        """Return what each person and each model said, not only the final labels."""
        return [
            LabelSet(
                by=(s["user"] or {}).get("email") or s["origin"] or "",
                is_person=s["user"] is not None,
                labels=as_labels(s["annotations"]),
                is_final=s["is_final"],
                stage=s["stage"],
                state=s["state"],
                submitted_at=s["submitted_at"],
            )
            for s in self.connection.call("GET", f"/tasks/{self.id}/labels")
        ]

    def comment(self, text: str) -> None:
        """Write a comment that everybody who works on it sees."""
        self.connection.call("POST", f"/tasks/{self.id}/comments", {"body": text})

    def set_gold(self, labels: Any) -> None:
        """Use it to measure people: they get it like any other, and are compared with this."""
        body = {"annotations": [_as_saved(x) for x in as_labels(labels)]}
        self.connection.call("PUT", f"/tasks/{self.id}/gold", body)

    def download(self, to: str | Path) -> Path:
        """Save its file, in a folder or under a name."""
        return _download(self.connection, self.file_url, self.key, to)


class Export(Resource):
    """Labels as files, frozen at one moment.

    Attributes:
        path: The folder it was unpacked to.
        warnings: What the format could not hold.
    """

    name: str
    format: str
    task_count: int | None = None
    annotation_count: int | None = None
    warnings: list[str] = []
    checksum: str | None = None
    url: str | None = None
    created_at: datetime
    path: Path | None = None

    def download(self, to: str | Path) -> Path:
        """Unpack it into a folder. With a name that ends in .zip, keep it as it is."""
        if self.url is None:
            raise OpenAnnotateError("This export is not ready yet", code="not_ready")
        to = Path(to)
        if to.suffix == ".zip":
            self.path = self.connection.download(self.url, to)
            return self.path
        with tempfile.TemporaryDirectory() as folder:
            archive = self.connection.download(self.url, Path(folder) / "export.zip")
            with zipfile.ZipFile(archive) as files:
                files.extractall(to)  # keeps to the folder since Python 2.7
        self.path = to
        return to


class Model(Resource):
    """A connected model that suggests labels."""

    name: str
    kind: str
    model: str | None = None
    capabilities: list[dict[str, Any]] = []

    def check(self) -> dict[str, Any]:
        """Ask it what it can do, and remember that.

        Raises:
            OpenAnnotateError: If it does not answer.
        """
        found = self.connection.call("POST", f"/models/{self.id}/check", again=True)
        if not found["ok"]:
            raise OpenAnnotateError(f"{self.name}: {found['error']}", code="model_failed")
        self.capabilities = found["capabilities"]
        return found

    def disconnect(self) -> None:
        """Remove the connection. What it suggested stays."""
        self.connection.call("DELETE", f"/models/{self.id}")


class Project(Resource):
    """What is labeled, how, and by whom."""

    name: str
    description: str | None = None
    modality: str
    progress: dict[str, int] = {}
    role: str = ""

    @property
    def url(self) -> str:
        """Where people see it. Labeling starts at the same address with /label."""
        return f"{self.connection.url}/projects/{self.id}"

    @property
    def schema(self) -> Schema:  # type: ignore[override]
        """What can be labeled.

        >>> [question.title for question in project.schema.questions]
        ['Topic']
        """
        return Schema.read(self._detail()["label_schema"])

    def _detail(self) -> dict[str, Any]:
        return self.connection.call("GET", f"/projects/{self.id}")

    def refresh(self) -> "Project":
        """Read it again, for example for its progress."""
        return self._take(self._detail())

    def update(self, **changes: Any) -> "Project":
        """Change name, description, instructions, archived, or settings of the workflow.

        >>> project.update(instructions="Choose the main topic.", labels_per_item=2).name
        'Topics'
        """
        known = ("name", "description", "instructions", "archived")
        body = {k: changes.pop(k) for k in known if k in changes}
        if changes:
            body["workflow"] = self._detail()["workflow"] | changes
        return self._take(self.connection.call("PATCH", f"/projects/{self.id}", body))

    def set_schema(self, schema: Any, *, confirm: bool = False) -> "Project":
        """Label with this from now on. It becomes a new version, unless nothing changed.

        schema is anything that client.projects.create takes. When labels do not fit it, such as
        those of a class that is gone, nothing changes and the error says how many. With confirm
        they stay as they are.

        >>> project.schema.save("topics.json")
        >>> project.set_schema(oa.Schema.load("topics.json")).name
        'Topics'
        """
        body, _ = self._client.projects._schema(schema)
        about = self._detail()
        wanted = body.get("ontology_version_id")
        if wanted is None:
            path = f"/ontologies/{about['ontology']['ontology_id']}"
            if self.connection.call("GET", path)["draft"] is not None:
                raise OpenAnnotateError(
                    f"Somebody is changing the label schema of {self.name} in the app. Publish "
                    "or discard that draft first",
                    code="draft_exists",
                )
            now = self.connection.call("PATCH", path, body)
            if now["draft"] is not None:
                note = {"note": "From Python"}
                self.connection.call("POST", f"{path}/publish", note)
                now = self.connection.call("GET", path)
            wanted = now["latest"]["id"]
        if wanted == about["ontology"]["version_id"]:
            return self
        path = f"/projects/{self.id}/ontology/{wanted}"
        return self._take(self.connection.call("POST", path, params={"confirm": confirm}))

    def delete(self, *, confirm: str) -> None:
        """Delete it with all labels. Its datasets stay. confirm is its name."""
        self.connection.call("DELETE", f"/projects/{self.id}", params={"confirm": confirm})

    # --- Tasks ---

    def add(
        self,
        dataset: Dataset,
        items: Iterable[Item] | None = None,
        *,
        name: str | None = None,
        sample: int | None = None,
        evenly: str | None = None,
        priority: int = 0,
        wait: bool = True,
        **filters: Any,
    ) -> Job:
        """Add items of a dataset as tasks: all of them, some, or a random sample.

        Those the project has already are left alone. With evenly, the sample has the same number
        of each tag, folder, region (a group of the map) or value of a field, as in
        evenly="metadata:weather", as far as there are enough.

        >>> project.add(data, sample=100, tags=["night"], priority=10).result["added"]
        0
        """
        if items is None:
            selection: dict[str, Any] = {"filter": filters}
        else:
            selection = {"item_ids": [item.id for item in items]}
        body = {
            "name": name or dataset.name,
            "dataset_id": dataset.id,
            "items": selection | {"sample": sample, "evenly": evenly},
            "priority": priority,
        }
        made = self.connection.call("POST", f"/projects/{self.id}/batches", body)
        job = Job.of(self._client, made["job"])
        return job.wait() if wait else job

    def tasks(
        self,
        state: State | Sequence[State] | None = None,
        *,
        search: str | None = None,
        person: str | None = None,
        label: str | None = None,
        suggested: str | None = None,
        tags: Sequence[str] = (),
        metadata: Mapping[str, Any] | None = None,
        gold: bool | None = False,
        order: Literal["newest", "queue"] = "newest",
        limit: int | None = None,
        after: str | None = None,
        **more: Any,
    ) -> Iterator[Task]:
        """Go through the tasks with their content and final labels, newest first.

        >>> for task in project.tasks(state="done"):
        ...     print(task.text, "->", task.answers["topic"])
        Where is my parcel? -> delivery

        To fetch only what is new since an export:

        >>> last = project.export("openannotate")
        >>> len(list(project.tasks("done", finished_since=last.created_at)))
        0

        Args:
            state: todo, review, done or skipped, or several of them.
            search: Part of the key, or of what a text, a chat or a PDF says, or of what people
                wrote in their labels, answers and transcripts.
            person: Email or name of somebody who worked on them.
            label: Name or id of a class or question that people used.
            suggested: The same for what a model suggested, in tasks that nobody has labeled yet.
            tags: Only tasks whose items have all of these.
            metadata: Only tasks whose items have these values.
            gold: Tasks with known answers, which test people: False leaves them out, True gives
                only them, None gives all.
            order: queue is the order in which people get them.
            limit: Stop after this many.
            after: Id of a task: go on with those that come after it.
            more: Other conditions of the API, such as finished_since, finished_until,
                max_agreement, unassigned, batch_id, without_tags, or answers=["topic:billing"].
        """
        named = {"search": search, "label": label, "suggested": suggested, "gold": gold}
        of_items = {"tags": list(tags), "metadata": dict(metadata or {})}
        body = self._filter(state, person, **named, **of_items, **more)
        path = f"/projects/{self.id}/tasks/read"
        for row in _pages(self.connection, path, body, limit, 200, after, order=order):
            yield Task.of(self._client, row)

    def _filter(
        self,
        state: str | Sequence[str] | None,
        person: str | None,
        *,
        search: str | None = None,
        label: str | None = None,
        suggested: str | None = None,
        gold: bool | None = None,
        **more: Any,
    ) -> dict[str, Any]:
        states = [state] if isinstance(state, str) else list(state or ())
        user_id = self._client.person(person)["user"]["id"] if person else None
        named = {
            "q": search,
            "class_id": self._label_id(label) if label else None,
            "suggested_class_id": self._label_id(suggested) if suggested else None,
            "is_gold": gold,
        }
        return {k: v for k, v in (more | named).items() if v is not None} | {
            "states": states,
            "user_id": user_id,
        }

    def _label_id(self, name: str) -> str:
        """Return the id of a class or question. Ids stay the same when names change."""
        schema = self.schema
        names = {c.id: c.name for c in schema.classes} | {q.id: q.title for q in schema.questions}
        if name in names:
            return name
        for id_, called in names.items():
            if called.casefold() == name.casefold():
                return id_
        raise not_there("class or question", name, list(names.values()))

    def rows(self, state: State | Sequence[State] | None = "done") -> list[dict[str, Any]]:
        """Return a row for every task, with its content and the final labels.

        Every question is a column named after its id, and marks such as boxes and spans are a
        list in label_marks. Give the rows to pandas.DataFrame, or to
        datasets.Dataset.from_list of Hugging Face.

        >>> [(row["id"], row["text"], row["label_topic"]) for row in project.rows()]
        [('t-1', 'Where is my parcel?', 'delivery')]
        """
        questions = [q.id for q in self.schema.questions if q.scope == "item"]
        return [_row(task, questions) for task in self.tasks(state)]

    def wait(self, done: int | None = None, *, timeout: float | None = None) -> "Project":
        """Wait until people have finished: everything, or this many tasks.

        Skipped tasks count as finished when you wait for everything. Asks every few seconds, so
        it can wait for days.

        >>> project.wait(done=1).progress["done"]
        1

        Raises:
            TimeoutError: If it is not finished after this many seconds.
        """
        until, pause = time.monotonic() + (timeout or float("inf")), 0.5
        with Progress("Labeling") as bar:
            while True:
                now = self.refresh().progress
                finished = now["done"] if done else now["done"] + now["skipped"]
                wanted = done or now["total"]
                if finished >= wanted:
                    return self
                if time.monotonic() > until:
                    raise TimeoutError(f"Only {finished:,} of {wanted:,} tasks are finished")
                bar.set(finished / wanted, f"{finished:,} of {wanted:,}")
                time.sleep(pause)
                pause = min(pause * 1.5, 10)

    def edit_tasks(
        self,
        action: Literal[
            "assign", "unassign", "prioritize", "reopen", "send_to_review", "accept", "remove"
        ],
        tasks: Iterable[Task] | None = None,
        *,
        people: Sequence[str] = (),
        stage: Literal["annotate", "review"] = "annotate",
        priority: float | None = None,
        state: State | Sequence[State] | None = None,
        person: str | None = None,
        **filters: Any,
    ) -> int:
        """Change many tasks: these, or else all that match the filters of tasks().

        Returns how many there were. People are named by email or name.

        >>> project.edit_tasks("assign", people=["lena@example.com"], state="todo")
        2
        """
        body: dict[str, Any] = {"action": action, "stage": stage, "priority": priority}
        body["user_ids"] = [self._client.person(p)["user"]["id"] for p in people]
        if tasks is not None:
            body["task_ids"] = [task.id for task in tasks]
        elif not (state or person or filters) and action == "remove":
            raise ValueError("Say which tasks to remove, for example with state='skipped'")
        else:
            body["filter"] = self._filter(state, person, **filters)
        done = self.connection.call("POST", f"/projects/{self.id}/tasks/edit", body)
        if done["job"]:
            Job.of(self._client, done["job"]).wait()
        return done["matched"]

    def add_person(self, who: str, role: str | None = None) -> None:
        """Let somebody of the organization work on it, by email or name.

        role is one for this project only: annotator, reviewer, manager or viewer.

        >>> project.add_person("lena@example.com")
        """
        user_id = self._client.person(who)["user"]["id"]
        self.connection.call("PUT", f"/projects/{self.id}/members/{user_id}", {"role": role})

    # --- Labels ---

    def import_labels(
        self,
        labels: Any,
        source: str,
        *,
        use_as: Literal["suggestions", "final", "gold", "everybody"] = "suggestions",
        format: str | None = None,
        class_map: Mapping[str, str] | None = None,
        people: Mapping[str, str | None] | None = None,
        add_classes: bool = False,
        prioritize: bool = False,
        pixels_off: float = 0,
        progress: bool | None = None,
    ) -> dict[str, Any]:
        """Bring in labels made elsewhere. People see suggestions and correct them.

        Give labels by the key of their item, or rows as they were added, each with "labels". Or
        give a file or folder in any format that can be imported, such as COCO or YOLO.

        >>> predictions = {"t-17": oa.answer("Topic", "Quality", confidence=0.93)}
        >>> project.import_labels(predictions, source="my-model-v3")["annotations"]
        1
        >>> rows = [{"text": "Where is my parcel?", "labels": {"topic": "delivery"}}]
        >>> project.import_labels(rows, source="rules")["matched_items"]
        1

        When several people labeled the same items, keep what each of them said. They need no
        account. Agreement is calculated as if they had labeled here.

        >>> rows = [
        ...     {"key": "t-17", "person": "Rater 1", "labels": {"topic": "delivery"}},
        ...     {"key": "t-17", "person": "Rater 2", "labels": {"topic": "quality"}},
        ... ]
        >>> project.import_labels(rows, source="survey", use_as="everybody")["people_count"]
        2

        Args:
            labels: What to import.
            source: The name of the model or source. Suggestions of the same source are replaced,
                and evaluate() compares them with what people say.
            use_as: suggestions for people to correct, final labels, gold for known answers, or
                everybody to keep the labels of each person apart. Then each row names a person.
                One with the email of a member counts as that member.
            format: Of a file, see client.formats(). Without it, the server looks which one it is.
            class_map: New names of classes, as in {"automobile": "Car"}.
            people: Which members the people of the file are, by email or name, as in
                {"User 4": "lena@example.com"}, or None for nobody here. It is remembered, and
                earlier labels under that name become the member's too.
            add_classes: Add classes that the label schema does not have.
            prioritize: Suggestions only: what the source doubts most is labeled first.
            pixels_off: How far a box of a track may be from where the file has it. With 1 or 2,
                tracks with a box for every frame need far fewer keyframes, and are easy to correct.
            progress: Show a line with the progress. By default in terminals and notebooks.

        Returns:
            Numbers of rows, matched_items and annotations, the format that was read, and the
            problems found.

        Raises:
            OpenAnnotateError: If no label could be used. When only some could not, there is a
                warning, and problems of the result says why.
        """
        members = {
            name: self._client.person(who)["user"]["id"] if who else None
            for name, who in (people or {}).items()
        }
        dataset = self._some_dataset()
        with tempfile.TemporaryDirectory() as folder:
            if isinstance(labels, str | Path):
                path, sent = Path(labels), None
                format = format or "auto"
                if path.is_dir():
                    path = adding.pack_labels(path, Path(folder))
            else:
                path = Path(folder) / "labels.jsonl"
                sent = _write_labels(labels, path, by_person=use_as == "everybody")
            uri = adding.upload_one(dataset, path)
        body = {
            "uri": uri,
            "format": format or "openannotate",
            "use_as": use_as,
            "origin": source,
            "class_map": dict(class_map or {}),
            "people": members,
            "add_classes": add_classes,
            "prioritize": prioritize,
            "pixels_off": pixels_off,
        }
        made = self.connection.call("POST", f"/projects/{self.id}/label-imports", body)
        result = Job.of(self._client, made).wait(progress=progress).result or {}
        problems = "; ".join(result["problems"][:5])
        if not result["annotations"] and sent != 0:
            why = problems or "The file has no labels"
            raise OpenAnnotateError(f"No label was imported. {why}", code="not_imported")
        if problems:
            if result["annotations"] < result["labels"]:
                problems = f"Not everything was imported. {problems}"
            warnings.warn(problems, stacklevel=2)
        return result

    def _some_dataset(self) -> Dataset:
        """Return a dataset to upload through. Files belong to one, whatever they are for."""
        path = f"/projects/{self.id}/tasks/query"
        tasks = self.connection.call("POST", path, {"limit": 1}, again=True)["items"]
        if not tasks:
            raise OpenAnnotateError(f"{self.name} has no tasks yet. Add data first", code="empty")
        item = self.connection.call("GET", f"/items/{tasks[0]['item_id']}")
        return self._client.datasets.get(item["dataset_id"])

    @overload
    def suggest(self, model: "Callable[[Task], Any]", **options: Any) -> dict[str, Any]: ...

    @overload
    def suggest(self, model: "Model | str", **options: Any) -> Job: ...

    def suggest(
        self,
        model: "Model | str | Callable[[Task], Any]",
        *,
        source: str | None = None,
        limit: int | None = None,
        prioritize: bool = False,
        wait: bool = True,
        progress: bool | None = None,
        **options: Any,
    ) -> Job | dict[str, Any]:
        """Let a connected model or a function label the open tasks, for people to correct.

        The function runs here. It gets each task and returns its labels, or None where it has no
        opinion. Doing it again replaces what it said before. The result is that of
        import_labels.

        >>> def keywords(task):
        ...     return {"topic": "quality"} if "broke" in task.text else None
        >>> project.suggest(keywords)["annotations"]
        1

        Args:
            model: The model, its name, or a function.
            source: Under which name people see what a function suggests, and evaluate finds it.
                By default the name of the function.
            limit: Try some first. A connected model gets them at random.
            prioritize: What it doubts most is labeled first.
            wait: Wait until it is finished. Its result has the numbers labeled and failed.
            progress: Show a line with the progress. By default in terminals and notebooks.
            options: For a connected model others of the API: resume, finished, min_confidence,
                tasks. For a function conditions of tasks(), such as search or batch_id.
        """
        if callable(model):
            tasks = self.tasks("todo", limit=limit, **options)
            found = {task.key: said for task in tasks if (said := model(task)) is not None}
            if not found:
                return {"rows": 0, "matched_items": 0, "annotations": 0, "problems": []}
            name = source or model.__name__
            return self.import_labels(found, source=name, prioritize=prioritize, progress=progress)
        model = self._client.models.get(model) if isinstance(model, str) else model
        body = {"model_connection_id": model.id, "limit": limit, "prioritize": prioritize} | options
        made = self.connection.call("POST", f"/projects/{self.id}/suggestions", body)
        job = Job.of(self._client, made)
        return job.wait(progress=progress) if wait else job

    def teach(self, model: "Model | str | None") -> None:
        """Have a connected model learn from what people finish here, see oa.serve.

        Args:
            model: The model or its name. None stops it.
        """
        model = self._client.models.get(model) if isinstance(model, str) else model
        body = {"pupil_id": model.id if model else None}
        self.connection.call("PATCH", f"/projects/{self.id}/learned", body)

    def export(
        self,
        format: str = "openannotate",
        to: str | Path | None = None,
        *,
        state: State | Sequence[State] = "done",
        splits: Mapping[str, float] | None = None,
        keep_together: str | None = None,
        media: bool = False,
        everybody: bool = False,
        name: str | None = None,
        progress: bool | None = None,
        **options: Any,
    ) -> Export:
        """Export labels, wait for them, and unpack them into a folder.

        >>> export = project.export("openannotate", "labels/", splits={"train": 0.8, "test": 0.2})
        >>> sorted(file.name for file in export.path.iterdir())
        ['README.txt', 'export.json', 'labels.jsonl', 'schema.json']

        Args:
            format: Such as openannotate (everything), coco, yolo. See client.formats().
            to: A folder, or a name that ends in .zip. Without it nothing is downloaded.
            state: Which tasks. By default those that are done.
            splits: Names and shares. An item always lands in the same one.
            keep_together: What items share that belong in one split, such as frames of a video:
                "folder", or a field of their metadata, such as "metadata:video".
            media: Include the files.
            everybody: What each person and model said, instead of the final labels only.
            name: What people see in the list of exports.
            progress: Show a line with the progress. By default in terminals and notebooks.
            options: Others of the API: finished_since, finished_until, classes (their ids), seed,
                batch_ids, canary. For trl_preference also min_votes, how many people have to agree
                about a pair, and leave_out_if, a yes or no question whose yes leaves it out.
        """
        states = [state] if isinstance(state, str) else list(state)
        parts = [{"name": k, "share": v} for k, v in (splits or {}).items()]
        chosen = {"states": states, "splits": parts, "include_media": media}
        if keep_together:
            chosen["keep_together"] = keep_together
        body = {
            "name": name or f"{format} from Python",
            "format": format,
            "options": chosen | {"all_labels": everybody} | options,
        }
        made = self.connection.call("POST", f"/projects/{self.id}/exports", body)
        Job.of(self._client, made["job"]).wait(progress=progress)
        export = Export.of(self._client, self.connection.call("GET", f"/exports/{made['id']}"))
        if to is not None:
            export.download(to)
        for problem in export.warnings:
            warnings.warn(problem, stacklevel=2)
        return export

    def write_labels(
        self,
        table: "LanceDataset | str | Path | Any",
        *,
        on: str = "id",
        prefix: str = "label_",
        tag: str | None = None,
        progress: bool | None = None,
    ) -> "LanceDataset":
        """Write the labels of finished tasks into the Lance table that the items came from.

        Every question becomes a column named after its id: text for a choice, a list for several, a
        number or a bool. Marks are a list in label_marks, and there are label_agreement and
        label_finished_at. Rows without a finished task stay null. Nothing else in the table is
        rewritten, and other people can go on using it.

        Do it again when there are more labels: that replaces the columns this project wrote with
        the same prefix. An index on them has to be made again.

        >>> import lance
        >>> import pyarrow as pa
        >>> table = lance.write_dataset(pa.table({"id": ["t-1", "t-17"]}), "mails.lance")
        >>> project.write_labels(table, tag="topics-1").to_table()["label_topic"].to_pylist()
        ['delivery', None]

        Args:
            table: An open table of Lance or LanceDB, or its address.
            on: The column with the ids under which the rows were added.
            prefix: How the names of the columns begin.
            tag: A new name for this version of the table, for training runs to point to.
            progress: Show a line with the progress. By default in terminals and notebooks.

        Returns:
            The table at the version that has the labels.

        Raises:
            ValueError: If no row has labels, a column of this name belongs to somebody else, or
                the tag is taken.
        """
        found = lance_table.table_in(table)
        if found is None:
            raise TypeError("Give a table of Lance or LanceDB, or an address that ends in .lance")
        if tag and tag in found.tags.list():
            raise ValueError(f"This table has a tag {tag} already. Choose another name")
        about = self._detail()
        columns = lance_table.label_columns(about["label_schema"], self.modality, prefix)
        with tempfile.TemporaryDirectory() as folder:
            self.export(to=folder, name="Lance table", progress=progress)
            with (Path(folder) / "labels.jsonl").open(encoding="utf-8") as lines:
                labels = lance_table.Labels(map(json.loads, lines), columns)
        count = len(labels.keys)
        if not count:
            raise OpenAnnotateError(f"{self.name} has no finished tasks yet", code="empty")
        owner = f"{self.id}/{prefix}"
        made, matched = lance_table.write(found, labels, on, owner, f"Labels of {self.name}")
        if tag:
            made.tags.create(tag, made.version)
        if matched < count:
            message = f"{count:,} tasks are finished, but only {matched:,} rows have their labels"
            warnings.warn(message, stacklevel=2)
        return made

    def exports(self) -> list[Export]:
        """Return earlier exports, newest first."""
        rows = self.connection.call("GET", f"/projects/{self.id}/exports")
        return [Export.of(self._client, row) for row in rows]

    # --- How it goes ---

    def stats(self) -> dict[str, Any]:
        """Return progress, days, people, classes and a forecast."""
        return self._computed("stats")

    def quality(self) -> dict[str, Any]:
        """Return how much people agree, for each class and pair, and scores on gold tasks."""
        return self._computed("quality")

    def sources(self) -> dict[str, int]:
        """Return who suggested labels, models and imports, with the number of tasks.

        >>> project.sources()
        {'my-model-v3': 1, 'rules': 1}
        """
        rows = self.connection.call("GET", f"/projects/{self.id}/evaluations")
        return {row["origin"]: row["task_count"] for row in rows}

    def evaluate(self, source: str, **options: Any) -> dict[str, Any]:
        """Compare what a model suggested with the final labels of people.

        source is a name of sources(), or the name of a connected model for its last run.

        >>> project.evaluate("rules")["accuracy"]
        1.0

        Args:
            source: Whose suggestions.
            options: iou and min_confidence, from 0 to 1.
        """
        known = self.sources()
        runs = [name for name in known if name.rpartition(" · ")[0] == source]
        if source not in known and not runs:
            names = ", ".join(known) or "nobody"
            raise NotFound(f"{source} suggested nothing here. Suggestions are from: {names}")
        origin = source if source in known else max(runs)
        return self._computed("evaluation", origin=origin, **options)

    def _computed(self, what: str, **params: Any) -> dict[str, Any]:
        """Return numbers that a job computes, once they are there and up to date."""
        path, pause = f"/projects/{self.id}/{what}", 0.2
        while True:
            found = self.connection.call("GET", path, params=params)
            if found.get("refresh_error"):
                raise JobFailed(found["refresh_error"], code="job_failed")
            if not found["refreshing"]:
                return found
            time.sleep(pause)
            pause = min(pause * 1.5, 2)


# --- Helpers -----------------------------------------------------------------------------


def _pages(
    connection: Connection,
    path: str,
    conditions: dict[str, Any],
    limit: int | None,
    size: int,
    after: str | None = None,
    **more: Any,
) -> Iterator[dict[str, Any]]:
    left = float("inf") if limit is None else limit
    while left > 0:
        body = {"filter": conditions, "after": after, "limit": int(min(size, left))} | more
        page = connection.call("POST", path, body, again=True)
        yield from page["items"]
        left -= len(page["items"])
        after = page["next"]
        if after is None:
            return


def _download(connection: Connection, url: str | None, key: str, to: str | Path) -> Path:
    if url is None:
        raise OpenAnnotateError(f"{key} has no file", code="no_file")
    to = Path(to)
    is_folder = to.is_dir() or not to.suffix
    return connection.download(url, to / Path(key).name if is_folder else to)


def _row(task: Task, questions: Sequence[str]) -> dict[str, Any]:
    marks = [x for x in task.labels if x.kind != "answer"]
    return (
        {"id": task.key}
        | (task.content or {})
        | {"metadata": task.metadata, "tags": task.tags}
        | {f"label_{question}": task.answers.get(question) for question in questions}
        | {
            "label_marks": [
                {"class": x.class_id, "kind": x.kind} | x.data | {"attributes": x.attributes}
                for x in marks
            ],
            "label_agreement": task.agreement,
            "label_finished_at": task.completed_at,
        }
    )


def _answers(labels: Iterable[Label]) -> dict[str, Any]:
    return {x.class_id: x.value for x in labels if x.kind == "answer" and not x.data.get("target")}


def _as_saved(label: Label) -> dict[str, Any]:
    return label.model_dump(include={"id", "class_id", "kind", "data", "attributes", "confidence"})


def _write_labels(labels: Any, path: Path, *, by_person: bool = False) -> int:
    """Write labels as the native format. Returns how many there are."""
    if by_person:
        return _write_everybody(labels, path)
    pairs = labels.items() if isinstance(labels, Mapping) else labels
    count = 0
    with path.open("w", encoding="utf-8") as lines:
        for one in pairs:
            key, content, given = _labels_of(one)
            found = [_as_saved(label) for label in as_labels(given)]
            count += len(found)
            line = {"key": key, "labels": found}
            if content:
                line["item"] = {"content": content}
            lines.write(json.dumps(line, default=adding.plain) + "\n")
    return count


def _write_everybody(rows: Iterable[Mapping[str, Any]], path: Path) -> int:
    """Write what each person said, with everybody's labels of an item in one line."""
    items: dict[str, dict[str, Any]] = {}
    count = 0
    for row in rows:
        who = row.get("person") if isinstance(row, Mapping) else None
        if not who:
            raise ValueError("everybody needs rows that say who labeled, as in {'person': 'Lena'}")
        key, content, given = _labels_of(row)
        found = [_as_saved(label) for label in as_labels(given)]
        count += len(found)
        line = items.setdefault(
            json.dumps(content or key, default=adding.plain),
            {"key": key, "labels": [], "label_sets": []},
        )
        if content:
            line["item"] = {"content": content}
        line["label_sets"].append({"stage": "annotate", "user": str(who), "labels": found})
    with path.open("w", encoding="utf-8") as lines:
        lines.writelines(json.dumps(line, default=adding.plain) + "\n" for line in items.values())
    return count


def _labels_of(one: Any) -> tuple[str, dict[str, Any] | None, Any]:
    """Return the key of an item, its content when it has no key, and its labels."""
    if isinstance(one, Mapping):
        if "labels" not in one:
            raise ValueError(f"a row needs labels, but this one has only {', '.join(one)}")
        key = one.get("key", one.get("id"))
        if key is not None:
            return str(key), None, one["labels"]
        parts = ("text", "messages", "responses", "context")
        content = {k: one[k] for k in parts if one.get(k)}
        if not content:
            raise ValueError("a row needs the key, or the text or messages of its item")
        words = str(next(iter(content.values())))[:60]
        return f"“{words}”", content, one["labels"]
    item, labels = one
    return item if isinstance(item, str) else item.key, None, labels
