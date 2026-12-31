"""Moves projects to another version of their label schema, one of them or all together.

What does not fit the version is counted for all projects at once. In the background each
project then moves in its own transaction, so that one that cannot does not hold back the others.
"""

import uuid
from collections import defaultdict
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import relabel
from openannotate_server.auth import Caller
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.labels import LabelSchema, ObjectClass, Option
from openannotate_server.models import OntologyVersion, Project, User
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.schema_diff import Change, compare, count_misfits

MOVE = "projects.move"


class Step:
    """From one version of a label schema to another, for projects that label with the first."""

    def __init__(
        self, old: OntologyVersion, new: OntologyVersion, project_ids: Collection[uuid.UUID]
    ) -> None:
        self.old, self.new, self.project_ids = old, new, project_ids
        self.before, self.after = (LabelSchema.model_validate(v.label_schema) for v in (old, new))
        self.changes = compare(self.before, self.after)
        self._takers: dict[str, list[ObjectClass] | list[Option]] | None = None

    async def takers(self, db: AsyncSession) -> dict[str, list[ObjectClass] | list[Option]]:
        """Return, for each class and option that is gone, those that all its labels would fit."""
        if self._takers is None:
            self._takers = await relabel.takers(db, self.project_ids, self.before, self.after)
        return self._takers

    def left(self, moves: relabel.Moves) -> list[Change]:
        """Return the changes that matter to the labels that nothing else takes."""
        return compare(self.before, relabel.with_moved(self.before, self.after, moves))

    async def misfits(self, db: AsyncSession, moves: relabel.Moves) -> int:
        """Count the labels that would not fit."""
        return await count_misfits(db, self.left(moves), self.project_ids)


async def steps_to(
    db: AsyncSession, new: OntologyVersion, projects: Collection[Project]
) -> list[Step]:
    """Return how these projects get to a version, one step for each version they are at."""
    together: defaultdict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for project in projects:
        together[project.ontology_version_id].append(project.id)
    olds = await db.scalars(
        select(OntologyVersion)
        .where(OntologyVersion.id.in_(together))
        .order_by(OntologyVersion.version.desc())
    )
    return [Step(old, new, together[old.id]) for old in olds]


def common_takers(
    able: Sequence[Mapping[str, Sequence[ObjectClass | Option]]],
) -> dict[str, list[ObjectClass | Option]]:
    """Return what can take the labels of a class or option in every step that loses it."""
    found: dict[str, list[ObjectClass | Option]] = {}
    for step in able:
        for path, things in step.items():
            ids = {t.id for t in things}
            found[path] = [t for t in found.get(path, things) if t.id in ids]
    return found


def misfit_message(count: int, version: int, changes: Sequence[Change]) -> str:
    """Say how many labels do not fit a version and why, for somebody who has to confirm."""
    labels = "1 label does" if count == 1 else f"{count:,} labels do"
    why = list(dict.fromkeys(c.message for c in changes if c.breaking))
    if len(why) > 3:
        why[3:] = [f"{len(why) - 3} more changes affect labels too"]
    end = "Confirm to move anyway and keep them as they are"
    return ". ".join([f"{labels} not fit version {version}", *why, end])


async def move(
    db: AsyncSession,
    project: Project,
    step: Step,
    caller: Caller,
    moves: relabel.Moves,
    *,
    confirm: bool,
) -> None:
    """Have a project label with another version. The caller commits.

    Raises:
        Problem: When some labels do not fit and nobody confirmed that, or cannot move.
    """
    relabel.require_takers(await step.takers(db), moves)
    misfits = await step.misfits(db, moves)
    if misfits and not confirm:
        message = misfit_message(misfits, step.new.version, step.left(moves))
        raise Problem(409, "labels_do_not_fit", message)
    project.ontology_version_id = step.new.id
    moved = 0
    if moves:
        moved = await relabel.give(db, project.id, moves, step.before, step.after)
    record(
        db,
        project.org_id,
        caller,
        "project.schema_changed",
        project,
        versions=[step.old.version, step.new.version],
        labels_that_do_not_fit=misfits,
        labels_moved=moved,
    )


@handler(MOVE)
async def move_projects(job: Running) -> dict[str, Any]:
    """Move projects to a version, and note those that could not and why.

    A move that is about something a project never had, because it is at another version than
    the rest, is left out for it. Running again moves those that are left.
    """
    ids = [uuid.UUID(i) for i in job.payload["project_ids"]]
    moves, confirm = relabel.parse(job.payload["moves"]), job.payload["confirm"]
    moved, failed = 0, []
    for n, project_id in enumerate(ids):
        await job.progress(n / len(ids), f"{n:,} of {len(ids):,} projects")
        async with session() as db:
            new = await db.get(OntologyVersion, uuid.UUID(job.payload["version_id"]))
            user = await db.get(User, job.created_by) if job.created_by else None
            if new is None or user is None:
                raise Permanent("The version was deleted")
            project = await db.get(Project, project_id)
            if project is None or project.deleted_at:
                continue
            try:
                if project.archived_at:
                    raise Problem(409, "archived", "Somebody archived it in the meantime")
                if project.ontology_version_id != new.id:
                    [step] = await steps_to(db, new, [project])
                    gone = await step.takers(db)
                    mine = {path: to for path, to in moves.items() if path in gone}
                    await move(db, project, step, Caller(user), mine, confirm=confirm)
                    await db.commit()
                moved += 1
            except Problem as problem:
                await db.rollback()
                failed.append({"id": str(project_id), "why": str(problem.detail)})
    return {"moved": moved, "failed": failed}
