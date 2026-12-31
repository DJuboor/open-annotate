"""The first pass: how far a model can be trusted, and letting it finish what it is sure of.

It is for projects that only ask questions. A model says how sure it is of its answers, but not
how sure it is that it found every car, so nothing with objects to mark is finished without people.
There an answer that fits says nothing about the boxes, so items are not called right or wrong
either: evaluation.py says how good the model is.

    1. A model answers some random items (suggestions.py). It is as sure of an item as of its least
       sure answer, and not at all when something required is missing.
    2. People answer the same items without seeing that (blind_percent in the workflow), or they
       did before the model came along.
    3. Where both answered, their agreement is measured, for the items above each threshold. The
       higher the threshold, the better they agree and the fewer items the model can finish.
    4. Somebody chooses how much agreement they need. The model finishes the items above the
       threshold for that, people get the rest. A few of the sure items still go to people who do
       not see the model's answers, so the measurement goes on.

What people do when they see the answers does not count: they agree with what is already there.
Agreement comes with its Wilson interval of 95 %, because 19 of 20 is not yet 95 %. A threshold is
only proposed when the lower end of that interval reaches the goal.

What the model finished is watched by the items that were kept to check: those above the threshold
that people answered since then, without seeing its answers. See _check. People get what the model
is least sure of first, so these would come last; accept() spreads them among the others.
"""

import asyncio
import math
import random
import uuid
from bisect import bisect_left
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from itertools import batched
from typing import Any

from sqlalchemy import Row, Select, and_, exists, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import work
from openannotate_server.batches import resolve, unpack
from openannotate_server.checks import Label, SchemaChecker
from openannotate_server.db import session
from openannotate_server.labels import Kind, LabelSchema, Question
from openannotate_server.models import (
    Assignment,
    AuditEvent,
    Item,
    Project,
    Report,
    Source,
    Stage,
    Task,
    TaskState,
)
from openannotate_server.quality import labels_by_set
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.reports import Progress, computes, outdate
from openannotate_server.similarity import preferred
from openannotate_server.suggestions import (
    open_tasks,
    somebody_saw_suggestions,
    somebody_works_on_it,
)
from openannotate_server.tasklist import TaskFilter, shuffled

ACCEPT = "suggestions.accept"
ACCEPTED = "suggestions.accepted"  # what the audit log calls it
# A threshold is proposed from this many compared items above it on.
NEEDED = 100
_FROM_COMPARED = 20  # fewer items say so little that the curve starts here
_POINTS = 60
_WEIGHED_TASKS = 20_000  # to know the share of items above a threshold to a third of a percent
_COMPARED_TASKS = 10_000
_TOGETHER = 500
_SHOWN = 10
_EXAMPLES = 40  # right ones, and as many wrong ones
_WATCHED = 200  # the check looks at this many of the last items, so that it notices a change
_Z = 1.96

Answers = dict[tuple[str, str | None], Any]


# --- How sure and how right --------------------------------------------------------------


def wilson(right: float, total: float) -> tuple[float, float]:
    """Return between which shares the true one lies, with a certainty of 95 %."""
    share, z2 = right / total, _Z**2 / total
    middle = share + z2 / 2
    margin = _Z * math.sqrt(share * (1 - share) / total + z2 / 4 / total)
    return max((middle - margin) / (1 + z2), 0.0), min((middle + margin) / (1 + z2), 1.0)


def misses(right: int, total: int, goal: float) -> bool:
    """Return whether a model that reaches the goal would hardly ever do this badly.

    The check is read again after every item, so an interval of 95 % would sooner or later accuse
    one good model in five. With this it is one or two in a hundred, and a model that got ten
    points worse is still noticed after 30 to 50 items.
    """
    chance = sum(
        math.comb(total, i) * goal**i * (1 - goal) ** (total - i) for i in range(right + 1)
    )
    return chance < 0.01


def sureness(
    checker: SchemaChecker, labels: Sequence[Any], content: dict[str, Any] | None
) -> float:
    """Return how sure a model is of everything it said about an item, from 0 to 1."""
    if not labels or checker.missing(labels, content):
        return 0.0
    return min(label.confidence or 0.0 for label in labels)


def answers_in(labels: Iterable[Label]) -> Answers:
    """Return answers by question and the part of the item they are about."""
    return {
        (a.class_id, a.data.get("target")): a.data["value"] for a in labels if a.kind == Kind.ANSWER
    }


def is_same(question: Question, a: Any, b: Any) -> bool:
    """Return whether two answers to a question mean the same."""
    if question.type == "preference":
        return preferred(a) == preferred(b)
    if question.type == "multiselect":
        return set(a) == set(b)
    return a == b


@dataclass
class _QuestionCount:
    compared: int = 0
    agreed: int = 0
    left_open: int = 0


@dataclass
class Comparison:
    """What a model said compared with what people said who did not see it."""

    schema: LabelSchema
    items: list[tuple[float, bool, str]] = field(default_factory=list)  # sureness, right, task
    questions: dict[str, _QuestionCount] = field(default_factory=dict)
    mistakes: Counter[tuple[str, str | None, str | None]] = field(default_factory=Counter)
    said: dict[str, list[dict[str, Any]]] = field(default_factory=dict)  # by task

    def __post_init__(self) -> None:
        self._by_id = {q.id: q for q in self.schema.questions}
        self._titles = self.schema.titles
        self.questions = {q: _QuestionCount() for q in self._by_id}

    def add(self, task_id: str, sure: float, people: Answers, model: Answers) -> None:
        """Add an item. What only the model answered says nothing about who is right."""
        same: list[dict[str, Any]] = []
        differing: list[dict[str, Any]] = []
        for (question_id, target), answer in people.items():
            question = self._by_id.get(question_id)
            if question is None:
                continue
            count = self.questions[question_id]
            count.compared += 1
            said = model.get((question_id, target))
            both = {
                "name": self._titles[question.id],
                "target": target,
                "model": say(question, said),
                "people": say(question, answer),
            }
            if said is None:
                count.left_open += 1
            elif is_same(question, said, answer):
                count.agreed += 1
                same.append(both)
                continue
            differing.append(both)
            self.mistakes.update(_differences(question, said, answer))
        self.items.append((sure, not differing, task_id))
        self.said[task_id] = differing or same

    def examples(self) -> list[dict[str, Any]]:
        """Return items it was right and wrong about, from the surest one to the least sure.

        They are spread over the whole range, so there are some close to every threshold.
        """
        found = []
        for is_right in (True, False):
            group = sorted(((s, t) for s, r, t in self.items if r is is_right and s > 0))[::-1]
            step = max(len(group) - 1, 1) / (_EXAMPLES - 1)
            places = {round(i * step) for i in range(_EXAMPLES)} if step > 1 else range(len(group))
            found += [(*group[i], is_right) for i in sorted(places)]
        return [
            {"task_id": t, "sureness": s, "is_right": is_right, "answers": self.said[t]}
            for s, t, is_right in sorted(found, key=lambda e: -e[0])
        ]


def _differences(q: Question, model: Any, people: Any) -> list[tuple[str, str | None, str | None]]:
    """Name what a model and people said differently. None stands for what one did not say."""
    if q.type == "multiselect":
        said, meant = set(model or []), set(people)
        return [(q.id, _name(q, o), None) for o in sorted(said - meant)] + [
            (q.id, None, _name(q, o)) for o in sorted(meant - said)
        ]
    return [(q.id, None if model is None else _name(q, model), _name(q, people))]


def say(q: Question, value: Any) -> str | None:
    """Write an answer the way people read it."""
    if value is None:
        return None
    if q.type == "multiselect":
        return ", ".join(_name(q, o) for o in value) or "None of them"
    if q.type == "ranking":
        return ", then ".join(" and ".join(tied) for tied in value)
    return _name(q, value)


def _name(q: Question, value: Any) -> str:
    if q.type == "boolean":
        return "Yes" if value else "No"
    if q.type == "preference":
        return ("Equally good", "Second response", "First response")[preferred(value)]
    return next((o.name for o in q.options if o.id == value), str(value))


# --- The curve ---------------------------------------------------------------------------


def curve(compared: Sequence[tuple[float, bool]], weighed: Sequence[float]) -> list[dict[str, Any]]:
    """Return what a model would finish, and how well, at many thresholds from high to low.

    Args:
        compared: How sure the model was of each item that people answered too, and if it was right.
        weighed: How sure it is of a random share of all items.
    """
    ranked = sorted((c for c in compared if c[0] > 0), key=lambda c: -c[0])
    every = sorted(weighed)
    # The last item of each group that is equally sure: a threshold takes all of them or none.
    ends = [
        n
        for n, (sure, _) in enumerate(ranked, 1)
        if n >= _FROM_COMPARED and (n == len(ranked) or ranked[n][0] < sure)
    ]
    step = max(len(ends) / _POINTS, 1)
    chosen = {ends[min(int(i * step), len(ends) - 1)] for i in range(min(_POINTS, len(ends)))}
    if ends:
        chosen.add(ends[-1])
    points, right = [], 0
    for n, (sure, is_right) in enumerate(ranked, 1):
        right += is_right
        if n not in chosen:
            continue
        low, high = wilson(right, n)
        above = len(every) - bisect_left(every, sure)
        points.append(
            {
                "threshold": sure,
                "share": above / len(every) if every else 0.0,
                "compared": n,
                "agreed": right,
                "low": low,
                "high": high,
            }
        )
    return points


def finishable(
    points: Sequence[dict[str, Any]], opened: Iterable[tuple[float, int]], total: int
) -> list[list[int]]:
    """Return for each point how many open items a model would finish there.

    Items kept to check are not finished, so there is a number for each blind_percent, 0 to 100.

    Args:
        points: Of the curve, from high thresholds to low ones.
        opened: How sure the model is of open items, and from which blind_percent on they are kept.
        total: How many open items these stand for.
    """
    ranked = sorted(opened, reverse=True)
    found, above, n = [], [0] * 100, 0
    for p in points:
        while n < len(ranked) and ranked[n][0] >= p["threshold"]:
            above[ranked[n][1]] += 1
            n += 1
        counts = [sum(above[percent:]) for percent in range(101)]
        found.append([round(c * total / len(ranked)) if ranked else 0 for c in counts])
    return found


def propose(points: Sequence[dict[str, Any]], goal: float) -> dict[str, Any] | None:
    """Return the lowest threshold that is good enough for certain, if there is one."""
    good = [p for p in points if p["compared"] >= NEEDED and p["low"] >= goal]
    return good[-1] if good else None


def outlook(points: Sequence[dict[str, Any]], compared: int, goal: float) -> int | None:
    """Return how many more items to compare until a threshold is likely good enough.

    This assumes that people go on to agree as often as they did so far, or slightly less, because
    a few items without a mistake promise too much. None when they never agree often enough.
    """
    needed = []
    for p in points:
        share = (p["agreed"] + 1) / (p["compared"] + 2)
        if share > goal:  # solves wilson(share * n, n)[0] == goal for n
            above = max(_Z**2 * goal * (1 - goal) / (share - goal) ** 2, NEEDED)
            needed.append(above * compared / p["compared"] - compared)
    return max(math.ceil(min(needed)), 1) if needed else None


# --- Measuring ---------------------------------------------------------------------------


def _suggested(project_id: uuid.UUID | None, origin: str, *columns: Any) -> Select[Any]:
    """Return a query for the tasks of a run, each with what the model said."""
    return (
        select(Task.id, Assignment.id.label("suggestion_id"), *columns)
        .join(Task, Task.id == Assignment.task_id)
        .where(
            Assignment.project_id == project_id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == origin,
            Task.gold.is_(None),
        )
    )


@computes("first_pass")
async def measure(report: Report, progress: Progress) -> dict[str, Any]:
    """Compare one run of a model with people who did not see what it said."""
    assert report.project_id is not None
    origin = report.params["origin"]
    async with session() as db:
        project = await db.get_one(Project, report.project_id)
        checker = await work.checker_for(db, project)
        final = aliased(Assignment)
        by_people = (
            _suggested(project.id, origin, Task.final_assignment_id, Task.completed_at)
            .join(final, final.id == Task.final_assignment_id)
            .where(
                Task.state == TaskState.DONE,
                final.stage != Stage.SUGGEST,
                ~somebody_saw_suggestions(),
            )
        )
        is_free = and_(Task.state == TaskState.TODO, ~somebody_works_on_it())
        everything = _suggested(project.id, origin, is_free.label("is_free"))
        compared = (await db.execute(by_people.order_by(shuffled()).limit(_COMPARED_TASKS))).all()
        weighed = (await db.execute(everything.order_by(shuffled()).limit(_WEIGHED_TASKS))).all()
        by_model = Task.final_assignment_id == Assignment.id
        count = everything.with_only_columns(
            func.count(Task.id),
            func.count(Task.id).filter(Task.state == TaskState.TODO),
            func.count(Task.id).filter(is_free),
            func.count(Task.id).filter(Task.state == TaskState.REVIEW, ~somebody_saw_suggestions()),
            func.count(Task.id).filter(Task.state == TaskState.DONE, by_model),
        )
        total, still_open, free, in_review, finished = (await db.execute(count)).one()
        answered = exists().where(
            Assignment.task_id == Task.id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == origin,
        )
        left = select(func.count()).select_from(Task)
        left = left.where(*open_tasks(project.id, TaskFilter()), ~answered)
        unanswered = await db.scalar(left)
        accepted = await _accepted(db, project, origin) if finished else []
    comparison, sure = Comparison(checker.schema), []
    lacking = Counter[str]()  # items without an answer, for each question
    done, all_rows = 0, len(compared) + len(weighed)
    for rows, by_both in ((compared, True), (weighed, False)):
        for part in batched(rows, _TOGETHER):
            if by_both:
                await _weigh(part, checker, comparison)
            else:
                sure += await _weigh(part, checker, lacking=lacking)
            done += len(part)
            await progress(done / all_rows, f"{done:,} of {all_rows:,} items compared")
    items = comparison.items
    names = checker.schema.titles
    only_asks = not (checker.schema.classes or checker.schema.relations)
    points = curve([i[:2] for i in items], sure) if only_asks else []
    opened = [(s, r) for s, r in zip(sure, weighed, strict=True) if r.is_free]
    by_draw = [(s, work.blind_from(r.id)) for s, r in opened]
    for p, counts in zip(points, finishable(points, by_draw, free), strict=True):
        p["finishes"] = counts
    return {
        "suggested": total,
        "open": still_open,
        "in_review": in_review,
        "finished": finished,
        "unanswered": unanswered,
        "lacking": [
            {"class_id": q.id, "name": q.title, "count": round(n * total / len(weighed))}
            for q in checker.schema.questions
            if (n := lacking[q.id])
        ],
        "check": _check(project, accepted, comparison, compared, opened) if accepted else None,
        "compared": len(items),
        "points": points,
        "questions": [
            {"class_id": q, "name": names[q], **vars(count)}
            for q, count in comparison.questions.items()
        ],
        "mistakes": [
            {"class_id": q, "name": names[q], "model": model, "people": people, "count": n}
            for (q, model, people), n in comparison.mistakes.most_common(_SHOWN)
        ],
        "examples": comparison.examples() if only_asks else [],
    }


async def _accepted(db: AsyncSession, project: Project, origin: str) -> list[AuditEvent]:
    """Return each time somebody let a run of a model finish items, and what they chose."""
    query = select(AuditEvent).where(
        AuditEvent.org_id == project.org_id,
        AuditEvent.action == ACCEPTED,
        AuditEvent.target_id == project.id,
        AuditEvent.detail["origin"].as_string() == origin,
    )
    return list(await db.scalars(query.order_by(AuditEvent.id)))


def _check(
    project: Project,
    accepted: Sequence[AuditEvent],
    comparison: Comparison,
    compared: Sequence[Row[Any]],
    opened: Sequence[tuple[float, Row[Any]]],
) -> dict[str, Any]:
    """Return how well people agree with what the model would have finished, since it first did.

    What counts as sure is what somebody chose last.
    """
    last, since = accepted[-1].detail, accepted[0].created_at
    threshold = last["min_confidence"]
    done = {str(r.id): r.completed_at for r in compared if r.completed_at}
    checked = sorted(
        (done[task_id], is_right)
        for sure, is_right, task_id in comparison.items
        if sure >= threshold and task_id in done and done[task_id] > since
    )[-_WATCHED:]
    agreed = sum(is_right for _, is_right in checked)
    low, high = wilson(agreed, len(checked)) if checked else (0.0, 1.0)
    waiting = sum(sure >= threshold and work.is_blind(project, r.id) for sure, r in opened)
    return {
        "since": since.isoformat(),
        "min_confidence": threshold,
        "goal": last.get("goal"),
        "compared": len(checked),
        "agreed": agreed,
        "low": low,
        "high": high,
        "misses": bool(last.get("goal")) and misses(agreed, len(checked), last["goal"]),
        "waiting": waiting,
    }


async def _contents(
    db: AsyncSession, checker: SchemaChecker, task_ids: Iterable[uuid.UUID]
) -> dict[uuid.UUID, Any]:
    """Return the content of items, where questions about parts of it make it matter."""
    if all(q.scope == "item" for q in checker.schema.questions):
        return {}
    query = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
    return dict((await db.execute(query.where(Task.id.in_(list(task_ids))))).all())


async def _weigh(
    rows: Sequence[Row[Any]],
    checker: SchemaChecker,
    comparison: Comparison | None = None,
    lacking: Counter[str] | None = None,
) -> list[float]:
    """Return how sure the model is of items, or compare what it said with final labels.

    lacking counts for each question the items to which the model gave no answer.
    """
    finals = [r.final_assignment_id for r in rows] if comparison else []
    async with session() as db:
        labels = await labels_by_set(db, [*finals, *(r.suggestion_id for r in rows)])
        contents = await _contents(db, checker, (r.id for r in rows))

    def compute() -> list[float]:
        found = []
        for r in rows:
            said = labels.get(r.suggestion_id, [])
            sure = sureness(checker, said, contents.get(r.id))
            if lacking is not None:
                lacking.update(checker.unanswered(said, contents.get(r.id)))
            if comparison is None:
                found.append(sure)
                continue
            meant = labels.get(r.final_assignment_id, [])
            if all(label.source != Source.MODEL for label in meant):  # nobody asked a model either
                comparison.add(str(r.id), sure, answers_in(meant), answers_in(said))
        return found

    return await asyncio.to_thread(compute)


# --- Accepting ---------------------------------------------------------------------------


@handler(ACCEPT)
async def accept(job: Running) -> dict[str, Any]:
    """Finish the open items a model is sure enough of. Started again, it does what is left."""
    origin, threshold = job.payload["origin"], job.payload["min_confidence"]
    async with session() as db:
        project = await db.get(Project, job.project_id)
        if project is None or project.deleted_at:
            raise Permanent("The project was deleted")
        checker = await work.checker_for(db, project)
    suggested = exists().where(
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.SUGGEST,
        Assignment.origin == origin,
    )
    tasks = TaskFilter.model_validate(job.payload["tasks"])
    where = [*open_tasks(project.id, tasks), suggested]
    chosen = await resolve(select(Task.id).where(*where).order_by(Task.id))
    total = len(chosen) // 16
    result = Counter(finished=0, for_people=0, for_checking=0)
    to_check: list[uuid.UUID] = []
    left_to_people: list[float] = []
    for start in range(0, total, _TOGETHER):
        ids = unpack(chosen[start * 16 : (start + _TOGETHER) * 16])
        checked = {i for i in ids if work.is_blind(project, i)}
        async with session() as db:
            await work.lock_tasks(db, ids)
            # Asked after locking, so that it sees whoever took a task a moment ago.
            still = select(Task.id).where(Task.id.in_(ids), *where)
            query = _suggested(project.id, origin, Task.priority)
            rows = (await db.execute(query.where(Task.id.in_(still.scalar_subquery())))).all()
            said = {r.id: r.suggestion_id for r in rows}
            labels = await labels_by_set(db, list(said.values()))
            contents = await _contents(db, checker, said)
            sure = {
                task_id
                for task_id, made in said.items()
                if sureness(checker, labels.get(made, []), contents.get(task_id)) >= threshold
            }
            finals = {i: said[i] for i in sure - checked}
            if finals:
                await work.finish_with_model(db, project, finals, job.created_by)
            await db.commit()
        to_check += sure & checked
        left_to_people += [r.priority for r in rows if r.id not in sure]
        result["finished"] += len(finals)
        result["for_checking"] += len(checked)
        result["for_people"] += len(ids) - len(finals) - len(checked)
        done = start + len(ids)
        await job.progress(done / total, f"{result['finished']:,} of {done:,} items finished")
    if left_to_people:
        await _spread(to_check, left_to_people)
    await outdate(project.id, "first_pass")
    return dict(result)


async def _spread(task_ids: Iterable[uuid.UUID], among: Sequence[float]) -> None:
    """Give tasks the priorities of random others, so that people get some of them all the time."""
    for part in batched(task_ids, _TOGETHER):
        async with session() as db:
            await work.lock_tasks(db, part)
            picked = random.choices(among, k=len(part))  # noqa: S311
            moved = [{"id": i, "priority": p} for i, p in zip(part, picked, strict=True)]
            await db.execute(update(Task), moved)
            await db.commit()
