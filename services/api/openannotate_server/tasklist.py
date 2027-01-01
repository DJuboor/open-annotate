"""Finding tasks and showing them in lists."""

import json
import uuid
from collections import defaultdict
from collections.abc import Collection, Iterator, Sequence
from contextlib import suppress
from datetime import datetime
from typing import Annotated, Any

from pydantic import Field, StringConstraints
from sqlalchemy import (
    ARRAY,
    CTE,
    BigInteger,
    ColumnElement,
    Select,
    String,
    Uuid,
    and_,
    any_,
    bindparam,
    case,
    cast,
    exists,
    false,
    func,
    or_,
    select,
    text,
    tuple_,
)
from sqlalchemy.dialects.postgresql import (
    JSONB,
    JSONPATH,
    aggregate_order_by,
    array_agg,
    distinct_on,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import InstrumentedAttribute, aliased

from openannotate_server.items import (
    Points,
    Ranges,
    Values,
    described_as,
    is_at,
    part_of,
    preview_of,
    says,
    sounds_of,
    tagged,
    thumb_url,
    view_url,
)
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    AuditEvent,
    Comment,
    Dataset,
    Item,
    OntologyVersion,
    Project,
    Stage,
    StorageConnection,
    Submission,
    Task,
    TaskState,
    User,
)
from openannotate_server.schemas import AnnotationOut, In, Moment, Out, UserRef
from openannotate_server.work import BY_AREA, CHECKED, OPEN, times_returned, was_accepted

# How a task gets skipped: by those who label it, or by somebody who manages the project.
SKIPS = ("skip", "set_aside")


class TaskPerson(Out):
    """Somebody who worked on a task."""

    user: UserRef
    stage: Stage
    state: AssignmentState


class TaskRow(Out):
    """A task, as lists show it."""

    id: uuid.UUID
    item_id: uuid.UUID
    dataset_id: uuid.UUID
    item_key: str
    thumb_url: str | None
    preview: str | None
    sound_url: str | None = Field(None, description="Link to a recording, to play it in a list")
    duration_ms: int | None = None
    state: TaskState
    round: int = Field(description="Grows when it is sent back, and when it is opened again")
    returns: int = Field(description="How often a reviewer sent it back")
    priority: float
    batch_id: uuid.UUID | None
    is_gold: bool
    annotation_count: int
    agreement: float | None
    people: list[TaskPerson]
    comment_count: int
    skip_reason: str | None = Field(None, description="Why it was skipped, while it is")
    finished_by: str | None = Field(
        description="The model that finished it, when it was sure enough and nobody looked at it. "
        f"“{BY_AREA}” when a person labeled it together with others on a map, "
        f"“{CHECKED}” when it was finished on the page that checks objects, without opening it"
    )
    updated_at: datetime
    completed_at: datetime | None


class FullTask(TaskRow):
    """A task with what its item holds and its final labels."""

    media_type: str
    url: str | None = Field(description="Link to the file, which works for a limited time")
    content: dict[str, Any] | None = Field(description="Text and chats")
    metadata: dict[str, Any]
    tags: list[str]
    labels: list[AnnotationOut] = Field(description="Final labels; empty until the task is done")


class TaskFilter(In):
    """Which tasks of a project. Every condition must hold."""

    task_id: uuid.UUID | None = Field(None, description="This one task")
    q: str | None = Field(
        None,
        description="Part of the key of the item, or of what a text, a chat or a PDF says, or of "
        "what people wrote in their labels, answers and transcripts",
    )
    tags: list[str] = Field([], description="Tasks whose items have all of these tags")
    without_tags: list[str] = []
    metadata: Values = {}
    numbers: Ranges = {}
    states: list[TaskState] = []
    batch_id: uuid.UUID | None = None
    user_id: uuid.UUID | None = Field(None, description="Tasks this person worked on")
    unassigned: bool = False
    class_id: str | None = Field(
        None,
        description="Tasks with a label of this class, or an answer to this question. Of finished "
        "tasks the final labels count, of others what people submitted",
    )
    suggested_class_id: str | None = Field(
        None,
        description="Tasks that nobody has labeled yet, with a suggestion of this class, or of an "
        "answer to this question",
    )
    answers: list[Annotated[str, StringConstraints(pattern="^[^:]+:.")]] = Field(
        [],
        max_length=20,
        description="Tasks with all of these answers. Of finished tasks the final ones count, of "
        "others what people submitted. Each is the id of the question, a colon, and the id of an "
        "option, true, or 4, as in topic:billing",
    )
    misfits: bool = Field(
        False,
        description="Tasks with a label whose class, question or option is not in the label schema "
        "any more. Of finished tasks only the final labels count",
    )
    is_gold: bool | None = None
    returned: bool = Field(False, description="Tasks a reviewer sent back at least once")
    min_returns: int | None = Field(None, ge=1, description="Sent back at least this many times")
    in_hands: bool = Field(
        False, description="Tasks somebody has open or was given; with user_id, that person"
    )
    max_agreement: float | None = Field(None, ge=0, le=1)
    disputed_below: float | None = Field(
        None,
        ge=0,
        le=1,
        description="Tasks whose people agree less than this, on the whole, about one question, or "
        "about everything they marked, and that no reviewer has settled",
    )
    or_settled: bool = Field(False, description="With disputed_below, settled ones as well")
    fewer_people_than: int | None = Field(
        None, ge=1, description="Tasks that fewer people than this have labeled"
    )
    min_people: int | None = Field(
        None, ge=1, description="Tasks that at least this many people have labeled"
    )
    has_open_comments: bool = False
    has_unanswered_comments: bool = Field(
        False, description="Tasks with open comments that nobody has answered yet"
    )
    finished_by_model: bool | None = Field(
        None,
        description="Whether a model finished it, without a person looking at it. Tasks labeled by "
        f"area count as finished by people, unless origin is “{BY_AREA}”",
    )
    origin: str | None = Field(
        None,
        description="Tasks with suggestions of this model or import; with finished_by_model, "
        "those that it finished",
    )
    without_origin: str | None = Field(
        None, description="Tasks without suggestions of this model or import"
    )
    finished_since: Moment | None = Field(
        None, description="Tasks that were finished at this time or later"
    )
    finished_until: Moment | None = Field(
        None, description="Tasks that were finished before this time"
    )
    before_schema_change: bool = Field(
        False,
        description="Tasks that were finished before the project got the version of its label "
        "schema that it has now",
    )
    points: Points | None = Field(None, description="Tasks whose items are at these map points")


class Labeler(Out):
    """Somebody whose labels are in tasks that wait for a review."""

    user: UserRef
    tasks: int


class TaskCounts(Out):
    """How many tasks were chosen, so people know what a change will do before they make it."""

    total: int
    todo: int
    review: int
    done: int
    skipped: int
    gold: int = Field(description="Tasks with a known answer. They are in no other number")
    to_annotate: int = Field(description="Tasks with a free place for somebody who labels")
    annotate_places: int = Field(description="The free places on those, as a task may have several")
    to_review: int = Field(description="Tasks with a free place for a reviewer")
    in_hands: int = Field(description="Tasks somebody has open or was given")
    reviews_in_hands: int = Field(description="Those among them that somebody reviews")
    labelers: list[Labeler] = Field(
        [], description="Who labeled those in review. Only for those who manage the project"
    )


async def count_tasks(db: AsyncSession, where: Sequence[ColumnElement[bool]]) -> TaskCounts:
    """Count the tasks that meet these conditions."""
    work = Task.gold.is_(None)

    places = func.sum(Task.open_slots).filter(work, Task.state == TaskState.TODO)

    def free(state: TaskState) -> ColumnElement[int]:
        return func.count().filter(work, Task.state == state, Task.open_slots > 0)

    held = Task.id.in_(select(Assignment.task_id).where(Assignment.state.in_(OPEN)))
    row = await db.execute(
        select(
            func.count().label("total"),
            *(func.count().filter(work, Task.state == s).label(s.value) for s in TaskState),
            func.count().filter(~work).label("gold"),
            free(TaskState.TODO).label("to_annotate"),
            func.coalesce(places, 0).label("annotate_places"),
            free(TaskState.REVIEW).label("to_review"),
            func.count().filter(held).label("in_hands"),
            func.count().filter(held, Task.state == TaskState.REVIEW).label("reviews_in_hands"),
        ).where(*where)
    )
    return TaskCounts(**row.one()._mapping)


async def labelers_of(db: AsyncSession, where: Sequence[ColumnElement[bool]]) -> list[Labeler]:
    """Return whose labels the tasks have that meet these conditions and wait for a review."""
    waiting = (Task.gold.is_(None), Task.state == TaskState.REVIEW)
    chosen = select(Task.id).where(*where, *waiting).subquery()
    query = (
        select(User, func.count())
        .join(Assignment, Assignment.user_id == User.id)
        .join(chosen, chosen.c.id == Assignment.task_id)
        .where(Assignment.stage == Stage.ANNOTATE, Assignment.state == AssignmentState.SUBMITTED)
        .group_by(User.id)
        .order_by(func.count().desc(), User.name)
    )
    return [
        Labeler(user=UserRef.model_validate(user), tasks=n) for user, n in await db.execute(query)
    ]


def shuffled(task_id: ColumnElement[uuid.UUID] | None = None) -> ColumnElement[int]:
    """Return an order of tasks that is random but always the same."""
    column = Task.id if task_id is None else task_id
    return func.uuid_hash_extended(column, cast(0, BigInteger))


def _path(path: str) -> ColumnElement[Any]:
    return cast(path, JSONPATH)


def is_of_class(
    project_id: uuid.UUID, class_id: str, label: Any = Annotation
) -> ColumnElement[bool]:
    """Match labels of a class, and for a heading those of the classes below it.

    They are looked up once, as an array. With OR, Postgres may look them up for every label.
    """
    either = select(cast(class_id, String)).union_all(_below(project_id, class_id))
    return label.class_id == any_(func.array(either.scalar_subquery()))


def _below(project_id: uuid.UUID, class_id: str) -> Select[tuple[str]]:
    """Read the classes below a heading. Other classes have none."""
    schema, name = OntologyVersion.label_schema, cast({"id": class_id}, JSONB)
    of_schema = "$.classes[*] ? "
    children = func.jsonb_path_query(schema, _path(of_schema + "(@.parent == $id).id"), name)
    is_heading = _path(of_schema + "(@.id == $id && @.kinds.size() == 0)")
    return (
        select(children.op("#>>")(text("'{}'")))
        .join(Project, Project.ontology_version_id == OntologyVersion.id)
        .where(Project.id == project_id, func.jsonb_path_exists(schema, is_heading, name))
    )


# known holds everything the label schema has, as "bbox car", with the options of its fields.
# As one object it is read once, and found in quickly among a thousand classes.
_MISFITS = """
    WITH used AS MATERIALIZED (
        SELECT v.label_schema AS s FROM ontology_versions v
        JOIN projects p ON p.ontology_version_id = v.id WHERE p.id = :project_id
    ), thing (kind, id, fields) AS (
        SELECT k#>>'{}', c->>'id', c->'attributes'
        FROM used, jsonb_path_query(s, '$.classes[*]') c, jsonb_path_query(c, '$.kinds[*]') k
        UNION ALL
        SELECT 'answer', q->>'id', jsonb_build_array(q || '{"id": "value"}')
        FROM used, jsonb_path_query(s, '$.questions[*]') q
        UNION ALL
        SELECT 'relation', r->>'id', '[]' FROM used, jsonb_path_query(s, '$.relations[*]') r
    ), schema (known) AS MATERIALIZED (
        SELECT coalesce(jsonb_object_agg(kind || ' ' || id, (
            SELECT coalesce(
                jsonb_object_agg(f->>'id', jsonb_path_query_array(f, '$.options[*].id')), '{}'
            ) FROM jsonb_array_elements(fields) f WHERE f->>'type' IN ('select', 'multiselect')
        )), '{}') FROM thing
    ), misfit AS MATERIALIZED (
        SELECT l.task_id, l.assignment_id FROM annotations l,
        LATERAL (SELECT (SELECT known FROM schema)->(l.kind || ' ' || l.class_id)) AS its (options)
        WHERE l.project_id = :project_id AND options IS DISTINCT FROM '{}' AND (
            options IS NULL OR EXISTS (
                SELECT FROM jsonb_each(options) AS field (name, ids),
                LATERAL (SELECT CASE l.kind WHEN 'answer' THEN l.data
                    ELSE l.attributes END -> name) AS chosen (value)
                WHERE value <> 'null' AND NOT ids @> value
            )
        )
    )
    SELECT misfit.task_id FROM misfit
    JOIN tasks t ON t.id = misfit.task_id
    LEFT JOIN assignments final ON final.id = t.final_assignment_id
    WHERE t.final_assignment_id IS NULL OR misfit.assignment_id = CASE final.version
        WHEN 0 THEN coalesce(final.based_on, final.id) ELSE final.id END
"""


# A place is where labels have text that somebody wrote: a class or question, and one of its fields.
# Most label schemas have none, and then no label is read. The limit is for the planner, which
# expects a million of them.
_WRITTEN = """
    WITH used AS MATERIALIZED (
        SELECT v.label_schema AS s, p.modality FROM ontology_versions v
        JOIN projects p ON p.ontology_version_id = v.id WHERE p.id = :project_id
    ), place (class_id, part, field) AS MATERIALIZED (
        SELECT c->>'id', 'attributes', f->>'id'
        FROM used, jsonb_path_query(s, '$.classes[*]') c,
            jsonb_path_query(c, '$.attributes[*] ? (@.type == "text")') f
        UNION ALL
        SELECT c->>'id', 'data', 'text'
        FROM used, jsonb_path_query(s, '$.classes[*] ? (@.kinds[*] == "segment")') c
        WHERE modality <> 'series'
        UNION ALL
        SELECT q->>'id', 'data', 'value'
        FROM used, jsonb_path_query(s, '$.questions[*] ? (@.type == "text")') q
        UNION ALL
        SELECT q->>'id', 'data', 'note'
        FROM used, jsonb_path_query(s, '$.questions[*] ? (@.explain == true)') q
        LIMIT 1000
    )
    SELECT l.task_id, l.assignment_id FROM annotations l JOIN place ON place.class_id = l.class_id
    WHERE EXISTS (SELECT FROM place) AND l.class_id = ANY(ARRAY(SELECT class_id FROM place))
        AND l.project_id = :project_id AND (:among IS NULL OR l.task_id = ANY(:among))
        AND (CASE part WHEN 'data' THEN l.data ELSE l.attributes END ->> field) ILIKE :words
"""


def mentions(
    project_id: uuid.UUID, words: str, among: Sequence[uuid.UUID] | None = None
) -> ColumnElement[bool]:
    """Match tasks with these words in the item, or in what people wrote in their labels.

    Among some tasks it looks at one after the other, and else at all items with the words.
    """
    found = text(_WRITTEN).bindparams(
        bindparam("among", among, type_=ARRAY(Uuid)), project_id=project_id, words=part_of(words)
    )
    label = found.columns(task_id=Task.id.type, assignment_id=Task.id.type).cte().c
    written = select(Task.id).where(Task.id == label.task_id, _counts(label))
    of_items = select(Task.id).join(Item, Item.id == Task.item_id)
    of_items = of_items.where(Task.project_id == project_id, says(words))
    if among is not None:
        has_words = select(says(words)).where(Item.id == Task.item_id).scalar_subquery()
        of_items = select(Task.id).where(Task.id.in_(among), has_words)
    return Task.id.in_(of_items.correlate(None).union_all(written.correlate(None)))


def _has_misfits(project_id: uuid.UUID) -> ColumnElement[bool]:
    """Match tasks with labels that the label schema, which changed since, has no place for."""
    found = text(_MISFITS).bindparams(project_id=project_id).columns(task_id=Task.id.type)
    return Task.id.in_(found)


async def newest(
    db: AsyncSession, project_id: uuid.UUID, f: TaskFilter, after: uuid.UUID | None = None
) -> Select[tuple[Task]]:
    """Select the tasks that match a filter, for a page with the newest of them, or those after one.

    The labels and assignments they need are joined, so that Postgres can read those of a common
    class newest first and stop when the page is full. It has to know which classes these are, to
    see how common they are, so the classes below a heading are looked up before.
    """
    classes = None
    if f.class_id:
        classes = (await db.scalars(_below(project_id, f.class_id))).all() or [f.class_id]
    query = select(Task).ext(distinct_on(Task.id)).where(*_of_task(project_id, f))
    for row, is_wanted in _beside(project_id, f, classes):
        query = query.join(row, row.task_id == Task.id).where(*is_wanted)
        if after:  # Postgres would read all labels before this task to find those after it
            query = query.where(row.task_id < after)
    return query


def by_labels(
    project_id: uuid.UUID, f: TaskFilter, after: uuid.UUID | None, *, most_first: bool
) -> Select[tuple[Task]]:
    """Select the tasks that match a filter by how many labels they have, or those after one."""
    place = (Task.annotation_count, Task.id)
    query = select(Task).where(*conditions(project_id, f))
    if after:
        last = aliased(Task)
        count = select(last.annotation_count).where(last.id == after).scalar_subquery()
        end = tuple_(count, cast(after, Uuid))
        query = query.where(tuple_(*place) < end if most_first else tuple_(*place) > end)
    return query.order_by(*(c.desc() if most_first else c for c in place))


def as_queued(project_id: uuid.UUID, f: TaskFilter, after: uuid.UUID | None) -> Select[tuple[Task]]:
    """Select the tasks that match a filter as people get them, or those after one."""
    place = (-Task.priority, Task.id)
    query = select(Task).where(*conditions(project_id, f))
    if after:
        last = aliased(Task)
        front = select(-last.priority).where(last.id == after).scalar_subquery()
        query = query.where(tuple_(*place) > tuple_(front, cast(after, Uuid)))
    return query.order_by(*place)


def conditions(project_id: uuid.UUID, f: TaskFilter) -> list[ColumnElement[bool]]:
    """Return a filter as SQL conditions on Task, for reading all that match."""
    beside = [
        exists().where(row.task_id == Task.id, *is_wanted)
        for row, is_wanted in _beside(project_id, f)
    ]
    return [*_of_task(project_id, f), *beside]


def _beside(
    project_id: uuid.UUID, f: TaskFilter, classes: Sequence[str] | None = None
) -> Iterator[tuple[Any, list[ColumnElement[bool]]]]:
    """Yield the tables in which a task needs a row, and what has to be true of that row.

    Args:
        project_id: The project of the tasks.
        f: What the tasks have in common.
        classes: The class of the filter, or those below it if it is a heading, when known.
    """
    if f.user_id or f.in_hands:
        work = aliased(Assignment)
        is_theirs = work.user_id == f.user_id if f.user_id else work.user_id.is_not(None)
        is_open = [work.state.in_(OPEN)] if f.in_hands else []
        yield work, [work.project_id == project_id, is_theirs, *is_open]
    if f.class_id:
        label = aliased(Annotation)
        is_class = is_of_class(project_id, f.class_id, label)
        if classes:
            is_class = label.class_id.in_(classes)
        yield label, [label.project_id == project_id, is_class, _likely(_counts(label))]
    if f.suggested_class_id:
        label, suggested = aliased(Annotation), aliased(Assignment)
        is_class = is_of_class(project_id, f.suggested_class_id, label)
        is_suggested = exists().where(
            suggested.id == label.assignment_id, suggested.stage == Stage.SUGGEST
        )
        is_open = [Task.final_assignment_id.is_(None), ~exists().where(*_submitted(label.task_id))]
        yield label, [label.project_id == project_id, is_class, is_suggested, *is_open]
    for said in f.answers:
        question, _, value = said.partition(":")
        answer = aliased(Annotation)
        is_wanted = [_likely(_is_answer(answer, value)), _likely(_counts(answer))]
        yield answer, [answer.project_id == project_id, answer.class_id == question, *is_wanted]
    if f.origin:
        suggested = aliased(Assignment)
        is_suggested = [suggested.stage == Stage.SUGGEST, suggested.origin == f.origin]
        yield suggested, [suggested.project_id == project_id, *is_suggested]


def _submitted(task_id: Any, attempt: Any = Assignment) -> list[ColumnElement[bool]]:
    """Match what people submitted for a task."""
    is_submitted = attempt.state == AssignmentState.SUBMITTED
    return [attempt.task_id == task_id, attempt.stage == Stage.ANNOTATE, is_submitted]


def _counts(label: Any) -> ColumnElement[bool]:
    """Match the final labels of a task, or while it has none, those that people submitted.

    The groups and colors of the map go by the same, so that a filter finds what they show.
    """
    attempt = aliased(Assignment)
    unchanged = and_(attempt.version == 0, attempt.based_on == label.assignment_id)
    is_theirs = or_(attempt.id == label.assignment_id, unchanged)
    by_people = exists().where(*_submitted(label.task_id, attempt), is_theirs)
    is_final = Task.final_assignment_id == label.assignment_id
    return case((Task.final_assignment_id.is_not(None), is_final), else_=by_people)


def _of_task(project_id: uuid.UUID, f: TaskFilter) -> list[ColumnElement[bool]]:
    """Return what a filter says about tasks themselves, and about what they must not have."""
    found: list[ColumnElement[bool]] = [Task.project_id == project_id]
    if f.task_id:
        found.append(Task.id == f.task_id)
    if f.q:
        found.append(mentions(project_id, f.q))
    of_item = [*tagged(f.tags, f.without_tags), *described_as(f.metadata, f.numbers)]
    if of_item:
        found.append(exists().where(Item.id == Task.item_id, *of_item))
    if f.states:
        found.append(Task.state.in_(f.states))
    if f.batch_id:
        found.append(Task.batch_id == f.batch_id)
    if f.unassigned:
        busy = exists().where(
            Assignment.task_id == Task.id,
            Assignment.user_id.is_not(None),
            Assignment.state != AssignmentState.RELEASED,
        )
        found.append(~busy)
    if f.misfits:
        found.append(_has_misfits(project_id))
    if f.is_gold is not None:
        found.append(Task.gold.is_not(None) if f.is_gold else Task.gold.is_(None))
    if least := max(f.min_returns or 0, int(f.returned)):
        found += [Task.round > least, times_returned() >= least]
    if f.max_agreement is not None:
        found.append(Task.agreement <= f.max_agreement)
    if f.disputed_below is not None:
        found.append(is_disputed(f.disputed_below, or_settled=f.or_settled))
    people = select(func.count()).where(
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
    )
    if f.fewer_people_than is not None:
        found.append(people.scalar_subquery() < f.fewer_people_than)
    if f.min_people is not None:
        found.append(people.scalar_subquery() >= f.min_people)
    if f.finished_by_model is not None:
        is_model = Assignment.origin.is_distinct_from(BY_AREA)
        by_model = ~is_settled() & exists().where(
            Assignment.id == Task.final_assignment_id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == f.origin if f.origin else is_model,
        )
        found.append(by_model if f.finished_by_model else ~by_model)
    if f.without_origin:
        is_there = exists().where(
            Assignment.task_id == Task.id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == f.without_origin,
        )
        found.append(~is_there)
    if f.finished_since:
        found.append(Task.completed_at >= f.finished_since)
    if f.finished_until:
        found.append(Task.completed_at < f.finished_until)
    if f.before_schema_change:
        changed_at = last_schema_change(project_id, AuditEvent.created_at).scalar_subquery()
        found += [Task.state == TaskState.DONE, Task.completed_at < changed_at]
    if f.has_open_comments:
        found.append(
            exists().where(
                Comment.project_id == project_id,
                Comment.task_id == Task.id,
                Comment.resolved_at.is_(None),
            )
        )
    if f.has_unanswered_comments:
        threads = threads_in([project_id])
        found.append(Task.id.in_(select(threads.c.task_id).where(~threads.c.answered)))
    if f.points:
        found.append(is_at(Task.item_id, f.points))
    return found


def threads_in(project_ids: Collection[uuid.UUID]) -> CTE:
    """Select the tasks with comments that are not resolved, and whether somebody answered.

    People who label a task ask, so a thread waits for an answer again when they wrote last. Two
    of them do not see each other's comments, and answer nobody.
    """
    first = array_agg(aggregate_order_by(Comment.id, Comment.id))
    last = array_agg(aggregate_order_by(Comment.id, Comment.id.desc()))
    asks = array_agg(aggregate_order_by(Comment.from_labeler, Comment.id.desc()))
    threads = (
        select(
            Comment.project_id,
            Comment.task_id,
            first[1].label("first_id"),
            last[1].label("last_id"),
            func.count().label("size"),
            and_(func.count(Comment.author_id.distinct()) > 1, ~asks[1]).label("answered"),
        )
        .where(Comment.project_id.in_(project_ids), Comment.resolved_at.is_(None))
        .group_by(Comment.project_id, Comment.task_id)
    )
    return threads.cte("threads")


def wrote_and_worked() -> ColumnElement[bool]:
    """Match comments of people who worked on the task, which is not told where names are hidden."""
    theirs = (Assignment.task_id == Comment.task_id, Assignment.user_id == Comment.author_id)
    return or_(Comment.from_labeler, exists().where(*theirs))


def last_schema_change[T](project_id: uuid.UUID, column: InstrumentedAttribute[T]) -> Select[T]:
    """Read something of when a project last moved to another version of its label schema."""
    org_id = select(Project.org_id).where(Project.id == project_id).scalar_subquery()
    return (
        select(column)
        .where(
            AuditEvent.org_id == org_id,
            AuditEvent.action == "project.schema_changed",
            AuditEvent.target_id == project_id,
        )
        .order_by(AuditEvent.id.desc())
        .limit(1)
    )


def _is_answer(label: Any, answer: str) -> ColumnElement[bool]:
    """Match labels with this answer, also as one of several. Reports write 4 and true as text."""
    values: list[Any] = [answer]
    with suppress(ValueError):  # the id of an option
        values.append(json.loads(answer))
    return or_(*(label.data["value"].contains(cast(v, JSONB)) for v in values))


def _likely(condition: ColumnElement[bool]) -> ColumnElement[bool]:
    """Let Postgres expect that a condition is true for half of the rows.

    It expects one row in a thousand to contain a value, and next to none to belong to a task in two
    ways. Then it reads everything, where it would stop as soon as a page is full.
    """
    return func.coalesce(condition, false())


def is_settled() -> ColumnElement[bool]:
    """Match finished tasks that a reviewer accepted since work was last sent back."""
    return and_(Task.state == TaskState.DONE, was_accepted())


def is_disputed(limit: float, *, or_settled: bool = False) -> ColumnElement[bool]:
    """Match tasks that people labeled differently, unless a reviewer settled it.

    The limit is dispute_limit of the project.
    """
    counts = and_(Task.gold.is_(None), Task.state != TaskState.SKIPPED)
    differ = and_(counts, Task.least_agreement < limit)
    return differ if or_settled else and_(differ, ~is_settled())


async def task_rows(db: AsyncSession, tasks: Sequence[Task]) -> list[TaskRow]:
    """Return tasks as lists show them, in the same order."""
    ids = [t.id for t in tasks]
    items = {
        i.id: i
        for i in await db.scalars(select(Item).where(Item.id.in_([t.item_id for t in tasks])))
    }
    sounds = await sounds_of(db, items.values())
    people: dict[uuid.UUID, list[TaskPerson]] = defaultdict(list)
    workers = await db.execute(
        select(Assignment, User)
        .join(User, User.id == Assignment.user_id)
        .where(Assignment.task_id.in_(ids))
        .order_by(Assignment.id)
    )
    for a, user in workers:
        person = TaskPerson(
            user=UserRef.model_validate(user), stage=Stage(a.stage), state=AssignmentState(a.state)
        )
        people[a.task_id].append(person)
    counts = select(Comment.task_id, func.count()).where(Comment.task_id.in_(ids))
    comments = dict((await db.execute(counts.group_by(Comment.task_id))).all())
    finals = [t.final_assignment_id for t in tasks if t.final_assignment_id]
    by_model = (
        select(Assignment.task_id, Assignment.origin)
        .join(Task, Task.id == Assignment.task_id)
        .where(Assignment.id.in_(finals), Assignment.stage == Stage.SUGGEST, ~is_settled())
    )
    models = dict((await db.execute(by_model)).all())
    skipped = [t.id for t in tasks if t.state == TaskState.SKIPPED]
    why = (
        select(Submission.task_id, Submission.comment)
        .where(Submission.task_id.in_(skipped), Submission.action.in_(SKIPS))
        .order_by(Submission.id)
    )
    reasons = dict((await db.execute(why)).all()) if skipped else {}
    again = select(Task.id, times_returned()).where(Task.id.in_(ids), Task.round > 1)
    returns = dict((await db.execute(again)).all())
    return [
        TaskRow(
            id=t.id,
            item_id=t.item_id,
            dataset_id=items[t.item_id].dataset_id,
            item_key=items[t.item_id].key,
            thumb_url=await thumb_url(items[t.item_id]),
            preview=preview_of(items[t.item_id].content),
            sound_url=sound.url if (sound := sounds.get(t.item_id)) else None,
            duration_ms=items[t.item_id].duration_ms,
            state=TaskState(t.state),
            round=t.round,
            returns=returns.get(t.id, 0),
            priority=t.priority,
            batch_id=t.batch_id,
            is_gold=t.gold is not None,
            annotation_count=t.annotation_count,
            agreement=t.agreement,
            people=people[t.id],
            comment_count=comments.get(t.id, 0),
            skip_reason=reasons.get(t.id),
            finished_by=models.get(t.id),
            updated_at=t.updated_at,
            completed_at=t.completed_at,
        )
        for t in tasks
    ]


async def full_tasks(db: AsyncSession, tasks: Sequence[Task]) -> list[FullTask]:
    """Return tasks with the contents of their items and their final labels, in the same order."""
    places = {
        item.id: (item, connection)
        for item, connection in await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id.in_([t.item_id for t in tasks]))
        )
    }
    # Work that nobody changed still holds the labels it is based on, see work.labels_of.
    holder = case(
        (Assignment.version == 0, func.coalesce(Assignment.based_on, Assignment.id)),
        else_=Assignment.id,
    )
    query = (
        select(Assignment.task_id, Annotation)
        .join(Annotation, Annotation.assignment_id == holder)
        .where(Assignment.id.in_([t.final_assignment_id for t in tasks if t.final_assignment_id]))
        .order_by(Annotation.created_at, Annotation.id)
    )
    labels: dict[uuid.UUID, list[AnnotationOut]] = defaultdict(list)
    for task_id, label in await db.execute(query):
        labels[task_id].append(AnnotationOut.model_validate(label))
    found = []
    for row in await task_rows(db, tasks):
        item, connection = places[row.item_id]
        try:
            url = await view_url(item, connection)
        except LookupError:  # the bucket of this item is not connected any more
            url = None
        found.append(
            FullTask(
                **row.model_dump(),
                media_type=item.media_type,
                url=url,
                content=item.content,
                metadata=item.meta,
                tags=item.tags,
                labels=labels[row.id],
            )
        )
    return found
