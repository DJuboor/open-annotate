"""What needs a decision: groups of tasks, settling many at once, and labeling an area of a map."""

import uuid
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import asdict
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import areas, doubts, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.tasks import AnswerResult, LabelProblem, hide_models, may_take
from openannotate_server.batches import TasksChosen
from openannotate_server.cards import MapItem, Said, map_items, statements
from openannotate_server.conversations import refuse_in_talk
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.items import Points, view_url, with_links
from openannotate_server.labels import Modality
from openannotate_server.maps import was_submitted
from openannotate_server.models import (
    Annotation,
    Assignment,
    Dataset,
    DatasetMap,
    Item,
    MapPoint,
    Project,
    Stage,
    StorageConnection,
    Task,
    TaskState,
)
from openannotate_server.pages import Page, Paging
from openannotate_server.quality import is_small
from openannotate_server.reports import Latest, latest, outdate
from openannotate_server.schemas import AnnotationOut, AnswerIn, In, JobOut, Out

router = APIRouter(tags=["doubts"])
Db = Annotated[AsyncSession, Depends(get_db)]
_EXAMPLES = 4


class Side(Out):
    """One of the two answers that a group of tasks is about."""

    value: Any = Field(description="The answer or class; null for no answer, or nothing marked")
    name: str
    color: str | None
    votes: int = Field(description="People who said it, or closest items that have it")


class Doubt(Out):
    """Tasks whose labels need the same decision."""

    id: uuid.UUID = Field(description="Stays the same while it is the same question")
    kind: doubts.Kind
    question_id: str | None
    title: str
    sides: list[Side] = Field(description="Two, or none when it is not between two answers")
    tasks: int
    open: int = Field(description="Those that still need a decision")
    times: float | None = Field(
        description="How often the two answers meet, over how often they would by chance, from how "
        "often each is used. 1 says that nothing links them; null when there are no two answers"
    )
    map_id: uuid.UUID | None
    x: float | None = Field(description="Where it is on the map, from 0 to 1")
    y: float | None
    examples: list[MapItem] = Field(description="Up to 4 that still need a decision")


class Doubts(Out):
    """What needs a decision in a project, the most useful first."""

    computed_at: datetime | None = Field(description="null until it is computed")
    refreshing: bool = Field(description="It is being computed again")
    refresh_error: str | None = Field(description="Why computing it again failed, if it did")
    limit: float = Field(
        description="People differ when they agree less than this, see min_agreement of a workflow"
    )
    open: int = Field(description="Tasks in these groups that still need a decision")
    settled: int = Field(description="Tasks that people labeled differently and somebody decided")
    doubts: list[Doubt]


class Kept(Out):
    """What the labels of a task are when somebody settles it as it is."""

    said: list[Said]
    labels: list[AnnotationOut] = Field(description="To draw them, only for pictures and text")


class DoubtTask(Out):
    """A task that needs a decision, with everything to make it."""

    task_id: uuid.UUID
    state: TaskState
    item: MapItem
    url: str | None = Field(description="The full picture or file; works for a limited time")
    content: dict[str, Any] | None = Field(description="Text and chats")
    said: list[Said]
    question_id: str | None = Field(
        description="What to decide; null when it is about objects or several questions"
    )
    target: str | None = Field(description="The message or response that the question is about")
    silent: int = Field(description="People who gave no answer to the question")
    proposed: Any = Field(description="What most people said; null when nobody did, or in a tie")
    suggested: Any = Field(
        description="What similar items or a model say, by the kind of the group; null between "
        "people who differ"
    )
    kept: Kept | None = Field(description="Set when there is not one question to decide")


class Decision(In):
    """What is right for a task. Without answers, what it has now is."""

    task_id: uuid.UUID
    answers: list[AnswerIn] = Field([], max_length=100)


class SettleIn(In):
    """Decisions about many tasks, each saved by itself."""

    tasks: list[Decision] = Field(min_length=1, max_length=200)
    active_ms: int = Field(0, ge=0, description="Time spent on them, split over the tasks")


class UnsettleIn(In):
    """Tasks that you settled, and that need a decision after all."""

    task_ids: list[uuid.UUID] = Field(min_length=1, max_length=200)


_Points = Annotated[list[Annotated[int, Field(ge=0)]], Field(max_length=5000)]


class RefineIn(In):
    """An area, and what a person said about some of its items so far."""

    points: Points
    fits: _Points = Field([], description="Points that belong to it")
    misses: _Points = Field([], description="Points that do not")
    at_random: _Points = Field([], description="Those of both that were at_random when asked")


class CardOut(Out):
    """An item to ask about."""

    n: int = Field(description="Its point on the map")
    at_random: bool = Field(description="Drawn at random, so its answer counts for the estimate")


class EstimateOut(Out):
    """How much of an area is right, from the items drawn at random."""

    checked: int
    right: int
    low: float = Field(description="With 95 % confidence, at least this share is right")
    high: float


class Refined(Out):
    """The area with its border moved, and what to look at next."""

    bits: str
    count: int
    added: int
    removed: int
    ask: list[CardOut] = Field(description="Up to 12, the most useful first")
    estimate: EstimateOut | None = Field(description="null until 5 random items were answered")


class AnswerAll(TasksChosen):
    """The same answers for many tasks, such as those in an area of a map."""

    answers: list[AnswerIn] = Field(min_length=1, max_length=100)
    finish: bool = Field(
        True, description="false has people confirm the answers, and leaves tasks with labels alone"
    )


class LabelIn(AnswerAll):
    """What to do, and how sure the area is."""

    checked: int = Field(0, ge=0, description="Random items somebody looked at, for the audit log")
    right: int = Field(0, ge=0, description="How many of them belonged to the area")


class Effect(Out):
    """What the same answers do to the chosen tasks."""

    matched: int = Field(description="Tasks that were chosen")
    first: int = Field(description="Those that nobody has labeled, and that get their first answer")
    corrected: int = Field(description="Those with labels, in which these answers take their place")
    same: int = Field(description="Those that are finished with these answers already")
    left: int = Field(
        description="Those left as they are, as somebody works on them, they were skipped, or for "
        "the reason in why"
    )
    why: str | None = Field(
        description="Why the answers do not finish a task that nobody has labeled, if they do not"
    )


class AreaLabeled(Effect):
    """What happened to the chosen tasks, now or by the job."""

    began_at: datetime = Field(description="When it began, to undo it")
    job: JobOut | None = Field(description="Set when there are too many to do at once")


class UndoIn(In):
    """What to take back."""

    since: datetime = Field(description="began_at of what somebody labeled together")


class Undone(Out):
    """What was taken back, now or by the job."""

    changed: int
    job: JobOut | None = Field(description="Set when there are too many to do at once")


async def _report(db: AsyncSession, grant: Grant[Project]) -> Latest:
    project = grant.row
    return await latest(
        db,
        "doubts",
        org_id=grant.org_id,
        project_id=project.id,
        at_once=await is_small(db, project),
    )


async def _cards(
    db: AsyncSession,
    grant: Grant[Project],
    tasks: Sequence[Task],
    map_of: Mapping[uuid.UUID, uuid.UUID],
) -> dict[uuid.UUID, MapItem]:
    """Return tasks as cards, with where each is on its map."""
    map_by_item = {t.item_id: map_of[t.id] for t in tasks if t.id in map_of}
    on_map = select(MapPoint.item_id, MapPoint.map_id, MapPoint.n).where(
        MapPoint.map_id.in_(set(map_by_item.values())), MapPoint.item_id.in_(map_by_item)
    )
    rows = await db.execute(on_map)
    points = {item_id: n for item_id, map_id, n in rows if map_by_item[item_id] == map_id}
    found = await map_items(db, grant.row, tasks, points, blind=grant.hides_names(grant.row))
    await doubts.mark_open(db, grant.row, found.values())
    return found


@router.get("/projects/{project_id}/doubts")
async def list_doubts(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> Doubts:
    """Find the tasks whose labels need somebody to decide, in groups of the same question.

    People who gave different answers, labels that similar items do not have, answers a model is
    sure are wrong, and, once tasks are finished, items unlike all others that nobody has labeled.
    """
    report = await _report(db, grant)
    found = await doubts.groups_in(db, grant.row, report.result)
    limit = work.dispute_limit(work.workflow_of(grant.row))
    states = await doubts.state_of(db, found, limit, _EXAMPLES)
    kept = select(DatasetMap.id).where(DatasetMap.id.in_({d["map_id"] for d in found} - {None}))
    maps = set(await db.scalars(kept))
    wanted = select(Task).where(Task.id.in_([i for s in states for i in s.some]))
    map_of = {
        task_id: uuid.UUID(d["map_id"])
        for d, state in zip(found, states, strict=True)
        for task_id in (state.some if d["map_id"] else ())
    }
    cards = await _cards(db, grant, (await db.scalars(wanted)).all(), map_of)
    listed = []
    for d, state in zip(found, states, strict=True):
        has_map = d["map_id"] is not None and uuid.UUID(d["map_id"]) in maps
        place = {k: d[k] if has_map else None for k in ("map_id", "x", "y")}
        listed.append(
            Doubt(
                **{k: d[k] for k in ("id", "kind", "question_id", "title", "sides")},
                **place,
                tasks=d["count"],
                times=d.get("times"),
                open=state.open,
                examples=[cards[i] for i in state.some if i in cards],
            )
        )
    return Doubts(
        computed_at=report.computed_at,
        refreshing=report.refreshing,
        refresh_error=report.error,
        limit=limit,
        open=sum(s.open for s in states),
        settled=await doubts.count_settled(db, grant.row.id, limit),
        doubts=listed,
    )


@router.get("/projects/{project_id}/doubts/tasks")
async def list_doubt_tasks(
    doubt: uuid.UUID,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)],
    page: Paging,
    db: Db,
    open_only: Annotated[
        bool, Query(alias="open", description="Only those that still need a decision")
    ] = True,
) -> Page[DoubtTask]:
    """List the tasks of a group, the clearest examples first."""
    project = grant.row
    report = await _report(db, grant)
    found = next(
        (d for d in (report.result or {}).get("doubts", []) if d["id"] == str(doubt)), None
    )
    if found is None:
        raise Problem(
            404, "not_found", "This group is gone, as the labels have changed. Load the list again"
        )
    about = doubts.about(found)
    ids = list(about)
    limit = work.dispute_limit(work.workflow_of(project))
    chosen, more = await doubts.page_in(
        db, ids, found["kind"], limit, after=page.after, size=page.limit, open_only=open_only
    )
    map_of = {t.id: uuid.UUID(found["map_id"]) for t in chosen} if found["map_id"] else {}
    cards = await _cards(db, grant, chosen, map_of)
    items = await db.execute(
        select(Item, StorageConnection)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
        .where(Item.id.in_([t.item_id for t in chosen]))
    )
    places = {item.id: (item, connection) for item, connection in items}
    people = await _count_people(db, chosen)
    whole = [t for t in chosen if about[t.id][0] is None and found["kind"] != "unusual"]
    kept = await _kept(db, project, whole, cards)
    listed = []
    for task in chosen:
        item, connection = places[task.item_id]
        try:
            url = await view_url(item, connection)
        except LookupError:  # the bucket of this item is not connected any more
            url = None
        card = cards[task.id]
        said = card.task.said if card.task else []
        question_id, suggested = about[task.id]
        target, silent, proposed = _asked(said, question_id, people.get(task.id, 0))
        listed.append(
            DoubtTask(
                task_id=task.id,
                state=TaskState(task.state),
                item=card,
                url=url,
                content=hide_models(await with_links(item, connection)),
                said=said,
                question_id=question_id,
                target=target,
                silent=silent,
                proposed=proposed,
                suggested=suggested,
                kept=kept.get(task.id),
            )
        )
    return Page(items=listed, next=chosen[-1].id if more else None)


async def _count_people(db: AsyncSession, tasks: Sequence[Task]) -> dict[uuid.UUID, int]:
    counted = select(Assignment.task_id, func.count()).where(
        Assignment.task_id.in_([t.id for t in tasks]), was_submitted()
    )
    return dict((await db.execute(counted.group_by(Assignment.task_id))).all())


async def _kept(
    db: AsyncSession, project: Project, tasks: Sequence[Task], cards: dict[uuid.UUID, MapItem]
) -> dict[uuid.UUID, Kept]:
    """Return what stays of each task when nobody changes it."""
    sources = await work.kept_when_settled(db, project, tasks)
    query = select(Annotation).where(Annotation.assignment_id.in_(sources.values()))
    labels: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for label in await db.scalars(query.order_by(Annotation.created_at, Annotation.id)):
        labels[label.task_id].append(label)
    schema = (await work.checker_for(db, project)).schema
    found = {}
    for task in tasks:
        mine, card = labels[task.id], cards[task.id]
        stays = {(s.question_id, s.target, s.text) for _, s in statements(mine, schema)}
        found[task.id] = Kept(
            said=[
                s
                for s in (card.task.said if card.task else [])
                if (s.question_id, s.target, s.text) in stays
            ],
            labels=[AnnotationOut.model_validate(a) for a in mine]
            if card.modality in (Modality.IMAGE, Modality.TEXT)
            else [],
        )
    return found


def _asked(
    said: Sequence[Said], question_id: str | None, people: int
) -> tuple[str | None, int, Any]:
    """Return what people differ about, and what more of them say than all else.

    That is the part of the item, and how many gave no answer about it, which counts as one.
    """
    if question_id is None:
        return None, 0, None
    by_target: dict[str | None, list[Said]] = defaultdict(list)
    for s in said:
        if s.question_id == question_id and s.count:
            by_target[s.target].append(s)
    if not by_target:
        return None, people, None
    target = max(by_target, key=lambda t: len(by_target[t]))
    first, *others = by_target[target]
    silent = people - sum(s.count for s in by_target[target])
    is_clear = first.count > max([silent, *(s.count for s in others)])
    return target, silent, first.value if is_clear else None


@router.post("/projects/{project_id}/settle")
async def settle(
    body: SettleIn, grant: Annotated[Grant[Project], allow(Project, P.TASK_REVIEW)], db: Db
) -> list[AnswerResult]:
    """Decide what is right for many tasks. One that fails does not stop the others.

    The answers take the place of the ones that are final or that most people gave; all other
    labels stay. It counts as a review, also when nothing changes.
    """
    if not grant.can(P.PROJECT_READ):
        raise Problem(404, "not_found", "Project not found")
    await may_take(db, grant, Stage.REVIEW)
    results = []
    for wanted in body.tasks:
        result = AnswerResult(task_id=wanted.task_id)
        results.append(result)
        try:
            async with db.begin_nested() as attempt:
                missing = await work.settle(
                    db,
                    grant.row,
                    wanted.task_id,
                    grant.user.id,
                    wanted.answers,
                    active_ms=body.active_ms // len(body.tasks),
                )
                if missing:
                    result.problems = [LabelProblem.model_validate(m) for m in missing]
                    await attempt.rollback()
                else:
                    result.state = TaskState.DONE
        except Problem as problem:
            result.error = str(problem.detail)
        await db.commit()  # frees the locks on this task before the next one
    return results


@router.post("/projects/{project_id}/settle/undo")
async def undo_settling(
    body: UnsettleIn, grant: Annotated[Grant[Project], allow(Project, P.TASK_REVIEW)], db: Db
) -> list[AnswerResult]:
    """Take back what you settled. The tasks are as before: waiting for a review, or finished.

    One that was finished has the labels again that were final. One that somebody went on with
    stays as it is, and does not stop the others.
    """
    results = []
    for task_id in body.task_ids:
        result = AnswerResult(task_id=task_id)
        results.append(result)
        try:
            async with db.begin_nested():
                state = await work.unsettle(db, grant.row, task_id, grant.user.id)
            result.state = state
        except Problem as problem:
            result.error = str(problem.detail)
        await db.commit()  # as in settle
    return results


@router.post("/projects/{project_id}/areas/refine")
async def refine_area(
    body: RefineIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> Refined:
    """Move the border of an area to where the answers say it is, and choose what to ask next.

    Send back the area of the last time, and every answer so far. An answer is never contradicted.
    """
    found = await areas.refine(
        db,
        grant.row,
        body.points,
        fits=body.fits,
        misses=body.misses,
        at_random=body.at_random,
    )
    return Refined.model_validate(found)


@router.post("/projects/{project_id}/areas/count")
async def count_effect(
    body: AnswerAll, grant: Annotated[Grant[Project], allow(Project, P.TASK_REVIEW)], db: Db
) -> Effect:
    """Say what giving many tasks the same answers would do, before anybody does it."""
    await _may_answer_all(grant, db)
    effect = await areas.effect_of(db, grant.row, body, body.answers, finish=body.finish)
    return Effect(**_counts(effect))


async def _may_answer_all(grant: Grant[Project], db: AsyncSession) -> None:
    if not grant.can(P.PROJECT_READ):
        raise Problem(404, "not_found", "Project not found")
    refuse_in_talk(grant.row)
    await may_take(db, grant, Stage.REVIEW)


def _counts(effect: areas.Effect) -> dict[str, Any]:
    return asdict(effect) | {"left": effect.matched - effect.same - effect.changed}


@router.post("/projects/{project_id}/areas/label")
async def label_area(
    body: LabelIn, grant: Annotated[Grant[Project], allow(Project, P.TASK_REVIEW)], db: Db
) -> AreaLabeled:
    """Give many tasks the same answers, such as those in an area of a map.

    Those that nobody has labeled get their first answer. Where people or a model have labeled,
    these answers take the place of the final ones, or of those that most people gave: that is a
    review, and finished tasks stay finished. Tasks that somebody works on are left as they are.
    With finish = false no task is finished, and doing it again replaces the answers.
    """
    await _may_answer_all(grant, db)
    project = grant.row
    began_at = await db.scalar(select(func.now()))
    assert began_at is not None
    effect, job = await areas.label(
        db, project, body, body.answers, grant.user.id, finish=body.finish
    )
    record(
        db,
        grant.org_id,
        grant.caller,
        "area.labeled",
        project,
        n=effect.first,
        corrected=effect.corrected,
        answers={a.question_id: a.value for a in body.answers},
        checked=body.checked,
        right=body.right,
        finish=body.finish,
    )
    await db.commit()
    await outdate(project.id, "first_pass")
    made = JobOut.model_validate(job) if job else None
    return AreaLabeled(**_counts(effect), began_at=began_at, job=made)


@router.post("/projects/{project_id}/areas/undo")
async def undo_label_area(
    body: UndoIn, grant: Annotated[Grant[Project], allow(Project, P.TASK_REVIEW)], db: Db
) -> Undone:
    """Take back what you gave many tasks since a moment. Cancel its job first, if there is one.

    Tasks that had labels have the ones again that were final. One that somebody went on with
    stays as it is.
    """
    await _may_answer_all(grant, db)
    changed, job = await areas.undo(db, grant.row, grant.user.id, body.since)
    record(db, grant.org_id, grant.caller, "area.undone", grant.row, n=changed)
    await db.commit()
    await outdate(grant.row.id, "first_pass")
    return Undone(changed=changed, job=JobOut.model_validate(job) if job else None)
