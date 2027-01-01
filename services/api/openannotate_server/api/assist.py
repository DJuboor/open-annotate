"""Models that help: suggesting labels in bulk, answering in the editor, making embeddings."""

import time
import uuid
from collections.abc import Collection, Mapping, Sequence
from datetime import datetime
from typing import Annotated, Any, Literal, Self
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Response
from fastapi.responses import FileResponse
from pydantic import Field, HttpUrl, model_validator
from sqlalchemy import ColumnElement, cast, exists, func, or_, select
from sqlalchemy.dialects.postgresql import JSONPATH
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import (
    assist,
    conversations,
    cutout,
    firstpass,
    included,
    learning,
    model_files,
    net,
    suggestions,
    training,
    words,
    work,
)
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Me_, Name
from openannotate_server.api.tasks import AnnotationIn
from openannotate_server.checks import SchemaChecker
from openannotate_server.cutout import Part
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.finding import built_in, finder
from openannotate_server.labels import MOST_WORDS, PLURAL, Kind, LabelSchema, Modality, Words
from openannotate_server.models import (
    Assignment,
    Dataset,
    Item,
    ItemState,
    Job,
    ModelConnection,
    Organization,
    Project,
    Source,
    Stage,
    StorageConnection,
    Task,
    new_id,
)
from openannotate_server.protocol import Capability, PredictedLabel, Prompt
from openannotate_server.queue import enqueue
from openannotate_server.response_order import in_letters
from openannotate_server.schemas import In, JobOut, Limits, Out
from openannotate_server.security import encrypt
from openannotate_server.tasklist import TaskFilter, shuffled

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]


class ModelIn(In):
    """A model to connect.

    http is a server that speaks the OpenAnnotate model protocol, such as services/ml. openai is
    any endpoint with the OpenAI chat API: vLLM, Ollama, or a hosted provider. decision is a model
    that answers questions with probabilities: Jev, GLiDE, Gemini Decision, OpenAI Decisions, or
    Clef and Kev on your own machines.
    """

    name: Name
    kind: Literal["http", "openai", "decision"]
    url: HttpUrl
    api_key: str | None = Field(
        None, description='Write-only; omit to keep the current one, "" removes it'
    )
    model: str | None = Field(None, description="openai, decision: the model to ask for")
    prompt: str | None = Field(
        None, description="openai, decision: instructions added to those of the project"
    )

    @model_validator(mode="after")
    def _needs_a_model(self) -> Self:
        example = {"openai": "qwen3-vl:8b", "decision": "jev-1.16.0"}.get(self.kind)
        if example and not self.model:
            raise ValueError(f"model: say which model to ask for, such as {example}")
        return self


class ModelOut(Out):
    """A connected model, or the one that is always there."""

    id: uuid.UUID
    name: str
    kind: str = Field(
        description="http, openai or decision as in ModelIn, or built-in: it came with the "
        "installation, has no address, and cannot be changed"
    )
    url: str
    model: str | None
    prompt: str | None
    has_api_key: bool
    capabilities: list[Capability]
    trains: bool = Field(description="It makes models from the labels of a project")
    trained_here: bool = Field(
        description="It was made from the labels of a project. Deleting it is for good"
    )
    server_id: uuid.UUID | None = Field(
        description="The model server that trained it. Deleting the model deletes its files there. "
        "null when that server is not connected: then they stay"
    )
    included: bool = Field(
        description="The installation named it in its settings and connected it by itself. It is "
        "checked every hour, and every minute while it does not answer"
    )
    device: str | None = Field(
        description="What a model server runs on: cuda, mps (the graphics card of a Mac) or cpu"
    )
    card: assist.Card | None
    downloading: assist.Downloading | None = Field(
        description="What a model server still fetches. Until then it can do nothing"
    )
    checked_at: datetime | None = Field(description="null until somebody checked it")
    problem: str | None = Field(description="Why it did not answer the last check")
    created_at: datetime


class ModelCheck(Out):
    """Whether a model answers."""

    ok: bool
    latency_ms: int | None
    capabilities: list[Capability]
    error: str | None


class SuggestIn(In):
    """Which model labels which tasks."""

    model_connection_id: uuid.UUID
    tasks: TaskFilter = TaskFilter()
    limit: int | None = Field(
        None, ge=1, description="Try some before running everything. They are chosen at random"
    )
    resume: bool = Field(
        False,
        description="Go on with the last run of this model: keep its name, and skip what it did",
    )
    finished: bool = Field(
        False,
        description="Label tasks that people finished on their own, to compare the model with "
        "them. Nothing about those tasks changes",
    )
    compare: bool = Field(
        False,
        description="Measure the model: people get these tasks next, and answer without seeing "
        "the suggestions. Sets the blind_percent of the project to 100",
    )
    class_prompts: dict[str, str | Annotated[list[Words], Field(max_length=MOST_WORDS)]] = Field(
        {},
        description="What the model looks for to find each class: one wording, or several that are "
        "all asked. When omitted, the words for models of the label schema, or else its name",
    )
    min_confidence: float | None = Field(
        None,
        ge=0,
        le=1,
        description="How sure it has to be of a label. When omitted, the limits of the project for "
        "this model count, and 0.3 for classes without one",
    )
    limits: Limits = Field(
        {}, description="How sure it has to be of single classes, in place of min_confidence"
    )
    names: dict[str, list[str]] = Field(
        {},
        description="For a model with classes of its own: what it calls the classes of the "
        "project, by their ids, where its names of GET /projects/{project_id}/models are wrong. "
        "The project remembers them. No name leaves a class out",
    )
    prioritize: bool = Field(
        False,
        description="Active learning: people get what the model is least sure of first. Its doubt, "
        "from 0 to 1, is added to the whole number of each task's priority",
    )


class CompareIn(In):
    """Which items people should answer without seeing what a model said."""

    origin: str = Field(description="Of the suggestions, as the job that made them returned it")
    limit: int = Field(100, ge=1, le=10_000, description="How many. They are chosen at random")


class Compared(Out):
    """What people will answer next."""

    items: int


class ProjectModel(Out):
    """A connected model or the built-in one, and what it can do in one project."""

    id: uuid.UUID
    name: str
    kind: str
    url: str
    model: str | None
    does: list[str] = Field(description="Names of the questions and classes it can label")
    left: list[str] = Field(description="Names of those it cannot")
    problem: str | None = Field(description="Why it cannot help here")
    needs_people: str | None = Field(
        description="Why it cannot finish an item without a person, however sure it is"
    )
    tokens_per_item: float | None = Field(
        description="About how many tokens it reads for each item; null when nobody can tell"
    )
    measured: bool = Field(description="Whether that number comes from an earlier run")
    requests_per_item: float | None = Field(
        description="How often it is asked about each item: comparisons in both orders, and each "
        "criterion of a rubric by itself. null for model servers"
    )
    sees_pictures: bool = Field(
        description="It takes the pictures in chats. Otherwise chats with pictures are left out"
    )
    learns: bool = Field(description="It can learn from what people finish here")
    knows: list[str] = Field(
        description="What it can find, when it has classes of its own. Empty when it knows any"
    )
    names: dict[str, list[str]] = Field(
        description="Which of those the classes of the project are, by their ids. A class can be "
        "several of them, such as the left and the right kidney"
    )
    takes_words: bool = Field(
        description="It finds things by words, so they can be tried here. See "
        "GET /projects/{project_id}/words/pictures, and /words/texts for texts and chats"
    )
    sentences: str | None = Field(
        description="The model of it that reads words as a sentence when there are three or more. "
        "Without one, it only looks for what the words are called"
    )
    looks_a_second: int | None = Field(
        description="How many frames of each second of a video it looks at to find objects, before "
        "they are followed in between. null for everything else"
    )


class ProjectModels(Out):
    """What models can do in a project, and what there is to do."""

    models: list[ProjectModel]
    job: JobOut | None = Field(
        description="The last run of a model over this project, or the last time that one was "
        "allowed to finish items"
    )
    rest: SuggestIn | None = Field(
        description="What to ask for to finish the last run, when it failed, was canceled or got "
        "no answer for some items"
    )


class Media(Out):
    """Chats that not every model can take. What a model cannot take is not sent to it."""

    pictures: int = Field(description="Chats with pictures and nothing else of this kind")
    others: int = Field(description="Chats with videos, sounds or files, which no model takes")


class ItemsForModels(Out):
    """How many items a model could label, or be tried on."""

    open: int = Field(description="Items to label that nobody has started")
    finished: int = Field(description="Items people finished without seeing suggestions")
    open_media: Media = Field(description="What the open ones hold besides words, in chats")
    finished_media: Media = Field(description="The same for the finished ones")


class AcceptIn(In):
    """Which suggestions become final without a person."""

    origin: str = Field(description="Of the suggestions, as the job that made them returned it")
    min_confidence: float = Field(
        gt=0, le=1, description="How sure the model has to be of every answer about an item"
    )
    blind_percent: int = Field(
        5,
        ge=0,
        le=100,
        description="Share of items that people still answer without seeing the model's answers, "
        "so that its quality stays known. Becomes the blind_percent of the project",
    )
    goal: float | None = Field(
        None, gt=0, lt=1, description="The agreement with people that this should keep up"
    )
    tasks: TaskFilter = TaskFilter()


class BoxIn(In):
    """A box on a page of a document, in points."""

    id: uuid.UUID
    kind: Literal["bbox", "table"] = Field(
        "bbox", description="A table comes back with its rows, columns and cells"
    )
    class_id: str
    page: int = Field(ge=0)
    x: float
    y: float
    w: float = Field(gt=0)
    h: float = Field(gt=0)


class PredictIn(In):
    """A question to a model about the open task."""

    model_connection_id: uuid.UUID
    task: Literal[
        "detect", "segment", "track", "classify", "transcribe", "ocr", "layout", "read", "chat"
    ]
    prompt: Prompt = Prompt()
    class_ids: list[str] = Field([], description="Classes to look for; empty means all")
    kind: Kind | None = Field(
        None, description="The kind of labels to make, of those a class takes"
    )
    min_confidence: float | None = Field(
        None,
        ge=0,
        le=1,
        description="How sure it has to be of a label. When omitted, the limits of the project for "
        "this model count, and for other classes 0.3, or 0.4 for the built-in model",
    )
    boxes: list[BoxIn] = Field(
        [], max_length=50, description="What to read, for the task read. They come back with text"
    )
    part: Part | None = Field(
        None,
        description="x, y, width and height of the only part to look at, of an image too large for "
        "a model (one with levels_url). What it finds is in pixels of the whole image",
    )


class Prediction(Out):
    """Labels to offer. Nothing is saved until the person keeps them."""

    annotations: list[AnnotationIn]
    text: str | None = None
    latency_ms: int


class BrowserModel(Out):
    """A model that runs in the browser, served by this installation."""

    id: str
    files: dict[str, str]
    config: dict[str, Any]
    license: str


# --- Connections -------------------------------------------------------------------------


def _out(model: ModelConnection, trained: Mapping[uuid.UUID, uuid.UUID | None]) -> ModelOut:
    return ModelOut(
        id=model.id,
        name=model.name,
        kind=model.kind,
        url=model.url,
        model=model.config.get("model"),
        prompt=model.config.get("prompt"),
        has_api_key=model.secret is not None,
        capabilities=assist.capabilities_of(model),
        trains=bool(model.config.get("trains")),
        trained_here=model.id in trained,
        server_id=trained.get(model.id),
        included=included.is_included(model),
        device=model.config.get("device"),
        card=model.config.get("card"),
        downloading=model.config.get("downloading"),
        checked_at=model.config.get("checked_at"),
        problem=model.config.get("problem"),
        created_at=model.created_at,
    )


async def _need_free_name(
    db: AsyncSession, org_id: uuid.UUID, name: str, own_id: uuid.UUID | None = None
) -> None:
    """Refuse a name that is taken: suggestions are told apart by the name of their model."""
    query = select(ModelConnection.id).where(
        ModelConnection.org_id == org_id, ModelConnection.name == name
    )
    if name in built_in.NAMES or await db.scalar(query.limit(1)) not in (None, own_id):
        raise Problem(409, "name_taken", f"Another model is already called {name}")


async def _find(db: AsyncSession, grant: Grant[Any], model_id: uuid.UUID) -> ModelConnection:
    model = await assist.model_of(db, model_id)
    if model is None or model.org_id not in (None, grant.org_id):
        raise Problem(404, "not_found", "Model not found")
    return model


async def know(db: AsyncSession, model: ModelConnection) -> None:
    """Make sure that it is known what a model can do."""
    try:
        await assist.know(db, model)
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc


@router.get("/orgs/{org_id}/models")
async def list_models(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)], db: Db
) -> list[ModelOut]:
    """List the model that is always there, when it is installed, and then the connected ones.

    Those who neither connect models nor manage projects get what an editor needs to offer them,
    without address, prompt and problems.
    """
    query = select(ModelConnection).where(ModelConnection.org_id == grant.row.id)
    models = (await db.scalars(query.order_by(ModelConnection.id))).all()
    trained = await training.trained_here(db, [m.id for m in models])
    found = [_out(m, trained) for m in [*built_in.models(), *models]]
    if grant.can(P.INTEGRATIONS_MANAGE) or grant.can(P.PROJECT_MANAGE):
        return found
    hidden = dict.fromkeys(("model", "prompt", "problem", "device", "card", "downloading"))
    return [m.model_copy(update=hidden | {"url": ""}) for m in found]


@router.post("/orgs/{org_id}/models", status_code=201)
async def create_model(
    body: ModelIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> ModelOut:
    """Connect a model. Check it next, to see whether it answers and what it can do."""
    await net.refuse_blocked(str(body.url))
    await _need_free_name(db, grant.org_id, body.name)
    model = ModelConnection(
        org_id=grant.org_id,
        name=body.name,
        kind=body.kind,
        url=str(body.url),
        config={"model": body.model, "prompt": body.prompt},
        secret=encrypt(body.api_key) if body.api_key else None,
    )
    db.add(model)
    await db.flush()
    record(db, grant.org_id, grant.caller, "model.created", model, name=model.name, url=model.url)
    await db.commit()
    return _out(model, {})


@router.put("/models/{model_connection_id}")
async def update_model(
    body: ModelIn,
    grant: Annotated[Grant[ModelConnection], allow(ModelConnection, P.INTEGRATIONS_MANAGE)],
    db: Db,
) -> ModelOut:
    """Change a connected model. When its address or model changes, it has to be checked again."""
    model, url = grant.row, str(body.url)
    await net.refuse_blocked(url)
    await _need_free_name(db, grant.org_id, body.name, model.id)
    is_same_server = urlsplit(url)[:2] == urlsplit(model.url)[:2]
    if model.secret and body.api_key is None and not is_same_server:
        # Otherwise somebody could read the key by pointing the connection at their own server.
        raise Problem(422, "key_needed", "Enter the API key again, because the address changed")
    before = (model.kind, model.url, model.config.get("model"))
    config = {"model": body.model, "prompt": body.prompt}
    if before == (body.kind, url, body.model) and body.api_key is None:
        config = model.config | config
    elif "trained" in model.config:  # another address is still about the same model
        config |= {k: model.config[k] for k in ("trained", "min_confidence")}
    model.name, model.kind, model.url, model.config = body.name, body.kind, url, config
    if body.api_key is not None:
        model.secret = encrypt(body.api_key) if body.api_key else None
    record(db, grant.org_id, grant.caller, "model.updated", model, name=model.name, url=url)
    await db.commit()
    return _out(model, await training.trained_here(db, [model.id]))


@router.delete("/models/{model_connection_id}", status_code=204)
async def delete_model(
    grant: Annotated[Grant[ModelConnection], allow(ModelConnection, P.INTEGRATIONS_MANAGE)], db: Db
) -> None:
    """Disconnect a model that no project talks with. Its suggestions stay.

    One that was trained here is deleted from its model server, when that is still connected.
    """
    model = grant.row
    speaks = {"talk": {"models": [{"model_id": str(model.id)}]}}
    names = await db.scalars(
        select(Project.name)
        .where(
            Project.org_id == grant.org_id,
            Project.deleted_at.is_(None),
            Project.archived_at.is_(None),
            Project.workflow.contains(speaks),
        )
        .order_by(Project.name)
    )
    if used_by := names.all():
        shown = ", ".join(f"“{name}”" for name in used_by[:3])
        shown += f" and {len(used_by) - 3} more" if used_by[3:] else ""
        message = (
            f"People talk with this model in {shown}. Choose another model there first, or "
            "archive the project"
        )
        raise Problem(409, "model_in_use", message)
    record(db, grant.org_id, grant.caller, "model.deleted", model, name=model.name)
    await training.forget_soon(db, model)
    await db.delete(model)
    await db.commit()


@router.post(f"/models/{finder.ID}/check", include_in_schema=False)
async def check_built_in_model(caller: Me_) -> ModelCheck:
    """Say that the built-in model works. Everybody has the same one.

    It has to stand before the route for all the others.
    """
    model = finder.model()
    if model is None:
        raise Problem(404, "not_found", "The built-in model is not installed")
    return ModelCheck(ok=True, latency_ms=0, capabilities=assist.capabilities_of(model), error=None)


@router.post("/models/{model_connection_id}/check")
async def check_model(
    grant: Annotated[Grant[ModelConnection], allow(ModelConnection, P.INTEGRATIONS_MANAGE)], db: Db
) -> ModelCheck:
    """Ask a model what it can do, and remember the answer.

    The first question can take a minute, when the server has to load the model.
    """
    model = grant.row
    await db.close()  # a slow model must not hold a database connection
    started = time.perf_counter()
    try:
        found = await assist.check(model)
    except assist.ModelError as exc:
        await assist.remember(db, model, {"problem": str(exc)})
        return ModelCheck(ok=False, latency_ms=None, capabilities=[], error=str(exc))
    latency = int((time.perf_counter() - started) * 1000)
    await assist.remember(db, model, found)
    if problem := found.get("problem"):
        return ModelCheck(ok=False, latency_ms=None, capabilities=[], error=problem)
    await training.tie(db, model)
    return ModelCheck(
        ok=True, latency_ms=latency, capabilities=assist.capabilities_of(model), error=None
    )


# --- Labeling ----------------------------------------------------------------------------


_ESTIMATE_FROM = 50  # items, to know how much a model has to read


@router.get("/projects/{project_id}/models")
async def list_project_models(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> ProjectModels:
    """List what each model can do in a project, and what it cannot.

    The built-in ones come first, in projects with items that they can read.
    """
    project = grant.row
    checker = await work.checker_for(db, project)
    some = (
        select(Item.content)
        .join(Task, Task.item_id == Item.id)
        .where(Task.project_id == project.id, Item.state == ItemState.READY)
        .order_by(shuffled())
        .limit(_ESTIMATE_FROM)
    )
    contents = (await db.scalars(some)).all()
    runs = select(Job).where(Job.project_id == project.id).order_by(Job.id.desc()).limit(1)
    connected = select(ModelConnection).where(ModelConnection.org_id == grant.org_id)
    models = list(await db.scalars(connected.order_by(ModelConnection.name)))
    able = [m for m in built_in.models() if project.modality in _reads(m)]
    models = [*able, *models]
    found = []
    for model in models:
        read = await db.scalar(
            runs.where(
                Job.kind == suggestions.SUGGEST,
                Job.payload["model_connection_id"].as_string() == str(model.id),
                Job.result["tokens"].as_integer() > 0,
                Job.result["labeled"].as_integer() > 0,
            )
        )
        found.append(_in_project(model, project, checker, contents, read))
    last = await db.scalar(
        runs.where(Job.kind.in_([suggestions.SUGGEST, learning.ANSWER, firstpass.ACCEPT]))
    )
    return ProjectModels(
        models=found,
        job=JobOut.model_validate(last) if last else None,
        rest=await _rest_of(db, last) if last and last.kind == suggestions.SUGGEST else None,
    )


def _reads(model: ModelConnection) -> set[str]:
    return {m for c in assist.capabilities_of(model) for m in c.modalities}


async def _rest_of(db: AsyncSession, run: Job) -> SuggestIn | None:
    """Return what to ask for to finish a run, with the same words and limits."""
    rest = await suggestions.rest_of(db, run)
    return (
        SuggestIn.model_validate({k: v for k, v in rest.items() if k != "model"}) if rest else None
    )


@router.get("/projects/{project_id}/models/items")
async def count_items_for_models(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> ItemsForModels:
    """Count the items a model could label or be tried on. With a million it takes seconds."""

    async def count(which: Any) -> tuple[int, Media]:
        tasks = select(func.count()).select_from(Task)
        if grant.row.modality == Modality.CHAT:
            chat = aliased(Item)  # the conditions look into items of their own
            others, pictures = (_holds(chat, kinds) for kinds in ("video|audio|file", "image"))
            tasks = tasks.join(chat, chat.id == Task.item_id).add_columns(
                func.count().filter(pictures, ~others), func.count().filter(others)
            )
        row = (await db.execute(tasks.where(*which(grant.row.id, TaskFilter())))).one()
        total, pictures, others = [*row, 0, 0][:3]
        return total, Media(pictures=pictures, others=others)

    open_, open_media = await count(suggestions.open_tasks)
    finished, finished_media = await count(suggestions.finished_tasks)
    return ItemsForModels(
        open=open_, finished=finished, open_media=open_media, finished_media=finished_media
    )


def _holds(chat: type[Item], kinds: str) -> ColumnElement[bool]:
    """Match chats with a piece of one of these types, as llm.media_in finds them."""
    places = "$.messages[*].content[*]", "$.responses[*].content[*]"
    places += ("$.responses[*].messages[*].content[*]",)
    return or_(
        *(
            func.jsonb_path_exists(
                chat.content, cast(f'{place} ? (@.type like_regex "{kinds}")', JSONPATH)
            )
            for place in places
        )
    )


def _in_project(
    model: ModelConnection,
    project: Project,
    checker: SchemaChecker,
    contents: Sequence[Any],
    earlier: Job | None,
) -> ProjectModel:
    """Say what a model can do in a project. earlier is a run that tells how much it reads."""
    schema = checker.schema
    does, problem, tokens, requests, looks = set[str](), None, None, None, None
    modality = Modality(project.modality)
    if "capabilities" not in model.config:
        problem = model.config.get("problem") or "It has not been checked yet"
    else:
        try:
            plan = assist.plan_run(model, project, checker, {}, 0)
        except Problem:
            problem = _why_not(model, project, schema)
        else:
            does = {x.id for x in (*plan.questions, *plan.classes)}
            tokens = assist.tokens_per_item(plan, contents)
            requests = assist.requests_per_item(plan, contents)
            looks = suggestions.looks_a_second(plan)
    if earlier and earlier.result:
        tokens = earlier.result["tokens"] / earlier.result["labeled"]
    named = {x.id: x.title for x in schema.questions} | {x.id: x.name for x in schema.classes}
    return ProjectModel(
        id=model.id,
        name=model.name,
        kind=model.kind,
        url=model.url,
        model=model.config.get("model"),
        does=[name for i, name in named.items() if i in does],
        left=[name for i, name in named.items() if i not in does],
        problem=problem,
        needs_people=_why_people(model, schema, does),
        tokens_per_item=tokens,
        measured=earlier is not None,
        requests_per_item=requests,
        sees_pictures=assist.sees_pictures(model),
        learns=bool(model.config.get("learns")) and bool(does),
        knows=list(assist.own_classes(model, modality).values()),
        names=assist.known_to(model, modality, project, schema),
        takes_words=words.can_be_asked(model, modality) and words.can_be_tried(project, schema),
        sentences=words.reads_sentences(model, modality),
        looks_a_second=looks,
    )


_OBJECTS = (
    "This project has objects to mark. A model cannot say how sure it is that it missed none, so "
    "people have to look at every item"
)


def _why_not(model: ModelConnection, project: Project, schema: LabelSchema) -> str:
    """Say why a model cannot label anything in a project."""
    modality = Modality(project.modality)
    able = [c for c in assist.capabilities_of(model) if modality in c.modalities]
    if not able:
        return f"It cannot read {PLURAL[modality]}"
    if all(c.task == "classify" for c in able):
        return "It only answers questions, and there is none here that it can answer"
    return assist.other_classes(model, modality, schema) or (
        "It does not make the kind of labels that this project needs"
    )


def _why_people(model: ModelConnection, schema: LabelSchema, does: Collection[str]) -> str | None:
    if schema.classes or schema.relations:
        return _OBJECTS
    for q in schema.questions:
        if q.type == "rubric" and q.id in does:
            return f"It only drafts “{q.title}”. An expert decides which criteria are right"
        if q.required and q.id not in does:
            return f"Every item needs an answer to “{q.title}”, which this model cannot give"
        if q.explain and q.id in does and model.kind == "decision":
            return f"“{q.title}” needs a written reason, which this model cannot give"
    return None


@router.post("/projects/{project_id}/suggestions", status_code=202)
async def suggest_labels(
    body: SuggestIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Let a model label open tasks in the background, for people to correct.

    Tasks that somebody works on or finished are left alone, and earlier suggestions of the same
    model are replaced. The result of the job says how many tasks were labeled, failed, or were
    taken by somebody in the meantime, and how many tokens the model read. left_out counts chats
    with something that the model cannot take, such as pictures. They are not sent.
    """
    project = grant.row
    conversations.refuse_in_talk(project)
    model = await _find(db, grant, body.model_connection_id)
    await know(db, model)
    checker = await work.checker_for(db, project)
    if body.names:
        row = await db.get_one(Project, project.id)  # asking the model may have closed the session
        said = (row.workflow.get("names") or {}).get(str(model.id), {}) | body.names
        named = (row.workflow.get("names") or {}) | {str(model.id): said}
        row.workflow = project.workflow = row.workflow | {"names": named}
    plan = assist.plan_run(model, project, checker, body.class_prompts, 0)
    least, limits = body.min_confidence, body.limits
    if least is None:
        least = assist.USUALLY_SURE
        limits = work.workflow_of(project).limits.get(str(model.id), {}) | limits
    which = suggestions.finished_tasks if body.finished else suggestions.open_tasks
    if not await db.scalar(select(exists().where(*which(project.id, body.tasks)))):
        why = "No open task matches. Tasks people work on do not count"
        if body.finished:
            why = "No finished task matches. Those people started from suggestions do not count"
        raise Problem(422, "no_tasks", why)
    # Two requests at once wait for each other here, so only one of them starts a run.
    await db.execute(select(func.pg_advisory_xact_lock(func.hashtext(f"suggest {project.id}"))))
    if await suggestions.find_run(db, project.id, model.id):
        raise Problem(
            409,
            "already_running",
            f"{model.name} is already labeling this project. Cancel that first",
        )
    origin = await suggestions.last_origin(db, project.id, model) if body.resume else None
    if body.compare and not body.finished:
        row = await db.get_one(Project, project.id)  # asking the model may have closed the session
        row.workflow = row.workflow | {"blind_percent": 100}
    job = enqueue(
        db,
        suggestions.SUGGEST,
        # A run keeps what it was asked with, whatever changes later.
        body.model_dump(mode="json")
        | {"origin": origin, "min_confidence": least, "limits": limits}
        | {"class_prompts": body.class_prompts | assist.words_in(plan)}
        | {"model": {"name": model.name, "version": assist.version_of(plan)}},
        org_id=grant.org_id,
        project_id=project.id,
        created_by=grant.user.id,
    )
    await db.flush()
    record(db, grant.org_id, grant.caller, "suggestions.started", project, model=model.name)
    await db.commit()
    return JobOut.model_validate(job)


@router.post("/projects/{project_id}/suggestions/compare")
async def compare_suggestions(
    body: CompareIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> Compared:
    """Have people answer some items next that a model answered too, to see how good it is.

    They do not see what the model said: this sets the blind_percent of the project to 100.
    """
    project = grant.row
    moved, front = await suggestions.answer_first(db, project.id, body.origin, body.limit)
    if not moved:
        raise Problem(422, "no_tasks", f"No open task has suggestions from {body.origin}")
    project.workflow = project.workflow | {"blind_percent": 100}
    # By the priority it is known later which items people got at random, see judging.py.
    detail = {"origin": body.origin, "n": moved, "priority": front}
    record(db, grant.org_id, grant.caller, firstpass.COMPARED, project, **detail)
    await db.commit()
    return Compared(items=moved)


@router.post("/projects/{project_id}/suggestions/accept", status_code=202)
async def accept_suggestions(
    body: AcceptIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Finish the open items a model is sure enough of, without a person.

    See GET /projects/{project_id}/first-pass for how sure is sure enough. Everything required
    must be answered. The result of the job says how many items were finished, how many are left
    for_people because the model is not sure, and how many for_checking. To undo it, reopen the
    tasks with finished_by_model.
    """
    project = grant.row
    schema = (await work.checker_for(db, project)).schema
    if schema.classes or schema.relations:
        raise Problem(422, "needs_people", _OBJECTS)
    waiting = exists().where(
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.SUGGEST,
        Assignment.origin == body.origin,
    )
    where = [*suggestions.open_tasks(project.id, body.tasks), waiting]
    if not await db.scalar(select(exists().where(*where))):
        raise Problem(422, "no_tasks", f"No open task has suggestions from {body.origin}")
    project.workflow = project.workflow | {"blind_percent": body.blind_percent}
    job = enqueue(
        db,
        firstpass.ACCEPT,
        body.model_dump(mode="json"),
        org_id=grant.org_id,
        project_id=project.id,
        created_by=grant.user.id,
    )
    await db.flush()
    record(
        db,
        grant.org_id,
        grant.caller,
        firstpass.ACCEPTED,
        project,
        origin=body.origin,
        min_confidence=body.min_confidence,
        blind_percent=body.blind_percent,
        goal=body.goal,
    )
    await db.commit()
    return JobOut.model_validate(job)


_SURE_IN_EDITOR = 0.4  # the built-in finder, for what nobody set a limit for


async def open_item(grant: Grant[Task], db: AsyncSession) -> tuple[Item, StorageConnection | None]:
    """Return the item of a task for somebody who asks a model about it, and its bucket.

    Raises:
        Problem: 404 when they may not open the task, and when models have no say in it.
    """
    task, project = grant.row, grant.project
    assert project is not None
    conversations.refuse_in_talk(project)
    mine = exists().where(Assignment.task_id == task.id, Assignment.user_id == grant.user.id)
    if not grant.can(P.PROJECT_READ) and not await db.scalar(select(mine)):
        raise Problem(404, "not_found", "Task not found")
    item, connection = (
        await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id == task.item_id)
        )
    ).one()
    if item.state != ItemState.READY:
        raise Problem(409, "not_ready", item.error or "This file is still being processed")
    return item, connection


@router.post("/tasks/{task_id}/predict")
async def predict(
    body: PredictIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Prediction:
    """Ask a model about the open task.

    text answers "chat", which needs prompt.text, and holds what "transcribe" and "ocr" read.
    "layout" finds the blocks of a page (prompt.page) and how they follow each other, and "read"
    what is written in some boxes, which come back with their ids.
    """
    task, project = grant.row, grant.project
    item, connection = await open_item(grant, db)
    assert project is not None
    if body.task == "chat" and not body.prompt.text:
        raise Problem(422, "invalid", "prompt.text: write what you want to ask")
    model = await _find(db, grant, body.model_connection_id)
    await know(db, model)
    checker = await work.checker_for(db, project)
    plan = assist.plan_question(model, project, checker, body.task, body.class_ids, body.kind)
    least, limits = body.min_confidence, dict[str, float]()
    if least is None:
        least = _SURE_IN_EDITOR if model.kind == finder.KIND else assist.USUALLY_SURE
        # Next to examples, a confidence says how much alike something is.
        if not body.prompt.examples:
            limits = work.workflow_of(project).limits.get(str(model.id), {})
    plan.min_confidence, plan.soon = min(least, *limits.values(), 1), True
    if plan.blocks:
        plan.min_confidence, plan.limits = least, limits
    if model.kind == finder.KIND and item.modality == Modality.VIDEO:
        raise Problem(
            422, "takes_longer", "A video takes longer. Start with POST /tasks/{id}/find instead"
        )
    await db.close()  # a slow model must not hold a database connection
    started = time.perf_counter()
    try:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            if body.task == "read":
                boxes = [
                    PredictedLabel(
                        id=str(box.id),
                        class_id=box.class_id,
                        kind=box.kind,
                        data=box.model_dump(include={"page", "x", "y", "w", "h"}),
                    )
                    for box in body.boxes
                    if box.class_id in checker.classes
                ]
                labels, text = await assist.read_boxes(http, plan, item, connection, boxes), None
            elif body.part and item.levels_key:
                async with cutout.cut(item, body.part) as shown:
                    prompt = shown.asked(body.prompt)
                    labels, text = await assist.ask(http, plan, shown.item, None, prompt)
                    labels = [shown.on_whole(label) for label in labels]
            else:
                labels, text = await assist.ask(http, plan, item, connection, body.prompt)
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    if limits:
        labels = [x for x in labels if x.kind == Kind.ANSWER or assist.is_sure(x, limits, least)]
    for label in labels:
        if note := label.data.get("note"):
            label.data["note"] = in_letters(note, task.id, item.content)
    return Prediction(
        annotations=[
            AnnotationIn(
                id=label.id or new_id(),
                source=Source.MODEL,
                edited=False,
                **label.model_dump(exclude={"id", "model"}),
            )
            for label in labels
        ],
        text=in_letters(text, task.id, item.content) if text else text,
        latency_ms=int((time.perf_counter() - started) * 1000),
    )


# --- Models in the browser ---------------------------------------------------------------


@router.get("/browser-models")
async def list_browser_models(caller: Me_) -> list[BrowserModel]:
    """List models that run in the browser. Empty when their files are not installed.

    files holds the address of each file by name. Install the default model with
    `openannotate-server fetch-models`.
    """
    return [
        BrowserModel(
            id=m.id,
            files={
                name: f"/api/v1/browser-models/{m.id}/{name}?v={f.sha256[:16]}"
                for name, f in m.files.items()
            },
            config=m.config,
            license=m.license,
        )
        for m, _ in model_files.installed("browser").values()
    ]


@router.get("/browser-models/{model_id}/{name}", response_class=FileResponse)
async def read_browser_model(model_id: str, name: str, caller: Me_) -> Response:
    """Return a file of a model. Its address changes with its content, so it is cached for good."""
    found = model_files.installed("browser").get(model_id)
    if found is None or name not in found[0].files:
        raise Problem(404, "not_found", "This model is not installed")
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable",
        "Content-Encoding": "identity",  # weights do not compress, so do not try each time
        "Cross-Origin-Resource-Policy": "same-origin",
    }
    return FileResponse(found[1] / name, media_type="application/octet-stream", headers=headers)
