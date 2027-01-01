"""The MCP server: agents look at projects, prepare work, suggest labels and read what people say.

An agent never labels as a person. What it writes are suggestions under its own name, which
people correct, and nothing here deletes anything. Answers are short: summaries first, and
details for one task when they are asked for.
"""

import functools
import io
import json
import re
import tempfile
import warnings
from collections.abc import Callable
from itertools import islice
from pathlib import Path
from typing import Any, Literal

from mcp.server.mcpserver import Image, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field

import openannotate as oa
from openannotate.data import MEDIA_COLUMNS, PATH_COLUMNS
from openannotate.labels import Label

_INSTRUCTIONS = """\
OpenAnnotate is where people label data for machine learning. Datasets hold items, projects ask \
people to label them, and every item of a project is a task: todo, review, done or skipped.
Start with overview, then get_project, which says what can be labeled. Call projects, datasets \
and people by name, and items by key.
suggest_labels saves suggestions as {name}. People see them, correct them, and decide, unless \
its answer says that this project hides them. \
Afterwards read_disagreement with source {name} shows where they decided differently."""

_HIDDEN = (
    "People do not see suggestions in this project: they label without them, so that suggestions "
    "can be compared with what they say. Somebody who manages the project can change that on its "
    "page Models, with “Show people what the model said”"
)
_ABOUT = {
    "message": "each message of the model",
    "response": "each response",
    "context": "each document",
    "criterion": "each criterion in the rubric of the item, for each response",
}
_PICTURE_SIDE = 1024
_SHOWN_CHARACTERS = 20_000


class Mark(BaseModel):
    """Something found in an item. Give what fits the class: text, box, or start_ms and end_ms."""

    model_config = ConfigDict(extra="forbid")

    label: str = Field(description="Class, by id or name")
    text: str | None = Field(None, description="For spans: the exact words in the text")
    occurrence: int = Field(1, ge=1, description="Which one, when the words come several times")
    box: tuple[float, float, float, float] | None = Field(
        None, description="x, y, width, height in pixels of the original image"
    )
    start_ms: int | None = None
    end_ms: int | None = None
    confidence: float | None = Field(None, ge=0, le=1)


class Suggestion(BaseModel):
    """Labels for one item."""

    model_config = ConfigDict(extra="forbid")

    key: str = Field(description="Key of the item, as read_tasks gives it")
    answers: dict[str, Any] = Field(
        {},
        description="By question: an option, a list, true, 3, … In chats a question can be about "
        "each part. Name the part as read_task does: met (responses/a/criteria/c1)",
    )
    marks: list[Mark] = []
    confidence: float | None = Field(None, ge=0, le=1, description="How sure the answers are")
    reason: str | None = Field(None, description="Shown to people with the answers. Be brief")


class NewQuestion(BaseModel):
    """Something to ask about every item."""

    title: str
    options: list[str] = Field([], description="Answers to choose from")
    type: Literal["select", "multiselect", "boolean", "rating", "number", "text"] = "select"
    help: str | None = None


class NewClass(BaseModel):
    """Something to mark in every item."""

    name: str
    kind: Literal["span", "bbox", "polygon", "polyline", "mask", "segment", "cuboid", "table"]
    description: str | None = None


def build(client: oa.Client, *, name: str = "agent", read_only: bool = False) -> MCPServer:
    """Return the MCP server for a client. name is what suggestions of the agent are called."""
    server = MCPServer(
        "OpenAnnotate",
        version=oa.__version__,
        instructions=_INSTRUCTIONS.format(name=name),
        log_level="WARNING",
    )
    tools = _Tools(client, name)
    looks: list[Callable[..., Any]] = [
        tools.overview,
        tools.get_project,
        tools.read_tasks,
        tools.read_task,
        tools.read_items,
        tools.read_disagreement,
    ]
    changes: list[Callable[..., Any]] = [
        tools.add_items,
        tools.create_project,
        tools.suggest_labels,
        tools.assign_tasks,
        tools.export_labels,
    ]
    for tool in looks:
        about = ToolAnnotations(read_only_hint=True, open_world_hint=False)
        server.add_tool(_answering(tool), annotations=about, structured_output=False)
    for tool in [] if read_only else changes:
        about = ToolAnnotations(destructive_hint=False, open_world_hint=False)
        server.add_tool(_answering(tool), annotations=about, structured_output=False)
    return server


def _answering(tool: Callable[..., Any]) -> Callable[..., Any]:
    """Make a tool answer in compact JSON, and say what went wrong in the words of the server."""

    @functools.wraps(tool)
    def answer(*args: Any, **kwargs: Any) -> Any:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")  # what they say is in the answer
                found = tool(*args, **kwargs)
        except (oa.OpenAnnotateError, OSError, ValueError, TypeError) as exc:
            raise ToolError(str(exc)) from exc
        if isinstance(found, list):
            return [_compact(found[0]), *found[1:]]
        return _compact(found)

    return answer


def _compact(data: Any) -> str:
    return json.dumps(
        _without_nothing(data), ensure_ascii=False, separators=(",", ":"), default=str
    )


def _without_nothing(data: Any) -> Any:
    if isinstance(data, dict):
        kept = {k: _without_nothing(v) for k, v in data.items()}
        return {k: v for k, v in kept.items() if v not in (None, [], {}, "")}
    if isinstance(data, list):
        return [_without_nothing(v) for v in data]
    return round(data, 3) if isinstance(data, float) else data


class _Tools:
    """What agents can do. The docstrings are what they read."""

    def __init__(self, client: oa.Client, name: str) -> None:
        self._client, self._name = client, name

    # --- Looking ---

    def overview(self) -> dict[str, Any]:
        """List the projects with their progress, the datasets, and who you act for."""
        return {
            "organization": self._client.org["name"],
            "acting_for": f"{self._client.me['name']} ({self._client.org['role']})",
            "suggestions_are_named": self._name,
            "projects": [
                {"name": p.name, "kind": p.modality} | _counts(p.progress)
                for p in self._client.projects
            ],
            "datasets": [{"name": d.name, "items": d.item_count} for d in self._client.datasets],
        }

    def get_project(self, project: str) -> dict[str, Any]:
        """Show what a project labels, its instructions, progress, people and agreement."""
        found = self._client.projects.get(project)
        about: Any = found  # fields of the API that Project does not list
        schema, stats = found.schema, found.stats()
        return {
            "name": found.name,
            "kind": found.modality,
            "url": found.url,
            "instructions": about.instructions[:4000],
            "questions": {
                q.id: {
                    "title": q.title,
                    "type": q.type,
                    "options": [_named(o.id, o.name) for o in q.options],
                    "about": _ABOUT.get(q.scope),
                    "optional": not q.required or None,
                    "help": q.help,
                }
                for q in schema.questions
            },
            "classes": {
                c.id: {
                    "name": c.name,
                    "marked_with": c.kinds,
                    "description": c.description,
                    "attributes": [a.id for a in c.attributes],
                }
                for c in schema.classes
            },
            "progress": _counts(found.progress),
            "labels_per_item": about.workflow["labels_per_item"],
            "done_on": stats["forecast"]["done_on"],
            "people_last_30_days": [
                {
                    "name": p["user"]["name"],
                    "email": p["user"]["email"],
                    "labeled": p["submitted"],
                    "reviewed": p["reviewed"] or None,
                    "accepted_at_once": p["accepted_first_time"],
                    "gold_score": p["gold_score"],
                }
                for p in stats["people"]
            ],
            "agreement_between_people": found.quality()["agreement"],
            "suggestions_from": found.sources(),
            "note": _note(found),
        }

    def read_tasks(
        self,
        project: str,
        state: Literal["todo", "review", "done", "skipped", "any"] = "todo",
        search: str | None = None,
        limit: int = 20,
        after: str | None = None,
        max_characters: int = 1000,
        with_suggested: bool = False,
    ) -> dict[str, Any]:
        """Read tasks with the text of their items, and their final labels when they are done.

        Tasks to do come in the order in which people get them, without those that have
        suggestions of yours already. Others come newest first.

        Args:
            project: Name of the project.
            state: Only tasks in this state. any gives all of them.
            search: Part of the key, or of what the item says or what people wrote about it.
            limit: Up to 100 at once.
            after: To go on, what next was in the answer before.
            max_characters: Cut longer texts. read_task has all of one.
            with_suggested: Also the tasks to do that have suggestions of yours already.
        """
        limit = min(max(limit, 1), 100)
        is_mixed, is_open = state == "any", state == "todo"
        found = self._client.projects.get(project).tasks(
            None if is_mixed else state,
            search=search,
            order="queue" if is_open else "newest",
            after=after,
            without_origin=self._name if is_open and not with_suggested else None,
        )
        tasks = list(islice(found, limit + 1))
        return {
            "tasks": [
                {
                    "key": t.key,
                    "state": t.state if is_mixed else None,
                    "content": _shown(t.content, max_characters),
                    "metadata": t.metadata,
                    "labels": _said(t.labels, t),
                }
                for t in tasks[:limit]
            ],
            "next": tasks[limit - 1].id if len(tasks) > limit else None,
        }

    def read_task(self, project: str, key: str) -> list[Any]:
        """Read one task completely: its content or picture, and what each person and model said."""
        task = self._task(self._client.projects.get(project), key)
        about = {
            "key": task.key,
            "url": task.url,
            "state": task.state,
            "content": _shown(task.content, _SHOWN_CHARACTERS),
            "metadata": task.metadata,
            "said": [
                {"by": s.by, "stage": s.stage, "is_final": s.is_final or None}
                | {"labels": _said(s.labels, task)}
                for s in task.label_sets()
            ],
        }
        if not task.media_type.startswith("image/") or not task.file_url:
            return [about]
        size, picture = _picture(task)
        return [about | {"original_size": size}, picture]

    def read_items(
        self, dataset: str, search: str | None = None, limit: int = 20
    ) -> dict[str, Any]:
        """Look into a dataset: keys, the first words and metadata of its newest items.

        search finds words in keys, texts and chats.
        """
        found = self._client.datasets.get(dataset)
        items = found.items(search, limit=min(max(limit, 1), 100))
        return {
            "dataset": found.name,
            "items_in_all": found.item_count,
            "items": [
                {"key": i.key, "kind": i.modality, "preview": i.preview, "metadata": i.metadata}
                | {"tags": i.tags, "error": i.error}
                for i in items
            ],
        }

    def read_disagreement(
        self, project: str, source: str | None = None, limit: int = 10
    ) -> dict[str, Any]:
        """Show where labels differ: between people, or between a source of suggestions and people.

        Args:
            project: Name of the project.
            source: Who made the suggestions, for example you. Without it, people are compared.
            limit: How many tasks to show with what each one said, up to 50.
        """
        found = self._client.projects.get(project)
        limit = min(max(limit, 1), 50)
        if source is None:
            quality = found.quality()
            worst = quality["lowest"]
            about = {
                "agreement": quality["agreement"],
                "compared_tasks": quality["compared_items"],
                "by_class": {
                    c["class_id"]: {"agreement": c["agreement"], "alpha": c["alpha"]}
                    for c in quality["classes"]
                    if c["item_count"]
                },
            }
        else:
            scores = found.evaluate(source)
            worst = scores["worst"]
            about = {
                "source": source,
                "compared_tasks": scores["task_count"],
                "right_answers": scores["accuracy"],
                "questions": {
                    q["class_id"]: {"right": q["accuracy"], "most_often": _confused(q)}
                    for q in scores["questions"]
                },
                "classes": {
                    c["class_id"]: {"precision": c["precision"], "recall": c["recall"]}
                    for c in scores["classes"]
                    if c["support"]
                },
            }
        tasks = []
        for row in worst[:limit]:
            task = self._task(found, row["item_key"])
            sets = task.label_sets()
            if source is None:
                sides = {s.by: _said(s.labels, task) for s in sets if s.stage == "annotate"}
            else:
                sides = {"people": _said(task.labels, task)}
                mine = [s for s in sets if s.stage == "suggest" and s.by.startswith(source)]
                sides |= {source: _said(mine[-1].labels, task)} if mine else {}
            if len({_compact(side) for side in sides.values()}) > 1:
                content = _shown(task.content, 500)
                tasks.append({"key": task.key, "content": content, "said": sides})
        return about | {"tasks": tasks}

    # --- Changing ---

    def add_items(
        self, dataset: str, items: list[dict[str, Any]], add_to_project: str | None = None
    ) -> dict[str, Any]:
        """Add texts, chats or addresses of files to a dataset, which is created when it is new.

        Args:
            dataset: Name of the dataset.
            items: Rows with "text", "messages" or "url", best with an "id" of their own. Other
                fields become metadata. The same id again updates the item.
            add_to_project: Also give them to the people of this project.
        """
        for row in items:
            _refuse_files(row)
        project = self._client.projects.get(add_to_project) if add_to_project else None
        try:
            found = self._client.datasets.get(dataset)
        except oa.NotFound as exc:
            if exc.status != 404:  # several have this name
                raise
            found = self._client.datasets.create(dataset)
        added = found.add(items, progress=False)
        about = {"added": added.created, "updated": added.updated, "errors": added.errors}
        if project:
            about["new_tasks"] = (project.add(found).result or {})["added"]
        return about | {"items_in_all": found.item_count, "url": found.url}

    def create_project(
        self,
        name: str,
        dataset: str,
        questions: list[NewQuestion] | None = None,
        classes: list[NewClass] | None = None,
        template: str | None = None,
        instructions: str = "",
        labels_per_item: int = 1,
    ) -> dict[str, Any]:
        """Create a project in which people label all items of a dataset.

        Args:
            name: What people see.
            dataset: Name of the dataset.
            questions: What to ask about each item.
            classes: What to mark in each item.
            template: A ready-made label schema instead, such as sentiment-topic.
            instructions: Markdown for the people who label. Say what to do in doubtful cases.
            labels_per_item: How many people label each item. Two or more measure agreement.
        """
        if any(p.name == name for p in self._client.projects):
            raise ValueError(f"There is a project called {name} already. Choose another name")
        if (template is None) == (not questions and not classes):
            raise ValueError("Give questions or classes, or else a template")
        schema = template or oa.Schema(
            questions=[
                oa.Question(q.title, q.options, type=q.type, help=q.help) for q in questions or ()
            ],
            classes=[oa.Class(c.name, c.kind, description=c.description) for c in classes or ()],
        )
        made = self._client.projects.create(
            name,
            dataset=dataset,
            schema=schema,
            instructions=instructions,
            labels_per_item=labels_per_item,
        )
        return {"created": made.name, "tasks": made.progress["todo"], "url": made.url}

    def suggest_labels(self, project: str, suggestions: list[Suggestion]) -> dict[str, Any]:
        """Suggest labels for people to check. They are saved under your name, never as a person's.

        Suggesting again for the same item replaces what you suggested before. Send up to a few
        hundred items at once.
        """
        found = self._client.projects.get(project)
        texts = {}
        if any(mark.text is not None for s in suggestions for mark in s.marks):
            wanted = {s.key for s in suggestions}
            texts = {t.key: t.text or "" for t in found.tasks() if t.key in wanted}
        labels: dict[str, list[Label]] = {}
        problems = []
        for one in suggestions:
            made = [_answered(question, value, one) for question, value in one.answers.items()]
            for mark in one.marks:
                try:
                    made.append(_marked(mark, texts.get(one.key)))
                except ValueError as exc:
                    problems.append(f"{one.key}: {exc}")
            labels.setdefault(one.key, []).extend(made)
        result = found.import_labels(labels, self._name, progress=False)
        return {
            "saved_as": self._name,
            "items": result["matched_items"],
            "labels": result["annotations"],
            "problems": problems + result["problems"],
            "note": _note(found),
        }

    def assign_tasks(
        self,
        project: str,
        people: list[str],
        keys: list[str] | None = None,
        to_do: Literal["annotate", "review"] = "annotate",
    ) -> dict[str, Any]:
        """Give tasks to people, spread evenly. They keep what they have.

        Args:
            project: Name of the project.
            people: Emails or names. They must be in the project.
            keys: Only these items. Without it, all open tasks.
            to_do: Whether to label or to review them.
        """
        found = self._client.projects.get(project)
        if keys is None:
            state = "review" if to_do == "review" else "todo"
            count = found.edit_tasks("assign", people=people, stage=to_do, state=state)
        else:
            tasks = [self._task(found, key) for key in keys]
            count = found.edit_tasks("assign", tasks, people=people, stage=to_do)
        return {"tasks": count, "people": people}

    def export_labels(
        self,
        project: str,
        folder: str,
        format: str = "openannotate",
        states: list[Literal["done", "review"]] | None = None,
        splits: dict[str, float] | None = None,
        keep_together: str | None = None,
    ) -> dict[str, Any]:
        """Export labels into a new folder on this computer.

        Args:
            project: Name of the project.
            folder: Where to write. It must be new or empty.
            format: openannotate has everything, as JSON lines. Others are csv, excel, coco, yolo
                and so on; a wrong name is answered with those that fit.
            states: By default only tasks that are done.
            splits: Such as {"train": 0.8, "test": 0.2}.
            keep_together: Puts items that share this into the same split, such as frames of one
                video: folder, or a field of the metadata, such as metadata:video.
        """
        to = Path(folder).expanduser().absolute()
        if to.exists() and (not to.is_dir() or any(to.iterdir())):
            raise ValueError(f"{to} is not empty. Choose a new folder")
        found = self._client.projects.get(project)
        name = f"{format} by {self._name}"
        export = found.export(
            format,
            to,
            state=states or ["done"],
            splits=splits,
            keep_together=keep_together,
            name=name,
            progress=False,
        )
        return {
            "folder": to,
            "files": sorted(f.relative_to(to).as_posix() for f in to.rglob("*") if f.is_file())[
                :20
            ],
            "items": export.task_count,
            "labels": export.annotation_count,
            "warnings": export.warnings,
        }

    @staticmethod
    def _task(project: oa.Project, key: str) -> oa.Task:
        found = next((t for t in project.tasks(search=key, gold=None) if t.key == key), None)
        if found is None:
            raise ValueError(f"{project.name} has no item with the key {key}")
        return found


# --- Short forms -------------------------------------------------------------------------


def _counts(progress: dict[str, int]) -> dict[str, int]:
    return {k: n for k, n in progress.items() if n}


def _note(project: Any) -> str | None:
    """Say what an agent would promise wrongly otherwise: that people see its suggestions."""
    return _HIDDEN if project.workflow.get("blind_percent") == 100 else None


def _named(id: str, name: str) -> str:
    return id if id.replace("_", " ") == name.lower() else f"{id} ({name})"


def _shown(content: dict[str, Any] | None, most: int) -> Any:
    """Return a text as it is and a chat as its parts, cut when they are long."""
    if not content:
        return None
    if isinstance(content.get("text"), str):
        return _cut(content["text"], most)
    whole = json.dumps(content, ensure_ascii=False)
    return content if len(whole) <= most else _cut(whole, most)


def _cut(text: str, most: int) -> str:
    return text if len(text) <= most else f"{text[:most]}… ({len(text) - most:,} characters more)"


def _answered(question: str, value: Any, one: Suggestion) -> Label:
    """Return an answer, which is about a part when the name of the question ends with one."""
    found = re.fullmatch(r"(.+) \(((?:messages|responses|context|criteria)/\S+)\)", question)
    question, target = found.groups() if found else (question, None)
    return oa.answer(question, value, target=target, note=one.reason, confidence=one.confidence)


def _said(labels: list[Label], task: oa.Task) -> dict[str, Any]:
    """Return answers by question, and marks with the words or place they mark."""
    found: dict[str, Any] = {}
    marks = []
    for label in labels:
        if label.kind == "answer":
            target = label.data.get("target")
            found[f"{label.class_id} ({target})" if target else label.class_id] = label.value
            if note := label.data.get("note"):
                found["reason"] = note
        elif label.kind == "span" and task.text and not label.data.get("target"):
            words = task.text[label.data["start"] : label.data["end"]]
            marks.append({"label": label.class_id, "text": words})
        elif label.kind == "bbox" and "x" in label.data:
            place = [round(label.data[k]) for k in ("x", "y", "w", "h")]
            marks.append({"label": label.class_id, "box": place})
        elif label.kind == "segment":
            marks.append({"label": label.class_id} | label.data)
        elif label.kind == "table":
            cells = [
                {k: v for k, v in c.items() if (v and v != 1) or k in ("row", "column")}
                for c in label.data["cells"]
            ]
            marks.append({"label": label.class_id, "cells": cells})
        else:
            marks.append({"label": label.class_id, "kind": label.kind})
    most = 50
    if len(marks) > most:
        found["more_marks"] = len(marks) - most
    return found | {"marks": marks[:most]}


def _confused(question: dict[str, Any]) -> list[str]:
    """Return the most frequent mistakes, in words."""
    names, counts = question["confusion_labels"], question["confusion"]
    wrong = [
        (n, names[i], names[j])
        for i, row in enumerate(counts)
        for j, n in enumerate(row)
        if i != j and n
    ]
    wrong.sort(key=lambda one: -one[0])
    return [f"{n}x {said} where people say {right}" for n, right, said in wrong[:5]]


def _marked(mark: Mark, text: str | None) -> Label:
    """Return the label for a mark, finding its words in the text."""
    if mark.text is not None:
        at = -1
        for _ in range(mark.occurrence):
            at = (text or "").find(mark.text, at + 1)
            if at < 0:
                raise ValueError(f"the text does not have “{mark.text}” {mark.occurrence} times")
        return oa.span(mark.label, at, at + len(mark.text), confidence=mark.confidence)
    if mark.box is not None:
        return oa.box(mark.label, *mark.box, confidence=mark.confidence)
    if mark.start_ms is not None and mark.end_ms is not None:
        return oa.segment(mark.label, mark.start_ms, mark.end_ms, confidence=mark.confidence)
    raise ValueError(f"{mark.label} needs text, box, or start_ms and end_ms")


def _picture(task: oa.Task) -> tuple[list[int], Image]:
    """Return the size of a picture, and the picture itself at a size that models handle well."""
    from PIL import Image as Pictures
    from PIL import ImageOps

    with tempfile.TemporaryDirectory() as folder:
        file = task.download(Path(folder) / "picture.bin")
        picture = ImageOps.exif_transpose(Pictures.open(file)).convert("RGB")
    size = list(picture.size)
    picture.thumbnail((_PICTURE_SIDE, _PICTURE_SIDE))
    out = io.BytesIO()
    picture.save(out, "JPEG", quality=85)
    return size, Image(data=out.getvalue(), format="jpeg")


def _refuse_files(row: Any) -> None:
    """Keep to what the agent wrote itself: files of this computer are not its to send."""
    if not isinstance(row, dict):
        raise ValueError('An item is an object with "text", "messages" or "url"')
    for column in (*MEDIA_COLUMNS, *PATH_COLUMNS):
        value = row.get(column)
        if value is not None and "://" not in str(value)[:20]:
            raise ValueError(
                f"{column}: give an https:// or s3:// address. People send files of their own "
                "computer with `openannotate upload`"
            )
