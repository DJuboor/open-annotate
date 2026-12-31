"""The way in: a client for one organization of one server."""

import uuid
import warnings
from collections.abc import Iterator, Sequence
from typing import Any, Generic, TypeVar

from openannotate.errors import NotFound, OpenAnnotateError, not_there
from openannotate.http import Connection, find_login
from openannotate.resources import Dataset, Job, Model, Project, Resource
from openannotate.schema import Class, Question, Schema

R = TypeVar("R", bound=Resource)


class Client:
    """OpenAnnotate, as the owner of an API key may use it.

    >>> client = oa.Client()
    >>> client.me["organizations"][0]["name"]
    'Acme'

    Args:
        url: Address of the server. By default OPENANNOTATE_URL, or what `openannotate login`
            stored.
        api_key: By default OPENANNOTATE_API_KEY, or what `openannotate login` stored.
        timeout: Seconds to wait for one answer.
        hf_token: For a server in a private Space of Hugging Face: a token that may read it.

    Attributes:
        datasets: The datasets: list them, get one by name or id, create one.
        projects: The projects, in the same way.
        models: The connected models.
        me: Who the key acts as, and what it may do.
    """

    def __init__(
        self,
        url: str | None = None,
        api_key: str | None = None,
        *,
        timeout: float = 60,
        hf_token: str | None = None,
    ) -> None:
        where = find_login(url, api_key)
        self.connection = Connection(*where, timeout=timeout, hf_token=hf_token)
        self.me: dict[str, Any] = self.connection.call("GET", "/me")
        # A key belongs to one organization.
        if not self.me["organizations"]:
            raise OpenAnnotateError("This key belongs to no organization", code="no_organization")
        self.org: dict[str, Any] = self.me["organizations"][0]
        self.datasets = Datasets(self, Dataset, "datasets")
        self.projects = Projects(self, Project, "projects")
        self.models = Models(self, Model, "models")

    @property
    def url(self) -> str:
        """The address of the server."""
        return self.connection.url

    def close(self) -> None:
        """Close all connections."""
        self.connection.close()

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def __repr__(self) -> str:
        return f"<Client of {self.org['name']} at {self.url}>"

    def request(self, method: str, path: str, body: Any = None, **query: Any) -> Any:
        """Use any route of the API, also those without a method here. {org} stands for the id.

        They are described at /api/docs of the server.

        >>> client.request("GET", "/orgs/{org}/webhooks")
        []
        """
        return self.connection.call(
            method, path.replace("{org}", self.org["id"]), body, params=query
        )

    def people(self) -> list[dict[str, Any]]:
        """Return the people of the organization with their roles and teams."""
        return self.request("GET", "/orgs/{org}/members")

    def person(self, who: str) -> dict[str, Any]:
        """Return a person by email or name.

        >>> client.person("Lena")["user"]["email"]
        'lena@example.com'
        """
        return _named(self.people(), who)

    def set_team(self, people: Sequence[str], team: str | None) -> None:
        """Put people into a team, such as their office. None takes them out of theirs.

        People are named by email or name.

        >>> client.set_team(["lena@example.com"], "Manila")
        >>> client.person("Lena")["team"]
        'Manila'
        """
        members = self.people()
        user_ids = [_named(members, who)["user"]["id"] for who in people]
        self.request("PATCH", "/orgs/{org}/members", {"user_ids": user_ids, "team": team})

    def templates(self) -> dict[str, dict[str, Any]]:
        """Return the ready-made label schemas by id.

        >>> client.templates()["sentiment-topic"]["modality"]
        'text'
        """
        return {t["id"]: t for t in self.request("GET", "/schema-templates")}

    def formats(self) -> dict[str, dict[str, Any]]:
        """Return the file formats for exports and imports by id, with what each can hold.

        >>> client.formats()["coco"]["modalities"]
        ['document', 'image']
        """
        return {f["id"]: f for f in self.request("GET", "/formats")}

    def jobs(self) -> list[Job]:
        """Return recent work in the background, newest first."""
        rows = self.request("GET", "/orgs/{org}/jobs")
        rows = rows["items"] if isinstance(rows, dict) else rows
        return [Job.of(self, row) for row in rows]


def _named(people: list[dict[str, Any]], who: str) -> dict[str, Any]:
    wanted = who.casefold()
    found = [p for p in people if p["user"]["email"].casefold() == wanted]
    found = found or [p for p in people if p["user"]["name"].casefold() == wanted]
    if len(found) != 1:
        names = ", ".join(p["user"]["email"] for p in people[:30])
        many = "Several people have this name" if found else f"Nobody is called {who}"
        raise NotFound(f"{many}. Use one of {names}", code="not_found")
    return found[0]


class Collection(Generic[R]):
    """Things of an organization. Go through them with for, or get one."""

    def __init__(self, client: Client, kind: type[R], path: str) -> None:
        self._client, self._kind, self._path = client, kind, path

    def list(self) -> list[R]:
        """Return all of them."""
        rows = self._client.request("GET", f"/orgs/{{org}}/{self._path}")
        return [self._kind.of(self._client, row) for row in rows]

    def __iter__(self) -> Iterator[R]:
        return iter(self.list())

    def get(self, name: str) -> R:
        """Return the one with this name or id.

        >>> client.projects.get("Topics").modality
        'text'

        Raises:
            NotFound: If there is none, or several have this name.
        """
        if _is_id(name):
            return self._by_id(name)
        everything = self.list()
        found = [one for one in everything if str(one) == name]
        if len(found) == 1:
            return self._by_id(found[0].id)
        if found:
            ids = ", ".join(one.id for one in found)
            raise NotFound(f"{len(found)} {self._path} are called {name}. Use an id: {ids}")
        raise not_there(self._path[:-1], name, [str(one) for one in everything])

    def _called(self, name: str) -> R | None:
        """Return the one with exactly this name, if there is one."""
        return self.get(name) if any(str(one) == name for one in self.list()) else None

    def _by_id(self, id: str) -> R:
        return self._kind.of(self._client, self._client.request("GET", f"/{self._path}/{id}"))


class Datasets(Collection[Dataset]):
    """The datasets of an organization."""

    def create(
        self,
        name: str,
        *,
        description: str | None = None,
        storage: str | None = None,
        exist_ok: bool = False,
    ) -> Dataset:
        """Create a dataset. storage is the name or id of a connected bucket its files are in.

        >>> data = client.datasets.create("Night drives", description="Dashcam, 2026")
        >>> data.item_count
        0

        With exist_ok, a script can run again: it gets the dataset that has this name already.

        >>> client.datasets.create("Night drives", exist_ok=True).id == data.id
        True
        """
        if exist_ok and (found := self._called(name)):
            return found
        body: dict[str, Any] = {"name": name, "description": description}
        if storage:
            known = self._client.request("GET", "/orgs/{org}/storage")
            found = [s["id"] for s in known if storage in (s["id"], s["name"])]
            if not found:
                names = ", ".join(s["name"] for s in known) or "none"
                raise NotFound(f"No storage is called {storage}. Connected are: {names}")
            body["storage_connection_id"] = found[0]
        return Dataset.of(self._client, self._client.request("POST", "/orgs/{org}/datasets", body))


class Projects(Collection[Project]):
    """The projects of an organization."""

    def get(self, name: str) -> Project:
        """Return the one with this name or id. An archived one is only found by its id.

        >>> client.projects.get("Topics").modality
        'text'

        Raises:
            NotFound: If there is none, or several have this name.
        """
        try:
            return super().get(name)
        except NotFound as error:
            if error.code == "not_found":
                self._refuse_archived(name)
            raise

    def _called(self, name: str) -> Project | None:
        found = super()._called(name)
        if found is None:
            self._refuse_archived(name)
        return found

    def _refuse_archived(self, name: str) -> None:
        """Raise NotFound when there is an archived project with this name."""
        archived = self._client.request("GET", "/orgs/{org}/projects", archived=True)
        if found := next((p for p in archived if p["name"] == name), None):
            message = f"{name} is archived. Bring it back in its settings, or use its id"
            raise NotFound(f"{message}: {found['id']}", code="archived") from None

    def create(
        self,
        name: str,
        *,
        dataset: Dataset | str | None = None,
        schema: "str | Schema | Sequence[Class | Question] | dict[str, Any]",
        modality: str | None = None,
        instructions: str = "",
        description: str | None = None,
        exist_ok: bool = False,
        **workflow: Any,
    ) -> Project:
        """Create a project, with a task for every item of a dataset.

        >>> project = client.projects.create(
        ...     "Mail topics",
        ...     dataset=data,
        ...     schema=[oa.Question("Topic", ["Billing", "Delivery", "Quality"])],
        ...     labels_per_item=2,
        ... )
        >>> project.progress["todo"]
        3

        Args:
            name: What people see.
            dataset: Data to label, or its name. More can be added later with project.add.
            schema: What to label: the name of a template or of a label schema of the
                organization, classes and questions, or a dict as the API has it.
            modality: image, video, audio, text, document, chat, pointcloud, series or volume, which
                is a medical image. Only needed when neither the template nor the dataset says it.
            instructions: Markdown that people see next to every task.
            description: For lists.
            exist_ok: Bring the project that has this name already up to date, so that a script
                can run again: it gets the schema, the instructions, the settings and the new
                items of the dataset. What people labeled stays. When that project is archived,
                this raises NotFound and makes no second one.
            workflow: Settings such as labels_per_item, review_percent, min_agreement.
        """
        if isinstance(dataset, str):
            dataset = self._client.datasets.get(dataset)
        if exist_ok and (found := self._called(name)):
            changes = {"instructions": instructions, "description": description}
            changes = {k: v for k, v in changes.items() if v} | workflow
            found.set_schema(schema)
            if changes:
                found.update(**changes)
            if dataset:
                found.add(dataset)
            return found.refresh()
        body, kind = self._schema(schema)
        body |= {
            "name": name,
            "description": description,
            "instructions": instructions,
            "modality": modality or kind or _only_modality(dataset),
            "dataset_id": dataset.id if dataset else None,
            "workflow": workflow,
        }
        made = self._client.request("POST", "/orgs/{org}/projects", body)
        project = Project.of(self._client, made)
        if dataset:
            [batch] = self._client.request("GET", f"/projects/{project.id}/batches")
            added = Job.of(self._client, batch["job"]).wait().result or {}
            if failed := added.get("failed"):
                warnings.warn(
                    f"Files that cannot be opened got no task: {failed:,}. Each item in "
                    "dataset.items(state='failed') has an error that says why",
                    stacklevel=2,
                )
        return project.refresh()

    def _schema(self, given: Any) -> tuple[dict[str, Any], str | None]:
        """Return the part of the request that says what to label, and the modality if known."""
        if isinstance(given, Schema):
            return {"label_schema": given.dump()}, None
        if isinstance(given, dict):
            return {"label_schema": given}, None
        if not isinstance(given, str):
            parts = list(given)
            classes = [p for p in parts if isinstance(p, Class)]
            questions = [p for p in parts if isinstance(p, Question)]
            if len(classes) + len(questions) != len(parts):
                raise TypeError(
                    "schema takes oa.Class and oa.Question. For relations, use oa.Schema"
                )
            return {"label_schema": Schema(classes=classes, questions=questions).dump()}, None
        templates = self._client.templates()
        for template in templates.values():
            if given in (template["id"], template["name"]):
                return {"label_schema": template["label_schema"]}, template["modality"]
        known = self._client.request("GET", "/orgs/{org}/ontologies")
        found = [s for s in known if given in (s["id"], s["name"]) and s["latest_version"]]
        if len(found) != 1:
            names = ", ".join([*templates, *dict.fromkeys(s["name"] for s in known)])
            what = (
                f"{len(found)} label schemas are called" if found else "No label schema is called"
            )
            raise NotFound(f"{what} {given}. There are: {names}", code="not_found")
        latest = self._client.request("GET", f"/ontologies/{found[0]['id']}")["latest"]
        return {"ontology_version_id": latest["id"]}, None


class Models(Collection[Model]):
    """The connected models of an organization."""

    def _by_id(self, id: str) -> Model:
        found = next((m for m in self.list() if m.id == id), None)
        if found is None:
            raise NotFound(f"There is no model with the id {id}", code="not_found", status=404)
        return found

    def connect(
        self,
        name: str,
        url: str,
        *,
        kind: str = "http",
        model: str | None = None,
        api_key: str | None = None,
        prompt: str | None = None,
    ) -> Model:
        """Connect a model, or change the connection of this name, and check that it answers.

        Args:
            name: Its suggestions carry it.
            url: Where it is, as the server of OpenAnnotate reaches it.
            kind: http for oa.serve and other servers with our protocol, openai for anything with
                the OpenAI chat API, decision for models that answer with probabilities.
            model: Which one to ask for, with openai and decision.
            api_key: What it wants to see.
            prompt: Instructions for it, added to those of the project.
        """
        body = {"name": name, "kind": kind, "url": url, "model": model, "prompt": prompt}
        body |= {"api_key": api_key} if api_key is not None else {}
        old = next((m for m in self.list() if m.name == name), None)
        if old:
            made = self._client.request("PUT", f"/models/{old.id}", body)
        else:
            made = self._client.request("POST", "/orgs/{org}/models", body)
        connected = Model.of(self._client, made)
        connected.check()
        return connected


def _is_id(name: str) -> bool:
    try:
        return str(uuid.UUID(name)) == name
    except ValueError:
        return False


def _only_modality(dataset: Dataset | None) -> str:
    kinds = (
        [kind for kind, count in dataset.refresh().modalities.items() if count] if dataset else []
    )
    if len(kinds) != 1:
        have = f"The dataset has {' and '.join(kinds)}" if kinds else "There is no data yet"
        raise ValueError(f"{have}, so say what to label, for example modality='image'")
    return kinds[0]
