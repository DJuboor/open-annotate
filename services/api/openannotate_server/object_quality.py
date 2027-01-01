"""How good a model is at finding the objects of a class, which are two questions.

    Right among the marked, or precision: how many of the objects that it marked are right. People
    check what it doubts first, so most of what they decided would make it look worse than it is.
    What counts is the part that comes by chance: each object has a number from 0 to 1 that was
    drawn for it, and the objects below the smallest number that is not decided yet are a fair
    share of all. Where the doubtful ones are checked already, the same is counted among those
    that are surer, because these are what is left.

    Found among all, or recall: how many of the objects that are there it marked. Looking at what
    it marked cannot say that. What can are pictures that people labeled without seeing what it
    suggested, so it is the share of what people found, and they miss things too.

Objects in one picture are often right or wrong together, so 100 objects in five pictures say much
less than 100 in a hundred. The ranges of 95 % therefore count pictures: see Share.of.
"""

import asyncio
import math
import uuid
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from typing import Any, Self

from sqlalchemy import func, select, text
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server.db import session
from openannotate_server.firstpass import wilson
from openannotate_server.geometry import iou
from openannotate_server.labels import Kind, is_crowd
from openannotate_server.models import Assignment, Project, Source, Stage, Task, TaskState
from openannotate_server.quality import EVALUATED_TASKS, chunks, labels_by_set
from openannotate_server.reports import Progress
from openannotate_server.suggestions import somebody_saw_suggestions
from openannotate_server.tasklist import shuffled

KINDS = {Kind.BBOX, Kind.POLYGON, Kind.MASK}
SAME = 0.5  # two outlines that share this much of what they cover are one object
# With fewer, a range says more about luck than about the model.
_OBJECTS, _PICTURES = 20, 10
_MOST = 20_000  # nobody checks more than this to find out
_Z = 1.96


@dataclass(frozen=True)
class Share:
    """How many of some objects are right, and between which shares the true one lies."""

    right: int
    total: int
    pictures: int
    low: float
    high: float
    weight: float  # so many of these objects say as much as one that is alone in its picture

    @classmethod
    def of(cls, pictures: Sequence[tuple[int, int]]) -> Self | None:
        """Count pictures, each with its right objects and all of them.

        The variance is that of a ratio between pictures. With it, as many objects of pictures
        of their own would say as much, and these get the Wilson interval. One more picture,
        half right, is added for the variance, because a few pictures without a mistake would
        promise that there are none.
        """
        right, total = sum(r for r, _ in pictures), sum(n for _, n in pictures)
        if not total:
            return None
        size = total / len(pictures)
        more = [*pictures, (size / 2, size)]
        share = (right + size / 2) / (total + size)
        spread = sum((r - share * n) ** 2 for r, n in more) * len(more) / len(pictures)
        weight = max(spread / (share * (1 - share)) * total / (total + size) ** 2, 1.0)
        low, high = wilson(right / weight, total / weight)
        return cls(right, total, len(pictures), low, high, weight)

    @property
    def is_known(self) -> bool:
        """Return whether there is enough to say anything."""
        return self.total >= _OBJECTS and self.pictures >= _PICTURES


def missing(share: Share | None, goal: float) -> int | None:
    """Return how many more objects to check until the lower end likely reaches a goal.

    This assumes that it goes on as it did so far, or slightly worse. Where nothing is known, it
    assumes a model halfway between the goal and perfect. None when it is hardly as good as the
    goal, so that no number of objects that people can check would show it.
    """
    right, total, weight = (share.right, share.total, share.weight) if share else (0, 0, 1.0)
    likely = (right + (1 + goal) / 2 * weight) / (total + weight)
    if likely <= goal:
        return None
    enough = _Z**2 * goal * (1 - goal) / (likely - goal) ** 2 * weight
    more = max(math.ceil(max(enough, _OBJECTS) - total), 1)
    return more if more <= _MOST else None


async def right_among_marked(
    db: AsyncSession, project_id: uuid.UUID
) -> tuple[dict[str, Share], dict[str, Share]]:
    """Return the share of right objects for each class: of all, and of those like what is left.

    Pictures that somebody labels are left out with everything that was decided about them: the
    rest of their objects is gone, so what is known of them is no longer by chance.
    """
    rows = await db.execute(
        text("""
            WITH undecided AS (
                SELECT class_id, min(draw) AS draw, min(place) AS place FROM found_objects
                WHERE project_id = :project_id AND (verdict IS NULL OR verdict = 'kept')
                GROUP BY class_id
            )
            SELECT f.class_id, count(*) AS marked,
                count(*) FILTER (WHERE f.verdict = 'right') AS right,
                count(*) FILTER (WHERE f.place >= u.place) AS surer,
                count(*) FILTER (WHERE f.place >= u.place AND f.verdict = 'right') AS surer_right
            FROM found_objects f LEFT JOIN undecided u USING (class_id)
            WHERE f.project_id = :project_id AND f.verdict IN ('right', 'wrong', 'other')
                AND f.suggestion_id IS NOT NULL AND f.draw < coalesce(u.draw, 2)
                AND NOT EXISTS (
                    SELECT FROM assignments a WHERE a.task_id = f.task_id
                        AND a.user_id IS NOT NULL AND a.state <> 'released'
                )
            GROUP BY f.class_id, f.task_id
        """),
        {"project_id": project_id},
    )
    of_all, of_left = defaultdict(list), defaultdict(list)
    for row in rows:
        of_all[row.class_id].append((row.right, row.marked))
        if row.surer:
            of_left[row.class_id].append((row.surer_right, row.surer))
    return _shares(of_all), _shares(of_left)


def _shares(pictures: dict[str, list[tuple[int, int]]]) -> dict[str, Share]:
    return {c: share for c, some in pictures.items() if (share := Share.of(some))}


async def found_among_all(project: Project, progress: Progress) -> dict[str, Share]:
    """Return how many of the objects that people found the model found too, for each class.

    It is the model whose objects people check. Only pictures count that people finished without
    seeing suggestions. A very large project has so many that some at random are enough.
    """
    async with session() as db:
        name = await db.scalar(
            text("""
                SELECT coalesce(regexp_replace(origin, ' · [^·]*$', ''), '') AS name
                FROM assignments WHERE id IN (
                    SELECT suggestion_id FROM found_objects WHERE project_id = :project_id
                ) GROUP BY name ORDER BY count(*) DESC LIMIT 1
            """),
            {"project_id": project.id},
        )
        if name is None:
            return {}
        final = aliased(Assignment)
        pairs = (
            select(
                Task.id,
                Task.annotation_count,
                Task.final_assignment_id,
                Assignment.id.label("suggestion_id"),
            )
            .join(Task, Task.id == Assignment.task_id)
            .join(final, final.id == Task.final_assignment_id)
            .where(
                Assignment.project_id == project.id,
                Assignment.stage == Stage.SUGGEST,
                func.coalesce(func.regexp_replace(Assignment.origin, " · [^·]*$", ""), "") == name,
                Task.state == TaskState.DONE,
                Task.gold.is_(None),
                final.stage != Stage.SUGGEST,
                ~somebody_saw_suggestions(),
            )
            .ext(distinct_on(Task.id))
            .order_by(Task.id, Assignment.id.desc())
            .subquery()
        )
        some = select(pairs).order_by(shuffled(pairs.c.id)).limit(EVALUATED_TASKS)
        tasks = (await db.execute(some)).all()
    pictures: dict[str, list[tuple[int, int]]] = defaultdict(list)
    done = 0
    for chunk in chunks(tasks, lambda t: 2 * t.annotation_count):
        async with session() as db:
            ids = [i for t in chunk for i in (t.final_assignment_id, t.suggestion_id)]
            labels = await labels_by_set(db, ids)
        for t in chunk:
            people = labels.get(t.final_assignment_id, [])
            if any(label.source == Source.MODEL for label in people):
                continue  # somebody asked a model while labeling
            said = labels.get(t.suggestion_id, [])
            for class_id, counted in (await asyncio.to_thread(_found, people, said)).items():
                pictures[class_id].append(counted)
        done += len(chunk)
        await progress(0.5 + done / len(tasks) / 2, f"{done:,} of {len(tasks):,} pictures compared")
    return _shares(pictures)


def _found(people: Sequence[Any], said: Sequence[Any]) -> dict[str, tuple[int, int]]:
    """Return for each class how many of the objects of a picture a model found, and of how many.

    As in every benchmark, its surest object takes the best one that is free, and a group of
    objects that people marked as one counts neither for it nor against it.
    """
    there: dict[str, list[Any]] = defaultdict(list)
    for label in people:
        if label.kind in KINDS and not is_crowd(label.attributes):
            there[label.class_id].append(label)
    counts = {class_id: (0, len(objects)) for class_id, objects in there.items()}
    for label in sorted(said, key=lambda x: -(x.confidence or 0)):
        left = there.get(label.class_id, [])
        overlaps = [iou(label.kind, label.data, x.kind, x.data) for x in left]
        if overlaps and max(overlaps) >= SAME:
            del left[overlaps.index(max(overlaps))]
            found, total = counts[label.class_id]
            counts[label.class_id] = (found + 1, total)
    return counts


def as_result(share: Share | None) -> dict[str, Any] | None:
    """Return a share as a report keeps it."""
    return asdict(share) if share else None
