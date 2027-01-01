"""One final answer from what several people said, weighted by who is reliable about what.

Without a reviewer, all labels of the person who agrees most with the others become final, also an
answer that four of five people rejected. Here every question is decided by itself, by everybody
who answered it, and whoever is more often right about it counts more.

Who is right follows from the answers alone, as Dawid and Skene showed in 1979: begin with what most
people said, count how often each person says what when something else is true, weigh the answers by
that, and repeat. Three things keep few answers from saying too much:

- The rates of a person are pulled toward those of everybody, and these toward a mistake being as
  likely in one answer as in another. How strongly follows from how much people differ: where
  nothing shows that one is better than another, the result is that of the majority.
- What somebody said about a task does not count when their rates are used for that same task.
- After a few rounds it ends. With few tasks, more of them make one person right about everything.
  With very few, everybody and every answer counts the same.

Tasks with a known answer are used as known. Several options are one yes or no each. What has no
answers that can be counted (numbers, rankings, own words, and everything that people mark) stays
that of one person.

Nothing of this happens by itself. A manager sees what would change and uses it for the answers
that are sure enough. That is a review like any other, see work.settle_all, and can be undone.
"""

import asyncio
import uuid
from array import array
from collections import Counter, defaultdict
from collections.abc import AsyncIterator, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from itertools import batched
from types import SimpleNamespace
from typing import Any

import numpy as np
from sqlalchemy import ColumnElement, and_, exists, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import agreement, work
from openannotate_server.batches import open_project
from openannotate_server.checks import SchemaChecker, value_problem
from openannotate_server.db import session
from openannotate_server.labels import Kind, Question
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Item,
    Project,
    Report,
    Stage,
    Submission,
    Task,
    TaskState,
)
from openannotate_server.quality import labels_by_set
from openannotate_server.queue import Running, handler
from openannotate_server.reports import Progress, computes, outdate
from openannotate_server.schemas import AnswerIn
from openannotate_server.shown import asked_since, nothing_ticked
from openannotate_server.similarity import preferred

USE = "answers.combine"
UNDO = "answers.uncombine"
REPORT = "combined"
# How sure an answer can be asked to be.
LEVELS = (0.8, 0.9, 0.95, 0.99)
# Questions whose answers can be counted.
COUNTED = ("select", "multiselect", "boolean", "rating", "preference")

_PAGE = 5000
_TOGETHER = 500
_EXAMPLES = 6  # for each level
_MIXED_UP = 3  # for each person
_ROUNDS = 8
# How many answers everybody's rates weigh as much as, when those of a person are estimated.
_PULLS = np.array([2, 4, 8, 16, 32, 64, 1000.0])
# The same for a mistake being as likely in one answer as in another.
_EVEN_PULLS = np.array([4, 16, 64, 256, 1000, 10000.0])
# With fewer tasks than this everybody counts the same: they say too little about who is right.
_FEW = 25
# Beside what people said about a task, this many of the most frequent answers may be true.
_OTHERS = 12

Asked = tuple[str, str | None]  # a question and the part of the item it is about


# --- Who is right ------------------------------------------------------------------------


def _log_gamma(x: np.ndarray) -> np.ndarray:
    """Return the logarithm of the gamma function, by Stirling's series from 8 on."""
    y = x + 8
    below = np.log(x[..., None] + np.arange(8)).sum(-1)
    return (y - 0.5) * np.log(y) - y + np.log(2 * np.pi) / 2 + 1 / (12 * y) - below


def _pull(counts: np.ndarray, expected: np.ndarray, totals: np.ndarray, pulls: np.ndarray) -> float:
    """Return how strongly rates have to be pulled toward expected ones to explain the counts best.

    Args:
        counts: How often each thing was said.
        expected: The share of it that is expected. For each total they add up to 1.
        totals: How often anything was said, for each group of counts.
        pulls: What to choose from. Of several that are equally good, the strongest.
    """
    fits = [
        (_log_gamma(p * expected + counts) - _log_gamma(p * expected)).sum()
        - (_log_gamma(p + totals) - _log_gamma(np.full(1, p))).sum()
        for p in pulls
    ]
    return float(pulls[len(fits) - 1 - int(np.argmax(fits[::-1]))])


def weigh(
    places: np.ndarray, people: np.ndarray, said: np.ndarray, known: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Return the most likely answer at every place, and how sure it is.

    Only an answer that somebody gave is returned, but it is less sure when another may be true.

    Args:
        places: Where each answer was given, such as the number of a task.
        people: Who gave it.
        said: What it was, from 0 on.
        known: The right answer at every place, or -1.
    """
    n, kinds = len(known), max(int(said.max()), int(known.max()), 1) + 1
    is_open = known[places] < 0
    given = np.unique(places[is_open] * kinds + said[is_open])
    frequent = np.argsort(-np.bincount(said, minlength=kinds), kind="stable")[:_OTHERS]
    some = np.unique(places[is_open])
    fixed = np.flatnonzero(known >= 0)
    # Every answer that may be true at a place.
    options = np.unique(
        np.concatenate(
            [given, (some[:, None] * kinds + frequent).ravel(), fixed * kinds + known[fixed]]
        )
    )
    at, truth = options // kinds, options % kinds
    is_known = known[at] >= 0
    was_given = np.isin(options, given) | is_known
    first = np.searchsorted(at, np.arange(n))

    # Every answer of a person next to everything that may be true there.
    repeats = np.bincount(at, minlength=n)[places]
    answer = np.repeat(np.arange(len(places)), repeats)
    nth = np.arange(len(answer)) - np.repeat(np.cumsum(repeats) - repeats, repeats)
    option = first[places[answer]] + nth
    mixups, mixup = np.unique(truth[option] * kinds + said[answer], return_inverse=True)
    is_right = mixups // kinds == mixups % kinds
    habits, habit = np.unique(people[answer] * len(mixups) + mixup, return_inverse=True)
    mixup_of = habits % len(mixups)
    rows, row_of = np.unique(
        habits // len(mixups) * kinds + mixups[mixup_of] // kinds, return_inverse=True
    )

    votes = np.bincount(option, is_right[mixup], len(options))
    likely = np.where(is_known, 1.0, votes / np.maximum(np.bincount(at, votes, n), 1)[at])
    from_ = 0 if n >= _FEW else -1
    for _ in range(_ROUNDS):
        share = np.bincount(truth, likely, kinds) + 1 if n >= _FEW else np.ones(kinds)
        weight = likely[option]
        by_all = np.bincount(mixup, weight, len(mixups))
        in_all = np.bincount(mixups // kinds, by_all, kinds)
        right = (by_all[is_right].sum() + 1.6 * kinds) / (by_all.sum() + 2 * kinds)
        even = np.where(is_right, right, (1 - right) / (kinds - 1))
        pull = _pull(by_all, even, in_all, _EVEN_PULLS[from_:])
        usual = ((by_all + pull * even) / (in_all[mixups // kinds] + pull))[mixup_of]
        by_one = np.bincount(habit, weight, len(habits))
        in_one = np.bincount(row_of, by_one, len(rows))
        pull = _pull(by_one, usual, in_one, _PULLS[from_:])
        rate = (by_one[habit] - weight + pull * usual[habit]) / (
            in_one[row_of[habit]] - weight + pull
        )
        score = np.log(share / share.sum())[truth] + np.bincount(option, np.log(rate), len(options))
        score = np.exp(score - np.maximum.reduceat(score, first)[at])
        likely = np.where(is_known, 1.0, score / np.bincount(at, score, n)[at])
    order = np.lexsort((-np.where(was_given, likely, -1), at))
    best = order[first]
    return truth[best], likely[best]


# --- Answers to one question -------------------------------------------------------------


@dataclass
class Answers:
    """What everybody answered to one question, as numbers."""

    question: Question
    values: list[Any] = field(default_factory=list)  # what was said, each once
    numbers: dict[Any, int] = field(default_factory=dict)
    # The tasks and parts of items that it was answered for, and who said what there.
    asked: dict[tuple[uuid.UUID, str | None], int] = field(default_factory=dict)
    places: array = field(default_factory=lambda: array("l"))
    people: array = field(default_factory=lambda: array("l"))
    said: array = field(default_factory=lambda: array("l"))
    final: dict[int, int] = field(default_factory=dict)  # by place
    known: dict[int, int] = field(default_factory=dict)
    best: list[int] = field(default_factory=list)
    sure: np.ndarray = field(default_factory=lambda: np.zeros(0))
    by_place: np.ndarray = field(default_factory=lambda: np.zeros(0, dtype=np.int64))
    starts: np.ndarray = field(default_factory=lambda: np.zeros(1, dtype=np.int64))

    def number_of(self, value: Any) -> int:
        """Return the number that stands for an answer. The options of several have no order."""
        key = tuple(sorted(value)) if isinstance(value, list) else value
        if key not in self.numbers:
            self.numbers[key] = len(self.values)
            self.values.append(list(key) if isinstance(value, list) else value)
        return self.numbers[key]

    def place_of(self, task_id: uuid.UUID, target: str | None) -> int:
        """Return the number of a part of a task."""
        return self.asked.setdefault((task_id, target), len(self.asked))

    def add(self, place: int, person: int, value: Any) -> int:
        """Add what somebody said, and return its number."""
        number = self.number_of(value)
        self.places.append(place)
        self.people.append(person)
        self.said.append(number)
        return number

    def same(self, a: Any, b: Any) -> bool:
        """Return whether two answers mean the same. None stands for no answer."""
        return self.meaning(a) == self.meaning(b)

    def meaning(self, value: Any) -> Any:
        """Return what an answer says: for a preference the side, whatever its strength."""
        if value in (None, []):
            return None  # none of these
        return preferred(value) if self.question.type == "preference" else value

    def votes(self, place: int) -> list[tuple[int, Any]]:
        """Return who said what at a place, once the answers are combined."""
        some = self.by_place[self.starts[place] : self.starts[place + 1]]
        return [(self.people[i], self.values[self.said[i]]) for i in some]

    def combine(self) -> None:
        """Find the best answer at every place and how sure it is."""
        if not self.places:
            return
        places, people, said = (
            np.frombuffer(x, dtype=np.int64) for x in (self.places, self.people, self.said)
        )
        self.by_place = np.argsort(places, kind="stable")
        self.starts = np.append(0, np.cumsum(np.bincount(places, minlength=len(self.asked))))
        known = np.full(len(self.asked), -1)
        known[list(self.known)] = list(self.known.values())
        if self.question.type == "multiselect":
            self._combine_options(places, people, said, known)
            return
        kinds: dict[Any, int] = {}
        meanings = [self.meaning(v) for v in self.values]
        kind_of = np.array([kinds.setdefault(m, len(kinds)) for m in meanings])
        right = np.where(known < 0, -1, kind_of[known])
        best, self.sure = weigh(places, people, kind_of[said], right)
        # Of several answers that mean the same, the final one, or what most of them said.
        self.best = [self.final.get(i, -1) for i in range(len(best))]
        votes = np.bincount(places * len(self.values) + said, minlength=len(best) * len(kind_of))
        votes = votes.reshape(len(best), -1) * (kind_of == best[:, None])
        for i, most in enumerate(votes.argmax(1)):
            if self.best[i] < 0 or kind_of[self.best[i]] != best[i]:
                self.best[i] = int(most)

    def _combine_options(
        self, places: np.ndarray, people: np.ndarray, said: np.ndarray, known: np.ndarray
    ) -> None:
        """Decide about every option by itself. The answer is as sure as all of them together."""
        self.sure = np.ones(len(known))
        chosen: list[list[str]] = [[] for _ in known]
        for option in self.question.options:
            has = np.array([option.id in v for v in self.values], dtype=np.int64)
            if not has.any():
                continue
            ticked, sure = weigh(places, people, has[said], np.where(known < 0, -1, has[known]))
            self.sure *= sure
            for i in np.flatnonzero(ticked):
                chosen[i].append(option.id)
        for i, value in enumerate(chosen):
            if value and value_problem(self.question, value):
                self.sure[i] = 0  # an option that excludes the others, and one of those
        self.best = [self.number_of(value) for value in chosen]


# --- All questions of a project ----------------------------------------------------------


@dataclass
class Decision:
    """What everybody together says about one part of a task."""

    about: Answers
    place: int
    target: str | None

    @property
    def value(self) -> Any:
        """Return the answer."""
        return self.about.values[self.about.best[self.place]]

    @property
    def now(self) -> Any:
        """Return the final answer, or None."""
        number = self.about.final.get(self.place)
        return None if number is None else self.about.values[number]

    @property
    def sure(self) -> float:
        """Return how likely the answer is right, from 0 to 1."""
        return float(self.about.sure[self.place])

    @property
    def asked(self) -> Asked:
        """Return what the answer is about."""
        return self.about.question.id, self.target

    @property
    def is_new(self) -> bool:
        """Return whether it is something else than the final answer."""
        return not self.about.same(self.value, self.now)

    @property
    def is_disputed(self) -> bool:
        """Return whether somebody said something else."""
        return any(
            not self.about.same(said, self.value) for _, said in self.about.votes(self.place)
        )


@dataclass
class Combined:
    """Everybody's answers together, for the tasks of a project that two people or more answered."""

    checker: SchemaChecker
    answers: dict[str, Answers]
    finals: dict[uuid.UUID, uuid.UUID | None] = field(default_factory=dict)  # of tasks to decide
    waiting: set[uuid.UUID] = field(default_factory=set)  # those of them that wait for a review
    disputed: set[uuid.UUID] = field(default_factory=set)  # about something that is not counted
    people: dict[str, int] = field(default_factory=dict)

    def __post_init__(self) -> None:
        # Whether an answer can make another question appear or go.
        self.depends = any(q.show_if or q.stop_after for q in self.checker.schema.questions)
        self.needs_content = any(q.scope != "item" for q in self.checker.schema.questions)

    def decisions(self) -> dict[uuid.UUID, list[Decision]]:
        """Return what there is to decide, by task."""
        found: dict[uuid.UUID, list[Decision]] = {i: [] for i in self.finals}
        for about in self.answers.values():
            for (task_id, target), place in about.asked.items():
                # What only one of several people said is left as it is, unless the others were not
                # asked because of another answer.
                votes = about.starts[place + 1] - about.starts[place]
                if task_id in found and (votes > 1 or about.question.show_if):
                    found[task_id].append(Decision(about, place, target))
        return found

    def to_use(
        self,
        task_id: uuid.UUID,
        decisions: Sequence[Decision],
        level: float,
        content: dict[str, Any] | None,
    ) -> dict[Asked, Any]:
        """Return the answers to give to a task, none when it stays as it is.

        A finished task gets those that are sure enough and differ. One that waits is decided as a
        whole, so there all of them have to be sure.
        """
        waits = task_id in self.waiting
        if task_id in self.disputed:
            return {}
        if waits and not self.depends:
            is_sure = all(d.sure >= level for d in decisions)
            return {d.asked: d.value for d in decisions} if is_sure else {}
        new = {d.asked: d.value for d in decisions if waits or (d.is_new and d.sure >= level)}
        if not new or not self.depends:
            return new
        # An answer may have made a question appear that the final labels say nothing about.
        sure = {d.asked: d.sure for d in decisions}
        now = {} if waits else {d.asked: d.now for d in decisions}
        labels = [
            SimpleNamespace(
                id=None,
                class_id=question,
                kind=Kind.ANSWER,
                data={"value": value} | ({"target": target} if target else {}),
            )
            for (question, target), value in (now | new).items()
            if value not in (None, [])
        ]
        kept = self.checker.still_asked(labels, content)
        if self.checker.unanswered(kept, content) & self.answers.keys():
            return {}
        asked = {(x.class_id, x.data.get("target")) for x in kept}
        if waits and any(sure[a] < level for a in asked):
            return {}
        return {a: v for a, v in new.items() if a in asked or v in (None, [])}


def _to_decide() -> ColumnElement[bool]:
    """Match tasks that people finished, and that no reviewer has touched."""
    review = exists().where(
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.REVIEW,
        or_(Assignment.state != AssignmentState.RELEASED, Assignment.version > 0),
    )
    accepted = aliased(Submission)
    # Settling writes this down too, in the same moment as its decision.
    by_settling = exists().where(
        accepted.task_id == Submission.task_id,
        accepted.action == "accept",
        accepted.created_at == Submission.created_at,
    )
    sent = exists().where(
        Submission.task_id == Task.id,
        Submission.action == "send_to_review",
        Submission.round == Task.round,
        ~by_settling,
    )
    by_person = exists().where(
        Assignment.id == Task.final_assignment_id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.user_id.is_not(None),
    )
    return and_(
        Task.gold.is_(None),
        or_(Task.state == TaskState.REVIEW, and_(Task.state == TaskState.DONE, by_person)),
        ~review,
        ~work.was_accepted(),
        ~sent,
        work.times_returned() == 0,
    )


def _of_people(task_id: Any) -> list[ColumnElement[bool]]:
    return [
        Assignment.task_id == task_id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
        Assignment.user_id.is_not(None),
    ]


async def _pages(project_id: uuid.UUID) -> AsyncIterator[Sequence[Any]]:
    """Return the tasks that say something about people, in parts."""
    several = select(func.count()).where(*_of_people(Task.id)).correlate(Task).scalar_subquery()
    after = uuid.UUID(int=0)
    while True:
        query = select(
            Task.id, Task.state, Task.gold, Task.final_assignment_id, _to_decide().label("is_open")
        ).where(
            Task.project_id == project_id,
            Task.id > after,
            or_(
                and_(Task.gold.is_not(None), several > 0),
                and_(Task.state.in_([TaskState.REVIEW, TaskState.DONE]), several > 1),
            ),
        )
        async with session() as db:
            page = (await db.execute(query.order_by(Task.id).limit(_PAGE))).all()
        if page:
            yield page
        if len(page) < _PAGE:
            return
        after = page[-1].id


async def combine(project: Project, progress: Progress) -> Combined:
    """Read everybody's answers and decide about each, without changing anything."""
    async with session() as db:
        checker = await work.checker_for(db, project)
        since = await asked_since(db, project.ontology_version_id)
    counted = {q.id: Answers(q) for q in checker.schema.questions if q.type in COUNTED}
    found = Combined(checker, counted)
    if not counted or project.workflow.get("talk"):
        return found  # everybody judges the answers in their own conversation
    others = [q.type for q in checker.schema.questions if q.type in ("number", "ranking", "rubric")]
    has_more = bool(checker.schema.classes or checker.schema.relations or others)
    limit = work.dispute_limit(work.workflow_of(project))
    done = 0
    async for page in _pages(project.id):
        ids = [t.id for t in page]
        async with session() as db:
            attempts = (
                await db.execute(
                    select(
                        Assignment.id,
                        Assignment.task_id,
                        Assignment.user_id,
                        Assignment.origin,
                        Assignment.submitted_at,
                    )
                    .where(*_of_people(Assignment.task_id), Assignment.task_id.in_(ids))
                    .order_by(Assignment.id)
                )
            ).all()
            labels: defaultdict[uuid.UUID, list[Any]] = defaultdict(list)
            query = select(
                Annotation.assignment_id, Annotation.class_id, Annotation.kind, Annotation.data
            ).where(
                Annotation.assignment_id.in_([a.id for a in attempts]),
                Annotation.kind == Kind.ANSWER,
            )
            for label in await db.execute(query):
                labels[label.assignment_id].append(label)
            contents = await _contents(db, ids) if found.needs_content else {}
        await asyncio.to_thread(_read, found, page, attempts, labels, contents, since)
        if has_more:
            waiting = [t.id for t in page if t.id in found.waiting]
            found.disputed |= await _disputed(checker, waiting, attempts, limit)
        done += len(page)
        await progress(0.5, f"{done:,} tasks read")
    for n, answers in enumerate(counted.values()):
        await asyncio.to_thread(answers.combine)
        await progress(0.5 + 0.5 * (n + 1) / len(counted), f"{done:,} tasks read")
    return found


async def _contents(db: AsyncSession, task_ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, Any]:
    query = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
    return dict((await db.execute(query.where(Task.id.in_(task_ids)))).all())


def _read(
    found: Combined,
    page: Iterable[Any],
    attempts: Iterable[Any],
    labels: Mapping[uuid.UUID, Sequence[Any]],
    contents: Mapping[uuid.UUID, Any],
    since: Mapping[str, Any],
) -> None:
    """Add a part of the tasks."""
    final_of = {}
    for task in page:
        if task.gold is not None:
            for label in (SimpleNamespace(**a) for a in task.gold):
                about = found.answers.get(label.class_id)
                value, target = label.data.get("value"), label.data.get("target")
                if about and (value == [] or not _is_wrong(about.question, value)):
                    about.known[about.place_of(task.id, target)] = about.number_of(value)
        elif task.is_open:
            final_of[task.id] = task.final_assignment_id
            found.finals[task.id] = task.final_assignment_id
            if task.state == TaskState.REVIEW:
                found.waiting.add(task.id)
    for a in attempts:
        said: dict[Asked, Any] = {}
        mine, content = labels.get(a.id, ()), contents.get(a.task_id)
        for asked in nothing_ticked(
            found.checker, mine, content, since, a.submitted_at, is_from_file=a.origin is not None
        ):
            said[asked] = []
        for label in mine:
            about = found.answers.get(label.class_id)
            if about and not _is_wrong(about.question, value := label.data.get("value")):
                said[label.class_id, label.data.get("target")] = value
        person = found.people.setdefault(str(a.user_id), len(found.people))
        for (question, target), value in said.items():
            about = found.answers[question]
            place = about.place_of(a.task_id, target)
            number = about.add(place, person, value)
            if final_of.get(a.task_id) == a.id:
                about.final[place] = number


def _is_wrong(question: Question, value: Any) -> bool:
    """Return whether this is no answer, or none that the label schema still has."""
    return value is None or value == [] or value_problem(question, value) is not None


async def _disputed(
    checker: SchemaChecker, task_ids: Sequence[uuid.UUID], attempts: Sequence[Any], limit: float
) -> set[uuid.UUID]:
    """Return the tasks in which people disagree about more than the answers that are counted.

    Only a reviewer can decide that, so these go on waiting.
    """
    counted = {q.id for q in checker.schema.questions if q.type in COUNTED}
    comparer, found = agreement.Comparer(checker.schema), set()
    sets: defaultdict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for a in attempts:
        sets[a.task_id].append(a.id)
    for some in batched(task_ids, _TOGETHER):
        async with session() as db:
            labels = await labels_by_set(db, [i for t in some for i in sets[t]])

        def compare(some: Sequence[uuid.UUID] = some, labels: Any = labels) -> None:
            for task_id in some:
                rest = [
                    [x for x in labels.get(i, []) if x.class_id not in counted]
                    for i in sets[task_id]
                ]
                least = agreement.among(rest, comparer).least
                if least is not None and least < limit:
                    found.add(task_id)

        await asyncio.to_thread(compare)
    return found


# --- What it would change ----------------------------------------------------------------


@computes(REPORT)
async def preview(report: Report, progress: Progress) -> dict[str, Any]:
    """Count what using everybody's answers would change, and choose tasks that show it."""
    async with session() as db:
        project = await db.get_one(Project, report.project_id)
        waiting = select(func.count()).where(
            Task.project_id == project.id, Task.gold.is_(None), Task.state == TaskState.REVIEW
        )
        in_review = await db.scalar(waiting)
    found = await combine(project, progress)
    decisions = await asyncio.to_thread(found.decisions)
    contents = await _contents_for(found, decisions)

    def count() -> dict[str, Any]:
        levels, examples = [], {}
        for level in LEVELS:
            changed, settled, answers = [], [], 0
            for task_id, some in decisions.items():
                new = found.to_use(task_id, some, level, contents.get(task_id))
                if new and task_id in found.waiting:
                    settled.append(task_id)
                elif new:
                    changed.append(task_id)
                    answers += len(new)
            # Where all said the same there is nothing to see.
            differing = [i for i in settled if any(d.is_disputed for d in decisions[i])]
            few = _spread(changed, _EXAMPLES - min(len(differing), _EXAMPLES // 3))
            few += _spread(differing, _EXAMPLES - len(few))
            examples |= {str(i): _example(decisions[i], names, i in found.waiting) for i in few}
            levels.append(
                {
                    "sure": level,
                    "answers": answers,
                    "changed": len(changed),
                    "settled": len(settled),
                    "examples": [str(i) for i in few],
                }
            )
        finals = sum(d.place in d.about.final for some in decisions.values() for d in some)
        return {
            "answers": finals,
            "tasks": len(decisions),
            "waiting": in_review,
            "levels": levels,
            "examples": examples,
            "people": _people(found, names),
        }

    names = list(found.people)
    return await asyncio.to_thread(count)


async def _contents_for(
    found: Combined, decisions: Mapping[uuid.UUID, Sequence[Decision]]
) -> dict[uuid.UUID, Any]:
    """Return what items hold, where it matters for which questions are asked."""
    contents: dict[uuid.UUID, Any] = {}
    if found.depends and found.needs_content:
        ids = [
            i for i, some in decisions.items() if i in found.waiting or any(d.is_new for d in some)
        ]
        for some in batched(ids, _PAGE):
            async with session() as db:
                contents |= await _contents(db, some)
    return contents


def _spread(ids: Sequence[uuid.UUID], n: int) -> list[uuid.UUID]:
    """Return up to n of them, from everywhere."""
    return [ids[i * len(ids) // n] for i in range(n)] if len(ids) > n else list(ids)


def _example(
    decisions: Sequence[Decision], names: Sequence[str], waits: bool
) -> list[dict[str, Any]]:
    """Return what everybody said where it matters, the surest first."""
    shown = [d for d in decisions if (d.is_disputed if waits else d.is_new)]
    return [
        {
            "question_id": d.about.question.id,
            "target": d.target,
            "value": d.value,
            "sure": d.sure,
            "now": d.now,
            "said": [
                [names[person], value, d.about.same(value, d.value)]
                for person, value in d.about.votes(d.place)
            ],
        }
        for d in sorted(shown, key=lambda d: -d.sure)
    ]


def _people(found: Combined, names: Sequence[str]) -> dict[str, Any]:
    """Return how often each person said what everybody together says, and what else they say."""
    count, same = np.zeros(len(names)), np.zeros(len(names))
    mixups: defaultdict[int, list[dict[str, Any]]] = defaultdict(list)
    for about in found.answers.values():
        if not about.places:
            continue
        places, people, said = (np.array(x) for x in (about.places, about.people, about.said))
        several = np.diff(about.starts) > 1
        several[list(about.known)] = False  # gold tasks have a page of their own
        places, people, said = (x[several[places]] for x in (places, people, said))
        kinds: dict[Any, int] = {}
        meanings = [str(about.meaning(v)) for v in about.values]
        kind_of = np.array([kinds.setdefault(m, len(kinds)) for m in meanings])
        value_of = {kind: value for value, kind in zip(about.values, kind_of, strict=True)}
        mine, all_say = kind_of[said], kind_of[np.array(about.best)[places]]
        count += np.bincount(people, minlength=len(names))
        same += np.bincount(people[mine == all_say], minlength=len(names))
        if about.question.type == "multiselect":
            continue  # which options are mixed up is not one thing in place of another
        asked = Counter(zip(people.tolist(), all_say.tolist(), strict=True))
        for (person, truth, other), n in Counter(
            zip(people.tolist(), all_say.tolist(), mine.tolist(), strict=True)
        ).items():
            if truth != other:
                mixups[person].append(
                    {
                        "question_id": about.question.id,
                        "value": value_of[truth],
                        "said": value_of[other],
                        "count": n,
                        "of": asked[person, truth],
                    }
                )
    return {
        name: {
            "share": same[i] / count[i],
            "count": int(count[i]),
            "mixups": sorted(mixups[i], key=lambda m: -m["count"])[:_MIXED_UP],
        }
        for i, name in enumerate(names)
        if count[i]
    }


# --- Using it, and taking it back --------------------------------------------------------


@handler(USE)
async def use(job: Running) -> dict[str, Any]:
    """Give tasks everybody's answers that are sure enough. Started again, it does what is left."""
    level = job.payload["sure"]
    assert job.created_by is not None
    async with session() as db:
        project = await open_project(db, job.project_id)

    async def report(fraction: float, message: str) -> None:
        await job.progress(fraction / 3, message)

    found = await combine(project, report)
    decisions = await asyncio.to_thread(found.decisions)
    contents = await _contents_for(found, decisions)
    new = {
        i: answers
        for i, some in decisions.items()
        if (answers := found.to_use(i, some, level, contents.get(i)))
    }
    result, done = Counter(changed=0, settled=0, left=0), 0
    for ids in batched(new, _TOGETHER):
        async with session() as db:
            project = await open_project(db, job.project_id)
            await work.lock_tasks(db, ids)
            # Asked after locking, so that it sees what somebody did a moment ago.
            still = select(Task).where(Task.id.in_(ids), _to_decide()).order_by(Task.id)
            tasks = [
                t
                for t in await db.scalars(still)
                if t.final_assignment_id == found.finals[t.id]
                and (t.state == TaskState.REVIEW) == (t.id in found.waiting)
            ]
            lacking = {}
            if tasks:
                answers = {
                    t.id: [
                        AnswerIn(question_id=question, target=target, value=value)
                        for (question, target), value in new[t.id].items()
                    ]
                    for t in tasks
                }
                lacking = await work.settle_all(
                    db, project, tasks, job.created_by, answers, comment=work.BY_EVERYBODY
                )
            await db.commit()
        used = [t.id for t in tasks if t.id not in lacking]
        result["settled"] += len(found.waiting.intersection(used))
        result["changed"] += len(used) - len(found.waiting.intersection(used))
        result["left"] += len(ids) - len(used)
        done += len(ids)
        await job.progress(1 / 3 + 2 / 3 * done / len(new), f"{done:,} of {len(new):,} tasks")
    await _outdate(project.id)
    return dict(result)


def _used(project_id: uuid.UUID) -> Any:
    """Return a query for the tasks that everybody's answers decided and nobody went on with."""
    later, sent = aliased(Submission), aliased(Submission)
    # See settle_all: what was final is written down in the same moment.
    was_final = exists().where(
        sent.task_id == Submission.task_id,
        sent.action == "send_to_review",
        sent.assignment_id.is_not(None),
        sent.created_at == Submission.created_at,
    )
    return (
        select(
            Submission.task_id,
            Submission.user_id,
            Submission.created_at,
            was_final.label("was_final"),
        )
        .join(Task, Task.id == Submission.task_id)
        .where(
            Submission.project_id == project_id,
            Submission.action == "accept",
            Submission.comment == work.BY_EVERYBODY,
            ~exists().where(later.task_id == Submission.task_id, later.id > Submission.id),
            Task.state == TaskState.DONE,
            Task.gold.is_(None),
        )
    )


async def used(db: AsyncSession, project_id: uuid.UUID) -> dict[str, Any] | None:
    """Return what everybody's answers decided in a project so far, or None when nothing."""
    found = _used(project_id).subquery()
    counted = select(
        func.count().filter(found.c.was_final),
        func.count().filter(~found.c.was_final),
        func.max(found.c.created_at),
    )
    changed, settled, at = (await db.execute(counted)).one()
    if at is None:
        return None
    last = select(found.c.user_id).where(found.c.created_at == at).limit(1)
    return {"changed": changed, "settled": settled, "at": at, "user_id": await db.scalar(last)}


@handler(UNDO)
async def undo(job: Running) -> dict[str, Any]:
    """Make all of these tasks what they were before. Started again, it does what is left."""
    async with session() as db:
        found = _used(job.project_id).subquery()  # type: ignore[arg-type]
        total = await db.scalar(select(func.count()).select_from(found)) or 0
    undone = 0
    while True:
        async with session() as db:
            project = await open_project(db, job.project_id)
            some = _used(project.id).order_by(Submission.task_id).limit(_TOGETHER)
            await work.lock_tasks(db, [row.task_id for row in await db.execute(some)])
            # Asked again after locking, as above.
            by_person: defaultdict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
            for row in await db.execute(some):
                by_person[row.user_id].append(row.task_id)
            for user_id, ids in by_person.items():
                tasks = await work.lock_tasks(db, ids)
                await work.unsettle_all(db, project, tasks, user_id, by=job.created_by)
            await db.commit()
        if not by_person:
            break
        undone += sum(map(len, by_person.values()))
        await job.progress(undone / max(total, undone), f"{undone:,} of {total:,} tasks")
    await _outdate(project.id)
    return {"undone": undone}


async def _outdate(project_id: uuid.UUID) -> None:
    for kind in (REPORT, "first_pass", "labels"):
        await outdate(project_id, kind)
