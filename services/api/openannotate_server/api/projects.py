"""Projects: what is labeled, by whom, and how it is checked."""

import uuid
from collections.abc import Collection, Sequence
from datetime import UTC, date, datetime
from typing import Annotated, Any, Literal, Self

from fastapi import APIRouter, Depends, Query
from pydantic import Field, model_validator
from sqlalchemy import and_, exists, func, or_, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from openannotate_server import (
    accounts,
    datasets,
    doubts,
    evenly,
    leaving,
    pieces,
    purge,
    relabel,
    reports,
    schema_moves,
    stats,
    talking,
    tasklist,
    work,
)
from openannotate_server import batches as bulk
from openannotate_server.access import (
    Grant,
    P,
    all_roles,
    allow,
    memberships_of,
    only_looks,
    permissions_in,
    role_in_project,
    role_permissions,
    who_can,
)
from openannotate_server.answers import name_is
from openannotate_server.api.auth import Me_, Name
from openannotate_server.api.datasets import Facet, SignalRange
from openannotate_server.api.ontologies import SchemaChange, publish_lanes, with_counts
from openannotate_server.api.orgs import RoleKey
from openannotate_server.attention import Attention, attention_of
from openannotate_server.auth import Caller
from openannotate_server.batches import TasksChosen, TasksEdit
from openannotate_server.cards import MapItem, map_items
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.items import (
    ItemFilter,
    ItemIn,
    Look,
    ToLabel,
    add_items,
    datasets_of,
    format_modalities,
    looks,
    plan_for_words,
)
from openannotate_server.labels import KINDS_OF, PLURAL, LabelSchema, Lane, Modality, title_of
from openannotate_server.leaving import OpenWork, open_work
from openannotate_server.models import (
    Assignment,
    AuditEvent,
    Batch,
    Dataset,
    Export,
    Invitation,
    Item,
    Job,
    Membership,
    Ontology,
    OntologyVersion,
    Organization,
    Project,
    ProjectDataset,
    ProjectMember,
    Stage,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.pages import Page, PageQuery, page_of
from openannotate_server.pieces import Cut, CutChoices
from openannotate_server.progress import Progress, progress_of, progress_of_batches
from openannotate_server.queue import enqueue
from openannotate_server.schema_moves import Step
from openannotate_server.schemas import Email, In, JobOut, Moment, Out, UserRef, Workflow
from openannotate_server.tasklist import (
    FullTask,
    TaskCounts,
    TaskFilter,
    TaskRow,
    count_tasks,
)

router = APIRouter(tags=["projects"])
Db = Annotated[AsyncSession, Depends(get_db)]


class NewMember(In):
    """Somebody who takes part in a new project; role is for this project only."""

    user_id: uuid.UUID
    role: RoleKey | None = None


class ProjectIn(In):
    """A new project.

    Label with a published version of a label schema, or give a schema to create one named after
    the project. With dataset_id, the items of that dataset are added right away, all of them
    unless items chooses some.
    """

    name: Name
    description: str | None = None
    modality: Modality
    ontology_version_id: uuid.UUID | None = None
    label_schema: LabelSchema | None = None
    instructions: str = Field("", description="Markdown shown next to every task")
    workflow: Workflow = Workflow()
    dataset_id: uuid.UUID | None = None
    items: ToLabel | None = Field(None, description="Which items of the dataset")
    topics: list[Annotated[str, Field(max_length=10_000)]] = Field(
        [],
        max_length=1000,
        description="What people talk about with models, one conversation for each, in place of a "
        "dataset: they become one, named after the project. An empty one leaves it to the person",
    )
    members: list[NewMember] = Field([], max_length=1000, description="People to add right away")
    invited: list[Email] = Field(
        [],
        max_length=1000,
        description="Addresses with an open invitation to the organization, who join the project "
        "when they accept. Those who have accepted join right away",
    )

    @model_validator(mode="after")
    def _one_schema(self) -> Self:
        if (self.ontology_version_id is None) == (self.label_schema is None):
            raise ValueError("give either ontology_version_id or label_schema")
        if self.topics and (self.dataset_id or not self.workflow.talk):
            raise ValueError("topics are for projects with talk in their workflow, and no dataset")
        return self


class ProjectPatch(In):
    """Changes to a project."""

    name: Name | None = None
    description: str | None = None
    instructions: str | None = None
    workflow: Workflow | None = Field(
        None,
        description="Settings that are left out stay as they are. talk is one setting, so send all "
        "of it",
    )
    archived: bool | None = None


class SchemaRef(Out):
    """The label schema of a project."""

    ontology_id: uuid.UUID
    version_id: uuid.UUID
    name: str
    version: int
    latest_version: int


class ProjectOut(Out):
    """A project, as lists show it."""

    id: uuid.UUID
    org_id: uuid.UUID
    name: str
    description: str | None
    modality: Modality
    ontology: SchemaRef
    progress: Progress
    covers: list[Look] = Field(description="Up to five pictures, or how as many texts begin")
    role: str = Field(description="The caller's role in this project")
    due_at: datetime | None = Field(description="The earliest due date with unfinished work")
    all_due_at: datetime | None = Field(
        description="When the last of the unfinished work is due. null when some has no due date"
    )
    done_on: date | None = Field(
        description="When everything is done if work goes on like on the last seven active days. "
        "null without a pace, when nothing is left, and for people who only label"
    )
    priority: float = Field(description="The highest of its unfinished work; the usual one is 0")
    last_activity_at: datetime | None = Field(description="When somebody last finished a task")
    people: list[UserRef] = Field(
        description="Who worked on it in the last 14 days, most active first, at most five. Empty "
        "for people who only label"
    )
    people_count: int = Field(description="How many people that were")
    is_sample: bool = Field(description="It is one of the example projects of OpenAnnotate")
    archived_at: datetime | None
    created_at: datetime
    updated_at: datetime


class DatasetOfProject(Out):
    """A dataset that only one project labels."""

    id: uuid.UUID
    name: str
    item_count: int


class ProjectDetail(ProjectOut):
    """A project with its settings."""

    instructions: str
    workflow: Workflow
    label_schema: LabelSchema
    permissions: list[P]
    member_count: int
    has_suggestions: bool = Field(description="A model or an import suggested labels at some time")
    format_modalities: list[Modality] = Field(
        description="Kinds of data whose file formats fit. X-rays and other medical images without "
        "slices are pictures as well"
    )


class NameOut(Out):
    """Somebody who labeled elsewhere, of whom only the name is known."""

    id: uuid.UUID
    name: str
    tasks: int = Field(description="Tasks of this project that they labeled, reviewed or skipped")


class NameIn(In):
    """Which member of the organization somebody is."""

    user_id: uuid.UUID


class NameResult(Out):
    """What became of the labels under a name."""

    tasks: int = Field(description="Tasks whose labels are the member's now, in all projects")
    left: int = Field(description="Tasks that the member labeled too, where both stay")


class ProjectMemberOut(Out):
    """A person in a project. role is null when they keep their organization role."""

    user: UserRef
    role: str | None
    org_role: str
    open_tasks: int = Field(description="Tasks they have open or were given")


class ProjectMemberIn(In):
    """The role a person has in this project only; null keeps their organization role."""

    role: RoleKey | None = None


class ProjectMembersIn(ProjectMemberIn):
    """Members of the organization to add to a project together, with one role or their own."""

    user_ids: list[uuid.UUID] = Field(min_length=1, max_length=10_000)


class BatchIn(In):
    """Items to add to a project together."""

    name: Name
    dataset_id: uuid.UUID
    items: ToLabel
    priority: int = Field(0, ge=-1000, le=1000, description="Higher is labeled first")
    due_at: Moment | None = None


class BatchPatch(In):
    """Changes to a batch."""

    name: Name | None = None
    priority: int | None = Field(None, ge=-1000, le=1000)
    due_at: Moment | None = None


class BatchOut(Out):
    """Items added to a project together.

    job adds the tasks. After a change to a large batch, it is the job that applies it.
    """

    id: uuid.UUID
    name: str
    priority: int
    due_at: datetime | None
    progress: Progress
    created_by: UserRef | None
    created_at: datetime
    job: JobOut | None = None


class TaskQuery(In):
    """A filter and which page of the result to return."""

    filter: TaskFilter = TaskFilter()
    order: Literal["newest", "queue", "most_labels", "fewest_labels"] = Field(
        "newest", description="queue is the order in which people get them"
    )
    after: uuid.UUID | None = None
    limit: int = Field(100, ge=1, le=500)


class TaskFacets(Out):
    """The tags and metadata of the items in a project. Metadata is a sample in very large ones."""

    tags: list[tuple[str, int]]
    metadata: list[Facet]
    numbers: list[SignalRange] = Field(description="Metadata fields with measured values")


class Taker(Out):
    """A class or option that can have the labels of one that is gone."""

    id: str
    name: str


class MoveChange(SchemaChange):
    """A difference between two versions, and what can become of the labels it affects."""

    takers: list[Taker] = Field(
        description="When a class or an option is gone: those that all its labels fit. Name one in "
        "moves, as the path, a colon and the id"
    )


class SchemaMove(Out):
    """What moving a project to another version of its label schema would change."""

    version: int
    changes: list[MoveChange]
    misfits: int = Field(
        description="Labels of this project that would not fit after the moves, counted once each"
    )


class SchemaNews(Out):
    """What the label schema of a project got when it last changed."""

    added: list[str] = Field(description="Names of the classes and questions")
    finished_before: int = Field(description="Tasks that were finished before, without them")


Moves = Annotated[
    list[Annotated[str, Field(pattern="^[^:]+:.+")]] | None,
    Query(
        max_length=1000,
        description="What gets the labels of a class or an option that the version lacks: the path "
        "of what is gone, a colon, and an id, as in classes/donut:cake",
    ),
]


class TasksEdited(Out):
    """What a change to many tasks did, or the job that is doing it."""

    matched: int = Field(description="Tasks that were chosen")
    changed: int | None = Field(description="Tasks that needed the change; null while a job runs")
    left: dict[str, int] = Field(
        description="How many stay as they were, by what they are: todo, review, done, skipped, "
        "or gold for a known answer. The result of a job has the same"
    )
    job: JobOut | None = Field(description="Set when there are too many tasks to change at once")


class MyWork(Out):
    """A project the caller can work on, and what waits for them there."""

    project_id: uuid.UUID
    project_name: str
    org_id: uuid.UUID
    modality: Modality
    can_annotate: bool
    can_review: bool
    returned: int = Field(description="Tasks a reviewer sent back to the caller")
    in_progress: int = Field(description="Tasks the caller has and did not finish")
    assigned_to_annotate: int = Field(description="Of these, given to the caller, not started")
    assigned_to_review: int
    to_annotate: int = Field(
        description="Open tasks they may take, counted up to 1,000, or that the editor took ahead"
    )
    to_review: int = Field(description="Tasks waiting for a reviewer, counted up to 1,000")
    submitted_today: int = Field(
        description="Tasks they finished today, each once, however often it was submitted"
    )
    due_at: datetime | None
    priority: float = Field(description="The highest of its unfinished work; the usual one is 0")
    many_at_a_time: bool = Field(
        description="They can label, and its questions can be answered for many items on one page"
    )
    up_next: list[Look] = Field(description="The first tasks in line: to review, or else to label")


# --- Building responses ------------------------------------------------------------------


async def _activity(
    db: AsyncSession, project_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, dict[str, Any]]:
    """Return when each project is due, and who worked on it lately, from daily totals."""
    rows = await db.execute(
        text("""
            SELECT p.id AS project_id, due.at AS due_at, due.all_at AS all_due_at,
                latest.at AS last_activity_at,
                coalesce(recent.people, '[]') AS people, coalesce(recent.n, 0) AS people_count
            FROM unnest(CAST(:ids AS uuid[])) AS p (id)
            CROSS JOIN LATERAL (
                SELECT min(b.due_at) AS at,
                    CASE WHEN bool_and(b.due_at IS NOT NULL) THEN max(b.due_at) END AS all_at
                FROM batches b
                WHERE b.project_id = p.id AND EXISTS (
                    SELECT 1 FROM tasks t WHERE t.batch_id = b.id
                        AND t.state IN ('todo', 'review') AND t.gold IS NULL
                )
            ) due
            CROSS JOIN LATERAL (
                SELECT max(s.created_at) AS at FROM (
                    SELECT DISTINCT user_id FROM daily_stats WHERE project_id = p.id
                ) worked
                CROSS JOIN LATERAL (
                    SELECT created_at FROM submissions
                    WHERE project_id = p.id AND user_id = worked.user_id ORDER BY id DESC LIMIT 1
                ) s
            ) latest
            CROSS JOIN LATERAL (
                SELECT count(*) AS n, jsonb_agg(
                    jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email)
                    ORDER BY worked.n DESC, u.name
                ) AS people
                FROM (
                    SELECT user_id, sum(submitted) AS n FROM daily_stats
                    WHERE project_id = p.id AND day > current_date - 14
                    GROUP BY user_id HAVING sum(submitted) > 0
                ) worked
                JOIN users u ON u.id = worked.user_id
            ) recent
        """),
        {"ids": list(project_ids)},
    )
    return {row.project_id: dict(row._mapping) for row in rows}


async def _priorities(
    db: AsyncSession, project_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, float]:
    """Return the highest priority of what is unfinished in each project.

    A batch counts until it is finished, also while people have all of its tasks. Single tasks can
    have a higher one than their batch.
    """
    rows = await db.execute(
        text("""
            SELECT p.id, coalesce(max(found.priority), 0) AS priority
            FROM unnest(CAST(:ids AS uuid[])) AS p (id)
            LEFT JOIN LATERAL (
                SELECT b.priority FROM batches b WHERE b.project_id = p.id AND EXISTS (
                    SELECT 1 FROM tasks t WHERE t.batch_id = b.id
                        AND t.state IN ('todo', 'review') AND t.gold IS NULL
                )
                UNION ALL (
                    SELECT t.priority FROM tasks t WHERE t.project_id = p.id
                        AND t.state = 'todo' AND t.open_slots > 0 AND t.gold IS NULL
                    ORDER BY t.priority DESC LIMIT 1
                )
                UNION ALL (
                    SELECT t.priority FROM tasks t WHERE t.project_id = p.id
                        AND t.state = 'review' AND t.open_slots > 0
                    ORDER BY t.priority DESC LIMIT 1
                )
            ) found ON true
            GROUP BY p.id
        """),
        {"ids": list(project_ids)},
    )
    return {row.id: row.priority for row in rows}


_PEOPLE = 5
# Covers come from this many tasks, so a project without thumbnails is not searched to its end.
_LOOK_FOR_COVERS_IN = 24
_COUNT_UP_TO = 1000


async def _covers(
    db: AsyncSession, project_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, list[Look]]:
    """Return what the first items of each project look like."""
    rows = await db.execute(
        text("""
            SELECT p.id, ARRAY(
                SELECT item_id FROM tasks WHERE project_id = p.id ORDER BY item_id LIMIT :among
            )
            FROM unnest(CAST(:ids AS uuid[])) AS p (id)
        """),
        {"ids": list(project_ids), "among": _LOOK_FOR_COVERS_IN},
    )
    return await looks(db, {project_id: ids for project_id, ids in rows})


async def _samples_in(db: AsyncSession, org_ids: Collection[uuid.UUID]) -> set[uuid.UUID]:
    """Return the projects that samples.py added to organizations, which their settings say."""
    settings = await db.scalars(
        select(Organization.settings["samples"]).where(Organization.id.in_(org_ids))
    )
    return {uuid.UUID(s["project_id"]) for samples in settings if samples for s in samples.values()}


async def _project_outs(
    db: AsyncSession, projects: Sequence[tuple[Project, str]]
) -> list[ProjectOut]:
    """Return projects, each with the caller's role in it, as lists show them."""
    ids = [p.id for p, _ in projects]
    roles = {org: await all_roles(db, org) for org in {p.org_id for p, _ in projects}}
    activity = await _activity(db, ids)
    versions = select(OntologyVersion.id, OntologyVersion.version, Ontology).join(
        Ontology, Ontology.id == OntologyVersion.ontology_id
    )
    schemas = {
        row.id: SchemaRef(
            ontology_id=row.Ontology.id,
            version_id=row.id,
            name=row.Ontology.name,
            version=row.version,
            latest_version=row.Ontology.latest_version,
        )
        for row in await db.execute(
            versions.where(OntologyVersion.id.in_({p.ontology_version_id for p, _ in projects}))
        )
    }
    priorities = await _priorities(db, ids)
    covers = await _covers(db, ids)
    samples = await _samples_in(db, roles)
    progress = await progress_of(db, [p for p, _ in projects])
    left = {p.id: progress[p.id].todo + progress[p.id].review for p, _ in projects}
    in_use = {p.id: left[p.id] for p, _ in projects if not p.archived_at}
    expected = await stats.forecasts(db, in_use)
    return [
        ProjectOut(
            id=p.id,
            org_id=p.org_id,
            name=p.name,
            description=p.description,
            modality=Modality(p.modality),
            ontology=schemas[p.ontology_version_id],
            progress=progress[p.id],
            covers=covers[p.id],
            role=role,
            due_at=activity[p.id]["due_at"],
            all_due_at=activity[p.id]["all_due_at"],
            done_on=expected[p.id].done_on if sees and p.id in expected else None,
            priority=priorities[p.id],
            last_activity_at=activity[p.id]["last_activity_at"],
            # Those who only label learn nothing about each other, and a customer about nobody.
            people=activity[p.id]["people"][:_PEOPLE] if knows_people else [],
            people_count=activity[p.id]["people_count"] if knows_people else 0,
            is_sample=p.id in samples,
            archived_at=p.archived_at,
            created_at=p.created_at,
            updated_at=p.updated_at,
        )
        for p, role in projects
        for can in [roles[p.org_id].get(role, frozenset())]
        for sees in [P.PROJECT_READ in can]
        for knows_people in [sees and not only_looks(can)]
    ]


def without_speakers(workflow: Workflow) -> Workflow:
    """Leave out which models people talk with, and their instructions, for those who judge them."""
    if workflow.talk is None:
        return workflow
    return workflow.model_copy(update={"talk": workflow.talk.model_copy(update={"models": []})})


async def _detail(
    db: AsyncSession, project: Project, role: str, permissions: Collection[P]
) -> ProjectDetail:
    members = (
        select(func.count())
        .select_from(ProjectMember)
        .join(
            Membership,
            and_(Membership.user_id == ProjectMember.user_id, Membership.org_id == project.org_id),
        )
        .where(ProjectMember.project_id == project.id)
    )
    suggested = exists().where(
        Assignment.project_id == project.id, Assignment.stage == Stage.SUGGEST
    )
    version = await db.get_one(OntologyVersion, project.ontology_version_id)
    workflow = work.workflow_of(project)
    [out] = await _project_outs(db, [(project, role)])
    return ProjectDetail(
        **out.model_dump(),
        instructions=project.instructions,
        workflow=workflow if P.PROJECT_MANAGE in permissions else without_speakers(workflow),
        label_schema=LabelSchema.model_validate(version.label_schema),
        permissions=[p for p in P if p in permissions],
        member_count=await db.scalar(members) or 0,
        has_suggestions=await db.scalar(select(suggested)) or False,
        format_modalities=await format_modalities(db, project),
    )


async def _batch_outs(
    db: AsyncSession, batches: Sequence[Batch], latest: Job | None = None
) -> list[BatchOut]:
    """Return batches of one project. latest is a job the caller just started for them."""
    progress = await progress_of_batches(db, batches)
    creators = {b.created_by for b in batches if b.created_by}
    people = {u.id: u for u in await db.scalars(select(User).where(User.id.in_(creators)))}
    of_batch = Job.payload["batch_id"].astext
    fills = select(of_batch, Job).where(
        Job.project_id.in_({b.project_id for b in batches}),
        Job.kind == bulk.FILL,
        of_batch.in_([str(b.id) for b in batches]),
    )
    jobs = {batch_id: job for batch_id, job in await db.execute(fills)}
    return [
        BatchOut(
            id=b.id,
            name=b.name,
            priority=b.priority,
            due_at=b.due_at,
            progress=progress[b.id],
            created_by=UserRef.model_validate(people[b.created_by]) if b.created_by else None,
            created_at=b.created_at,
            job=JobOut.model_validate(job) if (job := latest or jobs.get(str(b.id))) else None,
        )
        for b in batches
    ]


async def _reads_data(db: AsyncSession, grant: Grant[Any]) -> bool:
    """Return whether the caller may see datasets, about which a role in a project says nothing."""
    found = await permissions_in(db, grant.caller, grant.org_id)
    return found is not None and P.DATA_READ in found[1]


async def _dataset_with(
    db: AsyncSession, grant: Grant[Any], dataset_id: uuid.UUID, modality: str
) -> Dataset:
    """Return a dataset whose items may be added to a project."""
    dataset = await db.get(Dataset, dataset_id)
    may_read = await _reads_data(db, grant)
    if dataset is None or dataset.deleted_at or dataset.org_id != grant.org_id or not may_read:
        raise Problem(404, "not_found", "Dataset not found")
    usable = exists().where(Item.dataset_id == dataset.id, Item.modality == modality)
    if not await db.scalar(select(usable)):
        raise Problem(
            422,
            "nothing_to_add",
            f"The dataset “{dataset.name}” has no {modality} items. Add some to it first",
        )
    return dataset


async def _new_batch(
    db: AsyncSession, project: Project, dataset: Dataset, batch: Batch, items: ToLabel
) -> Job:
    await evenly.map_for(db, dataset, items)  # says now that there is none, not in the job
    db.add(batch)
    await db.flush()
    return bulk.start_batch(db, batch, project, dataset, items)


# --- My work -----------------------------------------------------------------------------


async def projects_of(
    db: AsyncSession, caller: Caller, org_id: uuid.UUID | None
) -> list[tuple[Project, frozenset[P]]]:
    """Return the open projects a person can see, with their permissions, newest first."""
    memberships = memberships_of(caller)
    if org_id:
        memberships = memberships.where(Membership.org_id == org_id)
    org_role = dict((await db.execute(memberships)).all())
    roles = {org: await all_roles(db, org) for org in org_role}
    sees_all = [org for org, role in org_role.items() if P.PROJECTS_ALL in roles[org].get(role, ())]
    rows = await db.execute(
        select(Project, ProjectMember)
        .outerjoin(
            ProjectMember,
            and_(ProjectMember.project_id == Project.id, ProjectMember.user_id == caller.user.id),
        )
        .where(
            Project.org_id.in_(org_role),
            Project.deleted_at.is_(None),
            Project.archived_at.is_(None),
            or_(Project.org_id.in_(sees_all), ProjectMember.user_id.is_not(None)),
        )
        .order_by(Project.id.desc())
        .options(defer(Project.instructions))
    )
    found = []
    for project, member in rows:
        role = role_in_project(
            roles[project.org_id],
            org_role[project.org_id],
            is_member=member is not None,
            project_role=member.role if member else None,
        )
        permissions = roles[project.org_id].get(role or "", frozenset())
        found.append((project, permissions))
    return found


async def _waiting(
    db: AsyncSession, user: User, projects: Sequence[tuple[Project, frozenset[P]]]
) -> dict[uuid.UUID, dict[str, Any]]:
    """Count what waits for a person in each project, and return the items that come first.

    What counts as available is what work.take_next would hand out: not what the person has
    done already and, unless they manage the project, no reviews of their own labels.

    The states are written out, because the indexes that hold the queues are for one state each.
    OFFSET 0 keeps Postgres from joining everything a person ever did to each project. It looks
    up the thousand tasks it counts instead.
    """
    rows = await db.execute(
        text("""
            SELECT p.id AS project_id, mine.returned, mine.in_progress,
                mine.assigned_to_annotate, mine.assigned_to_review,
                label.n + mine.ahead_to_annotate AS to_annotate,
                review.n + mine.ahead_to_review AS to_review,
                coalesce(review.first, label.first, '{}') AS up_next,
                (
                    SELECT count(DISTINCT a.task_id) FROM assignments a
                    WHERE a.user_id = :user_id AND a.project_id = p.id
                        AND a.state = 'submitted' AND a.submitted_at >= :today
                        AND a.origin IS NULL
                ) AS submitted_today,
                (
                    SELECT min(b.due_at) FROM batches b
                    WHERE b.project_id = p.id AND b.due_at IS NOT NULL AND EXISTS (
                        SELECT 1 FROM tasks t WHERE t.batch_id = b.id
                            AND t.state IN ('todo', 'review') AND t.gold IS NULL
                    )
                ) AS due_at
            FROM unnest(
                CAST(:ids AS uuid[]), CAST(:annotates AS bool[]),
                CAST(:reviews AS bool[]), CAST(:manages AS bool[])
            ) AS p (id, annotates, reviews, manages)
            CROSS JOIN LATERAL (
                SELECT count(*) FILTER (WHERE a.state = 'returned') AS returned,
                    count(*) FILTER (WHERE a.state <> 'returned') AS in_progress,
                    count(*) FILTER (WHERE a.state = 'assigned' AND a.stage = 'annotate'
                        AND NOT is_opened) AS assigned_to_annotate,
                    count(*) FILTER (WHERE a.state = 'assigned' AND a.stage = 'review'
                        AND NOT is_opened) AS assigned_to_review,
                    count(*) FILTER (WHERE a.state = 'active' AND a.stage = 'annotate'
                        AND NOT is_opened) AS ahead_to_annotate,
                    count(*) FILTER (WHERE a.state = 'active' AND a.stage = 'review'
                        AND NOT is_opened) AS ahead_to_review
                FROM assignments a
                CROSS JOIN LATERAL (SELECT a.version > 0 OR a.active_ms > 0 AS is_opened) opened
                WHERE a.user_id = :user_id AND a.project_id = p.id
                    AND a.state IN ('returned', 'active', 'assigned')
            ) mine
            CROSS JOIN LATERAL (
                SELECT count(*) AS n, (array_agg(item_id))[1:5] AS first FROM (
                    SELECT t.item_id FROM tasks t
                    WHERE p.annotates AND t.project_id = p.id
                        AND t.state = 'todo' AND t.open_slots > 0
                        AND NOT EXISTS (
                            SELECT 1 FROM assignments a
                            WHERE a.task_id = t.id AND a.user_id = :user_id
                                AND a.stage = 'annotate' AND a.state <> 'released'
                            OFFSET 0
                        )
                    ORDER BY t.priority DESC, t.id LIMIT :most
                ) free
            ) label
            CROSS JOIN LATERAL (
                SELECT count(*) AS n, (array_agg(item_id))[1:5] AS first FROM (
                    SELECT t.item_id FROM tasks t
                    WHERE p.reviews AND t.project_id = p.id
                        AND t.state = 'review' AND t.open_slots > 0
                        AND NOT EXISTS (
                            SELECT 1 FROM assignments a
                            WHERE a.task_id = t.id AND a.user_id = :user_id AND (
                                (a.stage = 'review' AND a.state <> 'released')
                                OR (a.stage = 'annotate' AND NOT p.manages)
                            )
                            OFFSET 0
                        )
                    ORDER BY t.priority DESC, t.id LIMIT :most
                ) free
            ) review
        """),
        {
            "user_id": user.id,
            "most": _COUNT_UP_TO,
            "today": stats.now_at(user.utc_offset).replace(
                hour=0, minute=0, second=0, microsecond=0
            ),
            "ids": [p.id for p, _ in projects],
            "annotates": [P.TASK_ANNOTATE in can for _, can in projects],
            "reviews": [P.TASK_REVIEW in can for _, can in projects],
            "manages": [P.PROJECT_MANAGE in can for _, can in projects],
        },
    )
    return {row.project_id: dict(row._mapping) for row in rows}


_NOTHING_WAITS: dict[str, Any] = {
    "to_annotate": 0,
    "to_review": 0,
    "assigned_to_annotate": 0,
    "assigned_to_review": 0,
    "up_next": [],
}


async def _with_nothing_to_label(db: AsyncSession, projects: Sequence[Project]) -> list[uuid.UUID]:
    """Return the projects that give out no tasks, because their label schema is empty.

    The rule is that of has_something_to_label in work.py.
    """
    labeling = [p for p in projects if not p.workflow.get("talk")]
    parts = [OntologyVersion.label_schema[name] for name in ("classes", "questions", "relations")]
    empty = await db.scalars(
        select(OntologyVersion.id).where(
            OntologyVersion.id.in_({p.ontology_version_id for p in labeling}),
            *(func.coalesce(func.jsonb_array_length(part), 0) == 0 for part in parts),
        )
    )
    versions = set(empty)
    return [p.id for p in labeling if p.ontology_version_id in versions]


async def _on_one_page(db: AsyncSession, projects: Sequence[Project]) -> set[uuid.UUID]:
    """Return the projects whose items can be answered many at a time.

    The rule is that of whyNoGrid in the web app, which also says why a project cannot.
    """
    small = [p for p in projects if p.modality in (Modality.IMAGE, Modality.TEXT)]
    classes = OntologyVersion.label_schema["classes"]
    rows = await db.execute(
        select(OntologyVersion.id, OntologyVersion.label_schema["questions"]).where(
            OntologyVersion.id.in_({p.ontology_version_id for p in small}),
            func.coalesce(func.jsonb_array_length(classes), 0) == 0,
        )
    )

    def fits(q: dict[str, Any]) -> bool:
        has_choices = q["type"] in ("boolean", "rating") or bool(q.get("options"))
        return has_choices and q.get("scope", "item") == "item" and not q.get("explain")

    good = {
        version
        for version, questions in rows
        if any(fits(q) for q in questions or [])
        and all(fits(q) or not q.get("required") for q in questions)
    }
    return {p.id for p in small if p.ontology_version_id in good}


# --- Routes ------------------------------------------------------------------------------


@router.get("/me/work")
async def list_my_work(
    caller: Me_, db: Db, org_id: Annotated[uuid.UUID | None, Query()] = None
) -> list[MyWork]:
    """List the projects the caller can work on and what waits for them, newest first."""
    visible = await projects_of(db, caller, org_id)
    projects = [(p, can) for p, can in visible if can & {P.TASK_ANNOTATE, P.TASK_REVIEW}]
    waiting = await _waiting(db, caller.user, projects)
    for project_id in await _with_nothing_to_label(db, [p for p, _ in projects]):
        waiting[project_id] |= _NOTHING_WAITS
    up_next = await looks(db, {id: found.pop("up_next") for id, found in waiting.items()})
    priorities = await _priorities(db, [p.id for p, _ in projects])
    pageable = await _on_one_page(db, [p for p, _ in projects])
    return [
        MyWork(
            project_name=project.name,
            org_id=project.org_id,
            modality=Modality(project.modality),
            can_annotate=P.TASK_ANNOTATE in permissions,
            can_review=P.TASK_REVIEW in permissions,
            priority=priorities[project.id],
            many_at_a_time=P.TASK_ANNOTATE in permissions and project.id in pageable,
            up_next=up_next[project.id],
            **waiting[project.id],
        )
        for project, permissions in projects
    ]


@router.get("/orgs/{org_id}/projects")
async def list_projects(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)],
    db: Db,
    archived: bool = False,
) -> list[ProjectOut]:
    """List the projects the caller can see, newest first: those in use, or the archived ones."""
    sees_all = grant.can(P.PROJECTS_ALL)
    query = (
        select(Project, ProjectMember)
        .outerjoin(
            ProjectMember,
            and_(ProjectMember.project_id == Project.id, ProjectMember.user_id == grant.user.id),
        )
        .where(
            Project.org_id == grant.org_id,
            Project.deleted_at.is_(None),
            Project.archived_at.is_not(None) if archived else Project.archived_at.is_(None),
        )
        .order_by(Project.id.desc())
        .options(defer(Project.instructions))
    )
    if not sees_all:
        query = query.where(ProjectMember.user_id.is_not(None))
    rows = (await db.execute(query)).all()
    # The same rule as in access.py: seeing every project comes before a role in one of them.
    roles = [grant.role if sees_all else member.role or grant.role for _, member in rows]
    return await _project_outs(db, [(row.Project, r) for row, r in zip(rows, roles, strict=True)])


@router.post("/orgs/{org_id}/projects", status_code=201)
async def create_project(
    body: ProjectIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.PROJECT_CREATE)],
    db: Db,
) -> ProjectDetail:
    """Create a project. The caller becomes a member, and so do the people given."""
    dataset = (
        await _dataset_with(db, grant, body.dataset_id, body.modality) if body.dataset_id else None
    )
    if body.workflow.talk and body.modality != Modality.CHAT:
        raise Problem(422, "invalid", "People talk with models only in projects of chats")
    await talking.check_speakers(db, grant.org_id, body.workflow)
    version = await _version_for(db, grant, body)
    schema = LabelSchema.model_validate(version.label_schema)
    _check_kinds(schema, body.modality)
    _check_tags(schema, body.workflow)
    project = Project(
        id=new_id(),
        org_id=grant.org_id,
        name=body.name,
        description=body.description,
        modality=body.modality,
        ontology_version_id=version.id,
        instructions=body.instructions,
        workflow=body.workflow.model_dump(mode="json"),
        created_by=grant.user.id,
    )
    db.add(project)
    await db.flush()
    db.add(ProjectMember(project_id=project.id, user_id=grant.user.id))
    record(db, grant.org_id, grant.caller, "project.created", project, name=project.name)
    await db.flush()
    by_role: dict[str | None, list[uuid.UUID]] = {}
    for member in body.members:
        if member.user_id != grant.user.id:
            by_role.setdefault(member.role, []).append(member.user_id)
    for role, user_ids in by_role.items():
        await add_members(db, grant, project, user_ids, role)
    if body.invited:
        await _expect(db, grant, project, body.invited)
    if body.topics:
        dataset = await _dataset_of(db, grant, body.name, body.topics)
    if dataset:
        batch = Batch(project_id=project.id, name=dataset.name, created_by=grant.user.id)
        items = body.items or ToLabel(filter=ItemFilter())
        await _new_batch(db, project, dataset, batch, items)
    await db.commit()
    found = await permissions_in(db, grant.caller, grant.org_id, project.id)
    assert found is not None  # they were just added
    return await _detail(db, project, *found)


async def _expect(
    db: AsyncSession, grant: Grant[Organization], project: Project, emails: Sequence[str]
) -> None:
    """Let invited people join a project when they accept, or now if they have accepted."""
    waiting = await db.scalars(
        select(Invitation)
        .where(
            Invitation.org_id == grant.org_id,
            Invitation.email.in_(emails),
            Invitation.accepted_at.is_(None),
        )
        .order_by(Invitation.id)
        .with_for_update()
    )
    for invitation in waiting:
        invitation.project_ids = [*invitation.project_ids, str(project.id)]
    # Accepting locks the invitation too, so whoever is missing above is a member by now.
    here = await db.scalars(
        select(User.id)
        .join(Membership, Membership.user_id == User.id)
        .where(Membership.org_id == grant.org_id, User.email.in_(emails))
    )
    for user_id in here.all():
        if user_id != grant.user.id:
            await _set_member(db, grant, project, user_id, None)


def _check_kinds(schema: LabelSchema, modality: Modality) -> None:
    """Refuse a schema whose classes can all not be marked on this kind of data."""
    able = KINDS_OF[modality]
    marked = [c for c in schema.classes if c.kinds]
    if marked and not any(set(able) & set(c.kinds) for c in marked):
        raise Problem(
            422,
            "kinds_do_not_fit",
            f"{PLURAL[modality].capitalize()} are marked with {', '.join(able)}. "
            f"The class “{marked[0].name}” has only {', '.join(marked[0].kinds)}",
        )


def _check_tags(schema: LabelSchema, workflow: Workflow) -> None:
    """Refuse tags that stand for an answer nobody can give."""
    options = {f"{q.id}:{o.id}" for q in schema.questions if q.scope == "item" for o in q.options}
    for tag, answer in workflow.answers_from_tags.items():
        if answer not in options:
            raise Problem(
                422,
                "no_such_option",
                f"The tag “{tag}” stands for {answer}, which no question about an item "
                "offers. Give the id of a question, a colon, and the id of one of its options",
            )


async def _dataset_of(
    db: AsyncSession, grant: Grant[Organization], name: str, topics: list[str]
) -> Dataset:
    """Make a dataset of topics to talk about."""
    if not grant.can(P.DATA_WRITE):
        raise Problem(403, "forbidden", "Choose a dataset with topics: your role cannot add data")
    dataset = Dataset(org_id=grant.org_id, name=name, created_by=grant.user.id)
    db.add(dataset)
    await db.flush()
    record(db, grant.org_id, grant.caller, "dataset.created", dataset, name=dataset.name)
    digits = len(str(len(topics)))
    rows = [
        ItemIn(key=f"Conversation {n:0{digits}}", content={"topic": topic})
        for n, topic in enumerate(topics, 1)
    ]
    await add_items(db, dataset, rows)
    return dataset


async def _version_for(
    db: AsyncSession, grant: Grant[Organization], body: ProjectIn
) -> OntologyVersion:
    """Return the label schema version a new project uses, publishing the one it brought."""
    if body.label_schema is None:
        version = await db.scalar(
            select(OntologyVersion)
            .join(Ontology, Ontology.id == OntologyVersion.ontology_id)
            .where(OntologyVersion.id == body.ontology_version_id, Ontology.org_id == grant.org_id)
        )
        if version is None:
            raise Problem(404, "not_found", "Label schema version not found")
        return version
    if not grant.can(P.ONTOLOGY_WRITE):
        raise Problem(
            403, "forbidden", "Choose an existing label schema: your role cannot create new ones"
        )
    ontology = Ontology(id=new_id(), org_id=grant.org_id, name=body.name, latest_version=1)
    db.add(ontology)
    await db.flush()
    version = OntologyVersion(
        id=new_id(),
        ontology_id=ontology.id,
        version=1,
        label_schema=body.label_schema.model_dump(mode="json"),
        created_by=grant.user.id,
    )
    db.add(version)
    await db.flush()
    record(db, grant.org_id, grant.caller, "ontology.published", ontology, version=1)
    return version


@router.get("/projects/{project_id}")
async def get_project(
    grant: Annotated[Grant[Project], allow(Project, P.MEMBER)], db: Db
) -> ProjectDetail:
    """Return a project with its settings."""
    return await _detail(db, grant.row, grant.role, grant.permissions)


@router.get("/projects/{project_id}/fields")
async def list_fields(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> list[str]:
    """Return the names of the metadata that the first thousand items of a project have."""
    some = select(Task.item_id).where(Task.project_id == grant.row.id).limit(1000)
    name = func.jsonb_object_keys(Item.meta).label("name")
    names = select(name).where(Item.id.in_(some)).distinct().order_by(name).limit(200)
    return list(await db.scalars(names))


@router.patch("/projects/{project_id}")
async def update_project(
    body: ProjectPatch, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> ProjectDetail:
    """Change a project. Fields that are left out stay as they are.

    Most workflow changes apply to work submitted from now on. A new labels_per_item also
    changes tasks that are open, moments later in a job:

    - Tasks nobody has started simply ask for the new number of people.
    - Tasks somebody works on or has labeled ask for the new number too, when they do not have
      more than that already. Labels people made and work they hold are never thrown away, so
      a task with more is complete once those who hold it submit. When nobody holds it, it is
      complete at once and goes to review or is done, as the workflow says.
    - Tasks in review, done or skipped stay as they are. When one is reopened, it asks for as
      many labels as it did before.
    - Tasks that wait for more people because the first ones disagreed follow a new ask_more in
      the same way. With 0 they go to a reviewer at once.
    """
    project = grant.row
    before = work.workflow_of(project)
    changed: dict[str, Any] = {}
    if body.name is not None and body.name != project.name:
        changed["name"] = [project.name, body.name]
        project.name = body.name
    if "description" in body.model_fields_set and body.description != project.description:
        changed["description"] = [project.description, body.description]
        project.description = body.description
    if body.instructions is not None and body.instructions != project.instructions:
        changed["instructions"] = True  # too long to repeat in the audit log
        project.instructions = body.instructions
    if body.archived is not None and body.archived != (project.archived_at is not None):
        changed["archived"] = body.archived
        project.archived_at = datetime.now(UTC) if body.archived else None
    workflow = before
    if body.workflow is not None:
        sent = body.workflow.model_dump(exclude_unset=True)
        workflow = Workflow.model_validate(before.model_dump() | sent)
    if workflow != before:
        if (workflow.talk is None) != (before.talk is None):
            raise Problem(
                409,
                "decided_at_the_start",
                "Whether people talk with models is decided when a project is made. Make a new one",
            )
        await talking.check_speakers(db, grant.org_id, workflow)
        if workflow.answers_from_tags != before.answers_from_tags:
            _check_tags((await work.checker_for(db, project)).schema, workflow)
        old, new = before.model_dump(mode="json"), workflow.model_dump(mode="json")
        changed["workflow"] = {k: [old[k], new[k]] for k in new if old[k] != new[k]}
        project.workflow = new
        await db.flush()
        if changed["workflow"].keys() & {"labels_per_item", "ask_more"}:
            bulk.start_workflow_change(db, project, grant.user.id)
    if changed:
        record(db, grant.org_id, grant.caller, "project.updated", project, changed=changed)
        await db.commit()
    return await _detail(db, project, grant.role, grant.permissions)


@router.delete("/projects/{project_id}", status_code=204)
async def delete_project(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
    confirm: Annotated[str, Query(description="The name of the project")],
    with_datasets: Annotated[
        bool, Query(description="Also delete its datasets that no other project labels")
    ] = False,
) -> None:
    """Delete a project with its labels.

    Datasets stay, unless with_datasets asks for those that no other project labels. An example
    project takes the dataset and the label schema along that came with it, when nothing else
    uses them.
    """
    if confirm != grant.row.name:
        raise Problem(
            422,
            "wrong_name",
            f"To delete this project, confirm with its exact name: {grant.row.name}",
        )
    project, schema = grant.row, None
    is_sample = project.id in await _samples_in(db, [grant.org_id])
    if is_sample:
        schema = await _schema_of_sample(db, grant)
    for dataset in await _only_here(db, grant) if with_datasets or is_sample else ():
        # A sample is added in one transaction, so what came with it has the same time.
        if with_datasets or dataset.created_at == project.created_at:
            purge.remove(db, dataset, grant.caller)
    purge.remove(db, project, grant.caller, schema)
    await db.commit()


@router.get("/projects/{project_id}/own-datasets")
async def list_own_datasets(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> list[DatasetOfProject]:
    """List the datasets that no other project labels, if the caller may delete them."""
    return [DatasetOfProject.model_validate(d) for d in await _only_here(db, grant)]


async def _only_here(db: AsyncSession, grant: Grant[Project]) -> Sequence[Dataset]:
    """Return the datasets that only this project labels, if the caller may delete them.

    A role in a project says nothing about data, so what counts here is the organization role.
    """
    found = await permissions_in(db, grant.caller, grant.org_id)
    if found is None or P.DATA_WRITE not in found[1]:
        return []
    others = exists().where(
        ProjectDataset.dataset_id == Dataset.id,
        ProjectDataset.task_count > 0,
        Project.id == ProjectDataset.project_id,
        Project.id != grant.row.id,
        Project.deleted_at.is_(None),
    )
    query = select(Dataset).where(
        Dataset.id.in_(datasets_of(grant.row.id)), Dataset.deleted_at.is_(None), ~others
    )
    return (await db.scalars(query.order_by(Dataset.name))).all()


async def _schema_of_sample(db: AsyncSession, grant: Grant[Project]) -> Ontology | None:
    """Return the label schema that came with a sample, unless another project uses it."""
    found = await permissions_in(db, grant.caller, grant.org_id)
    if found is None or P.ONTOLOGY_WRITE not in found[1]:
        return None
    version = await db.get_one(OntologyVersion, grant.row.ontology_version_id)
    schema = await db.get_one(Ontology, version.ontology_id)
    versions = select(OntologyVersion.id).where(OntologyVersion.ontology_id == schema.id)
    exported = select(Export.project_id).where(Export.ontology_version_id.in_(versions))
    others = exists().where(
        Project.id != grant.row.id,
        Project.deleted_at.is_(None),
        or_(Project.ontology_version_id.in_(versions), Project.id.in_(exported)),
    )
    is_own = schema.created_at == grant.row.created_at and not await db.scalar(select(others))
    return schema if is_own else None


async def _step_to(db: AsyncSession, project: Project, ontology_version_id: uuid.UUID) -> Step:
    """Return the way of a project to a version, or refuse one of another label schema."""
    old = await db.get_one(OntologyVersion, project.ontology_version_id)
    new = await db.get(OntologyVersion, ontology_version_id)
    if new is None or new.ontology_id != old.ontology_id:
        ontology = await db.get_one(Ontology, old.ontology_id)
        raise Problem(
            404,
            "not_found",
            f"That is not a version of “{ontology.name}”, the label schema of this project",
        )
    return Step(old, new, [project.id])


@router.get("/projects/{project_id}/ontology/{ontology_version_id}")
async def preview_version(
    ontology_version_id: uuid.UUID,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
    moves: Moves = None,
) -> SchemaMove:
    """Say what moving to another version of the label schema changes, without doing it."""
    step = await _step_to(db, grant.row, ontology_version_id)
    return await _preview(db, step.new, [step], moves)


async def _preview(
    db: AsyncSession, new: OntologyVersion, steps: Sequence[Step], moves: Sequence[str] | None
) -> SchemaMove:
    """Say what these steps to a version change, for all their projects together."""
    able = [await step.takers(db) for step in steps]
    common = schema_moves.common_takers(able)
    chosen = relabel.parse(moves or [])
    relabel.require_takers(common, chosen)
    changes: dict[tuple[str, str], MoveChange] = {}
    misfits = 0
    for step, own in zip(steps, able, strict=True):
        misfits += await step.misfits(db, {p: to for p, to in chosen.items() if p in own})
        for change in await with_counts(db, step.changes, step.project_ids):
            # Projects at different versions can lose the same class. That is one thing to decide.
            if same := changes.get((change.kind, change.path)):
                same.label_count += change.label_count
                same.exact &= change.exact
                continue
            takers = [Taker.model_validate(t) for t in common.get(change.path, [])]
            changes[change.kind, change.path] = MoveChange(**change.model_dump(), takers=takers)
    return SchemaMove(version=new.version, changes=list(changes.values()), misfits=misfits)


@router.post("/projects/{project_id}/ontology/{ontology_version_id}")
async def move_to_version(
    ontology_version_id: uuid.UUID,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
    confirm: Annotated[
        bool, Query(description="Move even when some labels do not fit the version")
    ] = False,
    moves: Moves = None,
) -> ProjectDetail:
    """Label with another version of the label schema from now on.

    When labels do not fit that version, nothing changes and the answer is 409 with the code
    labels_do_not_fit and a message that says how many. Send the request again with
    confirm=true to move anyway: those labels stay as they are until somebody changes them.

    With moves, labels of what is gone go to another class or option, also those of finished
    tasks, which stay finished.
    """
    project = grant.row
    step = await _step_to(db, project, ontology_version_id)
    if step.new.id != step.old.id:
        chosen = relabel.parse(moves or [])
        await schema_moves.move(db, project, step, grant.caller, chosen, confirm=confirm)
        await db.commit()
    return await _detail(db, project, grant.role, grant.permissions)


class LanesIn(In):
    """How the recordings of a project are shown."""

    lanes: list[Lane] = Field(
        max_length=256, description="From top to bottom. Empty for every channel as it is"
    )


@router.put("/projects/{project_id}/lanes")
async def set_lanes(
    body: LanesIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> ProjectDetail:
    """Say which channels people see in the recordings of a project, and with which filters.

    That belongs to the label schema, so it becomes the next version of it, and the project labels
    with that from now on. Labels stay as they are.
    """
    await db.refresh(grant.row, with_for_update=True)
    project = grant.row
    new = await publish_lanes(db, project.ontology_version_id, body.lanes, grant.caller)
    await db.flush()
    if new.id != project.ontology_version_id:
        step = await _step_to(db, project, new.id)
        await schema_moves.move(db, project, step, grant.caller, {}, confirm=True)
    await db.commit()
    return await _detail(db, project, grant.role, grant.permissions)


async def _steps_of_all(
    db: AsyncSession, grant: Grant[Ontology], ontology_version_id: uuid.UUID
) -> tuple[OntologyVersion, list[Step]]:
    """Return a version, and the way to it of all projects that the caller can move there."""
    new = await db.get(OntologyVersion, ontology_version_id)
    if new is None or new.ontology_id != grant.row.id:
        raise Problem(404, "not_found", f"That is not a version of “{grant.row.name}”")
    earlier = await db.scalars(
        select(OntologyVersion.id).where(
            OntologyVersion.ontology_id == grant.row.id, OntologyVersion.version < new.version
        )
    )
    known = set(earlier)
    projects = [
        project
        for project, permissions in await projects_of(db, grant.caller, grant.org_id)
        if project.ontology_version_id in known and P.PROJECT_MANAGE in permissions
    ]
    return new, await schema_moves.steps_to(db, new, projects)


@router.get("/ontologies/{ontology_id}/versions/{ontology_version_id}/projects")
async def preview_version_of_all(
    ontology_version_id: uuid.UUID,
    grant: Annotated[Grant[Ontology], allow(Ontology, P.DATA_READ)],
    db: Db,
    moves: Moves = None,
) -> SchemaMove:
    """Say what changes when all projects at an earlier version move to this one.

    That are those that the caller manages, without archived ones. All numbers are sums.
    """
    new, steps = await _steps_of_all(db, grant, ontology_version_id)
    return await _preview(db, new, steps, moves)


@router.post("/ontologies/{ontology_id}/versions/{ontology_version_id}/projects", status_code=202)
async def move_all_to_version(
    ontology_version_id: uuid.UUID,
    grant: Annotated[Grant[Ontology], allow(Ontology, P.DATA_READ)],
    db: Db,
    confirm: Annotated[
        bool, Query(description="Move even when some labels do not fit the version")
    ] = False,
    moves: Moves = None,
) -> JobOut:
    """Move all projects at an earlier version to this one, as a job.

    The same rules hold as for one project, and one answer counts for all. The result of the
    job has how many moved, and the id of each project that did not, with the reason.
    """
    new, steps = await _steps_of_all(db, grant, ontology_version_id)
    if not steps:
        message = f"No project that you manage labels with a version before {new.version}"
        raise Problem(409, "nothing_to_move", message)
    if moves or not confirm:
        chosen = relabel.parse(moves or [])
        able = [await step.takers(db) for step in steps]
        relabel.require_takers(schema_moves.common_takers(able), chosen)
        left, misfits = [], 0
        for step, own in zip(steps, able, strict=True):
            mine = {path: to for path, to in chosen.items() if path in own}
            left += step.left(mine)
            misfits += 0 if confirm else await step.misfits(db, mine)
        if misfits:
            message = schema_moves.misfit_message(misfits, new.version, left)
            raise Problem(409, "labels_do_not_fit", message)
    payload = {
        "version_id": str(new.id),
        "project_ids": [str(i) for step in steps for i in step.project_ids],
        "moves": moves or [],
        "confirm": confirm,
    }
    job = enqueue(
        db, schema_moves.MOVE, payload, org_id=grant.org_id, created_by=grant.user.id, priority=10
    )
    await db.commit()
    await db.refresh(job)
    return JobOut.model_validate(job)


@router.get("/projects/{project_id}/ontology")
async def get_schema_news(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> SchemaNews:
    """Say what the last change of the label schema added, and what was finished before."""
    project = grant.row
    versions = await db.scalar(tasklist.last_schema_change(project.id, AuditEvent.detail))
    now = await db.get_one(OntologyVersion, project.ontology_version_id)
    was = await db.scalar(
        select(OntologyVersion).where(
            OntologyVersion.ontology_id == now.ontology_id,
            OntologyVersion.version == (versions or {}).get("versions", [None])[0],
        )
    )
    if was is None:
        return SchemaNews(added=[], finished_before=0)
    before, after = (LabelSchema.model_validate(v.label_schema) for v in (was, now))
    known = {x.id for x in (*before.classes, *before.questions)}
    added = [title_of(x) for x in (*after.markable, *after.questions) if x.id not in known]
    chosen = TaskFilter(before_schema_change=True)
    counts = await count_tasks(db, tasklist.conditions(project.id, chosen)) if added else None
    return SchemaNews(added=added, finished_before=counts.total if counts else 0)


async def _open_tasks(db: AsyncSession, project_id: uuid.UUID) -> dict[uuid.UUID, int]:
    """Return how many tasks each person in a project has open or was given."""
    held = await db.execute(
        select(Assignment.user_id, func.count(Assignment.task_id.distinct()))
        .where(
            Assignment.project_id == project_id,
            Assignment.user_id.is_not(None),
            Assignment.state.in_(work.OPEN),
        )
        .group_by(Assignment.user_id)
    )
    return {user_id: n for user_id, n in held if user_id}


@router.get("/projects/{project_id}/members")
async def list_project_members(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> list[ProjectMemberOut]:
    """List the people added to a project. Others may see it because their role opens them all.

    Empty for somebody who has no part in the work, such as a customer.
    """
    if only_looks(grant.permissions):
        return []
    rows = await db.execute(
        select(User, ProjectMember.role, Membership.role.label("org_role"))
        .join(ProjectMember, ProjectMember.user_id == User.id)
        .join(Membership, and_(Membership.user_id == User.id, Membership.org_id == grant.org_id))
        .where(ProjectMember.project_id == grant.row.id)
        .order_by(func.lower(User.name), User.id)
    )
    open_tasks = await _open_tasks(db, grant.row.id)
    return [
        ProjectMemberOut(
            user=UserRef.model_validate(user),
            role=role,
            org_role=org_role,
            open_tasks=open_tasks.get(user.id, 0),
        )
        for user, role, org_role in rows
    ]


@router.post("/projects/{project_id}/members", status_code=204)
async def add_project_members(
    body: ProjectMembersIn,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
) -> None:
    """Add members of the organization to a project. Those who are in it stay as they are."""
    await add_members(db, grant, grant.row, body.user_ids, body.role)
    await db.commit()


async def add_members(
    db: AsyncSession,
    grant: Grant[Any],
    project: Project,
    user_ids: Sequence[uuid.UUID],
    role: str | None,
) -> None:
    """Add people to a project, with a role in it or the one they have. The caller commits."""
    known = select(User.id, User.name, User.email, Membership.role).join(
        Membership, and_(Membership.user_id == User.id, Membership.org_id == grant.org_id)
    )
    members = (await db.execute(known.where(User.id.in_(user_ids)))).all()
    if len(members) != len(set(user_ids)):
        raise Problem(
            404, "not_found", "One of these people is not in the organization. Invite them first"
        )
    if role is not None:
        await accounts.require_grantable(db, grant, role)
        roles = await all_roles(db, grant.org_id)
        if seeing := [m.name for m in members if P.PROJECTS_ALL in roles.get(m.role, ())]:
            raise Problem(
                409,
                "role_has_no_effect",
                f"The role of {', '.join(seeing[:3])} in the organization covers every project. "
                "Change that role instead",
            )
    rows = [{"project_id": project.id, "user_id": m.id, "role": role} for m in members]
    added = insert(ProjectMember).values(rows).on_conflict_do_nothing()
    new = set(await db.scalars(added.returning(ProjectMember.user_id)))
    if emails := [m.email for m in members if m.id in new]:
        detail = {"emails": emails, "role": role}
        record(db, grant.org_id, grant.caller, "project.member_set", project, **detail)


@router.put("/projects/{project_id}/members/{user_id}")
async def put_project_member(
    user_id: uuid.UUID,
    body: ProjectMemberIn,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
) -> ProjectMemberOut:
    """Add a member of the organization to a project, or change their role in it.

    When the new role cannot do work the person has open, that work returns to the queue.
    """
    member = await _set_member(db, grant, grant.row, user_id, body.role)
    await db.commit()
    return member


async def _set_member(
    db: AsyncSession, grant: Grant[Any], project: Project, user_id: uuid.UUID, role: str | None
) -> ProjectMemberOut:
    """Add somebody to a project or change their role in it. The caller commits."""
    user, membership = (
        await db.get(User, user_id),
        await db.get(Membership, (grant.org_id, user_id)),
    )
    if user is None or membership is None:
        raise Problem(
            404, "not_found", "This person is not in the organization. Invite them to it first"
        )
    permissions = await role_permissions(db, grant.org_id, membership.role)
    if role is not None:
        await accounts.require_grantable(db, grant, role)
        if P.PROJECTS_ALL in permissions:
            raise Problem(
                409,
                "role_has_no_effect",
                f"{user.name} is {membership.role} in the organization, which covers every "
                "project. Change that role instead",
            )
        permissions = await role_permissions(db, grant.org_id, role)
    row = insert(ProjectMember).values(project_id=project.id, user_id=user_id, role=role)
    await db.execute(
        row.on_conflict_do_update(index_elements=["project_id", "user_id"], set_={"role": role})
    )
    if lost := [stage for stage, needed in bulk.NEEDED_FOR.items() if needed not in permissions]:
        await work.unassign_person(db, user_id, [project.id], lost)
    record(
        db,
        grant.org_id,
        grant.caller,
        "project.member_set",
        project,
        user_id=str(user_id),
        email=user.email,
        role=role,
    )
    return ProjectMemberOut(
        user=UserRef.model_validate(user),
        role=role,
        org_role=membership.role,
        open_tasks=(await _open_tasks(db, project.id)).get(user_id, 0),
    )


@router.get("/projects/{project_id}/members/{user_id}/open-work")
async def get_open_work_in_project(
    user_id: uuid.UUID, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> OpenWork:
    """Return what a person has open in a project, and who can go on with it when they leave."""
    return await open_work(db, grant.org_id, user_id, [grant.row.id])


@router.delete("/projects/{project_id}/members/{user_id}", status_code=204)
async def remove_project_member(
    user_id: uuid.UUID,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
    give_to: Annotated[
        uuid.UUID | None, Query(description="Who gets their open tasks, instead of the queue")
    ] = None,
) -> None:
    """Remove a person from a project. Their open tasks return to the queue, their labels stay."""
    member = await db.get(ProjectMember, (grant.row.id, user_id))
    if member is None:
        raise Problem(404, "not_found", "This person was not added to the project")
    await db.delete(member)
    let_go = await leaving.let_go(db, user_id, [grant.row.id], give_to=give_to, by=grant.user.id)
    user = await db.get_one(User, user_id)
    record(
        db,
        grant.org_id,
        grant.caller,
        "project.member_removed",
        grant.row,
        user_id=str(user_id),
        email=user.email,
        returned_tasks=let_go.returned,
        **({"given_tasks": let_go.given, "given_to": str(give_to)} if give_to else {}),
    )
    await db.commit()


@router.get("/projects/{project_id}/names")
async def list_names(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> list[NameOut]:
    """List who labeled this project elsewhere and is only a name here, most tasks first."""
    tasks = func.count(Assignment.task_id.distinct())
    rows = await db.execute(
        select(User.id, User.name, tasks.label("tasks"))
        .join(Assignment, Assignment.user_id == User.id)
        .where(
            Assignment.project_id == grant.row.id,
            User.named_in.is_not(None),
            User.member_id.is_(None),
        )
        .group_by(User.id)
        .order_by(tasks.desc(), User.name)
    )
    return [NameOut.model_validate(row) for row in rows]


@router.put("/projects/{project_id}/names/{name_id}")
async def put_name(
    name_id: uuid.UUID,
    body: NameIn,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
) -> NameResult:
    """Say which member a name is. What came under it in all projects becomes the member's.

    Labels that later files have under this name are theirs too. Where the member labeled the
    same task here, both stay as they are. They are added to the project. This cannot be undone.
    """
    credited = await name_is(db, grant.org_id, name_id, body.user_id)
    await add_members(db, grant, grant.row, [body.user_id], role=None)
    name, member = await db.get_one(User, name_id), await db.get_one(User, body.user_id)
    record(
        db,
        grant.org_id,
        grant.caller,
        "project.name_is",
        grant.row,
        called=name.name,
        user_id=str(member.id),
        email=member.email,
        tasks=credited.tasks,
    )
    await db.commit()
    return NameResult(tasks=credited.tasks, left=credited.left)


@router.get("/projects/{project_id}/batches")
async def list_batches(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> list[BatchOut]:
    """List batches, newest first."""
    query = select(Batch).where(Batch.project_id == grant.row.id).order_by(Batch.id.desc())
    return await _batch_outs(db, (await db.scalars(query)).all())


@router.post("/projects/{project_id}/batches", status_code=201)
async def create_batch(
    body: BatchIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> BatchOut:
    """Add items to a project. Items it already has are left alone.

    A job adds the tasks. Its result says how many were added, and how many items were left out
    because they are already_there, failed to open, or are of another_kind, by kind.
    """
    project = grant.row
    dataset = await _dataset_with(db, grant, body.dataset_id, project.modality)
    batch = Batch(
        id=new_id(),
        project_id=project.id,
        name=body.name,
        priority=body.priority,
        due_at=body.due_at,
        created_by=grant.user.id,
    )
    await _new_batch(db, project, dataset, batch, body.items)
    record(db, grant.org_id, grant.caller, "batch.created", batch, name=batch.name)
    await db.commit()
    [out] = await _batch_outs(db, [batch])
    return out


@router.patch("/batches/{batch_id}")
async def update_batch(
    body: BatchPatch, grant: Annotated[Grant[Batch], allow(Batch, P.PROJECT_MANAGE)], db: Db
) -> BatchOut:
    """Change a batch. A new priority applies to its open tasks at once.

    In a large batch a job does that, which is then the job of the answer.
    """
    batch, project = grant.row, grant.project
    assert project is not None
    changed = body.model_dump(mode="json", exclude_unset=True)
    if body.name is not None:
        batch.name = body.name
    if "due_at" in body.model_fields_set:
        batch.due_at = body.due_at
    job = None
    if body.priority is not None and body.priority != batch.priority:
        batch.priority = body.priority
        await db.flush()  # tasks that are being added wait for this and use the new priority
        states = [TaskState.TODO, TaskState.REVIEW]
        edit = TasksEdit(
            filter=TaskFilter(batch_id=batch.id, states=states),
            action="prioritize",
            priority=body.priority,
        )
        job = (await bulk.edit_tasks(db, project, edit, grant.user.id)).job
    record(db, grant.org_id, grant.caller, "batch.updated", batch, changed=changed)
    await db.commit()
    [out] = await _batch_outs(db, [batch], job)
    return out


@router.delete("/batches/{batch_id}", status_code=204)
async def delete_batch(
    grant: Annotated[Grant[Batch], allow(Batch, P.PROJECT_MANAGE)], db: Db
) -> None:
    """Remove a batch without tasks. Remove its tasks first, or move them to another batch."""
    if await db.scalar(select(exists().where(Task.batch_id == grant.row.id))):
        raise Problem(409, "not_empty", "This batch has tasks. Remove or move them first")
    record(db, grant.org_id, grant.caller, "batch.deleted", grant.row, name=grant.row.name)
    await db.delete(grant.row)
    await db.commit()


@router.get("/projects/{project_id}/attention")
async def get_attention(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)], db: Db
) -> Attention:
    """Return what needs a decision: work sent back often, disagreement, skips and comments."""
    return await attention_of(db, grant.row, sees_data=await _reads_data(db, grant))


@router.get("/projects/{project_id}/facets")
async def get_project_facets(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> TaskFacets:
    """Return the tags and metadata that the tasks of a project can be filtered by."""
    found = await datasets.find_task_facets(db, grant.row)
    return TaskFacets(
        tags=found.tags,
        metadata=[Facet(field=name, values=values) for name, values in found.metadata.items()],
        numbers=[SignalRange(name=name, **vars(s)) for name, s in found.numbers.items()],
    )


@router.post("/projects/{project_id}/tasks/count")
async def count_chosen_tasks(
    body: TasksChosen, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> TaskCounts:
    """Count tasks by id or filter, by what can still happen to them."""
    if body.filter and body.filter.q:
        newest = select(Task.item_id).where(Task.project_id == grant.row.id)
        await plan_for_words(db, newest.order_by(Task.id.desc()), body.filter.q)
    chosen = bulk.conditions(grant.row.id, body)
    counts = await count_tasks(db, chosen)
    if counts.review and grant.can(P.PROJECT_MANAGE):
        counts.labelers = await tasklist.labelers_of(db, chosen)
    return counts


_STRETCH = 500  # tasks


async def _find_tasks(
    db: AsyncSession, project_id: uuid.UUID, body: TaskQuery
) -> tuple[list[Task], uuid.UUID | None]:
    """Return a page of the tasks that match, and where the next page starts."""
    if words := body.filter.q:
        # Words that many tasks have are found quickly by going through the next ones.
        others = body.filter.model_copy(update={"q": None})
        near = body.model_copy(update={"filter": others, "limit": _STRETCH})
        tasks, more = await _find_tasks(db, project_id, near)
        among = tasklist.mentions(project_id, words, [t.id for t in tasks])
        chosen = set(await db.scalars(select(Task.id).where(among)))
        found = [t for t in tasks if t.id in chosen]
        if len(found) > body.limit or not more:
            page = found[: body.limit]
            return page, page[-1].id if len(found) > body.limit else None
    if body.order != "newest":
        most_first = body.order == "most_labels"
        if body.order == "queue":
            query = tasklist.as_queued(project_id, body.filter, body.after)
        else:
            query = tasklist.by_labels(project_id, body.filter, body.after, most_first=most_first)
        tasks = (await db.scalars(query.limit(body.limit + 1))).all()
        found = list(tasks[: body.limit])
        return found, found[-1].id if len(tasks) > body.limit else None
    query = await tasklist.newest(db, project_id, body.filter, body.after)
    page = PageQuery(after=body.after, limit=body.limit)
    return await page_of(db, query, Task.id, page, newest_first=True)


def _for_reader[Row: TaskRow](grant: Grant[Project], rows: list[Row]) -> list[Row]:
    """Leave out who worked on the tasks when the reader must not know."""
    if grant.hides_names(grant.row):
        for row in rows:
            row.people = []
    return rows


@router.post("/projects/{project_id}/tasks/query")
async def query_tasks(
    body: TaskQuery, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> Page[TaskRow]:
    """List tasks that match a filter: newest first, as people get them, or by their labels."""
    tasks, following = await _find_tasks(db, grant.row.id, body)
    rows = await tasklist.task_rows(db, tasks)
    return Page(items=_for_reader(grant, rows), next=following)


@router.post("/projects/{project_id}/tasks/cards")
async def query_task_cards(
    body: TaskQuery, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> Page[MapItem]:
    """List tasks like tasks/query, each as its item with what people said about it."""
    project = grant.row
    tasks, following = await _find_tasks(db, project.id, body)
    found = await map_items(
        db, project, tasks, {}, blind=grant.hides_names(project), knows_models=grant.knows_models
    )
    await doubts.mark_open(db, project, found.values())
    return Page(items=[found[t.id] for t in tasks], next=following)


@router.post("/projects/{project_id}/tasks/read")
async def read_tasks(
    body: TaskQuery, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> Page[FullTask]:
    """List tasks like tasks/query, each with the content of its item and its final labels.

    For programs that go through a project. Lists for people do not need all of this.
    """
    tasks, following = await _find_tasks(db, grant.row.id, body)
    rows = await tasklist.full_tasks(db, tasks)
    return Page(items=_for_reader(grant, rows), next=following)


@router.post("/projects/{project_id}/tasks/edit")
async def edit_tasks(
    body: TasksEdit, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> TasksEdited:
    """Assign, prioritize, reopen, accept or remove many tasks at once.

    Up to 200 tasks change before the answer. More than that change in a job.
    """
    project = grant.row
    if body.action in ("assign", "give"):
        await _check_people(db, project, body)
    if body.action == "move":
        batch = await db.get(Batch, body.batch_id)
        if batch is None or batch.project_id != project.id:
            raise Problem(404, "not_found", "Batch not found")
    done = await bulk.edit_tasks(db, project, body, grant.user.id)
    if done.changed or done.job:
        what = body.model_dump(mode="json", exclude={"task_ids"}, exclude_defaults=True)
        # A job has only begun, so nobody knows yet how many of them it will change.
        counts = {"matched": done.matched, "changed": done.changed}
        record(db, grant.org_id, grant.caller, "tasks.edited", project, **counts, edit=what)
    await db.commit()
    if done.changed:
        await reports.outdate(project.id, "first_pass")
        await reports.outdate(project.id, "objects")
    return TasksEdited(
        matched=done.matched,
        changed=done.changed,
        left=done.left,
        job=JobOut.model_validate(done.job) if done.job else None,
    )


@router.post("/projects/{project_id}/pieces/count")
async def count_pieces(
    body: TasksChosen, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> CutChoices:
    """Say how many pieces the chosen pictures would make with each size."""
    return await pieces.choices(db, grant.row.id, body)


@router.post("/projects/{project_id}/pieces", status_code=202)
async def cut_pictures(
    body: Cut, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Cut very large pictures into pieces, which are items of their own in the same dataset.

    A job makes them. Each piece gets the labels that it shows a part of. Pieces of a finished
    picture are finished too. The picture leaves the project and stays in the dataset. One that
    somebody else has open, or that waits for a reviewer, is refused.
    """
    if not await _reads_data(db, grant):
        raise Problem(403, "forbidden", "Your role cannot add data to projects")
    project = grant.row
    job = await pieces.start(db, project, body, grant.user.id)
    record(db, grant.org_id, grant.caller, "pictures.cut", project, side=body.side)
    await db.commit()
    return JobOut.model_validate(job)


async def _check_people(db: AsyncSession, project: Project, edit: TasksEdit) -> None:
    """Refuse to assign tasks to people who could not open them."""
    if project.archived_at:
        raise Problem(409, "project_archived", "This project is archived and gives out no tasks")
    able = await who_can(db, project, edit.user_ids, bulk.NEEDED_FOR[edit.stage])
    if edit.action == "give":  # whatever these tasks wait for
        able |= await who_can(db, project, edit.user_ids, P.TASK_REVIEW)
    unable = set(edit.user_ids) - able
    if not unable:
        return
    names = await db.scalars(
        select(User.name)
        .join(Membership, Membership.user_id == User.id)
        .where(Membership.org_id == project.org_id, User.id.in_(unable))
        .order_by(User.name)
    )
    who = ", ".join(names) or "Somebody you chose"
    raise Problem(
        422,
        "cannot_work",
        f"{who} cannot {edit.stage.value} in this project. Add them to it with a role that can",
    )
