"""What several people said about the same items elsewhere, brought in as work of their own.

Each person's labels become an assignment that they submitted, so agreement, doubts, differences
and exports treat them like people who labeled here, and work.decide_all says what that means for
a task. What makes these assignments different is that they have an origin. The totals per day and
person (daily_stats) are about work done here, so nothing is added to them.

People are found by their address. Anybody else becomes a name: a row in users that belongs to the
organization (named_in) and has no membership, no password and no address that anybody could own.
Somebody can say later which member a name is (member_id), or that person joins with the address
that is the name. Then the work under it becomes theirs, and so does what later files have.
"""

import json
import uuid
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Annotated, Any

from pydantic import Field
from sqlalchemy import ColumnElement, func, or_, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import conversations, reports, work
from openannotate_server.errors import Problem
from openannotate_server.labels import Kind
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Membership,
    Project,
    Stage,
    Submission,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.schemas import Out, UserRef

if TYPE_CHECKING:
    from openannotate_server.label_imports import NewLabel, Problems

LISTED = 500  # people in a preview


# --- People ------------------------------------------------------------------------------


class ImportPerson(Out):
    """Somebody whose labels are in a file."""

    name: str = Field(description="What the file calls them")
    items: int = Field(description="Items they labeled, in the part of the file that was read")
    user: UserRef | None = Field(
        description="Who that is here. has_account is false for people who are only a name"
    )


# What requests say about the people in a file.
WhoIsWho = Annotated[
    dict[str, uuid.UUID | None],
    Field(
        max_length=10_000,
        description="Which member somebody in the file is: what the file calls them, and the id of "
        "the member, or null for nobody here. It is remembered for later files, and labels that "
        "came under this name before become the member's. Others are found by their address",
    ),
]


async def find_people(
    db: AsyncSession, org_id: uuid.UUID, names: Collection[str], project_id: uuid.UUID | None = None
) -> dict[str, User]:
    """Return who the people of a file are, as far as that is known.

    Somebody who left the organization is still found when they worked on this project. What
    somebody said about a name counts more than an address.
    """
    ids = {name: _id_of(org_id, name) for name in names}
    belongs = or_(
        select(Membership)
        .where(Membership.user_id == User.id, Membership.org_id == org_id)
        .exists(),
        select(Assignment.id)
        .where(Assignment.user_id == User.id, Assignment.project_id == project_id)
        .exists(),
    )
    known = select(User).where(
        or_(
            User.id.in_(ids.values()),
            User.email.in_([name.lower() for name in names]) & User.named_in.is_(None) & belongs,
        )
    )
    # Whoever says who a name is waits until the labels under it are written, see _become.
    known = known.with_for_update(read=True, key_share=True)
    known = known.execution_options(populate_existing=True)
    # An address, or the id of a name.
    found = {u.id if u.named_in else u.email: u for u in await db.scalars(known)}
    said = {u.member_id for u in found.values() if u.member_id}
    members = {u.id: u for u in await db.scalars(select(User).where(User.id.in_(said)))}
    people = {name: found.get(ids[name]) or found.get(name.lower()) for name in names}
    return {
        name: members[user.member_id] if user.member_id else user
        for name, user in people.items()
        if user
    }


def _id_of(org_id: uuid.UUID, name: str) -> uuid.UUID:
    """Return the id of a name, which is the same in every file of an organization."""
    return uuid.uuid5(org_id, name)


async def _add_names(db: AsyncSession, org_id: uuid.UUID, names: Iterable[str]) -> None:
    """Add names that are not there yet."""
    rows = [
        # Nobody can own an address under .invalid.
        {"id": id_, "email": f"{id_}@name.invalid", "name": name, "named_in": org_id}
        for name in sorted(names)  # so two imports at once never wait for each other
        for id_ in [_id_of(org_id, name)]
    ]
    if rows:
        await db.execute(insert(User).values(rows).on_conflict_do_nothing())


async def _people_called(
    db: AsyncSession, project: Project, names: Collection[str]
) -> dict[str, User]:
    """Return who the people of a file are, adding names that are new."""
    found = await find_people(db, project.org_id, names, project.id)
    if new := set(names) - found.keys():
        await _add_names(db, project.org_id, new)
        found |= await find_people(db, project.org_id, new, project.id)
    return found


async def say_who(
    db: AsyncSession, org_id: uuid.UUID, people: Mapping[str, uuid.UUID | None]
) -> None:
    """Remember which members the people of a file are, and give these the work under their names.

    Raises:
        Problem: 422 when somebody is not a member of the organization.
    """
    if not people:
        return
    wanted = {name.strip(): member_id for name, member_id in people.items()}
    await _need_members(db, org_id, {m for m in wanted.values() if m})
    await _add_names(db, org_id, wanted)
    by_id = {_id_of(org_id, name): member_id for name, member_id in wanted.items()}
    for name in await _hold_names(db, User.id.in_(by_id)):
        if member_id := by_id[name.id]:
            await _become(db, name, member_id)
        else:
            name.member_id = None


async def _need_members(db: AsyncSession, org_id: uuid.UUID, ids: Collection[uuid.UUID]) -> None:
    query = select(Membership.user_id).where(
        Membership.org_id == org_id, Membership.user_id.in_(ids)
    )
    if set(ids) - set(await db.scalars(query)):
        raise Problem(
            422, "not_a_member", "This person is not in the organization. Invite them to it first"
        )


async def _hold_names(db: AsyncSession, which: ColumnElement[bool]) -> Sequence[User]:
    """Return names, always in the same order, and let nobody write labels under them meanwhile."""
    query = select(User).where(User.named_in.is_not(None), which).order_by(User.id)
    query = query.with_for_update().execution_options(populate_existing=True)
    return (await db.scalars(query)).all()


@dataclass(frozen=True)
class Credited:
    """How many tasks became a member's, and how many stay, as the member labeled them too."""

    tasks: int
    left: int


async def name_is(
    db: AsyncSession, org_id: uuid.UUID, name_id: uuid.UUID, member_id: uuid.UUID
) -> Credited:
    """Say which member a name is. The caller commits.

    Raises:
        Problem: 422 when they are not a member of the organization, 404 when there is no such name.
    """
    await _need_members(db, org_id, {member_id})
    names = await _hold_names(db, (User.id == name_id) & (User.named_in == org_id))
    if not names:
        raise Problem(404, "not_found", "There is no such name in this organization")
    return await _become(db, names[0], member_id)


async def greet(db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Give somebody who joins an organization the work that came under their address."""
    email = select(User.email).where(User.id == user_id).scalar_subquery()
    is_theirs = (User.named_in == org_id) & (func.lower(User.name) == email)
    for name in await _hold_names(db, is_theirs & User.member_id.is_(None)):
        await _become(db, name, user_id)


async def _become(db: AsyncSession, name: User, member_id: uuid.UUID) -> Credited:
    """Make a name a member, who gets the work under it.

    Where the member labeled the same task too, both stay as they are. What they only opened goes,
    because nobody should label their own item a second time.
    """
    name.member_id = member_id
    await db.flush()
    who = {"name": name.id, "member": member_id}
    # Tasks are locked before the attempts at them, as everywhere.
    opened = await db.execute(
        text("""
            SELECT own.task_id FROM assignments own
            JOIN assignments a ON a.task_id = own.task_id AND a.stage = own.stage
            WHERE a.user_id = :name AND own.user_id = :member AND own.version = 0
                AND own.state NOT IN ('submitted', 'skipped')
                AND NOT EXISTS (SELECT 1 FROM turns WHERE assignment_id = own.id)
        """),
        who,
    )
    if task_ids := list(opened.scalars()):
        await work.unassign(db, task_ids, user_ids=[member_id])
        await db.execute(
            text("""
                DELETE FROM assignments own USING assignments a
                WHERE own.user_id = :member AND own.task_id = ANY(:tasks) AND own.version = 0
                    AND own.state = 'released' AND a.user_id = :name
                    AND a.task_id = own.task_id AND a.stage = own.stage
            """),
            who | {"tasks": task_ids},
        )
    projects = await db.execute(
        text("SELECT DISTINCT project_id FROM assignments WHERE user_id = :name"), who
    )
    project_ids = list(projects.scalars())
    moved = await db.execute(
        text("""
            UPDATE assignments a SET user_id = :member, updated_at = now()
            WHERE a.user_id = :name AND NOT EXISTS (
                SELECT 1 FROM assignments own WHERE own.task_id = a.task_id
                    AND own.stage = a.stage AND own.user_id = :member
            )
            RETURNING a.task_id
        """),
        who,
    )
    tasks = set(moved.scalars())
    await db.execute(
        text("""
            UPDATE submissions s SET user_id = :member
            WHERE s.project_id = ANY(:projects) AND s.user_id = :name AND NOT EXISTS (
                SELECT 1 FROM assignments a WHERE a.id = s.assignment_id AND a.user_id = :name
            )
        """),
        who | {"projects": project_ids},
    )
    await reports.outdate_all(db, project_ids)
    left = await db.scalar(
        select(func.count(Assignment.task_id.distinct())).where(Assignment.user_id == name.id)
    )
    return Credited(len(tasks), left or 0)


# --- Writing -----------------------------------------------------------------------------


@dataclass
class Answer:
    """What one person said about one item."""

    labels: "list[NewLabel]"
    submitted_at: datetime | None = None
    active_ms: int = 0
    is_final: bool = False
    turns: list[dict[str, Any]] | None = None  # the conversation with models it is about
    is_skipped: bool = False  # they opened it and did not want to label it


Said = tuple[uuid.UUID, str, str]  # the task, who, and whether they labeled or reviewed it
_Place = tuple[uuid.UUID, uuid.UUID, str]  # the same with the id of the person


def _content(labels: Iterable[Any]) -> list[str]:
    """Return labels in a form in which the same ones are equal, whatever their ids and order."""

    def written(label: Any, data: Any) -> str:
        return json.dumps([label.class_id, label.kind, data, label.attributes], sort_keys=True)

    labels = list(labels)
    shown = {str(x.id): written(x, x.data) for x in labels if x.kind != Kind.RELATION}
    for x in labels:
        if x.kind == Kind.RELATION:
            ends = [shown.get(str(x.data[end])) for end in ("source", "target")]
            shown[str(x.id)] = written(x, ends)
    return sorted(shown.values())


class Answers:
    """Writes the answers of people to tasks.

    Sending the same file again changes nothing, and a corrected one replaces what it said before.
    When the file comes back to a person and an item, the labels are added to the first ones.
    """

    def __init__(
        self,
        project: Project,
        origin: str,
        user_id: uuid.UUID | None,
        problems: "Problems",
        *,
        review: bool = True,
    ) -> None:
        self._project, self._origin, self.user_id = project, origin, user_id
        self._problems, self._review = problems, review
        self._people: dict[str, User] = {}
        self._written: dict[_Place, uuid.UUID] = {}
        self.items: Counter[str] = Counter()  # labeled by each person
        self.skips = 0  # items that somebody opened and did not label
        self.tasks: set[uuid.UUID] = set()
        self.changed = 0  # answers that are new or not the same as before

    async def write(
        self, db: AsyncSession, said: dict[Said, Answer], keys: dict[uuid.UUID, str]
    ) -> int:
        """Write answers and decide what they mean for their tasks. Returns the labels in them."""
        if not said:
            return 0
        # Every time, as somebody may have said in the meantime who a name is.
        self._people |= await _people_called(db, self._project, {who for _, who, _ in said})
        tasks = {t.id: t for t in await work.lock_tasks(db, sorted({t for t, _, _ in said}))}
        apart = await self._still_names(db, said)
        wanted: dict[_Place, Answer] = {}
        for (task_id, who, stage), answer in said.items():
            if task_id not in tasks:
                continue
            place = (task_id, self._people[who].id, stage)
            if (task_id, who, stage) in apart:
                place = (task_id, _id_of(self._project.org_id, who), stage)
            if place in wanted:  # two spellings of one address
                wanted[place].labels += answer.labels
                continue
            wanted[place] = answer
            if stage == Stage.ANNOTATE and place not in self._written:
                self.items[who] += not answer.is_skipped
                self.skips += answer.is_skipped
        self.tasks |= {t for t, _, _ in wanted}
        before = await self._before(db, wanted)
        more = {p: self._written[p] for p in wanted if p in self._written}
        fresh = await self._to_write(
            db, {p: a for p, a in wanted.items() if p not in more}, before, keys
        )
        await self._replace(db, tasks, [before[p] for p in fresh if p in before])
        ids = {p: before[p].id if p in before else new_id() for p in fresh}
        if not fresh and not more:  # the same file again
            return sum(len(a.labels) for a in wanted.values())
        await self._save(db, tasks, {ids[p]: (p, answer) for p, answer in fresh.items()})
        await conversations.bring_in(db, {ids[p]: a.turns for p, a in fresh.items() if a.turns})
        await work.add_labels(
            db,
            self._project.id,
            [(i, p[0], wanted[p].labels) for p, i in {**ids, **more}.items()],
        )
        self._written |= ids
        self.changed += len(fresh)
        finals = {p[0]: ids[p] for p, answer in fresh.items() if answer.is_final}
        await self._accept(db, finals)
        touched = {p[0] for p in (*fresh, *more)}
        if touched:
            await db.flush()
            await self._open_again(db, [p[0] for p, a in fresh.items() if not a.is_skipped])
            current = await work.lock_tasks(db, sorted(touched))
            await work.decide_all(db, self._project, current, review=self._review)
            await self._set_aside(db, {p[0] for p, answer in fresh.items() if answer.is_skipped})
        return sum(len(a.labels) for a in wanted.values())

    async def _still_names(self, db: AsyncSession, said: Iterable[Said]) -> set[Said]:
        """Return the answers that stay under a name, although it is known who that is.

        That is so when the member has other labels for the same item: those they made here before
        somebody said who the name is, or under another name in the same file.
        """
        org_id = self._project.org_id
        names = {
            _id_of(org_id, who): who
            for who in {who for _, who, _ in said}
            if self._people[who].has_account and self._people[who].email != who.lower()
        }
        if not names:
            return set()
        query = select(Assignment.task_id, Assignment.user_id, Assignment.stage).where(
            Assignment.user_id.in_(names), Assignment.task_id.in_({t for t, _, _ in said})
        )
        apart = {(t, names[u], s) for t, u, s in await db.execute(query) if u}
        taken: dict[_Place, str] = {}
        for task_id, who, stage in sorted(said, key=lambda one: _id_of(org_id, one[1]) in names):
            if (task_id, who, stage) not in apart:
                place = (task_id, self._people[who].id, stage)
                if taken.setdefault(place, who).casefold() != who.casefold():
                    apart.add((task_id, who, stage))
        return apart

    async def _before(
        self, db: AsyncSession, places: Collection[_Place]
    ) -> dict[_Place, Assignment]:
        """Return the work these people have on these tasks already."""
        query = select(Assignment).where(
            Assignment.task_id.in_({t for t, _, _ in places}),
            Assignment.user_id.in_({u for _, u, _ in places}),
            Assignment.stage.in_({s for _, _, s in places}),
        )
        found = await db.scalars(query.execution_options(populate_existing=True))
        rows = {(a.task_id, a.user_id, a.stage): a for a in found}
        return {p: rows[p] for p in places if p in rows}  # type: ignore[index]

    async def _to_write(
        self,
        db: AsyncSession,
        wanted: dict[_Place, Answer],
        before: dict[_Place, Assignment],
        keys: dict[uuid.UUID, str],
    ) -> dict[_Place, Answer]:
        """Leave out answers that are here already, and those that must not be replaced."""
        labels: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
        ids = [before[p].id for p in wanted if p in before]
        for label in await db.scalars(select(Annotation).where(Annotation.assignment_id.in_(ids))):
            labels[label.assignment_id].append(label)
        accepted = select(Task.final_assignment_id).where(
            Task.id.in_({t for t, _, _ in wanted}),
            Task.final_assignment_id.in_(ids),
            work.was_accepted(),
        )
        locked = set(await db.scalars(accepted))
        reopened = select(Submission.task_id).where(
            Submission.task_id.in_({p[0] for p, answer in wanted.items() if answer.is_skipped}),
            Submission.action == "reopen",
        )
        is_wanted = set(await db.scalars(reopened))  # although it was skipped elsewhere
        fresh: dict[_Place, Answer] = {}
        for place, answer in wanted.items():
            old = before.get(place)
            if answer.is_skipped and place[0] in is_wanted:
                continue
            if old is not None:
                was_skipped = old.state == AssignmentState.SKIPPED
                closed = was_skipped or old.state == AssignmentState.SUBMITTED
                # What was skipped elsewhere has no labels, so with some it was skipped here.
                was_changed = old.version > 1 or (was_skipped and bool(labels[old.id]))
                if was_changed if old.origin else (old.version > 0 or closed):
                    if was_skipped and answer.is_skipped:
                        continue
                    message = "Left {n answers} unchanged: these people labeled here too"
                    self._problems.note(message, keys[place[0]])
                    continue
                is_same = was_skipped == answer.is_skipped
                if old.origin and is_same and _content(labels[old.id]) == _content(answer.labels):
                    continue
                if old.id in locked:
                    message = "Left {n answers} unchanged: already accepted by a reviewer"
                    self._problems.note(message, keys[place[0]])
                    continue
            fresh[place] = answer
        return fresh

    async def _replace(
        self, db: AsyncSession, tasks: dict[uuid.UUID, Task], old: Sequence[Assignment]
    ) -> None:
        """Move labels that are about to be replaced into the history of their tasks."""
        if not old:
            return
        await db.execute(
            text("""
                WITH gone AS (
                    DELETE FROM annotations WHERE assignment_id = ANY(:old) RETURNING *
                ), kept AS (
                    SELECT assignment_id, jsonb_agg(jsonb_build_object(
                        'id', id, 'class_id', class_id, 'kind', kind, 'data', data,
                        'attributes', attributes, 'source', source, 'confidence', confidence,
                        'edited', edited
                    ) ORDER BY id) AS labels FROM gone GROUP BY assignment_id
                )
                INSERT INTO submissions (id, project_id, task_id, assignment_id, user_id, action,
                    round, annotations, comment)
                SELECT new.id, a.project_id, a.task_id, a.id, a.user_id, 'replace', new.round,
                    kept.labels, :origin
                FROM unnest(CAST(:ids AS uuid[]), CAST(:old AS uuid[]), CAST(:rounds AS int[]))
                    AS new (id, assignment_id, round)
                JOIN assignments a ON a.id = new.assignment_id
                JOIN kept ON kept.assignment_id = a.id
            """),
            {
                "old": [a.id for a in old],
                "ids": [new_id() for _ in old],
                "rounds": [tasks[a.task_id].round for a in old],
                "origin": self._origin,
            },
        )

    async def _save(
        self,
        db: AsyncSession,
        tasks: dict[uuid.UUID, Task],
        fresh: dict[uuid.UUID, tuple[_Place, Answer]],
    ) -> None:
        rows = [
            {
                "id": assignment_id,
                "task_id": task_id,
                "user_id": user_id,
                "stage": stage,
                "active_ms": answer.active_ms,
                "submitted_at": answer.submitted_at,
                "event_id": new_id(),
                "round": tasks[task_id].round,
                "state": "skipped" if answer.is_skipped else "submitted",
            }
            for assignment_id, ((task_id, user_id, stage), answer) in fresh.items()
        ]
        values = {
            "project_id": self._project.id,
            "origin": self._origin,
            "rows": json.dumps(rows, default=str),
        }
        # The time they took counts as counted, because daily_stats is about work done here.
        await db.execute(
            text("""
                INSERT INTO assignments (id, task_id, project_id, user_id, stage, state, origin,
                    version, active_ms, counted_ms, submitted_at)
                SELECT new.id, new.task_id, :project_id, new.user_id, new.stage, new.state,
                    :origin, 1, new.active_ms, new.active_ms, coalesce(new.submitted_at, now())
                FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (
                    id uuid, task_id uuid, user_id uuid, stage text, state text, active_ms bigint,
                    submitted_at timestamptz
                )
                ON CONFLICT (task_id, user_id, stage) DO UPDATE SET
                    state = excluded.state, origin = excluded.origin, version = 1, based_on = NULL,
                    lease_until = NULL, active_ms = excluded.active_ms,
                    counted_ms = excluded.counted_ms, submitted_at = excluded.submitted_at,
                    updated_at = now()
            """),
            values,
        )
        await db.execute(
            text("""
                INSERT INTO submissions (id, project_id, task_id, assignment_id, user_id, action,
                    round, active_ms, comment, created_at)
                SELECT new.event_id, :project_id, new.task_id, new.id, new.user_id,
                    CASE new.state WHEN 'skipped' THEN 'skip' ELSE 'import' END, new.round,
                    new.active_ms, CASE new.state WHEN 'skipped' THEN NULL ELSE :origin END,
                    CASE new.state WHEN 'skipped' THEN coalesce(new.submitted_at, now())
                        ELSE now() END
                FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (
                    id uuid, event_id uuid, task_id uuid, user_id uuid, round int,
                    active_ms bigint, state text, submitted_at timestamptz
                )
            """),
            values,
        )

    async def _set_aside(self, db: AsyncSession, tasks: Collection[uuid.UUID]) -> None:
        """Skip those of these tasks that nobody labeled or has open."""
        if not tasks:
            return
        await db.execute(
            text("""
                UPDATE tasks t SET state = 'skipped', open_slots = 0, final_assignment_id = NULL,
                    completed_at = NULL, annotation_count = 0, agreement = NULL,
                    least_agreement = NULL, updated_at = now()
                WHERE t.id = ANY(:tasks) AND t.gold IS NULL AND NOT EXISTS (
                    SELECT 1 FROM assignments a WHERE a.task_id = t.id AND (
                        a.id = t.final_assignment_id AND a.stage <> 'annotate'
                        OR a.stage = 'annotate'
                            AND a.state IN ('submitted', 'active', 'assigned', 'returned')
                    )
                )
            """),
            {"tasks": list(tasks)},
        )

    async def _open_again(self, db: AsyncSession, tasks: Collection[uuid.UUID]) -> None:
        """Open tasks that were only skipped elsewhere, because now there are labels for them."""
        await db.execute(
            text("""
                UPDATE tasks t SET state = 'todo', updated_at = now()
                WHERE t.id = ANY(:tasks) AND t.state = 'skipped' AND NOT EXISTS (
                    SELECT 1 FROM submissions s WHERE s.task_id = t.id AND s.action = 'set_aside'
                ) AND NOT EXISTS (
                    SELECT 1 FROM assignments a WHERE a.task_id = t.id AND a.state = 'skipped'
                        AND a.origin IS NULL
                )
            """),
            {"tasks": list(tasks)},
        )

    async def _accept(self, db: AsyncSession, finals: dict[uuid.UUID, uuid.UUID]) -> None:
        """Finish tasks whose labels somebody chose elsewhere."""
        if not finals:
            return
        values = {
            "tasks": list(finals),
            "finals": list(finals.values()),
            "ids": [new_id() for _ in finals],
            "user_id": self.user_id,
            "origin": self._origin,
        }
        # Whoever has one of these tasks open can no longer save, as the decision was made.
        await db.execute(
            text("""
                UPDATE assignments SET state = 'released', lease_until = NULL, updated_at = now()
                WHERE task_id = ANY(:tasks) AND state IN ('active', 'assigned', 'returned')
            """),
            {"tasks": values["tasks"]},
        )
        await db.execute(
            text("""
                WITH new AS (
                    SELECT * FROM unnest(CAST(:tasks AS uuid[]), CAST(:finals AS uuid[]),
                        CAST(:ids AS uuid[])) AS new (task_id, final_id, event_id)
                ), done AS (
                    UPDATE tasks t SET state = 'done', open_slots = 0, completed_at = now(),
                        updated_at = now(), final_assignment_id = new.final_id, annotation_count = (
                            SELECT count(*) FROM annotations a WHERE a.assignment_id = new.final_id
                        )
                    FROM new WHERE t.id = new.task_id AND t.gold IS NULL
                    RETURNING t.id, t.project_id, t.round, new.final_id, new.event_id
                )
                INSERT INTO submissions (id, project_id, task_id, assignment_id, user_id, action,
                    round, comment)
                SELECT event_id, project_id, id, final_id, :user_id, 'accept', round, :origin
                FROM done
            """),
            values,
        )

    # What came of it

    async def outcome(self, db: AsyncSession) -> dict[str, int]:
        """Return how many of the tasks are finished, wait for review, or are open."""
        query = text("""
            SELECT t.state, count(*) AS n FROM tasks t
            JOIN unnest(CAST(:ids AS uuid[])) AS mine (id) ON mine.id = t.id GROUP BY t.state
        """)
        found = {r.state: r.n for r in await db.execute(query, {"ids": list(self.tasks)})}
        return {
            "finished": found.get(TaskState.DONE, 0),
            "to_review": found.get(TaskState.REVIEW, 0),
            "left_open": found.get(TaskState.TODO, 0),
            "skipped": found.get(TaskState.SKIPPED, 0),
        }

    def people(self) -> list[ImportPerson]:
        """Return who labeled most."""
        return [
            ImportPerson(name=who, items=n, user=UserRef.model_validate(self._people[who]))
            for who, n in self.items.most_common(LISTED)
        ]
