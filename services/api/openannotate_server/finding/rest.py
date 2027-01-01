"""Finds what looks like a label in all other recordings of a project, and suggests it there.

In the editor, "Find the rest" looks through the recording that is open. This does the same for the
others: a job compares them with the label (see shapes.py), and keeps the places that are most
alike. Somebody looks at them, says how alike they have to be, and another job adds them to what is
suggested for these recordings.

Only open tasks that nobody has in their hands are searched, because only those get suggestions.
Everybody has one search in each project, which is a row of the table of reports. A new one takes
its place.
"""

import asyncio
import base64
import uuid
from collections.abc import Callable, Collection, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import partial
from itertools import batched
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from sqlalchemy import delete, func, insert, select, text, true, update
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import learned
from openannotate_server.alike import running
from openannotate_server.batches import open_project
from openannotate_server.db import session
from openannotate_server.finding import shapes
from openannotate_server.finding.shapes import Channel, Pattern, Values
from openannotate_server.labels import Kind
from openannotate_server.media.files import Source, Unreachable, Unreadable, temporary_folder
from openannotate_server.media.series import channels_in, names_in
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Item,
    ItemState,
    Job,
    JobState,
    Project,
    Report,
    Stage,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.queue import Permanent, Running, enqueue, handler
from openannotate_server.storage import UPLOADS
from openannotate_server.suggestions import open_tasks, somebody_works_on_it
from openannotate_server.tasklist import TaskFilter

KIND = "rest"  # of the report
FIND, KEEP = "project.rest", "project.rest.keep"
MOST = 20_000  # places that are kept, the most alike ones
_COMPARED = 12  # channels at most
_COLUMNS = 64  # of the picture of a place, each with its lowest and its highest value
_SAVED_TOGETHER = 50  # tasks
_NEAR = 60  # milliseconds between two moments that are the same. No two beats of a heart are closer
_SHARED = 0.3  # of a stretch that has the label already


@dataclass(frozen=True)
class Marked:
    """A label that somebody wants to have everywhere."""

    item_id: uuid.UUID
    key: str
    class_id: str
    class_name: str
    start_ms: float
    end_ms: float
    channels: Sequence[str]  # to compare
    about: Sequence[str] | None  # what the labels say about channels, None when that is nothing

    @classmethod
    def from_json(cls, said: dict[str, Any]) -> "Marked":
        """Read what to_json wrote."""
        return cls(**said | {"item_id": uuid.UUID(said["item_id"])})

    def to_json(self) -> dict[str, Any]:
        """Return it for the payload of a job."""
        return vars(self) | {"item_id": str(self.item_id)}


async def report_of(db: AsyncSession, project_id: uuid.UUID, user_id: uuid.UUID) -> Report | None:
    """Return the last search of a person in a project."""
    of = {"project_id": project_id, "kind": KIND, "params": {"by": str(user_id)}}
    return await db.scalar(select(Report).filter_by(**of))


async def start(db: AsyncSession, project: Project, marked: Marked, user_id: uuid.UUID) -> Job:
    """Search the other recordings, in place of what this person searched before. Caller commits."""
    scope: dict[str, Any] = {"org_id": project.org_id, "project_id": project.id}
    await db.execute(select(func.pg_advisory_xact_lock(func.hashtext(f"rest {user_id}"))))
    report = await report_of(db, project.id, user_id)
    if report is None:
        report = Report(**scope, kind=KIND, params={"by": str(user_id)})
        db.add(report)
        await db.flush()
    elif report.job_id:
        is_open = Job.state.in_((JobState.QUEUED, JobState.RUNNING))
        stop = update(Job).where(Job.id == report.job_id, Job.kind == FIND, is_open)
        await db.execute(stop.values(state=JobState.CANCELLED, finished_at=func.now()))
    payload = {"report_id": str(report.id), "label": marked.to_json()}
    job = enqueue(db, FIND, payload, **scope, created_by=user_id, priority=5)
    await db.flush()
    report.result, report.job_id, report.computed_at = None, job.id, datetime.now(UTC)
    return job


# --- Searching -----------------------------------------------------------------------------


@dataclass
class _Pool:
    """The places that are most like a pattern, from all recordings so far."""

    pattern: Pattern
    recordings: list[NDArray[np.int64]] = field(default_factory=list)
    starts: list[Values] = field(default_factory=list)
    scores: list[NDArray[np.float32]] = field(default_factory=list)
    pictures: list[NDArray[np.uint8]] = field(default_factory=list)
    count: int = 0  # of all places, also those that are not kept

    def add(self, recording: int, found: "_Found") -> None:
        """Take what was found in one recording."""
        self.recordings.append(np.full(len(found.scores), recording))
        self.starts.append(found.starts)
        self.scores.append(found.scores)
        self.pictures.append(found.pictures)
        self.count += found.count
        if sum(map(len, self.scores)) > 4 * MOST:
            self.keep_best()

    def keep_best(self) -> None:
        """Forget all but the most alike, and put those in their order."""
        scores = np.concatenate([np.zeros(0, np.float32), *self.scores])
        best = np.argsort(-scores, kind="stable")[:MOST]
        self.scores = [scores[best]]
        self.recordings = [np.concatenate([np.zeros(0, np.int64), *self.recordings])[best]]
        self.starts = [np.concatenate([np.zeros(0), *self.starts])[best]]
        none = np.zeros((0, 2 * _COLUMNS), np.uint8)
        self.pictures = [np.concatenate([none, *self.pictures])[best]]


@dataclass(frozen=True)
class _Found:
    """What a recording has of a pattern."""

    starts: Values  # milliseconds
    scores: NDArray[np.float32]
    pictures: NDArray[np.uint8]
    count: int


def _key(name: str) -> str:
    """Return the name of a channel without what differs from file to file."""
    return " ".join(name.casefold().split())


def _channels(copy: Path, wanted: Collection[str], level: int) -> Iterator[Channel]:
    """Yield the channels with these names, of which the first counts where several have one."""
    names = names_in(copy)
    there = [name for name in names if _key(name) in wanted]
    seen = set()
    for name, (values, rate) in zip(there, channels_in(copy, set(there)), strict=True):
        if _key(name) not in seen:
            seen.add(_key(name))
            yield _key(name), shapes.reduced(values, level), 1000 / rate * 8**level


def _patterns_of(copy: Path, marked: Marked) -> tuple[list[Pattern], NDArray[np.uint8], float]:
    """Return what to look for elsewhere, its picture, and how high that is.

    Where a label has nothing like it in its own recording, nothing there says how much around a
    moment belongs to it. Then the other recordings are asked about each width.
    """
    found = list(_channels(copy, {_key(name) for name in marked.channels}, 0))
    if not found:
        raise Permanent("The recording with this label does not have these channels any more")
    # As in the editor: those with the most samples, and no more than it compares.
    step = min(own for _, _, own in found)
    fastest = {name: values for name, values, own in found if own == step}
    order = [name for name in map(_key, marked.channels) if name in fastest]
    channels = {name: fastest[name] for name in order[:_COMPARED]}
    length = (marked.end_ms - marked.start_ms) / step
    level = shapes.level_for(length, len(next(iter(channels.values()))))
    channels = {name: shapes.reduced(values, level) for name, values in channels.items()}
    step *= 8**level
    start = round(marked.start_ms / step)
    end = max(start + 1, round(marked.end_ms / step)) if length else start
    best = shapes.find_alike(channels, step, level, start, end)
    if best is None:
        raise Permanent(
            "Nothing changes on these channels where this label is, so nothing can look like it"
        )
    pattern, _, likely = best
    patterns = [pattern]
    if start == end and likely < 2:
        widths = (shapes.pattern_at(channels, step, level, start, end, w) for w in shapes.WIDTHS)
        patterns = [pattern for pattern in widths if pattern]
    picture, height = _pictures(
        channels[pattern.strongest], np.array([start - pattern.begins]), pattern.width, 0
    )
    return patterns, picture[0], height


def _look(copy: Path, patterns: Sequence[Pattern], height: float) -> list[_Found | None]:
    """Compare one recording with each pattern. None where it lacks the channels."""
    return [_look_for(copy, pattern, height) for pattern in patterns]


def _look_for(copy: Path, pattern: Pattern, height: float) -> _Found | None:
    places = shapes.places_in(_channels(copy, pattern.parts.keys(), pattern.level), pattern)
    if places is None:
        return None
    at, scores = places.at[:MOST], places.scores[:MOST]
    ratio = shapes.ratio_to(pattern, places.step)
    # The channel that shows most of it, if it is there.
    shown = {name: part for name, part in pattern.parts.items() if name != pattern.strongest}
    names = [{pattern.strongest}, shown.keys()]
    _, values, _ = next(c for some in names for c in _channels(copy, some, pattern.level))
    firsts = at - round(pattern.begins * ratio)
    pictures, _ = _pictures(values, firsts, round(pattern.width * ratio), height)
    return _Found(at * places.step, scores, pictures, len(places.at))


def _pictures(
    values: Values, firsts: NDArray[np.int64], width: int, height: float
) -> tuple[NDArray[np.uint8], float]:
    """Draw places with half of their width on both sides.

    Each has the lowest and highest value of every column, from 1 to 255. 0 means that nothing was
    recorded. All have the same scale, unless one is higher than that.
    """
    around = np.floor(np.arange(_COLUMNS) * 2 * width / _COLUMNS).astype(int)
    drawn = [np.zeros((0, 2 * _COLUMNS), np.uint8)]
    padded = np.pad(values, (width, 2 * width), constant_values=np.nan)
    for start in range(0, len(firsts), 500):
        begins = firsts[start : start + 500] + width - width // 2
        rows = padded[begins[:, None] + np.arange(2 * width)]
        low = np.fmin.reduceat(rows, around, axis=1)
        high = np.fmax.reduceat(rows, around, axis=1)
        least = np.fmin.reduce(low, axis=1, initial=np.inf)[:, None]
        most = np.fmax.reduce(high, axis=1, initial=-np.inf)[:, None]
        height = height or float((most - least).max()) or 1.0
        tall = np.maximum(height, most - least)
        both = np.stack([low, high], axis=2).reshape(len(rows), -1)
        share = (both - (least + most) / 2) / tall + 0.5
        drawn.append(np.where(np.isnan(share), 0, 1 + np.round(254 * share)).astype(np.uint8))
    return np.concatenate(drawn), height


@dataclass(frozen=True)
class _Recording:
    task_id: uuid.UUID
    key: str
    view_key: str


async def _others(project_id: uuid.UUID, item_id: uuid.UUID) -> tuple[list[_Recording], int]:
    """Return the recordings to search, and how many others are finished or in use."""
    others = (Task.project_id == project_id, Item.id != item_id, Item.view_key.is_not(None))
    of = select(Task.id, Item.key, Item.view_key).join(Item, Item.id == Task.item_id)
    is_open = select(Task.id).where(*open_tasks(project_id, TaskFilter())).correlate(None)
    async with session() as db:
        rows = await db.execute(of.where(*others, Task.id.in_(is_open)).order_by(Task.id))
        found = [_Recording(*row) for row in rows]
        ready = of.where(*others, Item.state == ItemState.READY, Task.gold.is_(None))
        every = await db.scalar(select(func.count()).select_from(ready.subquery()))
    return found, (every or 0) - len(found)


async def _with_copy[T](view_key: str, how: Callable[[Path], T]) -> T:
    """Fetch the copy of a recording, and return what a function finds in it."""
    async with temporary_folder("oa-rest-") as folder:
        copy = await Source(f"{UPLOADS}{view_key}", None).on_disk(folder)
        [found] = await running.each(how, [copy])
    return found


@handler(FIND, is_long=True)
async def find(job: Running) -> dict[str, Any]:
    """Look through the other recordings for what looks like a label."""
    marked = Marked.from_json(job.payload["label"])
    assert job.project_id is not None
    async with session() as db:
        await open_project(db, job.project_id)
        item = await db.get(Item, marked.item_id)
    if item is None or item.view_key is None:
        raise Permanent("The recording with this label was deleted")
    of_label = partial(_patterns_of, marked=marked)
    patterns, picture, height = await _with_copy(item.view_key, of_label)
    others, busy = await _others(job.project_id, item.id)
    pools = [_Pool(pattern) for pattern in patterns]
    look = partial(_look, patterns=patterns, height=height)

    async def found_in(recording: _Recording) -> list[_Found | None] | None:
        try:
            return await _with_copy(recording.view_key, look)
        except (Unreadable, Unreachable, FileNotFoundError):
            return None  # the others are searched anyway, and the page says how many were not read

    without = unread = done = 0
    for some in batched(others, 2 * running.AT_ONCE):
        for n, found in enumerate(await asyncio.gather(*map(found_in, some)), done):
            unread += found is None
            without += found is not None and not any(found)
            for pool, one in zip(pools, found or (), strict=False):
                if one:
                    pool.add(n, one)
        done += len(some)
        await job.progress(done / len(others), f"{done:,} of {len(others):,} recordings")
    result = {
        "label": marked.to_json(),
        "recordings": done - without - unread,
        "busy": busy,
        "without": without,
        "unread": unread,
        **_best_of(pools, others),
        "picture": base64.b64encode(picture.tobytes()).decode(),
        "kept": None,
    }
    async with session() as db:
        mine = (Report.id == uuid.UUID(job.payload["report_id"]), Report.job_id == job.id)
        new = {"result": result, "computed_at": func.now()}
        await db.execute(update(Report).where(*mine).values(**new))
        await db.commit()
    return {"places": len(result["starts"]), "likely": result["likely"]}


def _best_of(pools: Sequence[_Pool], others: Sequence[_Recording]) -> dict[str, Any]:
    """Return the places of the pattern that tells best what is alike from what is not."""
    best: tuple[float, _Pool, int] | None = None
    for pool in pools:
        pool.keep_best()
        # The label itself is alike too, so a single other one is not alone.
        scores = np.concatenate([np.ones(1, np.float32), pool.scores[0]])
        likely, empty = shapes.cut(scores)
        good = shapes.quality(pool.pattern, likely, empty)
        if best is None or good > best[0]:
            best = (good, pool, max(0, likely - 1))
    assert best is not None
    _, pool, likely = best
    numbers, which = np.unique(pool.recordings[0], return_inverse=True)
    pattern = pool.pattern
    wide = 2 * pattern.width
    return {
        "likely": likely,
        "count": pool.count,
        "tasks": [str(others[n].task_id) for n in numbers],
        "keys": [others[n].key for n in numbers],
        "which": which.tolist(),
        "starts": [round(float(ms), 3) for ms in pool.starts[0]],
        "scores": [round(float(s), 3) for s in pool.scores[0]],
        "pictures": base64.b64encode(pool.pictures[0].tobytes()).decode(),
        "marks": (pattern.width // 2 + pattern.begins) / wide,  # where in a picture a label starts
        "wide_ms": wide * pattern.step,
    }


# --- Suggesting them -----------------------------------------------------------------------


def name_for(result: dict[str, Any]) -> str:
    """Return how suggestions are named that come from a label: where the label is."""
    label = result["label"]
    minutes, seconds = divmod(label["start_ms"] / 1000, 60)
    file = label["key"].rpartition("/")[2]
    return f"{label['class_name']} like in {file} at {int(minutes)}:{seconds:06.3f}"


@handler(KEEP)
async def keep(job: Running) -> dict[str, Any]:
    """Suggest the places that somebody kept, in place of those they kept of this search before."""
    taken, without = job.payload["taken"], set(job.payload["without"])
    async with session() as db:
        project = await open_project(db, job.project_id)
        report = await db.get(Report, uuid.UUID(job.payload["report_id"]))
        if report is None or not report.result:
            raise Permanent("These were replaced by a new search. Look at that one")
        row = await db.get_one(Job, job.id)
        result = report.result
    label, name = result["label"], name_for(result)
    origin = f"{name} · {row.created_at:%Y-%m-%d %H:%M:%S} UTC"
    ranks: dict[int, list[int]] = {}
    for n, which in enumerate(result["which"][:taken]):
        if n not in without:
            ranks.setdefault(which, []).append(n)
    length = label["end_ms"] - label["start_ms"]
    about = {"channels": label["about"]} if label["about"] else {}
    before = (result["kept"] or {}).get("tasks", [])
    tasks = [uuid.UUID(t) for t in result["tasks"]]
    chosen = [n for n in range(len(tasks)) if n in ranks or str(tasks[n]) in before]
    suggested: list[str] = []
    places = 0
    for at in range(0, len(chosen), _SAVED_TOGETHER):
        part = chosen[at : at + _SAVED_TOGETHER]
        wanted = [
            _Place(
                tasks[n],
                {"start_ms": ms, "end_ms": round(ms + length, 3)} | about,
                result["scores"][rank],
            )
            for n in part
            for rank in ranks.get(n, ())
            for ms in [result["starts"][rank]]
        ]
        async with session() as db:
            free, added = await _suggest(
                db, project.id, [tasks[n] for n in part], wanted, label["class_id"], origin
            )
            await db.commit()
        suggested += map(str, free)
        places += added
        done = at + len(part)
        await job.progress(done / len(chosen), f"{done:,} of {len(chosen):,} recordings")
    kept = {
        "places": places,
        "recordings": len(suggested),
        "taken_by_others": len(ranks) - len(suggested),
        "origin": origin,
        "tasks": suggested,
        "taken": taken,
        "without": sorted(without),
    }
    async with session() as db:
        report = await db.get(Report, uuid.UUID(job.payload["report_id"]), with_for_update=True)
        if report and report.result and report.result["label"] == label:
            report.result = report.result | {"kept": kept if places else None}
        await db.commit()
    return {k: kept[k] for k in ("places", "recordings", "taken_by_others", "origin")}


@dataclass(frozen=True)
class _Place:
    task_id: uuid.UUID
    data: dict[str, Any]
    score: float


async def _suggest(
    db: AsyncSession,
    project_id: uuid.UUID,
    task_ids: Sequence[uuid.UUID],
    places: Sequence[_Place],
    class_id: str,
    origin: str,
) -> tuple[list[uuid.UUID], int]:
    """Suggest places in some tasks, besides what is suggested there already. The caller commits.

    People start from the newest suggestions only, so these take over the labels of the ones before.
    Where one of those marks the same moment with another class, such as a normal heartbeat, the new
    label takes its place. What has the class already stays as it is.

    Returns:
        The tasks that were still open and have some now, and how many places that are.
    """
    await db.execute(
        select(Task.id).where(Task.id.in_(task_ids)).order_by(Task.id).with_for_update()
    )
    # Asked after locking, so that it sees whoever took a task a moment ago.
    still = (Task.id.in_(task_ids), Task.state == TaskState.TODO, ~somebody_works_on_it())
    free = set(await db.scalars(select(Task.id).where(*still)))
    name = origin.rpartition(" · ")[0]
    suggested = (Assignment.task_id.in_(free), Assignment.stage == Stage.SUGGEST)
    await db.execute(
        delete(Assignment).where(
            *suggested, Assignment.origin.startswith(f"{name} · ", autoescape=True)
        )
    )
    places = [place for place in places if place.task_id in free]
    if not places:
        return [], 0
    is_learned = Assignment.origin.startswith(f"{learned.NAME} · ", autoescape=True)
    newest = await db.execute(
        select(Assignment.task_id, Assignment.id)
        .where(*suggested, func.coalesce(~is_learned, true()))
        .ext(distinct_on(Assignment.task_id))
        .order_by(Assignment.task_id, Assignment.id.desc())
    )
    old = dict(newest.all())
    made = {task_id: new_id() for task_id in dict.fromkeys(p.task_id for p in places)}
    shared = {"project_id": project_id, "stage": Stage.SUGGEST, "origin": origin}
    shared |= {"state": AssignmentState.SUBMITTED, "version": 1}
    await db.execute(
        insert(Assignment).values(submitted_at=func.now()),
        [shared | {"id": made[t], "task_id": t} for t in made],
    )
    given = {
        "old": [old.get(t) for t in made],
        "new": list(made.values()),
        "tasks": [p.task_id for p in places],
        "starts": [p.data["start_ms"] for p in places],
        "ends": [p.data["end_ms"] for p in places],
        "class_id": class_id,
        "near": _NEAR,
        "shared": _SHARED,
    }
    await db.execute(text(_TAKE_OVER), given)
    known = set((await db.execute(text(_KNOWN), given)).scalars())
    added = [
        {"id": new_id(), "assignment_id": made[p.task_id], "project_id": project_id}
        | {"task_id": p.task_id, "class_id": class_id, "kind": Kind.SEGMENT, "data": p.data}
        | {"attributes": {}, "source": "model", "confidence": p.score}
        for n, p in enumerate(places, 1)
        if n not in known
    ]
    if added:
        await db.execute(insert(Annotation), added)
    return list(made), len(places)


# The ids stay the same, because relations between labels name them.
_TAKE_OVER = """
    INSERT INTO annotations (assignment_id, id, project_id, task_id, class_id, kind, data,
        attributes, source, confidence, edited)
    SELECT made.new, a.id, a.project_id, a.task_id, a.class_id, a.kind, a.data, a.attributes,
        a.source, a.confidence, a.edited
    FROM unnest(CAST(:old AS uuid[]), CAST(:new AS uuid[])) AS made (old, new)
    JOIN annotations a ON a.assignment_id = made.old
    WHERE NOT (
        a.kind = 'segment' AND a.class_id <> :class_id AND a.data->'start_ms' = a.data->'end_ms'
        AND EXISTS (
            SELECT FROM unnest(
                CAST(:tasks AS uuid[]), CAST(:starts AS float8[]), CAST(:ends AS float8[])
            ) AS p (task_id, start_ms, end_ms)
            WHERE p.task_id = a.task_id AND p.start_ms = p.end_ms
                AND abs((a.data->>'start_ms')::float8 - p.start_ms) <= :near
        )
    )
"""
_KNOWN = """
    SELECT DISTINCT p.n
    FROM unnest(CAST(:tasks AS uuid[]), CAST(:starts AS float8[]), CAST(:ends AS float8[]))
        WITH ORDINALITY AS p (task_id, start_ms, end_ms, n)
    JOIN annotations a ON a.assignment_id = ANY(CAST(:new AS uuid[])) AND a.task_id = p.task_id
        AND a.kind = 'segment' AND a.class_id = :class_id
    CROSS JOIN LATERAL (
        SELECT (a.data->>'start_ms')::float8 AS start_ms, (a.data->>'end_ms')::float8 AS end_ms
    ) s
    WHERE CASE WHEN p.start_ms = p.end_ms
        THEN s.start_ms = s.end_ms AND abs(s.start_ms - p.start_ms) <= :near
        ELSE least(s.end_ms, p.end_ms) - greatest(s.start_ms, p.start_ms)
            > :shared * (p.end_ms - p.start_ms)
    END
"""
