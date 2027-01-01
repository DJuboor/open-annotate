"""Found objects one by one: everything a model suggested of one class, across all pictures.

To judge a box takes a person under two seconds, to open its picture many times that. So the
objects are looked at by themselves, as small pictures in a row.

    1. Every object that a model suggested in a picture nobody works on gets a row in
       found_objects, in the order in which it is looked at: the least sure first, and of those
       that are about equally sure, objects of one size together. There are vectors of whole
       pictures only, so objects that look alike are not brought together otherwise. See collect().
    2. People get them in pages. A share of each page comes by chance instead, and nobody is told
       which: the others were chosen because the model doubts, so they say nothing about how good
       it is on the whole. See next_page().
    3. Each decision is kept by itself: who, when, and right, wrong or which other class. It also
       counts for whoever opens the picture next: they start from a copy of what the model said,
       in which the wrong ones are gone, the right ones confirmed and the classes changed. What
       the model said itself stays as it was. See decide().
    4. When a model looks at the pictures again, its new objects are compared with those that are
       decided, and nobody is asked about one of them twice. See _keep_up().
    5. Once the model is good enough at every class, the pictures that are left are finished with
       what people decided and what the model said otherwise. A share still goes to people who do
       not see suggestions, so the measurement goes on. See finish().
"""

import asyncio
import uuid
from collections import defaultdict
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import ColumnElement, and_, delete, insert, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import learned, work
from openannotate_server.batches import open_project
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.geometry import bounds_of, iou, to_polygon
from openannotate_server.labels import LabelSchema, Modality, ObjectClass
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Dataset,
    FoundObject,
    Item,
    Project,
    Report,
    Stage,
    StorageConnection,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.object_quality import (
    KINDS,
    SAME,
    as_result,
    found_among_all,
    right_among_marked,
)
from openannotate_server.quality import labels_by_set
from openannotate_server.queue import Running, handler
from openannotate_server.reports import Progress, computes, outdate
from openannotate_server.suggestions import somebody_works_on_it
from openannotate_server.tiles import around, tile_of

RIGHT, WRONG, OTHER = "right", "wrong", "other"
# What the undecided objects of a picture are once it is finished without opening it.
KEPT = "kept"
FINISH = "objects.finish"
FINISHED = "objects.finished"  # what the audit log calls it
# So many of 100 pictures go to people without suggestions, also when the others are finished.
LEAST_BLIND = 5
# One of so many objects on a page is there by chance.
_BY_CHANCE = 4
# For so long, nobody else gets what somebody has on the screen.
_HELD = timedelta(minutes=10)
_NEAR, _WIDE = 1.7, 4.0  # how much larger than the object a tile is, and the same when opened
_WIDE_SIDE = 960
_TOGETHER = 500  # pictures
_SMOOTH = 1 / 150  # of a tile: how far the outline of a mask may be off


def classes_of(project: Project, schema: LabelSchema) -> list[ObjectClass]:
    """Return the classes whose objects can be looked at by themselves: those in pictures."""
    if project.modality != Modality.IMAGE:
        return []
    return [c for c in schema.classes if KINDS & {*c.kinds}]


# --- Collecting them ---------------------------------------------------------------------

# The last suggestions for every picture that nobody works on. People who label without seeing
# suggestions would measure nothing if these were decided already, so their pictures are left out:
# see is_blind in work.py, whose number this computes.
_OPEN = """
    SELECT DISTINCT ON (a.task_id) a.task_id, a.id
    FROM assignments a JOIN tasks t ON t.id = a.task_id JOIN items i ON i.id = t.item_id
    WHERE a.project_id = :project_id AND a.stage = 'suggest'
        AND coalesce(a.origin, '') <> ALL (:not_models)
        AND NOT coalesce(starts_with(a.origin, :learned), false)
        AND t.state = 'todo' AND t.gold IS NULL
        AND i.state = 'ready' AND i.width IS NOT NULL AND i.height IS NOT NULL
        AND ('x' || left(encode(sha256(uuid_send(t.id) || 'blind'), 'hex'), 8))::bit(32)::bigint
            % 100 >= :blind_percent
        AND NOT EXISTS (
            SELECT FROM assignments b
            WHERE b.task_id = t.id AND b.user_id IS NOT NULL AND b.state <> 'released'
        )
    ORDER BY a.task_id, a.id DESC
"""
# About how long the sides of an object are. The text of a mask grows with its width.
_SIDE = """
    CASE l.kind
        WHEN 'bbox' THEN sqrt((l.data ->> 'w')::float * (l.data ->> 'h')::float)
        WHEN 'mask' THEN length(l.data ->> 'counts') / 3.0
        ELSE (
            SELECT sqrt(
                (max(p[0]::float) - min(p[0]::float)) * (max(p[1]::float) - min(p[1]::float))
            )
            FROM jsonb_array_elements(l.data -> 'rings' -> 0) AS p
        )
    END
"""


def _open_in(project: Project) -> dict[str, Any]:
    """Return the values that _OPEN needs."""
    return {
        "project_id": project.id,
        "not_models": [work.BY_AREA, work.CHECKED],
        "learned": learned.NAME,
        "blind_percent": work.workflow_of(project).blind_percent,
    }


async def collect(db: AsyncSession, project: Project) -> None:
    """Add what models found since the last time, and leave out what is not open any more.

    What somebody decided stays. The caller commits.
    """
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:name))"), {"name": f"objects {project.id}"}
    )
    classes = classes_of(project, (await work.checker_for(db, project)).schema)
    values = _open_in(project)
    reopened = text("""
        UPDATE found_objects f SET verdict = NULL FROM tasks t
        WHERE f.project_id = :project_id AND f.verdict = 'kept'
            AND t.id = f.task_id AND t.state <> 'done'
    """)
    await db.execute(reopened, values)
    await _keep_up(db, project, values | {"checked": work.CHECKED})
    # In this order, and sorted: who decides locks tasks first and then their objects.
    await db.execute(
        text(f"""
            INSERT INTO found_objects (
                id, project_id, task_id, suggestion_id, label_id, class_id, kind, confidence,
                place, draw
            )
            SELECT gen_random_uuid(), :project_id, l.task_id, l.assignment_id, l.id, l.class_id,
                l.kind, l.confidence,
                floor(coalesce(l.confidence, 0) * 20) + s.side / (s.side + 200), random()
            FROM ({_OPEN}) AS open JOIN annotations l ON l.assignment_id = open.id
            CROSS JOIN LATERAL (SELECT {_SIDE} AS side) AS s
            WHERE l.kind = ANY(:kinds) AND l.class_id = ANY(:classes) AND NOT EXISTS (
                SELECT FROM found_objects f
                WHERE f.project_id = :project_id AND f.verdict IS NULL AND f.suggestion_id = open.id
            )
            ORDER BY l.task_id
            ON CONFLICT (task_id, label_id) DO NOTHING
        """),  # noqa: S608
        values | {"kinds": [str(kind) for kind in KINDS], "classes": [c.id for c in classes]},
    )
    await db.execute(
        text(f"""
            WITH open AS MATERIALIZED ({_OPEN})
            DELETE FROM found_objects f
            WHERE f.project_id = :project_id AND f.verdict IS NULL
                AND NOT EXISTS (SELECT FROM open WHERE open.id = f.suggestion_id)
        """),  # noqa: S608
        values,
    )


async def _keep_up(db: AsyncSession, project: Project, values: dict[str, Any]) -> None:
    """Bring decisions into what a model said since, in the pictures where it looked again."""
    behind = text(f"""
        SELECT open.task_id FROM ({_OPEN}) AS open JOIN assignments c ON c.task_id = open.task_id
        WHERE c.stage = 'suggest' AND c.origin = :checked AND c.based_on <> open.id
        ORDER BY open.task_id
    """)  # noqa: S608
    tasks = (await db.scalars(behind, values)).all()
    for start in range(0, len(tasks), _TOGETHER):
        ids = tasks[start : start + _TOGETHER]
        await work.lock_tasks(db, ids)
        # Asked after locking, so that it sees whoever took a picture a moment ago.
        still = text(f"SELECT * FROM ({_OPEN}) AS open WHERE task_id = ANY(:ids)")  # noqa: S608
        newest = dict((await db.execute(still, values | {"ids": ids})).all())
        decided = (
            await db.scalars(
                select(FoundObject).where(
                    FoundObject.task_id.in_(newest), FoundObject.verdict.is_not(None)
                )
            )
        ).all()
        labels = await db.scalars(
            select(Annotation).where(Annotation.assignment_id.in_(newest.values()))
        )
        await db.execute(
            delete(FoundObject).where(
                FoundObject.task_id.in_(newest), FoundObject.verdict.is_(None)
            )
        )
        await asyncio.to_thread(_recognize, decided, labels.all())
        await db.flush()
        await db.execute(
            delete(Assignment).where(
                Assignment.task_id.in_(newest), Assignment.origin == work.CHECKED
            )
        )
        await _apply(db, project, [f.id for f in decided], newest)


def _recognize(decided: Sequence[FoundObject], labels: Sequence[Annotation]) -> None:
    """Find the objects that people decided about among those that a model found now.

    What was wrong is only the same when the model says the same about it again. What was right is
    there, whatever the model calls it now.
    """
    said: defaultdict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for label in labels:
        if label.kind in KINDS:
            said[label.task_id].append(label)
    for f in decided:
        left = said[f.task_id]
        overlaps = [
            (iou(f.kind, f.data or {}, label.kind, label.data), i)
            for i, label in enumerate(left)
            if f.verdict != WRONG or label.class_id == f.class_id
        ]
        share, at = max(overlaps, default=(0, 0))
        if share < SAME:
            f.suggestion_id = None
            continue
        label = left.pop(at)
        if f.verdict != WRONG:
            is_a = f.became or f.class_id
            f.verdict, f.became = (RIGHT, None) if label.class_id == is_a else (OTHER, is_a)
        f.suggestion_id, f.label_id = label.assignment_id, label.id
        f.class_id, f.confidence = label.class_id, label.confidence
        f.place = int((label.confidence or 0) * 20) + f.place % 1


@computes("objects")
async def report(owner: Report, progress: Progress) -> dict[str, Any]:
    """Collect what models found, count it, and say how good it is."""
    async with session() as db:
        project = await db.get_one(Project, owner.project_id)
        await progress(0.1, "Collecting what models found")
        await collect(db, project)
        await db.commit()
        rows = await db.execute(
            text("""
                SELECT class_id, count(*) FILTER (WHERE verdict IS NULL) AS left,
                    count(*) FILTER (WHERE verdict = 'right') AS right,
                    count(*) FILTER (WHERE verdict = 'wrong') AS wrong,
                    count(*) FILTER (WHERE verdict = 'other') AS other
                FROM found_objects WHERE project_id = :project_id GROUP BY class_id
            """),
            {"project_id": project.id},
        )
        counts = {row.class_id: dict(row._mapping) for row in rows}
        precision, of_left = await right_among_marked(db, project.id)
        finishing = await _to_finish(db, project)
    recall = await found_among_all(project, progress)
    none = {"left": 0, "right": 0, "wrong": 0, "other": 0}
    return {
        "classes": {
            c: {
                **none,
                **counts.get(c, {}),
                "precision": as_result(precision.get(c)),
                "precision_left": as_result(of_left.get(c)),
                "recall": as_result(recall.get(c)),
            }
            for c in counts.keys() | recall.keys()
        },
        "finishing": finishing,
    }


async def _to_finish(db: AsyncSession, project: Project) -> dict[str, int]:
    """Count what finish() would do now, and what it did before."""
    values = _open_in(project)
    values["blind_percent"] = max(values["blind_percent"], LEAST_BLIND)
    row = await db.execute(
        text(f"""
            WITH open AS MATERIALIZED ({_OPEN})
            SELECT (SELECT count(*) FROM open) AS pictures,
                count(*) FILTER (WHERE f.verdict IS NOT NULL) AS checked,
                count(*) FILTER (WHERE f.verdict IS NULL) AS unchecked,
                (
                    SELECT count(*) FROM tasks t JOIN assignments a ON a.id = t.final_assignment_id
                    WHERE t.project_id = :project_id AND t.state = 'done' AND a.origin = :checked
                        AND a.stage = 'suggest'
                ) AS finished
            FROM open JOIN found_objects f ON f.task_id = open.task_id
        """),  # noqa: S608
        values | {"checked": work.CHECKED},
    )
    return dict(row.one()._mapping)


# --- Looking at them ---------------------------------------------------------------------


@dataclass(frozen=True)
class Cut:
    """A part of a picture: where it lies in it, and the address of that part as a file."""

    box: tuple[int, int, int, int]
    url: str


@dataclass(frozen=True)
class Found:
    """An object to decide about."""

    id: uuid.UUID
    task_id: uuid.UUID
    name: str
    kind: str
    confidence: float | None
    rings: list[list[tuple[float, float]]]
    near: Cut
    wide: Cut


def _is_free(user_id: uuid.UUID) -> ColumnElement[bool]:
    """Match objects that are not decided, and that nobody else has on the screen."""
    return and_(
        FoundObject.verdict.is_(None),
        or_(
            FoundObject.held_until.is_(None),
            FoundObject.held_until < datetime.now(UTC),
            FoundObject.held_by == user_id,
        ),
    )


async def next_page(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    class_id: str,
    *,
    limit: int,
    side: int,
    besides: Sequence[uuid.UUID],
) -> list[Found]:
    """Return the next objects of a class to decide about. The caller commits.

    Args:
        db: A session.
        project: Its project.
        user_id: Who gets them.
        class_id: What the model called them.
        limit: How many, at most.
        side: The longer side of a tile in pixels of the screen.
        besides: Those that are on the screen already.
    """
    await work.one_at_a_time(db, project, user_id)
    query = (
        select(FoundObject.id)
        .join(Task, Task.id == FoundObject.task_id)
        .where(
            FoundObject.project_id == project.id,
            FoundObject.class_id == class_id,
            _is_free(user_id),
            Task.state == TaskState.TODO,
            ~somebody_works_on_it(),
        )
        .with_for_update(of=FoundObject, skip_locked=True)
    )
    have = [*besides]
    by_chance = query.where(FoundObject.id.not_in(have)).order_by(FoundObject.draw)
    lucky = [*await db.scalars(by_chance.limit(limit // _BY_CHANCE))]
    in_order = query.where(FoundObject.id.not_in([*have, *lucky]))
    in_order = in_order.order_by(FoundObject.place, FoundObject.id)
    doubted = [*await db.scalars(in_order.limit(limit - len(lucky)))]
    # Spread evenly, so that a page somebody leaves halfway has them too. In their own order, as
    # what was drawn counts up to the first one that is not decided, see measure().
    every = (len(lucky) + len(doubted)) / max(len(lucky), 1)
    chosen = list(doubted)
    for n, one in enumerate(lucky):
        chosen.insert(round((n + 0.5) * every), one)
    held = update(FoundObject).where(FoundObject.id.in_(chosen))
    await db.execute(
        held.values(held_by=user_id, held_until=datetime.now(UTC) + _HELD),
        execution_options={"synchronize_session": False},
    )
    rows = await db.execute(
        select(FoundObject, Annotation, Item, StorageConnection)
        .join(
            Annotation,
            and_(
                Annotation.assignment_id == FoundObject.suggestion_id,
                Annotation.id == FoundObject.label_id,
            ),
        )
        .join(Task, Task.id == FoundObject.task_id)
        .join(Item, Item.id == Task.item_id)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
        .where(FoundObject.id.in_(chosen))
    )
    shown = {row[0].id: _found(*row, side) for row in rows}
    return [shown[i] for i in chosen if i in shown]


def _found(
    row: FoundObject,
    label: Annotation,
    item: Item,
    connection: StorageConnection | None,
    side: int,
) -> Found:
    assert item.width and item.height
    bounds, size = bounds_of(label.kind, label.data), (item.width, item.height)
    near, wide = around(bounds, size, _NEAR), around(bounds, size, _WIDE)
    shape = to_polygon(label.kind, label.data, tolerance=max(near[2:]) * _SMOOTH)
    return Found(
        id=row.id,
        task_id=row.task_id,
        name=item.key,
        kind=label.kind,
        confidence=row.confidence,
        rings=[[(round(x, 1), round(y, 1)) for x, y in ring] for ring in shape["rings"]],
        near=Cut(near, tile_of(item, connection, near, side).link()),
        wide=Cut(wide, tile_of(item, connection, wide, _WIDE_SIDE).link()),
    )


# --- Deciding ----------------------------------------------------------------------------


async def decide(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    ids: Sequence[uuid.UUID],
    verdict: str | None,
    became: str | None = None,
) -> list[uuid.UUID]:
    """Keep what somebody says about objects, and return those they are too late for.

    Args:
        db: The caller commits.
        project: Their project.
        user_id: Who decides.
        ids: The objects.
        verdict: right, wrong, other for another class, or None to take back what was said.
        became: The other class.
    """
    schema = (await work.checker_for(db, project)).schema
    new = next((c for c in classes_of(project, schema) if c.id == became), None)
    if (verdict == OTHER) != (new is not None):
        raise Problem(422, "invalid", "class_id: choose one of the classes of this project")
    asked = (FoundObject.id.in_(ids), FoundObject.project_id == project.id)
    if new:
        kinds = set(await db.scalars(select(FoundObject.kind).where(*asked).distinct()))
        if kinds - {*new.kinds}:
            raise Problem(422, "invalid", f"{new.name} is not marked in this way in this project")
    tasks = (await db.scalars(select(FoundObject.task_id).where(*asked).distinct())).all()
    await work.lock_tasks(db, tasks)
    # Asked after locking, so that it sees whoever took a picture a moment ago.
    free = select(Task.id).where(
        Task.id.in_(tasks), Task.state == TaskState.TODO, ~somebody_works_on_it()
    )
    done = (
        await db.execute(
            text("""
                UPDATE found_objects f SET
                    verdict = :verdict, became = :became, data = l.data,
                    decided_by = :decided_by, decided_at = :decided_at
                FROM annotations l
                WHERE f.id = ANY(:ids) AND f.project_id = :project_id AND f.task_id = ANY(:tasks)
                    AND l.assignment_id = f.suggestion_id AND l.id = f.label_id
                RETURNING f.id, f.task_id, f.suggestion_id
            """),
            {
                "ids": list(ids),
                "project_id": project.id,
                "tasks": list(await db.scalars(free)),
                "verdict": verdict,
                "became": became,
                "decided_by": user_id if verdict else None,
                "decided_at": datetime.now(UTC) if verdict else None,
            },
        )
    ).all()
    kept = [row.id for row in done]
    await _apply(db, project, kept, {row.task_id: row.suggestion_id for row in done})
    return [*{*ids} - {*kept}]


async def _copies(
    db: AsyncSession, project: Project, said: Mapping[uuid.UUID, uuid.UUID]
) -> dict[uuid.UUID, uuid.UUID]:
    """Return what people start from in tasks: a copy of what the model said, made when missing."""
    query = select(Assignment.task_id, Assignment.id).where(
        Assignment.task_id.in_(said),
        Assignment.stage == Stage.SUGGEST,
        Assignment.origin == work.CHECKED,
    )
    found = dict((await db.execute(query)).all())
    shared = {"project_id": project.id, "stage": Stage.SUGGEST, "origin": work.CHECKED}
    shared |= {"state": AssignmentState.SUBMITTED, "version": 1}
    now = datetime.now(UTC)
    new = [
        shared | {"id": new_id(), "task_id": t, "based_on": said[t], "submitted_at": now}
        for t in said.keys() - found.keys()
    ]
    if new:
        await db.execute(insert(Assignment), new)
        await work.copy_labels(db, [a["id"] for a in new])
    return found | {a["task_id"]: a["id"] for a in new}


async def _apply(
    db: AsyncSession,
    project: Project,
    ids: Collection[uuid.UUID],
    said: Mapping[uuid.UUID, uuid.UUID],
) -> None:
    """Bring what was decided about objects into what people start from in their pictures.

    Args:
        db: The caller has locked the tasks and commits.
        project: Their project.
        ids: The objects.
        said: What a model suggested last, for each of their tasks.
    """
    await _copies(db, project, said)
    values = {"ids": list(ids), "checked": work.CHECKED}
    for statement in (
        """
        DELETE FROM annotations l USING found_objects f, assignments c
        WHERE f.id = ANY(:ids) AND c.task_id = f.task_id AND c.stage = 'suggest'
            AND c.origin = :checked AND l.assignment_id = c.id AND l.id = f.label_id
        """,
        # Attributes belong to a class, so an object of another class has none yet.
        """
        INSERT INTO annotations (
            assignment_id, id, project_id, task_id, class_id, kind, data, attributes, source,
            confidence, edited, created_at
        )
        SELECT c.id, f.label_id, f.project_id, f.task_id, coalesce(f.became, f.class_id), f.kind,
            f.data, CASE WHEN f.became IS NULL THEN coalesce(l.attributes, '{}') ELSE '{}' END,
            'model', f.confidence, f.verdict IS NOT NULL, coalesce(l.created_at, now())
        FROM found_objects f
        JOIN assignments c ON c.task_id = f.task_id AND c.stage = 'suggest' AND c.origin = :checked
        LEFT JOIN annotations l ON l.assignment_id = f.suggestion_id AND l.id = f.label_id
        WHERE f.id = ANY(:ids) AND f.verdict IS DISTINCT FROM 'wrong'
        """,
        # Where everything was taken back, people start from what the model said again.
        """
        DELETE FROM assignments c USING found_objects f
        WHERE f.id = ANY(:ids) AND c.task_id = f.task_id AND c.stage = 'suggest'
            AND c.origin = :checked AND NOT EXISTS (
                SELECT FROM found_objects d WHERE d.task_id = f.task_id AND d.verdict IS NOT NULL
            )
        """,
    ):
        await db.execute(text(statement), values)


# --- Finishing ---------------------------------------------------------------------------


def needs_people(project: Project, schema: LabelSchema) -> str | None:
    """Return why pictures cannot be finished without opening them, however good the model is."""
    checkable = {c.id for c in classes_of(project, schema)}
    if others := [c.name for c in schema.markable if c.id not in checkable]:
        return f"{others[0]} is not marked with an outline, so it cannot be checked on this page"
    if asked := next((q.title for q in schema.questions if q.required), None):
        return f"“{asked}” has to be answered in every picture"
    if joined := next((r.name for r in schema.relations if r.required), None):
        return f"“{joined}” has to be given in every picture"
    return None


@handler(FINISH)
async def finish(job: Running) -> dict[str, Any]:
    """Finish the open pictures with their objects. Started again, it does what is left."""
    async with session() as db:
        project = await open_project(db, job.project_id)
        checker = await work.checker_for(db, project)
    values = _open_in(project)
    async with session() as db:
        query = text(f"SELECT task_id FROM ({_OPEN}) AS open ORDER BY task_id")  # noqa: S608
        tasks = (await db.scalars(query, values)).all()
    finished = for_people = 0
    for start in range(0, len(tasks), _TOGETHER):
        ids = tasks[start : start + _TOGETHER]
        async with session() as db:
            await work.lock_tasks(db, ids)
            # Asked after locking, so that it sees whoever took a picture a moment ago.
            still = text(f"SELECT * FROM ({_OPEN}) AS open WHERE task_id = ANY(:ids)")  # noqa: S608
            said = dict((await db.execute(still, values | {"ids": ids})).all())
            finals = await _copies(db, project, said)
            labels = await labels_by_set(db, list(finals.values()))
            # People get those that lack something, such as an attribute of an object's new class.
            finals = {
                task_id: made
                for task_id, made in finals.items()
                if not checker.missing(labels.get(made, []), None)
            }
            if finals:
                by = job.created_by
                await work.finish_with_model(db, project, finals, by, action="accept_objects")
            await db.execute(
                update(FoundObject)
                .where(FoundObject.task_id.in_(finals), FoundObject.verdict.is_(None))
                .values(verdict=KEPT),
                execution_options={"synchronize_session": False},
            )
            await db.commit()
        finished += len(finals)
        for_people += len(said) - len(finals)
        done = start + len(ids)
        await job.progress(done / len(tasks), f"{finished:,} of {len(tasks):,} pictures finished")
    await outdate(project.id, "objects")
    return {"finished": finished, "for_people": for_people}
