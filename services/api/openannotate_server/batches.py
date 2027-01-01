"""Changes to many tasks of a project: filling batches, bulk edits, another number of labels.

Tasks change a few hundred at a time, each part in its own transaction, so people who label
meanwhile wait only a moment. Which tasks or items to change is decided once, at the start:
what stops matching a filter halfway was still asked for, and what starts matching was not.
"""

import contextlib
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from heapq import nsmallest
from typing import Any, Literal, Self

from pydantic import Field, ValidationError, model_validator
from sqlalchemy import (
    ColumnElement,
    Select,
    and_,
    case,
    exists,
    func,
    not_,
    or_,
    select,
    text,
    update,
)
from sqlalchemy.dialects.postgresql import array
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import lerobot, reports, tasklist, work
from openannotate_server.access import P, who_can
from openannotate_server.db import session
from openannotate_server.items import ToLabel, count_tasks_in, selected
from openannotate_server.labels import Kind, Modality, Segment
from openannotate_server.models import (
    Assignment,
    AssignmentState,
    Batch,
    Dataset,
    Item,
    ItemState,
    Job,
    JobState,
    Project,
    Source,
    Stage,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.progress import count_again
from openannotate_server.queue import Permanent, Running, enqueue, handler
from openannotate_server.schemas import In
from openannotate_server.tasklist import TaskFilter

# Edits of up to this many tasks happen in the request, larger ones in a job.
EDIT_NOW = 200
_FILL_TOGETHER = 5000
_WORKFLOW_TOGETHER = 1000

FILL = "batch.fill"
EDIT = "tasks.edit"
WORKFLOW = "project.workflow"

# Who suggested the answers that come from the tags of the items.
TAGS = "Tags"
# And who suggested what the files of the items say themselves.
FILES = "Dataset"

NEEDED_FOR = {Stage.ANNOTATE: P.TASK_ANNOTATE, Stage.REVIEW: P.TASK_REVIEW}


async def resolve(query: Select[tuple[uuid.UUID]]) -> bytes:
    """Return all ids a query finds, packed: a million take 16 MB, and no transaction stays open."""
    found = bytearray()
    async with session() as db:
        async for part in (await db.stream_scalars(query)).partitions(10_000):
            found += b"".join(i.bytes for i in part)
    return bytes(found)


def unpack(packed: bytes) -> list[uuid.UUID]:
    """Return the ids that resolve() packed, or some of them."""
    return [uuid.UUID(bytes=packed[i : i + 16]) for i in range(0, len(packed), 16)]


async def open_project(db: AsyncSession, project_id: uuid.UUID | None) -> Project:
    """Return the project of a job, unless it was deleted before the job got to run."""
    project = await db.get(Project, project_id)
    if project is None or project.deleted_at:
        raise Permanent("The project was deleted")
    return project


# --- Adding items ------------------------------------------------------------------------


def start_batch(
    db: AsyncSession, batch: Batch, project: Project, dataset: Dataset, selection: ToLabel
) -> Job:
    """Have the selected items of a dataset added to a new batch. The caller commits."""
    payload = {
        "batch_id": str(batch.id),
        "dataset_id": str(dataset.id),
        "items": selection.model_dump(mode="json"),
    }
    return enqueue(
        db,
        FILL,
        payload,
        org_id=project.org_id,
        project_id=project.id,
        created_by=batch.created_by,
        priority=5,
    )


async def is_filling(db: AsyncSession, project_id: uuid.UUID) -> bool:
    """Return whether tasks are being added to a project, or will be in a moment."""
    is_open = Job.state.in_([JobState.QUEUED, JobState.RUNNING])
    query = select(exists().where(Job.project_id == project_id, Job.kind == FILL, is_open))
    return bool(await db.scalar(query))


async def _add_tasks(
    batch_id: uuid.UUID, dataset_id: uuid.UUID, item_ids: Sequence[uuid.UUID]
) -> None:
    """Add a task for each item, unless the project has one already."""
    async with session() as db:
        # A new priority or workflow waits for this transaction and then changes its tasks too.
        # One that came first is what we read here.
        found = await db.execute(
            select(Batch, Project)
            .join(Project, Project.id == Batch.project_id)
            .where(Batch.id == batch_id, Project.deleted_at.is_(None))
            .with_for_update(read=True)
        )
        row = found.one_or_none()
        if row is None:
            raise Permanent("The project was deleted")
        added = await db.scalars(
            text("""
                INSERT INTO tasks (
                    id, project_id, item_id, batch_id, priority, labels_wanted, open_slots
                )
                SELECT new.id, :project_id, items.id, :batch_id, :priority, :wanted, :wanted
                FROM unnest(CAST(:ids AS uuid[]), CAST(:item_ids AS uuid[])) AS new (id, item_id)
                JOIN items ON items.id = new.item_id
                ORDER BY items.id
                ON CONFLICT (project_id, item_id) DO NOTHING
                RETURNING id
            """),
            {
                "project_id": row.Project.id,
                "batch_id": batch_id,
                "priority": float(row.Batch.priority),
                "wanted": work.workflow_of(row.Project).labels_per_item,
                "ids": [new_id() for _ in item_ids],
                "item_ids": list(item_ids),
            },
        )
        task_ids = added.all()
        await count_tasks_in(db, row.Project.id, dataset_id, len(task_ids))
        await _suggest_from_tags(db, row.Project, task_ids)
        if row.Project.modality == Modality.SERIES and task_ids:
            await _suggest_from_files(db, row.Project, task_ids)
        await db.commit()


async def _suggest_from_files(
    db: AsyncSession, project: Project, task_ids: Sequence[uuid.UUID]
) -> None:
    """Suggest the subtasks and the success that came with episodes of robots. See lerobot.py."""
    # It needs suggestions, which need this module.
    from openannotate_server.label_imports import Importer, NewLabel, Problems

    schema = (await work.checker_for(db, project)).schema
    subtasks = lerobot.subtask_classes(schema)
    class_id = next((c.id for c in schema.classes if c.id in subtasks), None)
    asks_success = any(q.id == "success" and q.type == "boolean" for q in schema.questions)
    rows = await db.execute(
        select(Task.id, Item.meta["subtasks"], Item.meta["success"])
        .join(Item)
        .where(Task.id.in_(task_ids), Item.meta.has_any(array(["subtasks", "success"])))
    )
    found: dict[uuid.UUID, list[NewLabel]] = {}
    for task_id, stretches, success in rows:
        said: list[tuple[str, Kind, dict[str, Any]]] = []
        if class_id and isinstance(stretches, list):
            for one in stretches:
                with contextlib.suppress(ValidationError, TypeError):  # it has another meaning
                    data = Segment.model_validate(one).model_dump(exclude_none=True)
                    said.append((class_id, Kind.SEGMENT, data))
        if asks_success and isinstance(success, bool):
            said.append(("success", Kind.ANSWER, {"value": success}))
        if said:
            found[task_id] = [
                NewLabel(new_id(), *one, {}, Source.MODEL, confidence=None, edited=False)
                for one in said
            ]
    if found:
        await Importer(project.id, FILES, None, Problems()).suggest(db, found, {})


async def _suggest_from_tags(
    db: AsyncSession, project: Project, task_ids: Sequence[uuid.UUID]
) -> None:
    """Suggest what the tags or folders of new items say. See answers_from_tags of Workflow.

    Where people choose one answer and an item has the tags of several, nothing is suggested.
    """
    schema = (await work.checker_for(db, project)).schema
    questions = {q.id: q for q in schema.questions if q.scope == "item"}
    known = []
    for tag, answer in work.workflow_of(project).answers_from_tags.items():
        question_id, _, option = answer.partition(":")
        question = questions.get(question_id)
        if question and any(o.id == option for o in question.options):
            known.append((tag, question_id, option, question.type == "multiselect"))
    if not known or not task_ids:
        return
    tags, about, options, several = zip(*known, strict=True)
    await db.execute(
        text("""
            WITH answer AS (
                SELECT new.id, new.task_id, question,
                    CASE WHEN takes_several THEN jsonb_agg(DISTINCT option)
                        ELSE to_jsonb(min(option)) END AS value
                FROM unnest(CAST(:ids AS uuid[]), CAST(:tasks AS uuid[])) AS new (id, task_id)
                JOIN tasks ON tasks.id = new.task_id
                JOIN items ON items.id = tasks.item_id
                JOIN unnest(CAST(:tags AS text[]), CAST(:questions AS text[]),
                    CAST(:options AS text[]), CAST(:several AS boolean[])
                ) AS said (tag, question, option, takes_several)
                    ON tag = ANY(array_append(items.tags, split_part(items.key, '/', -2) || '/'))
                GROUP BY new.id, new.task_id, question, takes_several
                HAVING takes_several OR count(DISTINCT option) = 1
            ), attempt AS (
                INSERT INTO assignments (
                    id, task_id, project_id, stage, state, origin, version, submitted_at
                )
                SELECT DISTINCT id, task_id, CAST(:project_id AS uuid), 'suggest', 'submitted',
                    :origin, 1, now()
                FROM answer
            )
            INSERT INTO annotations (
                assignment_id, id, project_id, task_id, class_id, kind, data, source
            )
            SELECT id, gen_random_uuid(), :project_id, task_id, question, 'answer',
                jsonb_build_object('value', value), 'model'
            FROM answer
        """),
        {
            "ids": [new_id() for _ in task_ids],
            "tasks": list(task_ids),
            "tags": list(tags),
            "questions": list(about),
            "options": list(options),
            "several": list(several),
            "project_id": project.id,
            "origin": TAGS,
        },
    )


@handler(FILL)
async def fill_batch(job: Running) -> dict[str, Any]:
    """Add the selected items of a dataset to a project, a few thousand at a time.

    Items that are still being processed are added too: they are ready by the time somebody
    opens them. Items the project already has, of another kind, or that cannot be opened are
    left out and counted in the result, those of another kind by their kind, also when the
    selection asks for one kind. Running again only adds what is missing.
    """
    batch_id, dataset_id = uuid.UUID(job.payload["batch_id"]), uuid.UUID(job.payload["dataset_id"])
    selection = ToLabel.model_validate(job.payload["items"])
    sample = selection.sample
    selection.sample = None  # chosen below, from the items that can be added
    async with session() as db:
        project = await open_project(db, job.project_id)
        dataset = await db.get(Dataset, dataset_id)
        if dataset is None or dataset.deleted_at:
            raise Permanent("The dataset was deleted")
        everything = selected(dataset_id, selection)
        fits = and_(Item.modality == project.modality, Item.state != ItemState.FAILED)
        in_project = exists().where(Task.item_id == Item.id, Task.project_id == project.id)
        in_this_batch = in_project.where(Task.batch_id == batch_id)
        counts = everything.with_only_columns(
            func.count()
            .filter(Item.modality == project.modality, Item.state == ItemState.FAILED)
            .label("failed"),
            func.count().filter(fits, in_project, not_(in_this_batch)).label("already_there"),
        )
        left_out: dict[str, Any] = dict((await db.execute(counts)).one()._mapping)
        if selection.filter:
            selection.filter.modality = None
        others = (
            selected(dataset_id, selection)
            .with_only_columns(Item.modality, func.count())
            .where(Item.modality != project.modality)
            .group_by(Item.modality)
        )
        left_out["another_kind"] = {kind: n for kind, n in await db.execute(others)}
        added_before = await _size(db, batch_id)

    if selection.evenly:
        from openannotate_server.evenly import choose  # it needs maps, which need this module

        async with session() as db:
            item_ids = await choose(db, dataset, selection, sample or 0, fits, batch_id, in_project)
    else:
        query = everything.where(fits, ~in_project)
        if sample is None:
            query = query.order_by(Item.id)
        else:
            query = query.order_by(func.random()).limit(max(sample - added_before, 0))
        item_ids = await resolve(query)
    total = len(item_ids) // 16
    for start in range(0, total, _FILL_TOGETHER):
        part = item_ids[start * 16 : (start + _FILL_TOGETHER) * 16]
        await _add_tasks(batch_id, dataset_id, unpack(part))
        done = min(start + _FILL_TOGETHER, total)
        await job.progress(done / total, f"{done:,} of {total:,} items added")
    async with session() as db:
        batch = await db.get_one(Batch, batch_id)
        batch.task_count = await _size(db, batch_id)
        await count_again(db, project.id)
        await db.commit()
        return {"dataset_id": str(dataset_id), "added": batch.task_count, **left_out}


async def _size(db: AsyncSession, batch_id: uuid.UUID) -> int:
    query = select(func.count()).select_from(Task).where(Task.batch_id == batch_id)
    return await db.scalar(query) or 0


# --- Editing many tasks ------------------------------------------------------------------


class TasksChosen(In):
    """Tasks to act on: by id, or everything a filter matches."""

    task_ids: list[uuid.UUID] | None = Field(None, max_length=10_000)
    filter: TaskFilter | None = None

    @model_validator(mode="after")
    def _one_way(self) -> Self:
        if (self.task_ids is None) == (self.filter is None):
            raise ValueError("give either task_ids or filter")
        return self


class TasksEdit(TasksChosen):
    """A change to many tasks at once.

    assign fills the free places of each task with the people given, one place each, so that
    everybody gets the same number of tasks. Tasks without a place for any of them stay as they
    are. unassign takes tasks from the people given, or from everybody. give takes them from whoever
    has them, or only from from_user_ids, and spreads them over the people given. What none of them
    can take goes back to the queue. reopen gives finished
    tasks back to the people who labeled them. Where the project wants more people per item than
    did, it asks the missing ones instead, and their labels stay. skip sets tasks aside
    that are not finished. move puts tasks into another batch and gives them its priority.
    make_gold uses the final labels of finished tasks as known answers to measure people with.
    decide_again applies the workflow as it is now to tasks that wait for a review no one has
    begun: those that people disagree about can go to more people first, and those that they
    agree about enough are finished. return sends tasks that wait for a review back to everybody
    who labeled them, or to the people given.
    """

    action: Literal[
        "assign",
        "unassign",
        "give",
        "prioritize",
        "reopen",
        "send_to_review",
        "accept",
        "return",
        "skip",
        "move",
        "make_gold",
        "decide_again",
        "remove",
    ]
    user_ids: list[uuid.UUID] = Field(
        [],
        max_length=1000,
        description="assign and give: spread the tasks over these people. unassign and return: "
        "only them",
    )
    from_user_ids: list[uuid.UUID] = Field(
        [], max_length=1000, description="give: only the tasks that these people have"
    )
    stage: Stage = Field(Stage.ANNOTATE, description="assign: what they should do")
    limit: int | None = Field(
        None,
        ge=1,
        description="assign: only this many of the tasks with a free place, the next in the "
        "queue. send_to_review: only this many of the finished tasks, picked at random",
    )
    priority: float | None = Field(
        None, ge=-1000, le=1000, description="prioritize: higher is labeled first"
    )
    reason: str | None = Field(
        None,
        min_length=1,
        max_length=2000,
        description="skip: why. return, and reopen if there is something to say: what needs to "
        "change",
    )
    batch_id: uuid.UUID | None = Field(None, description="move: a batch of the same project")

    @model_validator(mode="after")
    def _is_complete(self) -> Self:
        if self.action in ("assign", "give") and not self.user_ids:
            raise ValueError("choose at least one person to assign the tasks to")
        if self.action == "assign" and self.stage == Stage.SUGGEST:
            raise ValueError("people are assigned to annotate or to review")
        if self.limit and self.action not in ("assign", "send_to_review"):
            raise ValueError("limit is for assign and send_to_review")
        if self.action == "prioritize" and self.priority is None:
            raise ValueError("prioritize needs a priority")
        if self.action == "skip" and self.reason is None:
            raise ValueError("say why these tasks are skipped")
        if self.action == "return" and self.reason is None:
            raise ValueError("say what needs to change in these tasks")
        if self.action == "move" and self.batch_id is None:
            raise ValueError("choose the batch to move the tasks to")
        return self


def conditions(project_id: uuid.UUID, chosen: TasksChosen) -> list[ColumnElement[bool]]:
    """Return the chosen tasks as SQL conditions on Task."""
    found = tasklist.conditions(project_id, chosen.filter or TaskFilter())
    return found if chosen.task_ids is None else [*found, Task.id.in_(chosen.task_ids)]


def _matching(project_id: uuid.UUID, edit: TasksEdit) -> Select[tuple[uuid.UUID]]:
    query = select(Task.id).where(*conditions(project_id, edit))
    if edit.action == "give":
        return query.where(exists().where(Assignment.task_id == Task.id, *_held(edit)))
    if edit.limit is None:
        return query
    if edit.action == "send_to_review":
        is_done = (Task.state == TaskState.DONE, Task.gold.is_(None))
        return query.where(*is_done).order_by(func.random()).limit(edit.limit)
    is_free = (Task.state == work.STATE_FOR[edit.stage], Task.open_slots > 0, Task.gold.is_(None))
    return query.where(*is_free).order_by(Task.priority.desc(), Task.id).limit(edit.limit)


def _held(edit: TasksEdit) -> list[ColumnElement[bool]]:
    """Match the work that changes hands."""
    of_them = [Assignment.user_id.in_(edit.from_user_ids)] if edit.from_user_ids else []
    return [Assignment.user_id.is_not(None), Assignment.state.in_(work.OPEN), *of_them]


@dataclass
class Edited:
    """What became of the chosen tasks."""

    matched: int
    changed: int | None  # None while a job does it
    left: Counter[str]  # those that stay as they are, by their state, or gold
    job: Job | None = None


async def edit_tasks(
    db: AsyncSession, project: Project, edit: TasksEdit, user_id: uuid.UUID
) -> Edited:
    """Change tasks now when they are few, or start a job. The caller commits."""
    query = _matching(project.id, edit)
    enough = min(edit.limit or EDIT_NOW + 1, EDIT_NOW + 1)
    task_ids = (await db.scalars(query.limit(enough))).all()
    if len(task_ids) <= EDIT_NOW:
        left = await _edit(db, project, edit, task_ids, user_id, Counter())
        await count_again(db, project.id)
        return Edited(len(task_ids), len(task_ids) - left.total(), left)
    matched = await db.scalar(select(func.count()).select_from(query.subquery())) or 0
    job = enqueue(
        db,
        EDIT,
        {"edit": edit.model_dump(mode="json")},
        org_id=project.org_id,
        project_id=project.id,
        created_by=user_id,
        priority=5,
    )
    return Edited(matched, None, Counter(), job)


@handler(EDIT)
async def edit_in_background(job: Running) -> dict[str, Any]:
    """Change every task a filter matched when the job started."""
    edit = TasksEdit.model_validate(job.payload["edit"])
    async with session() as db:
        project = await open_project(db, job.project_id)
    packed = await resolve(_matching(project.id, edit).order_by(Task.id))
    total, left = len(packed) // 16, Counter[str]()
    given: Counter[uuid.UUID] = Counter()
    for start in range(0, total, EDIT_NOW):
        task_ids = unpack(packed[start * 16 : (start + EDIT_NOW) * 16])
        async with session() as db:
            project = await open_project(db, job.project_id)
            left += await _edit(db, project, edit, task_ids, job.created_by, given)
            await db.commit()
        done = start + len(task_ids)
        await job.progress(done / total, f"{done:,} of {total:,} tasks")
    async with session() as db:
        await count_again(db, project.id)
        await db.commit()
    await reports.outdate(project.id, "first_pass")
    await reports.outdate(project.id, "objects")
    return {"matched": total, "changed": total - left.total(), "left": dict(left)}


async def _edit(
    db: AsyncSession,
    project: Project,
    edit: TasksEdit,
    task_ids: Sequence[uuid.UUID],
    user_id: uuid.UUID | None,
    given: Counter[uuid.UUID],
) -> Counter[str]:
    """Change some tasks in the caller's transaction. Returns the states of those it left alone."""
    as_gold = case((Task.gold.is_not(None), "gold"), else_=Task.state)
    states = select(Task.id, as_gold).where(Task.id.in_(task_ids))
    before = dict((await db.execute(states)).all())
    changed = set(await _change(db, project, edit, task_ids, user_id, given))
    return Counter(state for task_id, state in before.items() if task_id not in changed)


async def _change(
    db: AsyncSession,
    project: Project,
    edit: TasksEdit,
    task_ids: Sequence[uuid.UUID],
    user_id: uuid.UUID | None,
    given: Counter[uuid.UUID],
) -> Iterable[uuid.UUID]:
    """Change those of some tasks that the change is for. Returns which these are."""
    if edit.action == "prioritize":
        assert edit.priority is not None
        await work.prioritize(db, task_ids, edit.priority)
        return task_ids
    if edit.action == "remove":
        await work.remove(db, task_ids)
        return task_ids
    if edit.action == "unassign":
        return await work.unassign(db, task_ids, user_ids=edit.user_ids)
    if edit.action == "give":
        return await _give(db, project, edit, task_ids, given)
    if edit.action == "move":
        return await _move(db, project, edit, task_ids)
    tasks = await work.lock_tasks(db, task_ids)
    if edit.action == "assign":
        return await _assign(db, project, edit, tasks, given)
    changes_from = {
        "accept": (TaskState.REVIEW,),
        "return": (TaskState.REVIEW,),
        "reopen": (TaskState.DONE, TaskState.SKIPPED),
        "send_to_review": (TaskState.DONE,),
        "make_gold": (TaskState.DONE,),
        "skip": (TaskState.TODO, TaskState.REVIEW),
        "decide_again": (TaskState.REVIEW,),
    }
    ready = [t for t in tasks if t.gold is None and t.state in changes_from[edit.action]]
    if ready and edit.action == "accept":
        await work.accept_all(db, project, ready, user_id)
    if edit.action == "skip":
        await work.set_aside(db, project, ready, user_id, edit.reason or "")
    if edit.action == "make_gold":
        return await _make_gold(db, ready)
    if edit.action == "decide_again":
        await work.decide_all(db, project, ready)
        after = await work.lock_tasks(db, [t.id for t in ready])
        return [t.id for t in after if t.state != TaskState.REVIEW]
    if edit.action == "return":
        return await _send_back(db, project, edit, ready, user_id)
    if ready and edit.action == "reopen":
        await work.reopen(db, project, ready, user_id, edit.reason or work.REOPENED)
    if ready and edit.action == "send_to_review":
        await work.send_to_review(db, ready, user_id)
    return [t.id for t in ready]


async def _send_back(
    db: AsyncSession,
    project: Project,
    edit: TasksEdit,
    tasks: Sequence[Task],
    user_id: uuid.UUID | None,
) -> list[uuid.UUID]:
    """Send back what some people labeled, or everybody. Tasks without labels of theirs stay."""
    theirs: list[uuid.UUID] = []
    if edit.user_ids:
        sets = await work.label_sets(db, [t.id for t in tasks])
        theirs = [s.id for some in sets.values() for s in some if s.user_id in edit.user_ids]
        tasks = [t for t in tasks if any(s.id in theirs for s in sets[t.id])]
    if tasks:
        reason = edit.reason or ""
        await work.send_back(db, project, tasks, user_id, reason, assignment_ids=theirs)
    return [t.id for t in tasks]


async def _move(
    db: AsyncSession, project: Project, edit: TasksEdit, task_ids: Sequence[uuid.UUID]
) -> list[uuid.UUID]:
    batch = await db.get(Batch, edit.batch_id)
    if batch is None or batch.project_id != project.id:
        raise Permanent("The batch was removed")
    tasks = [t for t in await work.lock_tasks(db, task_ids) if t.batch_id != batch.id]
    for before, n in Counter(t.batch_id for t in tasks).items():
        if before:
            fewer = func.greatest(Batch.task_count - n, 0)
            await db.execute(update(Batch).where(Batch.id == before).values(task_count=fewer))
    more = Batch.task_count + len(tasks)
    await db.execute(update(Batch).where(Batch.id == batch.id).values(task_count=more))
    for task in tasks:
        task.batch_id, task.priority = batch.id, float(batch.priority)
    return [t.id for t in tasks]


async def _make_gold(db: AsyncSession, tasks: Sequence[Task]) -> list[uuid.UUID]:
    """Use final labels as known answers. A task without any label has no answer to know."""
    labeled = {t.final_assignment_id: t for t in tasks if t.annotation_count}
    finals = (await db.scalars(select(Assignment).where(Assignment.id.in_(labeled)))).all()
    for final_id, labels in (await work.labels_of_all(db, finals)).items():
        work.make_gold(labeled[final_id], labels)
    return [a.task_id for a in finals]


async def _give(
    db: AsyncSession,
    project: Project,
    edit: TasksEdit,
    task_ids: Sequence[uuid.UUID],
    given: Counter[uuid.UUID],
) -> list[uuid.UUID]:
    """Take tasks from those who have them and hand them to others, who go on at the same stage."""
    await work.lock_tasks(db, task_ids)
    held = select(Assignment.stage, Assignment.task_id, Assignment.user_id).where(
        Assignment.task_id.in_(task_ids), *_held(edit)
    )
    had: dict[Stage, dict[uuid.UUID, set[uuid.UUID]]] = defaultdict(lambda: defaultdict(set))
    for stage, task_id, user_id in await db.execute(held):
        had[Stage(stage)][task_id].add(user_id)
    await work.unassign(db, task_ids, user_ids=edit.from_user_ids)
    tasks = await work.lock_tasks(db, task_ids)
    found: list[uuid.UUID] = []
    for stage, holders in had.items():
        change = edit.model_copy(update={"stage": stage})
        theirs = [t for t in tasks if t.id in holders]
        found += await _assign(db, project, change, theirs, given, holders)
    return found


async def _assign(
    db: AsyncSession,
    project: Project,
    edit: TasksEdit,
    tasks: Sequence[Task],
    given: Counter[uuid.UUID],
    had: Mapping[uuid.UUID, set[uuid.UUID]] | None = None,
) -> list[uuid.UUID]:
    """Fill free places, each with whoever got the fewest tasks so far. given keeps the count.

    With had, only as many places as these people left, and with none of them.
    """
    people = {user: n for n, user in enumerate(edit.user_ids)}
    able = await who_can(db, project, people, NEEDED_FOR[edit.stage])
    # Nobody reviews their own labels, except people who manage the project.
    managers = await who_can(db, project, people, P.PROJECT_MANAGE)
    busy = and_(Assignment.stage == edit.stage, Assignment.state != AssignmentState.RELEASED)
    if edit.stage == Stage.REVIEW:
        busy = or_(
            busy, and_(Assignment.stage == Stage.ANNOTATE, Assignment.user_id.not_in(managers))
        )
    task_ids = [t.id for t in tasks]
    query = select(Assignment.task_id, Assignment.user_id).where(
        Assignment.task_id.in_(task_ids), Assignment.user_id.in_(people), busy
    )
    taken: dict[uuid.UUID, set[uuid.UUID]] = defaultdict(set)
    for task_id, user_id in await db.execute(query):
        taken[task_id].add(user_id)
    chosen: dict[uuid.UUID, list[uuid.UUID]] = {}
    for task in tasks:
        if task.state != work.STATE_FOR[edit.stage] or task.gold is not None:
            continue
        left_by = had[task.id] if had else set()
        free = able - taken[task.id] - left_by
        places = min(task.open_slots, len(left_by) or task.open_slots, len(free))
        if places:
            chosen[task.id] = nsmallest(places, free, key=lambda user: (given[user], people[user]))
            given.update(chosen[task.id])
    ready = [task for task in tasks if task.id in chosen]
    await work.assign(db, project, ready, chosen, edit.stage)
    return [t.id for t in ready]


# --- Another number of labels per item ---------------------------------------------------


def start_workflow_change(db: AsyncSession, project: Project, user_id: uuid.UUID) -> Job:
    """Have open tasks follow the project's new numbers of people."""
    return enqueue(
        db,
        WORKFLOW,
        org_id=project.org_id,
        project_id=project.id,
        created_by=user_id,
        priority=5,
    )


@handler(WORKFLOW)
async def apply_workflow(job: Running) -> None:
    """Apply labels_per_item to the open tasks of a project. work.want_labels has the rules."""
    async with session() as db:
        project = await open_project(db, job.project_id)
    wanted = work.workflow_of(project).labels_per_item
    packed = await resolve(
        select(Task.id)
        .where(
            Task.project_id == project.id,
            Task.state == TaskState.TODO,
            Task.labels_wanted != wanted,
        )
        .order_by(Task.id)
    )
    total = len(packed) // 16
    for start in range(0, total, _WORKFLOW_TOGETHER):
        task_ids = unpack(packed[start * 16 : (start + _WORKFLOW_TOGETHER) * 16])
        async with session() as db:
            project = await open_project(db, job.project_id)
            await work.want_labels(db, project, task_ids, job.created_by)
            await count_again(db, project.id)
            await db.commit()
        done = start + len(task_ids)
        await job.progress(done / total, f"{done:,} of {total:,} open tasks")
