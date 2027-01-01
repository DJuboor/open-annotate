"""Words for models: trying them on some items of a project, and keeping them. See words.py."""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, conversations, llm, net, suggestions, words, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.assist import open_item
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.finding import finder
from openannotate_server.items import thumb_url, view_url
from openannotate_server.labels import MOST_WORDS, Modality, Slug, Span, Title, Words
from openannotate_server.models import Dataset, Job, JobState, Project, StorageConnection, Task
from openannotate_server.schemas import In, Limits, Out

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]
_RUNS = 30  # that the list goes back


class MarkedOut(Out):
    """Something that people marked in a picture, as a box around it."""

    class_id: str
    box: words.Box = Field(description="x, y, width and height, in pixels")
    is_crowd: bool = Field(
        description="Many that nobody separated: what is found there is not wrong"
    )


class MarkedWords(Out):
    """Words that people marked in a text."""

    class_id: str
    span: Span


class PartToTry(Out):
    """One of the texts of an item, which a model reads by itself."""

    target: str | None = Field(description="What labels in it have as target. null in a text")
    name: str | None = Field(description="Who wrote it, or what a document is called")
    text: str


class TextToTry(Out):
    """A text or a chat of the project, and what people marked in it."""

    task_id: uuid.UUID
    item_key: str
    parts: list[PartToTry]
    is_finished: bool = Field(description="People finished it without seeing suggestions")
    marked: list[MarkedWords]
    unsure: list[str] = Field(
        description="Classes of which there can be more than people marked, so that what else is "
        "found is neither right nor wrong"
    )


class TextsToTry(Out):
    """The texts to try words on, those that people finished first."""

    texts: list[TextToTry]
    lowest: float = Field(description="How sure a model has to be of what is returned here")


class PictureToTry(Out):
    """A picture of the project, and what people marked in it."""

    task_id: uuid.UUID
    item_key: str
    width: int
    height: int
    thumb_url: str | None
    url: str | None
    is_finished: bool = Field(description="People finished it without seeing suggestions")
    marked: list[MarkedOut]
    unsure: list[str] = Field(
        description="Classes of which there can be more than people marked, so that what else is "
        "found is neither right nor wrong"
    )


class PicturesToTry(Out):
    """The pictures to try words on, those that people finished first."""

    pictures: list[PictureToTry]
    lowest: float = Field(description="How sure a model has to be of what is returned here")


class AskIn(In):
    """Which words to look for in one item."""

    model_connection_id: uuid.UUID
    words: list[Words] = Field(min_length=1, max_length=40)
    class_ids: list[str] = Field(
        [],
        max_length=40,
        description="The classes that the words stand for, in the same order. Some models also"
        " read what the label schema says about them, as in a run",
    )


class FoundOut(Out):
    """Something a model found."""

    n: int = Field(description="Which of the words it was found for, counted from 0")
    box: words.Box | None = Field(description="x, y, width and height, in pixels of a picture")
    span: Span | None = Field(description="Where it stands in a text or a chat")
    confidence: float | None = Field(
        description="null from a model that gives no score. Then a limit does nothing"
    )
    model: str | None = Field(
        description="What found it: a model server can have one for names and one for sentences"
    )


class AskOut(Out):
    """What a model found for some words in one item."""

    found: list[FoundOut]
    unknown: list[int] = Field(
        description="Words that it does not know, counted from 0. Only the built-in finder has such"
    )


class ClassWordsIn(In):
    """What models look for to find a class."""

    class_id: Slug
    name: Title | None = Field(
        None,
        description="To add a class that is not there, for boxes, or for words in texts",
    )
    words: list[Words] = Field(
        max_length=MOST_WORDS, description="Empty to look for the name of the class"
    )


class WordsIn(In):
    """Words that work, and how sure a model has to be."""

    classes: list[ClassWordsIn] = []
    model_connection_id: uuid.UUID
    limits: Limits = Field(
        description="How sure this model has to be of each class. Others get 0.3. Replaces those "
        "from before"
    )


class RunOut(Out):
    """One run of a model over a project, and what it was asked with."""

    id: uuid.UUID
    state: JobState
    created_at: datetime
    origin: str | None = Field(description="What its suggestions are called, once it has ended")
    model: str | None
    version: str | None = Field(description="What the model called itself then")
    class_prompts: dict[str, str | list[str]] = Field(
        description="What it looked for, by the id of the class"
    )
    limits: Limits
    min_confidence: float = Field(description="For classes without a limit")
    labeled: int | None = Field(description="Items it labeled")
    labels: int | None


_TEXTS = (Modality.TEXT, Modality.CHAT)


def _need(project: Project, *modalities: Modality) -> None:
    conversations.refuse_in_talk(project)
    if project.modality not in modalities:
        why = "Words can be tried in projects with pictures, texts or chats"
        raise Problem(422, "wrong_modality", why)


@router.get("/projects/{project_id}/words/pictures")
async def list_pictures_to_try(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> PicturesToTry:
    """Return 50 pictures to try words on, always the same. Those that people finished come first.

    Ask for what a model finds in each of them with POST /tasks/{task_id}/words.
    """
    _need(grant.row, Modality.IMAGE)
    shown = await words.items_to_try(db, grant.row)
    datasets = {s.item.dataset_id for s in shown}
    buckets = select(Dataset.id, StorageConnection).outerjoin(
        StorageConnection, StorageConnection.id == Dataset.connection_id
    )
    connections = dict((await db.execute(buckets.where(Dataset.id.in_(datasets)))).all())
    return PicturesToTry(
        lowest=words.LOWEST,
        pictures=[
            PictureToTry(
                task_id=s.task_id,
                item_key=s.item.key,
                width=s.item.width or 1,
                height=s.item.height or 1,
                thumb_url=await thumb_url(s.item),
                url=await view_url(s.item, connections[s.item.dataset_id]),
                is_finished=s.is_finished,
                marked=[
                    MarkedOut(class_id=c, box=place, is_crowd=crowd)
                    for c, place, crowd in s.marked
                    if not isinstance(place, Span)
                ],
                unsure=sorted(s.unsure),
            )
            for s in shown
        ],
    )


@router.get("/projects/{project_id}/words/texts")
async def list_texts_to_try(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> TextsToTry:
    """Return 50 texts or chats to try words on, always the same, as for pictures above."""
    _need(grant.row, *_TEXTS)
    return TextsToTry(
        lowest=words.LOWEST,
        texts=[
            TextToTry(
                task_id=s.task_id,
                item_key=s.item.key,
                parts=[
                    PartToTry(target=target, name=name, text=text)
                    for target, name, text in llm.texts_of(
                        Modality(s.item.modality), s.item.content or {}
                    )
                ],
                is_finished=s.is_finished,
                marked=[
                    MarkedWords(class_id=c, span=place)
                    for c, place, _ in s.marked
                    if isinstance(place, Span)
                ],
                unsure=sorted(s.unsure),
            )
            for s in await words.items_to_try(db, grant.row)
        ],
    )


@router.post("/tasks/{task_id}/words")
async def try_words(
    body: AskIn, grant: Annotated[Grant[Task], allow(Task, P.PROJECT_MANAGE)], db: Db
) -> AskOut:
    """Look for words in the item of a task. Nothing is saved.

    The words are asked together, and what else is asked for changes how sure a model is. To see
    what a run would find, give one wording of each class, in the order of the label schema. For a
    second wording of a class ask again, with it in place of the first one.
    """
    assert grant.project is not None
    _need(grant.project, Modality.IMAGE, *_TEXTS)
    schema = (await work.checker_for(db, grant.project)).schema
    said = {c.id: c.description for c in schema.classes}
    item, connection = await open_item(grant, db)
    model = await assist.model_of(db, body.model_connection_id)
    if model is None or model.org_id not in (None, grant.org_id):
        raise Problem(404, "not_found", "Model not found")
    if not words.can_be_asked(model, Modality(item.modality)):
        why = f"{model.name} does not find things in this {item.modality} by words that you type"
        raise Problem(422, "model_cannot_help", why)
    unknown = [
        n for n, name in enumerate(body.words) if model.id == finder.ID and not finder.knows(name)
    ]
    await db.close()  # a slow model must not hold a database connection
    try:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            found = await words.find(
                http, model, item, connection, body.words, [said.get(i) for i in body.class_ids]
            )
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    return AskOut(
        found=[
            FoundOut(
                n=one.n,
                box=None if isinstance(one.place, Span) else one.place,
                span=one.place if isinstance(one.place, Span) else None,
                confidence=one.confidence,
                model=one.model,
            )
            for one in found
        ],
        unknown=unknown,
    )


@router.put("/projects/{project_id}/words", status_code=204)
async def keep_words(
    body: WordsIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> None:
    """Keep words in the label schema of a project, and how sure a model has to be of each class.

    New words make a new version of the label schema, and the project moves to it. They change
    nothing for people who label, and no label. From then on they are used wherever this project
    asks a model: in runs, and in the editor.
    """
    project = grant.row
    _need(project, Modality.IMAGE, *_TEXTS)
    model = await assist.model_of(db, body.model_connection_id)
    if model is None or model.org_id not in (None, grant.org_id):
        raise Problem(404, "not_found", "Model not found")
    if body.classes:
        if not grant.can(P.ONTOLOGY_WRITE):
            raise Problem(403, "forbidden", "Keeping words needs the ontology.write permission")
        chosen = [words.ClassWords(c.class_id, c.words, c.name) for c in body.classes]
        await words.keep(db, project, grant.caller, chosen)
    limits = project.workflow.get("limits") or {}
    project.workflow = project.workflow | {"limits": limits | {str(model.id): body.limits}}
    record(
        db,
        grant.org_id,
        grant.caller,
        "project.words_changed",
        project,
        name=project.name,
        model=model.name,
        words={c.class_id: c.words for c in body.classes},
        limits=body.limits,
    )
    await db.commit()


@router.get("/projects/{project_id}/suggestions")
async def list_runs(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> list[RunOut]:
    """List the last runs of models over a project, the newest first, and what each looked for."""
    runs = await db.scalars(
        select(Job)
        .where(Job.project_id == grant.row.id, Job.kind == suggestions.SUGGEST)
        .order_by(Job.id.desc())
        .limit(_RUNS)
    )
    return [_run_out(job) for job in runs]


def _run_out(job: Job) -> RunOut:
    asked: dict[str, Any] = job.payload
    result, model = job.result or {}, asked.get("model") or {}
    return RunOut(
        id=job.id,
        state=JobState(job.state),
        created_at=job.created_at,
        origin=result.get("origin"),
        model=model.get("name") or suggestions.name_of(result.get("origin")),
        version=model.get("version"),
        class_prompts=asked["class_prompts"],
        limits=asked.get("limits") or {},
        min_confidence=asked["min_confidence"],
        labeled=result.get("labeled"),
        labels=result.get("labels"),
    )
