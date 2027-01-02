"""Doing the work: taking tasks, saving labels, submitting and reviewing them."""

import asyncio
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from types import EllipsisType
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Response
from pydantic import Field
from sqlalchemy import ColumnElement, Float, and_, cast, delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import (
    batches,
    conversations,
    likely,
    reading,
    sounds,
    suggestions,
    talking,
    work,
)
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.projects import Workflow, without_speakers
from openannotate_server.db import get_db
from openannotate_server.disputes import About, disputes_of
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.ground import ground_of, microns_of
from openannotate_server.items import preview_of, thumb_url, view_url, with_links
from openannotate_server.labels import Kind, LabelSchema, Modality, Slug, reason, title_of
from openannotate_server.media.files import Unreachable, Unreadable
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Batch,
    Comment,
    Dataset,
    Item,
    ItemState,
    OntologyVersion,
    Project,
    Source,
    Stage,
    StorageConnection,
    Submission,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.patients import are_placed
from openannotate_server.response_order import order_of
from openannotate_server.schemas import AnnotationOut, In, Out, TurnOut, UserRef
from openannotate_server.storage import link, own
from openannotate_server.tasklist import wrote_and_worked
from openannotate_server.voxels import origin_in

router = APIRouter(tags=["tasks"])
Db = Annotated[AsyncSession, Depends(get_db)]
_MOST_NAMES = 200
_MOST_OF_NAME = 80  # characters. Longer ones are sentences, as in transcripts
_FINISHED = (AssignmentState.SUBMITTED, AssignmentState.SKIPPED)


class AnnotationIn(In):
    """A label. The client makes the id, so saving again never creates a duplicate."""

    id: uuid.UUID
    class_id: Slug | Literal[""] = Field(
        description="An object class, question or relation of the schema. Empty for what a model "
        "heard without knowing who speaks. The task cannot be submitted before somebody says it"
    )
    kind: Kind
    data: dict[str, Any] = Field(description="The payload model of the kind")
    attributes: dict[str, Any] = {}
    source: Source = Source.HUMAN
    confidence: float | None = Field(None, ge=0, le=1)
    edited: bool | None = Field(
        None,
        description="Whether a person changed or confirmed what a model suggested. Without it, a "
        "change to a label that was saved counts as one",
    )


class GroundView(Out):
    """Where a picture lies on the earth, or how large what it shows is."""

    degrees: list[list[float]] | None = Field(
        None,
        description="Longitude and latitude of 17 x 17 points of the picture, row after row. They "
        "are evenly apart, the first and the last at its corners",
    )
    microns: tuple[float, float] | None = Field(
        None, description="Width and height of a pixel in micrometers, of a microscope"
    )


class BesideView(Out):
    """What an editor shows along with the item: a camera, or another series of the patient."""

    name: str
    item_id: uuid.UUID | None = Field(None, description="When it is an item of the dataset itself")
    url: str | None = Field(None, description="Empty while it cannot be shown; error says why")
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    frame_count: int | None = None
    duration_ms: int | None = None
    at_ms: float = Field(0, description="When in the recording the first frame of a video is")
    error: str | None = None
    placed: bool = Field(
        False,
        description="Medical images: the same millimeters are the same place in both. Otherwise "
        "people say which slices match",
    )
    shift: tuple[float, float, float] | None = Field(
        None, description="What they said, see items.BesideIn"
    )


class ItemView(Out):
    """The item to label. url works without signing in and expires after a while."""

    id: uuid.UUID
    key: str
    modality: Modality
    media_type: str
    url: str | None
    thumb_url: str | None = Field(None, description="A small picture to show until url is loaded")
    content: dict[str, Any] | None
    width: int | None
    height: int | None
    duration_ms: int | None
    fps: float | None
    frame_count: int | None
    page_count: int | None
    metadata: dict[str, Any]
    levels_url: str | None = Field(
        None,
        description="A very large image in squares, to load what is seen from. url is a small copy "
        "of it then. The layout is described in openannotate_server/media/__init__.py",
    )
    ground: GroundView | None = None
    peaks_url: str | None = Field(
        None,
        description="Waveform: 100 signed bytes a second. For a recording with channels that "
        "differ, as many for each channel follow",
    )
    words_url: str | None = Field(
        None,
        description="Words that a model found on scanned pages: JSON with a list for each page "
        "that was read, by its number from 0, as POST /tasks/{task_id}/pages/{page}/words returns "
        "it",
    )
    beside: list[BesideView] = []
    state: ItemState = Field(description="processing until the server has measured the file")
    error: str | None = Field(None, description="Why the file cannot be opened")


class TaskInfo(Out):
    """Where the task is."""

    id: uuid.UUID
    state: TaskState
    round: int
    batch_name: str | None
    due_at: datetime | None


class ProjectInfo(Out):
    """The parts of the project that people see while they label."""

    id: uuid.UUID
    name: str
    instructions: str
    workflow: Workflow


class WorkInfo(Out):
    """The caller's own work on the task."""

    id: uuid.UUID
    stage: Stage
    state: AssignmentState
    version: int = Field(description="Send this back as base_version when saving")
    active_ms: int
    seen: str | None = Field(description="Which parts of a very large image were looked at closely")
    based_on: uuid.UUID | None = Field(
        description="What annotations start from as long as version is 0, such as suggestions. "
        "Send this back when saving"
    )


class LabelSet(Out):
    """The labels one person or model made, for comparing and choosing."""

    assignment_id: uuid.UUID
    user: UserRef | None = Field(description="Empty for models, and when review is blind")
    origin: str | None = Field(description="The model or file, when no person made them")
    stage: Stage
    state: AssignmentState
    is_final: bool
    submitted_at: datetime | None
    active_ms: int
    annotations: list[AnnotationOut]


class CommentOut(Out):
    """A comment. anchor is {"annotation_id"} or a place in the item such as {"x", "y", "frame"}."""

    id: uuid.UUID
    author: UserRef | None
    body: str
    anchor: dict[str, Any] | None
    resolved_at: datetime | None
    created_at: datetime


class FormerPart(Out):
    """A class, question, relation or option that the label schema had once."""

    id: str = Field(description="For an option, the id of its question, a slash and its own id")
    name: str


class Workspace(Out):
    """Everything an editor needs to open a task.

    work is null when the caller is only looking. While reviewing, annotations start as the
    labels under review, and others holds each person's labels when several people made some.
    """

    task: TaskInfo
    project: ProjectInfo
    item: ItemView
    response_order: list[str] = Field(
        description="Ids of the responses of a chat as people see them: the first is A. "
        "Labels refer to the item, whose first response may well be B"
    )
    label_schema: LabelSchema
    block_roles: dict[str, reading.Role] = Field(
        {},
        description="Of a document: what the areas of each class are in the text that comes out. "
        "aside is what repeats on every page and is left out. Empty in projects that do not label "
        "the blocks of pages",
    )
    former_parts: list[FormerPart] = Field(
        description="What annotations use although label_schema does not have it any more"
    )
    work: WorkInfo | None
    turns: list[TurnOut] | None = Field(
        None,
        description="What was said so far, in projects where people talk with models. Labels name "
        'the turns: "turns/0", and "turns/0/responses/a"',
    )
    annotations: list[AnnotationOut]
    suggested_by: str | None = Field(
        None,
        description="Which model, assistant or file made the suggestions in annotations that "
        "nobody has checked. Empty when they are not all from the same",
    )
    others: list[LabelSet]
    shown: uuid.UUID | None = Field(
        description="Whose labels these are, by assignment, while nobody has decided"
    )
    returned_because: str | None
    final_because: str | None = Field(
        None, description="Why the caller can no longer change what they finished"
    )
    can_change: bool = Field(
        False, description="Whether the caller can change this finished task, see /change"
    )
    comments: list[CommentOut]


class VoiceOut(Out):
    """What some of the people said about something that they do not agree about."""

    by: list[uuid.UUID] = Field(description="Who, by the ids of their work. See Workspace.others")
    value: Any = Field(
        description="The class, the relation, the value of the attribute, the words or the "
        "answer. null for nothing, and where it is about a place or an order, which the labels say"
    )


class LinkOut(Out):
    """What a thing that only some marked is joined with."""

    by: list[uuid.UUID] = Field(description="Who joined them, by the ids of their work")
    class_id: str = Field(description="The relation")
    source: dict[uuid.UUID, list[uuid.UUID]] = Field(description="Like labels of DisputeOut")
    target: dict[uuid.UUID, list[uuid.UUID]]


class DisputeOut(Out):
    """One thing that people said differently about a task."""

    id: str = Field(description="It stays the same as long as nobody submits other labels")
    about: About = Field(
        description="there: only some marked it. class: what it is, or who speaks. attribute, "
        "words and answer: what was said. place: where it is, or when. relation: how two things "
        "are joined. order: what comes after what. part: what a stretch of equal parts is"
    )
    said: list[VoiceOut] = Field(description="What most of them said comes first")
    class_id: str | None = Field(description="Of the thing or the relation, or the question")
    name: str | None = Field(
        description="The attribute. Of a place whose outlines are alike what else is not: when "
        "for tracks that only last for another time, front for cuboids that face the other way, "
        "hidden for joints, over_time for what changes along a track"
    )
    target: str | None = Field(description="The message or response that the question is about")
    labels: dict[uuid.UUID, list[uuid.UUID]] = Field(
        description="Which labels are this one thing, by whose they are. With those of people are "
        "those that the review started from. Of an order one of each thing that all of them "
        "marked, with the same things in the same places for everybody"
    )
    joins: list[dict[uuid.UUID, list[uuid.UUID]]] = Field(
        description="What a relation goes from, and to, each like labels. Empty for all else"
    )
    links: list[LinkOut] = Field(description="What comes along with a thing that only some marked")
    time_ms: tuple[int, int] | None = Field(description="Of a stretch of equal parts")


class Likely(Out):
    """What an item probably has, for lists of more than a hundred. The likeliest come first."""

    classes: list[str] = Field(description="Empty with fewer classes, or when nothing is known")
    options: dict[str, list[str]] = Field(description="By question")


class NextIn(In):
    """What kind of work to take."""

    stage: Stage = Stage.ANNOTATE
    skip_task_id: uuid.UUID | None = Field(
        None,
        description="The one that the caller still works on. Then nothing new is given out while "
        "fewer tasks are open than people can do them",
    )


class TrackChange(In):
    """What changed in a track since the last save.

    A mask on every slice of a scan has hundreds of kilobytes, and a stroke changes a few slices.
    """

    id: uuid.UUID
    keyframes: list[dict[str, Any]] = Field(
        [], description="New ones, and those that take the place of the one in the same frame"
    )
    gone: list[int] = Field([], description="Frames that have no keyframe any more")
    end_frame: int | None = None
    attributes: dict[str, Any] = {}
    edited: bool | None = None


class SaveIn(In):
    """Changes since the last save.

    The save is refused with 409 when base_version is not the current version, because another
    tab or device saved in between. Reload the task, apply the changes again and retry.
    """

    stage: Stage = Stage.ANNOTATE
    base_version: int
    upserts: list[AnnotationIn] = Field([], max_length=20_000)
    tracks: list[TrackChange] = Field(
        [], max_length=20_000, description="Parts of tracks that the server has already"
    )
    deletes: list[uuid.UUID] = Field([], max_length=20_000)
    active_ms: int = Field(0, ge=0, description="Time spent working since the last save")
    seen: str | None = Field(
        None,
        max_length=4000,
        description="Which parts of a very large image were looked at closely: a bit for each cell "
        "of a grid in base64, as the editor made it. Nothing keeps what was sent before",
    )
    based_on: uuid.UUID | None = Field(
        None,
        description="As work had it. With base_version 0, the labels go on from what was shown, "
        "although there are newer suggestions by now",
    )


class Saved(Out):
    """The new version after a save."""

    version: int
    annotation_count: int


class SubmitIn(SaveIn):
    """The last changes, saved and submitted in one step."""


class ReturnIn(In):
    """Why the work goes back, and whose work when several people labeled the item."""

    comment: str = Field(min_length=1, max_length=10_000)
    assignment_ids: list[uuid.UUID] = Field([], description="Empty returns everybody's")


class SkipIn(In):
    """Why a task cannot be labeled."""

    stage: Stage = Stage.ANNOTATE
    reason: str = Field(min_length=1, max_length=2000)


class LabelProblem(Out):
    """Something to fix before submitting."""

    annotation_id: uuid.UUID | None
    field: str
    message: str


class Submitted(Out):
    """What happened to the task."""

    state: TaskState
    problems: list[LabelProblem] = Field(description="When not empty, nothing was submitted")
    version: int | None = Field(None, description="Of the caller's work, to go on saving")


class HistoryEvent(Out):
    """Work changing hands. annotations is set when the labels changed afterwards."""

    id: uuid.UUID
    action: str
    round: int
    user: UserRef | None
    comment: str | None
    active_ms: int
    created_at: datetime
    annotations: list[AnnotationOut] | None


class CommentIn(In):
    """A new comment."""

    body: str = Field(min_length=1, max_length=10_000)
    anchor: dict[str, Any] | None = None


class CommentPatch(In):
    """Changes to a comment. Anybody on the task may resolve it; only its author edits it."""

    body: str | None = Field(None, min_length=1, max_length=10_000)
    resolved: bool | None = None


class PageIn(In):
    """How many tasks to show on one page."""

    limit: int = Field(50, ge=1, le=100)


class PageTask(Out):
    """A task on a page of tasks: enough to answer questions about the whole item."""

    task_id: uuid.UUID
    work_id: uuid.UUID = Field(description="The caller's own work on the task")
    version: int
    based_on: uuid.UUID | None = Field(description="Send this back with the answers")
    item_key: str
    thumb_url: str | None
    url: str | None
    preview: str | None
    state: AssignmentState = Field(description="Give back only active work, the rest is theirs")
    was_returned: bool
    annotations: list[AnnotationOut]


class TaskAnswers(In):
    """Changes to the labels of one task."""

    task_id: uuid.UUID
    base_version: int = 0
    based_on: uuid.UUID | None = Field(None, description="As the page of tasks had it")
    upserts: list[AnnotationIn] = Field([], max_length=500)
    deletes: list[uuid.UUID] = Field([], max_length=500)


class AnswersIn(In):
    """Labels for many tasks, each saved and submitted by itself."""

    tasks: list[TaskAnswers] = Field(min_length=1, max_length=200)
    active_ms: int = Field(0, ge=0, description="Time spent on the page, split over its tasks")


class AnswerResult(Out):
    """What happened to one task. error is set when nothing was saved."""

    task_id: uuid.UUID
    state: TaskState | None = None
    problems: list[LabelProblem] = []
    error: str | None = None


class GoldIn(In):
    """The known answer for a task: labels, or somebody's work. Without either, the final labels."""

    annotations: list[AnnotationIn] | None = None
    assignment_id: uuid.UUID | None = None


# --- Building responses ------------------------------------------------------------------


def _project(grant: Grant[Any]) -> Project:
    assert grant.project is not None
    return grant.project


def hide_models(content: dict[str, Any] | None) -> dict[str, Any] | None:
    """Remove the names of models, which would bias somebody who compares responses."""
    if not content or not content.get("responses"):
        return content
    responses = [{k: v for k, v in r.items() if k != "model"} for r in content["responses"]]
    return content | {"responses": responses}


def _ground_view(item: Item) -> GroundView | None:
    """Return what the metadata of a picture says about its place and its size."""
    if item.modality != Modality.IMAGE or not item.width or not item.height:
        return None
    ground = ground_of(item.meta)
    degrees = ground.grid(item.width, item.height) if ground else None
    microns = microns_of(item.meta)
    return GroundView(degrees=degrees, microns=microns) if degrees or microns else None


async def _beside(
    db: AsyncSession, item: Item, connection: StorageConnection | None
) -> list[BesideView]:
    """Return what to show along with an item, in the order in which it was given."""
    given = item.beside or []
    keys = [other["key"] for other in given if "key" in other]
    query = select(Item).where(Item.dataset_id == item.dataset_id, Item.key.in_(keys))
    others = {other.key: other for other in await db.scalars(query)} if keys else {}
    videos = iter(item.videos or [])
    placed = await _placed(item, list(others.values()))
    found = []
    for name, key, shift in ((o["name"], o.get("key"), o.get("shift")) for o in given):
        if key is None:
            video = next(videos, None)
            about = {k: v for k, v in video.items() if k != "view_key"} if video else {}
            url = await link(own(), video["view_key"]) if video else None
            found.append(BesideView(name=name, url=url, **about))
        elif (other := others.get(key)) is None:
            found.append(BesideView(name=name, error=f"{key} is not in the dataset"))
        else:
            found.append(
                BesideView(
                    name=name,
                    item_id=other.id,
                    url=await view_url(other, connection),
                    width=other.width,
                    height=other.height,
                    fps=other.fps,
                    frame_count=other.frame_count,
                    duration_ms=other.duration_ms,
                    error=other.error,
                    placed=other.id in placed,
                    shift=shift,
                )
            )
    return found


async def _placed(item: Item, others: list[Item]) -> set[uuid.UUID]:
    """Return the scans whose positions in the patient are those of the item."""
    if not item.origin_key:
        return set()
    known = [other for other in others if other.origin_key]
    own_, *theirs = await asyncio.gather(
        *(origin_in(key) for i in (item, *known) if (key := i.origin_key))
    )
    return {o.id for o, origin in zip(known, theirs, strict=True) if are_placed(own_, origin)}


async def item_view(
    db: AsyncSession, item_id: uuid.UUID, assignment: Assignment | None
) -> ItemView:
    """Return an item the way editors open it, with links to its files."""
    row = (
        await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id == item_id)
        )
    ).one()
    item: Item = row.Item
    content = await with_links(item, row.StorageConnection)
    if assignment:
        content = hide_models(content)
    return ItemView(
        id=item.id,
        key=item.key,
        modality=Modality(item.modality),
        media_type=item.media_type,
        url=await view_url(item, row.StorageConnection),
        thumb_url=await thumb_url(item),
        content=content,
        width=item.width,
        height=item.height,
        duration_ms=item.duration_ms,
        fps=item.fps,
        frame_count=item.frame_count,
        page_count=item.page_count,
        metadata=item.meta,
        levels_url=await link(own(), item.levels_key) if item.levels_key else None,
        ground=_ground_view(item),
        peaks_url=await link(own(), item.peaks_key) if item.peaks_key else None,
        words_url=await link(own(), item.words_key) if item.words_key else None,
        beside=await _beside(db, item, row.StorageConnection),
        state=ItemState(item.state),
        error=item.error,
    )


async def _label_sets(db: AsyncSession, task: Task, *, blind: bool) -> list[LabelSet]:
    rows = (
        await db.execute(
            select(Assignment, User)
            .outerjoin(User, User.id == Assignment.user_id)
            .where(Assignment.task_id == task.id)
            .order_by(Assignment.id)
        )
    ).all()
    return [
        LabelSet(
            assignment_id=a.id,
            user=UserRef.model_validate(user) if user and not blind else None,
            origin=a.origin,
            stage=Stage(a.stage),
            state=AssignmentState(a.state),
            is_final=a.id == task.final_assignment_id,
            submitted_at=a.submitted_at,
            active_ms=a.active_ms,
            annotations=await _annotations(db, a),
        )
        for a, user in rows
        if a.version > 0 or a.stage == Stage.SUGGEST or a.state == AssignmentState.SUBMITTED
    ]


def _known_answer(task: Task) -> LabelSet:
    """Return the answer of a gold task, to look at next to what people said."""
    return LabelSet(
        assignment_id=task.id,
        user=None,
        origin="Known answer",
        stage=Stage.REVIEW,
        state=AssignmentState.SUBMITTED,
        is_final=False,
        submitted_at=None,
        active_ms=0,
        annotations=[
            AnnotationOut(
                **{"id": new_id()} | label, source=Source.HUMAN, confidence=None, edited=False
            )
            for label in task.gold or []
        ],
    )


async def _annotations(db: AsyncSession, assignment: Assignment) -> list[AnnotationOut]:
    return [AnnotationOut.model_validate(a) for a in await work.labels_of(db, assignment)]


async def _suggested_by(
    db: AsyncSession, assignment: Assignment, labels: Sequence[AnnotationOut]
) -> str | None:
    """Return who suggested what nobody has checked yet, when all of it is from one source."""
    open_ids = {a.id for a in labels if a.source == Source.MODEL and not a.edited}
    if not open_ids:
        return None
    base: Assignment | None = assignment  # a review starts from work that started from them
    while base and (base.stage != Stage.SUGGEST or base.origin == work.CHECKED):
        base = await db.get(Assignment, base.based_on) if base.based_on else None
    if base is None:
        return None
    # A model can have been asked about the open task as well.
    there = select(Annotation.id).where(Annotation.assignment_id == base.id)
    is_all = open_ids <= set(await db.scalars(there))
    return suggestions.name_of(base.origin) if is_all else None


async def _comments(
    db: AsyncSession, reader: User, *which: ColumnElement[bool], blind: bool
) -> list[CommentOut]:
    """Read comments, oldest first. A blind reader is not told which people of the task wrote."""
    told = User.id == Comment.author_id
    if blind:
        told &= or_(User.id == reader.id, ~wrote_and_worked())
    query = select(Comment, User).outerjoin(User, told).where(*which).order_by(Comment.id)
    return [
        CommentOut(
            id=comment.id,
            author=UserRef.model_validate(author) if author else None,
            body=comment.body,
            anchor=comment.anchor,
            resolved_at=comment.resolved_at,
            created_at=comment.created_at,
        )
        for comment, author in await db.execute(query)
    ]


def _names_in(schema: LabelSchema) -> dict[str, str]:
    """Return the names of what labels can use of a label schema, by id."""
    names = {x.id: title_of(x) for x in (*schema.classes, *schema.relations, *schema.questions)}
    return names | {f"{q.id}/{o.id}": o.name for q in schema.questions for o in q.options}


async def _former_parts(
    db: AsyncSession, project: Project, schema: LabelSchema, labels: Sequence[AnnotationOut]
) -> list[FormerPart]:
    """Return what labels use that only earlier versions of the label schema have."""
    choices = {q.id for q in schema.questions if q.options}
    used = {a.class_id for a in labels}
    for a in labels:
        if a.kind == Kind.ANSWER and a.class_id in choices:
            value = a.data["value"]
            used |= {f"{a.class_id}/{v}" for v in (value if isinstance(value, list) else [value])}
    gone = used - _names_in(schema).keys()
    if not gone:
        return []
    mine = select(OntologyVersion.ontology_id).where(
        OntologyVersion.id == project.ontology_version_id
    )
    versions = select(OntologyVersion.label_schema).where(
        OntologyVersion.ontology_id == mine.scalar_subquery()
    )
    names: dict[str, str] = {}
    for earlier in await db.scalars(versions.order_by(OntologyVersion.version)):
        names |= _names_in(LabelSchema.model_validate(earlier))
    return [FormerPart(id=i, name=names[i]) for i in sorted(gone & names.keys())]


async def _workspace(
    db: AsyncSession, grant: Grant[Any], task_id: uuid.UUID, assignment: Assignment | None
) -> Workspace:
    project = _project(grant)
    task = await db.get_one(Task, task_id)
    batch = await db.get(Batch, task.batch_id) if task.batch_id else None
    workflow = work.workflow_of(project)
    others: list[LabelSet] = []
    is_labeling = assignment is not None and assignment.stage == Stage.ANNOTATE
    blind = workflow.blind_review if assignment else grant.hides_names(project)
    if not is_labeling:
        others = await _label_sets(db, task, blind=blind)
        if task.gold is not None and assignment is None:
            others.append(_known_answer(task))
        if assignment:
            others = [s for s in others if s.assignment_id != assignment.id]
    shown = None
    if assignment:
        annotations = await _annotations(db, assignment)
        suggested_by = await _suggested_by(db, assignment, annotations)
    else:
        # Only looking: the final labels, or those that a review starts from, or what somebody has
        # begun, and what a model suggested only as long as there is nothing else.
        kept = (await work.kept_when_settled(db, project, [task])).get(task.id)
        some = [s for s in others if s.is_final or s.stage != Stage.SUGGEST] or others
        of = next((s for s in some if s.assignment_id == kept), some[-1] if some else None)
        annotations = of.annotations if of else []
        is_suggestion = of is not None and of.stage == Stage.SUGGEST and of.origin != work.CHECKED
        suggested_by = suggestions.name_of(of.origin) if of and is_suggestion else None
        shown = of.assignment_id if of and not of.is_final and task.gold is None else None
    returned = select(Submission.comment).where(
        Submission.task_id == task.id,
        work.says_why(Submission),
        # A return of this round was taken back.
        or_(Submission.action == "reopen", Submission.round < task.round),
    )
    item = await item_view(db, task.item_id, assignment)
    if not grant.can(P.DATA_READ):  # it can hold the answer, or which model made a response
        known = item.metadata
        item.metadata = {name: known[name] for name in workflow.shown_fields if name in known}
    said = [Comment.task_id == task.id]
    if is_labeling and task.labels_wanted > 1:
        # People who label the same item must not influence each other.
        said.append(or_(~Comment.from_labeler, Comment.author_id == grant.user.id))
    schema = (await work.checker_for(db, project)).schema
    talk, turns = workflow.talk, None
    if talk:
        held = assignment.id if assignment else shown or task.final_assignment_id
        held = held or await conversations.newest_in(db, task.id)
        found = await conversations.turns_of_all(db, [held] if held else [])
        hidden = assignment is not None or not grant.can(P.PROJECT_MANAGE)
        turns = [talking.view(t, hidden=hidden) for some in found.values() for t in some]
        workflow = without_speakers(workflow)
    return Workspace(
        task=TaskInfo(
            id=task.id,
            state=TaskState(task.state),
            round=task.round,
            batch_name=batch.name if batch else None,
            due_at=batch.due_at if batch else None,
        ),
        project=ProjectInfo(
            id=project.id, name=project.name, instructions=project.instructions, workflow=workflow
        ),
        item=item,
        response_order=order_of(task.id, item.content),
        label_schema=schema,
        block_roles=reading.roles_shown(schema, workflow.blocks)
        if item.modality == Modality.DOCUMENT
        else {},
        former_parts=await _former_parts(db, project, schema, annotations),
        work=WorkInfo.model_validate(assignment) if assignment else None,
        turns=turns,
        annotations=annotations,
        suggested_by=suggested_by,
        others=others,
        shown=shown,
        returned_because=await db.scalar(returned.order_by(Submission.id.desc()).limit(1)),
        final_because=await _final_because(db, project, task, assignment)
        if assignment and assignment.state in _FINISHED
        else None,
        can_change=(assignment is None or assignment.state in _FINISHED)
        and project.archived_at is None
        and grant.can(P.TASK_ANNOTATE)
        and bool(
            await work.who_can_change(db, task, grant.user.id, manages=grant.can(P.PROJECT_MANAGE))
        ),
        comments=await _comments(db, grant.user, *said, blind=blind and not is_labeling),
    )


async def _final_because(
    db: AsyncSession, project: Project, task: Task, mine: Assignment
) -> str | None:
    if project.archived_at:
        return "This project is archived"
    return await work.why_final(db, task, mine)


async def own_work(db: AsyncSession, grant: Grant[Task], stage: Stage) -> Assignment:
    """Return the caller's work on a task.

    Without any, those who can read the project are told to take the task first. For everybody
    else it is as if the task did not exist.
    """
    assignment = await work.own_assignment(db, grant.row.id, grant.user.id, stage)
    if assignment is None and grant.can(P.PROJECT_READ):
        how = f"POST /tasks/{grant.row.id}/claim"
        if stage == Stage.REVIEW:
            how += ' and {"stage": "review"}'
        raise Problem(409, "not_taken", f"This task is not yours yet. Take it first with {how}")
    if assignment is None:
        raise Problem(404, "not_found", "Task not found")
    return assignment


async def may_take(db: AsyncSession, grant: Grant[Any], stage: Stage) -> None:
    """Refuse to hand out tasks of an archived project, or for what the caller may not do.

    Without a class or a question, tasks would be finished with nothing in them. Only people who
    talk with models have something to do then.
    """
    project = _project(grant)
    if project.archived_at:
        raise Problem(409, "project_archived", "This project is archived and gives out no tasks")
    schema = (await work.checker_for(db, project)).schema
    if not work.has_something_to_label(project, schema):
        raise Problem(
            409,
            "nothing_to_label",
            "There is nothing to label in this project until its label schema has a class or a "
            "question",
        )
    if stage == Stage.SUGGEST or (stage == Stage.REVIEW and not grant.can(P.TASK_REVIEW)):
        raise Problem(403, "forbidden", "You cannot review in this project")


async def _may_see_comment(db: AsyncSession, grant: Grant[Comment]) -> None:
    """Annotators see the comments of the tasks they work on, and no others."""
    if grant.can(P.PROJECT_READ):
        return
    own = await work.own_assignment(db, grant.row.task_id, grant.user.id, Stage.ANNOTATE)
    if own is None:
        raise Problem(404, "not_found", "Comment not found")


async def _submitted(
    db: AsyncSession,
    task: Task,
    assignment: Assignment | None = None,
    missing: Sequence[work.Missing] = (),
) -> Submitted:
    await db.refresh(task)
    return Submitted(
        state=TaskState(task.state),
        problems=[LabelProblem.model_validate(m) for m in missing],
        version=assignment.version if assignment else None,
    )


def _base_in(body: SaveIn | TaskAnswers) -> uuid.UUID | EllipsisType | None:
    """Return what the labels started from, or ... from a program that does not say."""
    return body.based_on if "based_on" in body.model_fields_set else ...


async def _piece(db: AsyncSession, grant: Grant[Task], body: SaveIn) -> work.Piece:
    return work.Piece(
        await own_work(db, grant, body.stage),
        body.base_version,
        upserts=body.upserts,
        deletes=body.deletes,
        active_ms=body.active_ms,
        tracks=body.tracks,
        seen=body.seen,
        based_on=_base_in(body),
    )


async def _save(db: AsyncSession, grant: Grant[Task], body: SaveIn) -> Assignment:
    piece = await _piece(db, grant, body)
    await work.save(db, _project(grant), [piece])
    if piece.problem:
        raise piece.problem
    return piece.assignment


async def _nothing_yet(db: AsyncSession, project_id: uuid.UUID, response: Response) -> None:
    """Say when to ask again while tasks are being added, so that nobody reads that all is done."""
    if await batches.is_filling(db, project_id):
        response.headers["Retry-After"] = "1"


# --- Routes ------------------------------------------------------------------------------

_NOTHING = "Nothing to do. While tasks are being added, Retry-After says when to ask again"


@router.post("/projects/{project_id}/next", responses={204: {"description": _NOTHING}})
async def take_next_task(
    body: NextIn,
    grant: Annotated[Grant[Project], allow(Project, P.TASK_ANNOTATE)],
    db: Db,
    response: Response,
) -> Workspace | None:
    """Take the next task: work sent back first, then unfinished work, then the queue."""
    await may_take(db, grant, body.stage)
    assignment = await work.take_next(
        db,
        grant.row,
        grant.user.id,
        body.stage,
        skip=body.skip_task_id,
        own_too=grant.can(P.PROJECT_MANAGE),
    )
    if assignment is None:
        response.status_code = 204
        await _nothing_yet(db, grant.row.id, response)
        return None
    await db.commit()
    return await _workspace(db, grant, assignment.task_id, assignment)


@router.post("/projects/{project_id}/next-page")
async def take_page_of_tasks(
    body: PageIn,
    grant: Annotated[Grant[Project], allow(Project, P.TASK_ANNOTATE)],
    db: Db,
    response: Response,
) -> list[PageTask]:
    """Take many tasks at once, to answer questions about them on one page.

    While there are none because they are being added, Retry-After says when to ask again.
    """
    await may_take(db, grant, Stage.ANNOTATE)
    taken = await work.take_page(db, grant.row, grant.user.id, body.limit)
    await db.commit()
    if not taken:
        await _nothing_yet(db, grant.row.id, response)
    rows = await db.execute(
        select(Task.id, Item, StorageConnection)
        .join(Item, Item.id == Task.item_id)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
        .where(Task.id.in_([a.task_id for a in taken]))
    )
    found = {task_id: (item, connection) for task_id, item, connection in rows}
    labels = await work.labels_of_all(db, taken)
    page = []
    for assignment in taken:
        item, connection = found[assignment.task_id]
        page.append(
            PageTask(
                task_id=assignment.task_id,
                work_id=assignment.id,
                version=assignment.version,
                based_on=assignment.based_on,
                item_key=item.key,
                thumb_url=await thumb_url(item),
                url=await view_url(item, connection),
                preview=preview_of(item.content),
                state=AssignmentState(assignment.state),
                was_returned=assignment.state == AssignmentState.RETURNED,
                annotations=[AnnotationOut.model_validate(a) for a in labels[assignment.id]],
            )
        )
    return page


@router.post("/projects/{project_id}/answers")
async def submit_answers(
    body: AnswersIn, grant: Annotated[Grant[Project], allow(Project, P.TASK_ANNOTATE)], db: Db
) -> list[AnswerResult]:
    """Label and submit many tasks. One that fails does not stop the others.

    People who can see the whole project may name tasks they have not taken yet.
    """
    each_ms = body.active_ms // len(body.tasks)
    query = select(Assignment).where(
        Assignment.task_id.in_([t.task_id for t in body.tasks]),
        Assignment.project_id == grant.row.id,
        Assignment.user_id == grant.user.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state.in_(work.OPEN),
    )
    held = {a.task_id: a for a in await db.scalars(query)}
    pieces = {
        wanted.task_id: _answers_to(held[wanted.task_id], wanted, each_ms)
        for wanted in reversed(body.tasks)  # the first counts when one is there twice
        if wanted.task_id in held
    }
    if pieces:
        await work.submit(db, grant.row, list(pieces.values()))
        await db.commit()
    results = []
    for wanted in body.tasks:
        # What the caller does not hold is taken first. That is rare, so it goes one by one.
        piece = pieces.pop(wanted.task_id, None)
        results.append(
            _result(piece) if piece else await _take_and_answer(db, grant, wanted, each_ms)
        )
    return results


def _answers_to(assignment: Assignment, wanted: TaskAnswers, active_ms: int) -> work.Piece:
    return work.Piece(
        assignment,
        wanted.base_version,
        upserts=wanted.upserts,
        deletes=wanted.deletes,
        active_ms=active_ms,
        based_on=_base_in(wanted),
    )


def _result(piece: work.Piece) -> AnswerResult:
    return AnswerResult(
        task_id=piece.assignment.task_id,
        state=piece.state,
        problems=[LabelProblem.model_validate(m) for m in piece.missing],
        error=str(piece.problem.detail) if piece.problem else None,
    )


async def _take_and_answer(
    db: AsyncSession, grant: Grant[Project], wanted: TaskAnswers, active_ms: int
) -> AnswerResult:
    """Answer a task that the caller gave back or never had. Commits."""
    try:
        async with db.begin_nested():
            assignment = await _for_answers(db, grant, wanted.task_id)
            piece = _answers_to(assignment, wanted, active_ms)
            await work.submit(db, grant.row, [piece])
            if piece.problem:
                raise piece.problem
        result = _result(piece)
    except Problem as problem:
        result = AnswerResult(task_id=wanted.task_id, error=str(problem.detail))
    await db.commit()  # frees the locks on this task before the next one
    return result


async def _for_answers(db: AsyncSession, grant: Grant[Project], task_id: uuid.UUID) -> Assignment:
    assignment = await work.own_assignment(db, task_id, grant.user.id, Stage.ANNOTATE)
    # Work that was given back because it took long goes on, unless somebody else has it now.
    if assignment and assignment.state in (*work.OPEN, AssignmentState.RELEASED):
        return assignment
    task = await db.get(Task, task_id)
    if task is None or task.project_id != grant.row.id or not grant.can(P.PROJECT_READ):
        raise Problem(404, "not_found", "Task not found")
    await may_take(db, grant, Stage.ANNOTATE)
    return await work.claim(db, grant.row, task_id, grant.user.id, Stage.ANNOTATE)


@router.get("/tasks/{task_id}")
async def open_task(
    grant: Annotated[Grant[Task], allow(Task, P.MEMBER)],
    db: Db,
    stage: Annotated[Stage | None, Query(description="The caller's work to open")] = None,
) -> Workspace:
    """Open a task to continue working on it, or to look at it."""
    task = grant.row
    wanted = stage or (Stage.REVIEW if task.state == TaskState.REVIEW else Stage.ANNOTATE)
    assignment = await work.own_assignment(db, task.id, grant.user.id, wanted)
    if assignment is None and not grant.can(P.PROJECT_READ):
        raise Problem(404, "not_found", "Task not found")
    is_open = assignment and assignment.state in work.OPEN
    asked_for = stage and assignment and assignment.state in _FINISHED
    if assignment and not is_open and not asked_for and grant.can(P.PROJECT_READ):
        assignment = None  # finished work is shown together with everybody else's
    return await _workspace(db, grant, task.id, assignment)


@router.get(
    "/tasks/{task_id}/sound",
    response_class=Response,
    responses={
        200: {
            "description": "Little-endian 16-bit numbers. X-Sample-Rate says how many of them are "
            "a second, and X-Loudest which amplitude 32767 stands for, where 1 is full volume",
            "content": {"application/octet-stream": {}},
        }
    },
)
async def read_sound(
    grant: Annotated[Grant[Task], allow(Task, P.MEMBER)],
    db: Db,
    start: Annotated[int, Query(ge=0, description="The first sample")] = 0,
    length: Annotated[int, Query(ge=1, le=sounds.MOST_SAMPLES, description="Of a piece")] = 1,
    count: Annotated[int, Query(ge=1, le=10_000, description="How many pieces")] = 1,
    every: Annotated[int, Query(ge=0, description="Samples between two starts of pieces")] = 0,
    channel: Annotated[int | None, Query(ge=0, description="Without it, all together")] = None,
) -> Response:
    """Return samples of a recording at the rate of its file, as a spectrogram needs them."""
    if count > 1 and every < length:
        raise Problem(422, "invalid", "every must be at least length, so that no pieces overlap")
    if count * length > sounds.MOST_SAMPLES or count * every > sounds.LONGEST_SPAN:
        raise Problem(422, "too_long", "Ask for a shorter part of the recording")
    if not grant.can(P.PROJECT_READ):
        stages = (Stage.ANNOTATE, Stage.REVIEW)
        own = [await work.own_assignment(db, grant.row.id, grant.user.id, s) for s in stages]
        if not any(own):
            raise Problem(404, "not_found", "Task not found")
    query = (
        select(Item, StorageConnection)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
        .where(Item.id == grant.row.item_id)
    )
    item, connection = (await db.execute(query)).one()
    if item.modality != Modality.AUDIO:
        raise Problem(422, "not_a_recording", "This is not a recording of sound")
    db.expunge_all()
    await db.close()  # a slow file must not hold a database connection
    try:
        found = await sounds.sound_in(
            item,
            connection,
            start=start,
            length=length,
            count=count,
            every=every,
            channel=channel,
        )
    except (Unreadable, Unreachable) as exc:
        raise Problem(409, "not_readable", str(exc)) from exc
    headers = {
        "X-Sample-Rate": str(found.rate),
        "X-Loudest": repr(found.loudest),
        "Cache-Control": "private, max-age=3600",
    }
    return Response(found.samples, headers=headers, media_type="application/octet-stream")


@router.get("/tasks/{task_id}/likely")
async def list_likely(grant: Annotated[Grant[Task], allow(Task, P.MEMBER)], db: Db) -> Likely:
    """Say which classes and answers a task probably needs, among too many to look through."""
    task, project = grant.row, _project(grant)
    if not grant.can(P.PROJECT_READ):
        await own_work(db, grant, Stage.ANNOTATE)
    schema = (await work.checker_for(db, project)).schema
    found = await likely.likely_in(db, grant.org_id, task, schema)
    return Likely(classes=found.pop("", []), options=found)


@router.get("/tasks/{task_id}/disputes")
async def list_disputes(
    grant: Annotated[Grant[Task], allow(Task, P.MEMBER)], db: Db
) -> list[DisputeOut]:
    """List what several people said differently about a task, one thing at a time.

    A reviewer settles one after the other. Empty where nobody differs, or one person did the work.
    """
    review = await work.own_assignment(db, grant.row.id, grant.user.id, Stage.REVIEW)
    if review is None and not grant.can(P.PROJECT_READ):
        raise Problem(404, "not_found", "Task not found")
    found = await disputes_of(db, _project(grant), grant.row, review)
    return [DisputeOut.model_validate(one) for one in found]


class WrittenName(Out):
    """What people called a stretch of time, and in how many items."""

    class_id: str
    text: str
    count: int


@router.get("/tasks/{task_id}/names")
async def list_written_names(
    grant: Annotated[Grant[Task], allow(Task, P.MEMBER)], db: Db
) -> list[WrittenName]:
    """List what stretches of time are called in this project, those used in most items first.

    Of those used equally often, the one that usually comes earlier in a recording is first.

    Editors offer them, so that the same step has the same name in every recording.
    """
    words = func.btrim(Annotation.data["text"].astext)
    count = func.count(Annotation.task_id.distinct())
    begins = func.avg(cast(Annotation.data["start_ms"].astext, Float))
    found = await db.execute(
        select(Annotation.class_id, words, count)
        .where(
            Annotation.project_id == grant.row.project_id,
            Annotation.kind == Kind.SEGMENT,
            func.length(words).between(1, _MOST_OF_NAME),
        )
        .group_by(Annotation.class_id, words)
        .order_by(count.desc(), begins, words)
        .limit(_MOST_NAMES)
    )
    return [WrittenName(class_id=c, text=said, count=n) for c, said, n in found]


@router.post("/tasks/{task_id}/claim")
async def claim_task(
    body: NextIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Workspace:
    """Take this particular task."""
    await may_take(db, grant, body.stage)
    if not grant.can(P.PROJECT_READ):
        await own_work(db, grant, body.stage)
    assignment = await work.claim(db, _project(grant), grant.row.id, grant.user.id, body.stage)
    await db.commit()
    return await _workspace(db, grant, assignment.task_id, assignment)


@router.put("/tasks/{task_id}/annotations")
async def save_annotations(
    body: SaveIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Saved:
    """Save changes in one transaction and keep the task reserved."""
    assignment = await _save(db, grant, body)
    await db.commit()
    count = select(func.count()).where(Annotation.assignment_id == assignment.id)
    return Saved(version=assignment.version, annotation_count=await db.scalar(count) or 0)


class SamePlaceIn(In):
    """Where the same place is in a scan beside the item."""

    name: str = Field(description="The name of the scan beside the item")
    shift: tuple[float, float, float] | None = Field(
        description="How many millimeters further left, back and up it is there. Nothing forgets it"
    )


@router.put("/tasks/{task_id}/beside", status_code=204)
async def link_beside(
    body: SamePlaceIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> None:
    """Say which place in a scan beside the item is the same as in the item.

    For scans whose files do not agree on it. Everybody who opens the item sees both at the same
    place from then on, and exports put them on the same voxels. Where the other one is labeled,
    this one lies beside it at the same place too.
    """
    if not grant.can(P.PROJECT_READ):
        own_ = await work.own_assignment(db, grant.row.id, grant.user.id, Stage.ANNOTATE)
        if own_ is None:
            raise Problem(404, "not_found", "Task not found")
    item = await db.get_one(Item, grant.row.item_id)
    key = next((o.get("key") for o in item.beside or [] if o["name"] == body.name), None)
    if key is None:
        raise Problem(404, "not_found", f"No scan called {body.name} lies beside this one")
    both = select(Item).where(Item.dataset_id == item.dataset_id, Item.key.in_([item.key, key]))
    locked = both.order_by(Item.id).with_for_update().execution_options(populate_existing=True)
    for one in await db.scalars(locked):
        there, sign = (key, 1) if one.id == item.id else (item.key, -1)
        shift = {"shift": [sign * n for n in body.shift]} if body.shift else {}
        one.beside = [
            {k: v for k, v in other.items() if k != "shift"} | shift
            if other.get("key") == there
            else other
            for other in one.beside or []
        ]
    await db.commit()


@router.post("/tasks/{task_id}/submit")
async def submit_task(
    body: SubmitIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Submitted:
    """Finish annotating. Missing required answers are reported instead."""
    if body.stage != Stage.ANNOTATE:
        raise Problem(422, "invalid", "Finish a review with accept or return")
    piece = await _piece(db, grant, body)
    await work.submit(db, _project(grant), [piece])
    if piece.problem:
        raise piece.problem
    await db.commit()  # even when something is missing, the changes are kept
    return await _submitted(db, grant.row, piece.assignment, piece.missing)


@router.post("/tasks/{task_id}/take-back")
async def take_back_task(
    body: NextIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Workspace:
    """Go on with a task the caller just finished, skipped or sent back, while nobody else has."""
    await may_take(db, grant, body.stage)
    assignment = await own_work(db, grant, body.stage)
    if assignment.stage == Stage.REVIEW and assignment.state == AssignmentState.RELEASED:
        await work.take_back_return(db, _project(grant), assignment)
    else:
        await work.take_back(db, _project(grant), assignment)
    await db.commit()
    return await _workspace(db, grant, grant.row.id, assignment)


@router.post("/tasks/{task_id}/change")
async def change_task(
    grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Workspace:
    """Go on with a finished task from where somebody looks at it.

    Whoever finished it goes on with their work, while nobody else has. For those who manage the
    project it is a review that starts from the final labels.
    """
    await may_take(db, grant, Stage.ANNOTATE)
    if not grant.can(P.PROJECT_READ):
        await own_work(db, grant, Stage.ANNOTATE)
    assignment = await work.change(
        db, _project(grant), grant.row.id, grant.user.id, manages=grant.can(P.PROJECT_MANAGE)
    )
    await db.commit()
    return await _workspace(db, grant, grant.row.id, assignment)


@router.post("/tasks/{task_id}/skip")
async def skip_task(
    body: SkipIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> Submitted:
    """Set a task aside for a manager to look at."""
    assignment = await own_work(db, grant, body.stage)
    await work.skip(db, _project(grant), assignment, body.reason)
    await db.commit()
    return await _submitted(db, grant.row)


@router.post("/tasks/{task_id}/release", status_code=204)
async def release_task(
    body: NextIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)], db: Db
) -> None:
    """Give a task back to the queue. The labels are kept in case the caller returns."""
    await work.release(db, await own_work(db, grant, body.stage))
    await db.commit()


@router.post("/tasks/{task_id}/accept")
async def accept_task(
    body: SubmitIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_REVIEW)], db: Db
) -> Submitted:
    """Finish a review. The labels, with any changes the reviewer made, become final."""
    body.stage = Stage.REVIEW
    task = await work.lock_task(db, grant.row.id)
    review = await _save(db, grant, body)
    checker = await work.checker_for(db, _project(grant))
    contents = await conversations.contents_of(db, _project(grant), [review])
    labels = await work.labels_of(db, review)
    missing = checker.missing(labels, contents[review.id])
    if not missing:
        await work.leave_out(db, checker, [review], {review.id: labels}, contents)
        await work.accept(db, _project(grant), task, review, grant.user.id)
    await db.commit()
    return await _submitted(db, task, review, missing)


@router.post("/tasks/{task_id}/return")
async def return_task(
    body: ReturnIn, grant: Annotated[Grant[Task], allow(Task, P.TASK_REVIEW)], db: Db
) -> Submitted:
    """Send work back to the people who did it, with a reason."""
    task = await work.lock_task(db, grant.row.id)
    if task.state != TaskState.REVIEW:
        raise Problem(409, "task_closed", "This task is not waiting for review")
    review = await work.own_assignment(db, task.id, grant.user.id, Stage.REVIEW)
    if review is None:
        raise Problem(409, "not_yours", "Take this task for review first")
    await work.hold(db, _project(grant), review)
    amounts = {"submitted": 1, "active_ms": work.take_active_ms(review)}
    await work.count_toward(db, task.project_id, grant.user.id, Stage.REVIEW, **amounts)
    await work.send_back(
        db,
        _project(grant),
        [task],
        grant.user.id,
        body.comment,
        assignment_ids=body.assignment_ids,
    )
    await db.commit()
    return await _submitted(db, task)


@router.post("/tasks/{task_id}/base/{assignment_id}")
async def start_from(
    assignment_id: uuid.UUID, grant: Annotated[Grant[Task], allow(Task, P.TASK_REVIEW)], db: Db
) -> Workspace:
    """While reviewing, continue from another person's labels. Discards the reviewer's changes."""
    review = await own_work(db, grant, Stage.REVIEW)
    chosen = await db.get(Assignment, assignment_id)
    if chosen is None or chosen.task_id != grant.row.id or chosen.id == review.id:
        raise Problem(404, "not_found", "Those labels are not part of this task")
    if review.state not in work.OPEN:
        raise Problem(409, "not_yours", "Take this task for review first")
    await db.execute(delete(Annotation).where(Annotation.assignment_id == review.id))
    review.based_on, review.version = chosen.id, 0
    await db.commit()
    return await _workspace(db, grant, grant.row.id, review)


@router.get("/tasks/{task_id}/labels")
async def list_label_sets(
    grant: Annotated[Grant[Task], allow(Task, P.PROJECT_READ)], db: Db
) -> list[LabelSet]:
    """Return the labels of everybody who worked on a task, and of models."""
    return await _label_sets(db, grant.row, blind=grant.hides_names(_project(grant)))


@router.get("/tasks/{task_id}/history")
async def get_history(
    grant: Annotated[Grant[Task], allow(Task, P.PROJECT_READ)], db: Db
) -> list[HistoryEvent]:
    """Return what happened to a task, oldest first."""
    rows = await db.execute(
        select(Submission, User)
        .outerjoin(User, User.id == Submission.user_id)
        .where(Submission.task_id == grant.row.id)
        .order_by(Submission.id)
    )
    blind = grant.hides_names(_project(grant))
    return [
        HistoryEvent(
            id=event.id,
            action=event.action,
            round=event.round,
            user=UserRef.model_validate(user) if user and not blind else None,
            comment=event.comment,
            active_ms=event.active_ms,
            created_at=event.created_at,
            annotations=[AnnotationOut.model_validate(a) for a in event.annotations]
            if event.annotations is not None
            else None,
        )
        for event, user in rows
    ]


@router.put("/tasks/{task_id}/gold", status_code=204)
async def set_gold(
    body: GoldIn, grant: Annotated[Grant[Task], allow(Task, P.PROJECT_MANAGE)], db: Db
) -> None:
    """Use a task to measure people: they get it like any other, and are scored against this."""
    conversations.refuse_in_talk(_project(grant))
    task = await work.lock_task(db, grant.row.id)
    if body.annotations is not None and body.assignment_id:
        raise Problem(422, "invalid", "Give either annotations or assignment_id")
    checker = await work.checker_for(db, _project(grant))
    if body.annotations is None:
        chosen_id = body.assignment_id or task.final_assignment_id
        if chosen_id is None:
            raise Problem(409, "not_finished", "This task has no final labels yet")
        chosen = await db.get(Assignment, chosen_id)
        if chosen is None or chosen.task_id != task.id:
            raise Problem(404, "not_found", "Those labels are not part of this task")
        labels: Sequence[Any] = await work.labels_of(db, chosen)
    else:
        labels = body.annotations
        modality = (await work.modalities_of(db, [task.id])).get(task.id)
        for label in labels:
            try:
                label.data = checker.check(label, modality)
            except ValueError as exc:
                raise Problem(422, "bad_label", f"Label {label.id}: {reason(exc)}") from exc
    item = await db.get_one(Item, task.item_id)
    if missing := checker.missing(labels, item.content):
        why = f"{missing[0].message}: a known answer needs everything that is required"
        raise Problem(422, "incomplete", why)
    work.make_gold(task, checker.still_asked(labels, item.content))
    record(db, grant.org_id, grant.caller, "gold.set", task)
    await db.commit()


@router.delete("/tasks/{task_id}/gold", status_code=204)
async def clear_gold(grant: Annotated[Grant[Task], allow(Task, P.PROJECT_MANAGE)], db: Db) -> None:
    """Turn a gold task back into a normal one."""
    task = await work.lock_task(db, grant.row.id)
    if task.gold is None:
        return
    task.gold = None
    if task.final_assignment_id:  # it was finished before, and still is
        task.state, task.open_slots = TaskState.DONE, 0
        test = or_(Assignment.gold_score.is_not(None), Assignment.state.in_(work.OPEN))
        await db.execute(delete(Assignment).where(Assignment.task_id == task.id, test))
    else:
        task.state, task.open_slots = TaskState.TODO, task.labels_wanted
        # People who already did this task as a test do not count as having labeled it.
        await db.execute(delete(Assignment).where(Assignment.task_id == task.id))
    record(db, grant.org_id, grant.caller, "gold.cleared", task)
    await db.commit()


async def _one_comment(db: AsyncSession, grant: Grant[Any], comment_id: uuid.UUID) -> CommentOut:
    blind = grant.hides_names(_project(grant))
    [found] = await _comments(db, grant.user, Comment.id == comment_id, blind=blind)
    return found


@router.get("/tasks/{task_id}/comments")
async def list_comments(
    grant: Annotated[Grant[Task], allow(Task, P.PROJECT_READ)], db: Db
) -> list[CommentOut]:
    """Return what people wrote about a task, oldest first."""
    blind = grant.hides_names(_project(grant))
    return await _comments(db, grant.user, Comment.task_id == grant.row.id, blind=blind)


@router.post("/tasks/{task_id}/comments", status_code=201)
async def add_comment(
    body: CommentIn, grant: Annotated[Grant[Task], allow(Task, P.MEMBER)], db: Db
) -> CommentOut:
    """Comment on a task."""
    from_labeler = not grant.can(P.PROJECT_READ)
    if from_labeler:
        await own_work(db, grant, Stage.ANNOTATE)
    comment = Comment(
        project_id=grant.row.project_id,
        task_id=grant.row.id,
        author_id=grant.user.id,
        from_labeler=from_labeler,
        body=body.body,
        anchor=body.anchor,
    )
    db.add(comment)
    await db.commit()
    return await _one_comment(db, grant, comment.id)


@router.post("/tasks/{task_id}/comments/seen", status_code=204)
async def see_comments(grant: Annotated[Grant[Task], allow(Task, P.MEMBER)], db: Db) -> None:
    """Say that the caller saw the answers to their comments. /me/answers leaves them out then."""
    mine = and_(Comment.task_id == grant.row.id, Comment.author_id == grant.user.id)
    await db.execute(update(Comment).where(mine).values(seen_at=func.now()))
    await db.commit()


@router.patch("/comments/{comment_id}")
async def update_comment(
    body: CommentPatch, grant: Annotated[Grant[Comment], allow(Comment, P.MEMBER)], db: Db
) -> CommentOut:
    """Edit or resolve a comment."""
    comment = grant.row
    await _may_see_comment(db, grant)
    if body.body is not None:
        if comment.author_id != grant.user.id:
            raise Problem(403, "forbidden", "Only its author can edit a comment")
        comment.body = body.body
    if body.resolved is not None:
        comment.resolved_at = datetime.now(UTC) if body.resolved else None
    await db.commit()
    return await _one_comment(db, grant, comment.id)


@router.delete("/comments/{comment_id}", status_code=204)
async def delete_comment(
    grant: Annotated[Grant[Comment], allow(Comment, P.MEMBER)], db: Db
) -> None:
    """Delete one's own comment, or any for people who manage the project."""
    await _may_see_comment(db, grant)
    if grant.row.author_id != grant.user.id and not grant.can(P.PROJECT_MANAGE):
        raise Problem(403, "forbidden", "Only its author can delete a comment")
    await db.delete(grant.row)
    await db.commit()
