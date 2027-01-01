"""Where two people, or somebody and the final labels, said something else about the same items.

agreement.py says how much people agree. This says about what they do not, with the items that
show it best, so that somebody can talk about it or write a better definition.
"""

import asyncio
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from itertools import combinations
from statistics import fmean
from typing import Any, Literal

import numpy as np
from sqlalchemy import ColumnElement, Row, exists, func, select
from sqlalchemy.orm import aliased

from openannotate_server.agreement import SAME_THING, AnyLabel, Asked, Comparer, LabelSet
from openannotate_server.checks import is_empty
from openannotate_server.db import session
from openannotate_server.evaluation import NONE, answer_id
from openannotate_server.labels import OWN_WORDS, Attribute, LabelSchema, Question
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Stage,
    Task,
    TaskState,
)
from openannotate_server.poses import in_world
from openannotate_server.quality import Labels, chunks, labels_by_set
from openannotate_server.similarity import (
    TURNED,
    Marked,
    frames_of,
    heading_between,
    match,
    shared_by_time,
    similarity,
    similarity_of_attributes,
    similarity_of_texts,
)
from openannotate_server.tasklist import is_of_class, shuffled

Against = Literal["people", "final", "gold"]
# After the id of a class: a mix-up about which end of its cuboids is the front. No id has a slash.
_FRONT = "//front"
# From here on two sets of objects count as the same: nobody draws a box twice to the pixel.
ALIKE = 0.9
# Somebody waits for the answer, so a large project is judged by a random part of its tasks.
_TASKS = 1_000
_LABELS = 40_000
_LONGEST = 200
# Other values on the same objects that are written out for a class. The rest is counted.
_VALUES = 3
# Items to choose pictures from that show what a class looks like when nobody doubts it.
_ALIKE = 40


# --- One item ----------------------------------------------------------------------------


@dataclass(frozen=True)
class Mixup:
    """What one side said where the other said something else.

    question_id is null for objects, and then a and b are ids of classes. Classes that only tell
    things apart go by their heading, on both sides when a turn went to another speaker. NONE is
    nothing: no such object, or no answer. For an attribute it is the id of its class, a slash and
    its own id. For cuboids with their fronts at opposite ends it is the id of the class and
    "//front".
    """

    question_id: str | None
    a: str
    b: str


@dataclass
class OtherValue:
    """What two sides wrote about an object that both marked, in words. None is nothing."""

    name: str | None  # of the attribute, None for a transcript and for the only one of a class
    a: str | None
    b: str | None


@dataclass
class Difference:
    """How two sides compare in one class or question."""

    class_id: str
    name: str
    score: float
    is_answer: bool
    is_written: bool = False  # an answer in somebody's own words
    a: str | None = None  # answers in words, null when there is none
    b: str | None = None
    a_note: str | None = None
    b_note: str | None = None
    target: str | None = None  # the message or response a question is about
    a_count: int = 0  # objects
    b_count: int = 0
    matched: int = 0
    overlap: float | None = None  # of the matched ones
    heading: float | None = None  # degrees between the fronts of matched cuboids, on average
    turned: int = 0  # matched cuboids whose fronts point away from each other
    values: list[OtherValue] = field(default_factory=list)  # the first of those that differ
    value_count: int = 0
    is_by_time: bool = False  # only when it goes on counts, and not where somebody cut it

    @property
    def is_alike(self) -> bool:
        """Return whether there is nothing to talk about."""
        if self.is_answer:
            return self.score == 1
        is_same = self.is_by_time or self.a_count == self.b_count == self.matched
        return self.score >= ALIKE and is_same and not self.turned and not self.value_count


@dataclass
class Uses:
    """How often each side gave an answer or marked a class, and how often both did."""

    a: int = 0
    b: int = 0
    both: int = 0


# An answer with its question, or a class without one.
Meaning = tuple[str | None, str]


@dataclass
class Compared:
    """How two sides compare in one item."""

    score: float
    marked: float  # the same, of the objects and relations alone
    rows: list[Difference]
    mixups: Counter[Mixup]
    uses: dict[Meaning, Uses]


def in_words(field: Question | Attribute, value: Any) -> str:
    """Return an answer the way people would say it."""
    if field.type == "boolean":
        return "Yes" if value else "No"
    if isinstance(field, Question) and field.type == "preference":
        return field.comparisons().get(round(value), str(value))
    if field.type == "ranking":
        return ", then ".join(" = ".join(group) for group in value)
    if field.type == "rubric":
        return _short("; ".join(f"{c['criterion']} ({c.get('points', 1):g})" for c in value)) or ""
    if field.type in ("select", "multiselect"):
        names = {o.id: o.name for o in field.options}
        chosen = value if isinstance(value, list) else [value]
        return ", ".join(names.get(v, v) for v in chosen)
    return _short(answer_id(value)) or ""


def _short(text: str | None) -> str | None:
    return f"{text[:_LONGEST]}…" if text and len(text) > _LONGEST else text or None


class Differ:
    """Compares sets of labels made with one label schema."""

    def __init__(self, schema: LabelSchema) -> None:
        self._comparer = Comparer(schema)
        self.questions, self.titles = self._comparer.questions, schema.titles
        self.marks = {m.id: m.name for m in (*schema.classes, *schema.relations)}
        self.attributes = {
            f"{self._comparer.counted_as(c.id)}/{a.id}": a
            for c in schema.classes
            for a in c.attributes
        }

    def compare(self, first: Sequence[AnyLabel], second: Sequence[AnyLabel]) -> Compared:
        """Say how much two sets of labels for one item agree, and where they do not."""
        a, b = self._comparer.read(first), self._comparer.read(second)
        frames = frames_of([m.shape for s in (a, b) for g in s.objects.values() for m in g])
        b = self._comparer.aligned(a, b, frames)
        found = self._comparer.compare(a, b, frames)
        mixups: Counter[Mixup] = Counter()
        rows = {
            c: Difference(c, self.marks[c], score / count, is_answer=False)
            for c, (score, count) in found.objects.items()
            if c in self.marks
        }
        for relations, name in ((a.relations, "a_count"), (b.relations, "b_count")):
            for relation, n in Counter(r for r, _, _ in relations).items():
                if relation in rows:
                    setattr(rows[relation], name, n)
                    rows[relation].matched = round(found.objects[relation][0] / 2)
        # Where somebody cut a turn in two, each half has other words than the whole.
        wording = {
            c: same / n for (name, c), (same, n) in found.measures.items() if name == "words"
        }
        for family in {f for _, f in (*a.objects, *b.objects)}:
            self._mark(a, b, family, frames, rows, mixups, wording)
        for class_id, row in rows.items():
            if row.is_by_time:
                same, either = found.measures["same_time", class_id]
                row.overlap = same / either
        notes = _notes(first), _notes(second)
        answers = [
            self._answer(a, b, asked, s, notes, mixups)
            for asked, s in (found.answers | found.written).items()
        ]
        uses: dict[Meaning, Uses] = {
            (None, c): Uses(r.a_count, r.b_count, r.matched) for c, r in rows.items()
        }
        for asked in found.answers:
            question = self.questions[asked[0]]
            x, y = (_choices(question, s.answers.get(asked)) for s in (a, b))
            for choice in x | y:
                one = uses.setdefault((question.id, choice), Uses())
                one.a, one.b = one.a + (choice in x), one.b + (choice in y)
                one.both += choice in x & y
        return Compared(found.score, found.marked, [*rows.values(), *answers], mixups, uses)

    def _mark(
        self,
        a: LabelSet,
        b: LabelSet,
        family: str,
        frames: Sequence[int],
        rows: dict[str, Difference],
        mixups: Counter[Mixup],
        wording: dict[str | None, float],
    ) -> None:
        """Pair the objects of one family, first within their class and then with any other."""
        left_over: tuple[list[Marked], list[Marked]] = ([], [])
        timed: tuple[list[Marked], list[Marked]] = ([], [])
        in_parts = self._comparer.part_ms is not None
        for class_id in {c for c, f in (*a.objects, *b.objects) if f == family}:
            left, right = (s.objects.get((class_id, family), []) for s in (a, b))
            pairs = match(similarity([m.shape for m in left], [m.shape for m in right], frames))
            row = rows.get(self._comparer.counted_as(class_id))
            is_by_time = self._comparer.is_by_time([*left, *right])
            if row and not (is_by_time and in_parts):
                before = (row.overlap or 0) * row.matched
                row.a_count += len(left)
                row.b_count += len(right)
                row.matched += len(pairs)
                if row.matched:
                    row.overlap = (before + sum(o for _, _, o in pairs)) / row.matched
            counted = self._comparer.counted_as(class_id)
            has_other_words = not is_by_time or wording.get(counted, 1) < ALIKE
            for i, j, _ in pairs:
                self._attributes(class_id, left[i], right[j], row, mixups, has_other_words)
            if is_by_time:
                timed[0].extend(left)
                timed[1].extend(right)
                if row:
                    row.is_by_time = not in_parts
                continue
            if row and family.endswith("cuboid"):
                self._headings(row, [(left[i], right[j]) for i, j, _ in pairs], frames, mixups)
            left_over[0].extend(m for i, m in enumerate(left) if i not in {p[0] for p in pairs})
            left_over[1].extend(m for j, m in enumerate(right) if j not in {p[1] for p in pairs})
        if in_parts and (timed[0] or timed[1]):
            self._parts(timed, rows, mixups)
        elif timed[0] or timed[1]:
            mixups.update(self._mixed_up_times(*timed))
        left, right = left_over
        overlaps = similarity([m.shape for m in left], [m.shape for m in right], frames)
        pairs = match(np.where(overlaps >= SAME_THING, overlaps, 0))
        first = [self._comparer.counted_as(m.class_id) for m in left]
        second = [self._comparer.counted_as(m.class_id) for m in right]
        mixups.update(Mixup(None, first[i], second[j]) for i, j, _ in pairs)
        taken_a, taken_b = {p[0] for p in pairs}, {p[1] for p in pairs}
        mixups.update(Mixup(None, c, NONE) for i, c in enumerate(first) if i not in taken_a)
        mixups.update(Mixup(None, NONE, c) for j, c in enumerate(second) if j not in taken_b)

    def _parts(
        self,
        timed: tuple[list[Marked], list[Marked]],
        rows: dict[str, Difference],
        mixups: Counter[Mixup],
    ) -> None:
        """Count equal parts of a recording, and not the stretches that somebody marked at once."""
        for said, parts in self._comparer.times(*timed).items():
            x, y = (NONE if c is None else self._comparer.counted_as(c) for c in said)
            n = round(parts)
            if said[0] != said[1]:
                mixups[Mixup(None, x, y)] += n
            if x in rows:
                rows[x].a_count += n
                rows[x].matched += n * (said[0] == said[1])
            if y in rows:
                rows[y].b_count += n

    def _mixed_up_times(self, left: list[Marked], right: list[Marked]) -> Iterator[Mixup]:
        """Name each stretch that is something else, or nothing, for most of its time."""
        shared = shared_by_time([m.shape for m in left], [m.shape for m in right])  # type: ignore[arg-type]
        named: set[int] = set()  # those of the second that a mix-up is about already
        for marks, others, times, is_first in (
            (left, right, shared, True),
            (right, left, shared.T, False),
        ):
            classes = np.array([m.class_id for m in others], object)
            for i, one in enumerate(marks):
                start, end = one.shape.range  # type: ignore[union-attr]
                least = (end - start) * SAME_THING
                if times[i][classes == one.class_id].sum() >= least or (
                    not is_first and i in named
                ):
                    continue
                longest = int(times[i].argmax()) if len(others) else 0
                is_called = len(others) > 0 and times[i][longest] >= least
                if is_first and is_called:
                    named.add(longest)
                other = self._comparer.counted_as(classes[longest]) if is_called else NONE
                said = self._comparer.counted_as(one.class_id), other
                yield Mixup(None, *(said if is_first else said[::-1]))

    @staticmethod
    def _headings(
        row: Difference,
        pairs: Sequence[tuple[Marked, Marked]],
        frames: Sequence[int],
        mixups: Counter[Mixup],
    ) -> None:
        apart = (heading_between(a.shape, b.shape, frames) for a, b in pairs)
        found = [degrees for degrees in apart if degrees is not None]
        if found:
            row.heading = fmean(found)
            row.turned = sum(v > TURNED for v in found)
            if row.turned:
                mixups[Mixup(row.class_id + _FRONT, "a", "b")] += row.turned

    def _attributes(
        self,
        class_id: str,
        a: Marked,
        b: Marked,
        row: Difference | None,
        mixups: Counter[Mixup],
        has_other_words: bool,
    ) -> None:
        fields = self._comparer.attributes.get(class_id, [])
        found: list[OtherValue] = []
        for one in fields:
            x, y = a.attributes.get(one.id), b.attributes.get(one.id)
            if similarity_of_attributes([one], {one.id: x}, {one.id: y}) in (None, 1):
                continue
            # A box that nobody ticked means no.
            is_no = one.type == "boolean"
            said = (None if is_empty(v) and not is_no else in_words(one, v) for v in (x, y))
            found.append(OtherValue(one.name if len(fields) > 1 else None, *said))
            if one.type in ("select", "boolean"):
                sides = (NONE if v is None else answer_id(v) for v in (x, y))
                asked = f"{self._comparer.counted_as(class_id)}/{one.id}"
                mixups[Mixup(asked, *sides)] += 1
        # No two people write down speech in the same way, so a word more or less is no difference.
        if has_other_words and similarity_of_texts(a.transcript, b.transcript) < ALIKE:
            found.append(OtherValue(None, *(_short(m.transcript) for m in (a, b))))
        if row:
            row.values += found[: _VALUES - len(row.values)]
            row.value_count += len(found)

    def _answer(
        self,
        a: LabelSet,
        b: LabelSet,
        asked: Asked,
        score: float,
        notes: tuple[dict[Asked, str], dict[Asked, str]],
        mixups: Counter[Mixup],
    ) -> Difference:
        question = self.questions[asked[0]]
        x, y = a.answers.get(asked), b.answers.get(asked)
        if score < 1:
            mixups.update(_mixups_of(question, x, y))
        return Difference(
            question.id,
            self.titles[question.id],
            score,
            is_answer=True,
            is_written=question.type in OWN_WORDS,
            a=None if x is None else in_words(question, x),
            b=None if y is None else in_words(question, y),
            a_note=notes[0].get(asked),
            b_note=notes[1].get(asked),
            target=asked[1],
        )

    def names_of(self, mixup: Mixup) -> tuple[str | None, str | None, str | None]:
        """Return the question or attribute of a mix-up, and what each side said, in words."""
        if mixup.question_id is None:
            a, b = self.marks.get(mixup.a), self.marks.get(mixup.b)
            # The same thing, given to another of those that are only told apart by a number.
            return None, a, f"{b}, another one" if mixup.a == mixup.b else b
        if mixup.question_id.endswith(_FRONT):
            name = self.marks[mixup.question_id.removesuffix(_FRONT)]
            return f"{name}: where the front is", "At one end", "At the other end"
        asked = self.questions.get(mixup.question_id) or self.attributes[mixup.question_id]
        if isinstance(asked, Question):
            title = self.titles[asked.id]
        else:
            title = f"{self.marks[mixup.question_id.split('/')[0]]}: {asked.name}"
        a, b = (
            None if v == NONE else in_words(asked, _value(asked, v)) for v in (mixup.a, mixup.b)
        )
        return title, a, b


def _value(asked: Question | Attribute, text: str) -> Any:
    """Return the answer that answer_id made a text of."""
    if asked.type == "boolean":
        return text == "true"
    return float(text) if asked.type == "preference" else text


def _notes(labels: Iterable[AnyLabel]) -> dict[Asked, str]:
    """Return the reasons people wrote down with their answers."""
    found = {}
    for label in labels:
        row = label if isinstance(label, dict) else {"class_id": label.class_id, "data": label.data}
        if note := row["data"].get("note"):
            found[row["class_id"], row["data"].get("target")] = note
    return found


def _choices(q: Question, answer: Any) -> set[str]:
    """Return the ids of what was chosen, where the possible answers are known."""
    if answer is None or q.type not in ("select", "multiselect", "boolean", "rating", "preference"):
        return set()
    return set(answer) if q.type == "multiselect" else {answer_id(answer)}


def _mixups_of(q: Question, a: Any, b: Any) -> Iterator[Mixup]:
    """Name what two sides answered differently, where the possible answers are known."""
    if q.type == "multiselect":
        said, meant = set(a or []), set(b or [])
        only_a, only_b = said - meant, meant - said
        if len(only_a) == len(only_b) == 1:  # one choice in place of another
            yield Mixup(q.id, *only_a, *only_b)
            return
        yield from (Mixup(q.id, o, NONE) for o in only_a)
        yield from (Mixup(q.id, NONE, o) for o in only_b)
    elif q.type in ("select", "boolean", "rating", "preference"):
        yield Mixup(q.id, *(NONE if v is None else answer_id(v) for v in (a, b)))


# --- Many items --------------------------------------------------------------------------


@dataclass(frozen=True)
class Side:
    """Whose labels these are. Without an assignment it is the known answer of a gold task."""

    assignment_id: uuid.UUID | None
    user_id: uuid.UUID | None


@dataclass
class Example:
    """An item two sides labeled."""

    task_id: uuid.UUID
    a: Side
    b: Side
    score: float
    count: int  # how often what was asked for happened in it
    rows: list[Difference]


@dataclass
class ClassTotals:
    """How two sides compare in one class or question over many items."""

    compared: int = 0
    differed: int = 0
    total: float = 0
    only_a: int = 0
    only_b: int = 0


@dataclass(frozen=True)
class Wanted:
    """Which labels to compare. Side a is user_id, when there is one."""

    project_id: uuid.UUID
    against: Against = "people"
    user_id: uuid.UUID | None = None
    other_id: uuid.UUID | None = None
    task_id: uuid.UUID | None = None
    class_id: str | None = None
    mixup: Mixup | None = None
    since: date | None = None
    until: date | None = None

    @property
    def has_order(self) -> bool:
        """Return whether it matters who said what. It does not between any two people."""
        return self.against != "people" or self.user_id is not None


@dataclass
class Findings:
    """What was found, the clearest examples first."""

    total: int = 0  # tasks that could be compared
    examined: int = 0  # tasks that were
    compared: int = 0
    alike: int = 0
    classes: dict[str, ClassTotals] = field(default_factory=lambda: defaultdict(ClassTotals))
    mixups: Counter[Mixup] = field(default_factory=Counter)
    # How often each of them happened in which item.
    items: dict[Mixup, Counter[uuid.UUID]] = field(default_factory=lambda: defaultdict(Counter))
    uses: dict[Meaning, Uses] = field(default_factory=lambda: defaultdict(Uses))
    # Some items about which both sides said the same.
    alike_in: dict[Meaning, list[uuid.UUID]] = field(default_factory=lambda: defaultdict(list))
    examples: list[Example] = field(default_factory=list)

    def undisputed(self, meaning: Meaning) -> list[uuid.UUID]:
        """Return items for which both sides said it, first those where nobody else differed."""
        question_id, value = meaning
        disputed = {
            item
            for m, items in self.items.items()
            if m.question_id == question_id and value in (m.a, m.b)
            for item in items
        }
        return sorted(self.alike_in[meaning], key=lambda item: item in disputed)


Pair = tuple[uuid.UUID, Side, Side]


async def find(wanted: Wanted, schema: LabelSchema) -> Findings:
    """Compare labels that belong together, and collect where they differ."""
    differ, found = Differ(schema), Findings()
    conditions = _tasks(wanted)
    async with session() as db:
        found.total = await db.scalar(select(func.count(Task.id)).where(*conditions)) or 0
        columns = (Task.id, Task.annotation_count, Task.labels_wanted, Task.final_assignment_id)
        sample = select(*columns, Task.gold, Task.item_id).where(*conditions)
        tasks = (await db.execute(sample.order_by(shuffled()).limit(_TASKS))).all()
    loaded = 0
    for chunk in chunks(tasks, lambda t: t.annotation_count * max(t.labels_wanted, 2)):
        if loaded > _LABELS:
            break
        async with session() as db:
            pairs = _pairs(wanted, chunk, (await db.execute(_attempts(wanted, chunk))).all())
            ids = {s.assignment_id for _, *sides in pairs for s in sides if s.assignment_id}
            labels = await labels_by_set(db, list(ids))
            known = [t for t in chunk if t.gold is not None]
            answers = await in_world(db, [(t.id, t.gold) for t in known])
        gold = {t.id: answer for t, answer in zip(known, answers, strict=True)}
        by_id = {t.id: t for t in chunk}
        await asyncio.to_thread(_compare_all, differ, wanted, found, pairs, labels, gold, by_id)
        found.examined += len(chunk)
        loaded += sum(len(rows) for rows in labels.values())
    if wanted.against == "people" and wanted.user_id is None and wanted.task_id is None:
        _keep_one_per_task(found)
    return found


def _tasks(wanted: Wanted) -> list[ColumnElement[bool]]:
    """Match tasks that have something to compare."""
    found: list[ColumnElement[bool]] = [Task.project_id == wanted.project_id]
    if wanted.against == "people":
        found += [
            Task.agreement.is_not(None),
            Task.gold.is_(None),
            Task.state.in_([TaskState.REVIEW, TaskState.DONE]),
            *(exists().where(*_by(user)) for user in (wanted.user_id, wanted.other_id) if user),
        ]
    else:
        found += [exists().where(*_by(wanted.user_id), *_when(wanted)), *_known(wanted.against)]
    if wanted.task_id:
        found.append(Task.id == wanted.task_id)
    if wanted.class_id and wanted.against != "gold":  # a gold answer may be all that has it
        used = exists().where(
            Annotation.project_id == wanted.project_id,
            is_of_class(wanted.project_id, wanted.class_id),
            Annotation.task_id == Task.id,
        )
        found.append(used)
    return found


def _by(user_id: uuid.UUID | None) -> list[ColumnElement[bool]]:
    done = [
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
    ]
    return [*done, Assignment.user_id == user_id] if user_id else done


def _known(against: Against) -> list[ColumnElement[bool]]:
    """Match tasks whose right labels are known: by a decision, or because they are gold."""
    if against == "gold":
        return [Task.gold.is_not(None)]
    final = aliased(Assignment)
    by_people = exists().where(final.id == Task.final_assignment_id, final.stage != Stage.SUGGEST)
    return [Task.gold.is_(None), Task.state == TaskState.DONE, by_people]


def _when(wanted: Wanted) -> list[ColumnElement[bool]]:
    found: list[ColumnElement[bool]] = []
    if wanted.since:
        first = datetime.combine(wanted.since, time(), UTC)
        found.append(Assignment.submitted_at >= first)
    if wanted.until:
        after = datetime.combine(wanted.until, time(), UTC) + timedelta(days=1)
        found.append(Assignment.submitted_at < after)
    return found


def _attempts(wanted: Wanted, tasks: Sequence[Row[Any]]) -> Any:
    query = select(Assignment.id, Assignment.task_id, Assignment.user_id).where(
        Assignment.task_id.in_([t.id for t in tasks]),
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
        *(_when(wanted) if wanted.against != "people" else []),
    )
    if wanted.user_id and wanted.against != "people":
        query = query.where(Assignment.user_id == wanted.user_id)
    return query.order_by(Assignment.id)


def _pairs(wanted: Wanted, tasks: Sequence[Row[Any]], attempts: Sequence[Row[Any]]) -> list[Pair]:
    """Return which labels to put side by side."""
    by_task: dict[uuid.UUID, list[Side]] = defaultdict(list)
    for a in attempts:
        by_task[a.task_id].append(Side(a.id, a.user_id))
    pairs: list[Pair] = []
    for t in tasks:
        sides = by_task[t.id]
        if wanted.against != "people":
            final = Side(None if wanted.against == "gold" else t.final_assignment_id, None)
            pairs += [(t.id, side, final) for side in sides]
        elif wanted.user_id is None:
            pairs += [(t.id, a, b) for a, b in combinations(sides, 2)]
        else:
            mine = [s for s in sides if s.user_id == wanted.user_id]
            others = [s for s in sides if s.user_id != wanted.user_id]
            pairs += [
                (t.id, a, b) for a in mine for b in others if wanted.other_id in (None, b.user_id)
            ]
    return pairs


def _compare_all(
    differ: Differ,
    wanted: Wanted,
    found: Findings,
    pairs: Sequence[Pair],
    labels: Labels,
    gold: dict[uuid.UUID, Sequence[Any]],
    tasks: dict[uuid.UUID, Row[Any]],
) -> None:
    for task_id, a, b in pairs:
        item_id = tasks[task_id].item_id
        first = labels.get(a.assignment_id, []) if a.assignment_id else []
        second = labels.get(b.assignment_id, []) if b.assignment_id else gold[task_id]
        one = differ.compare(first, second)
        rows = one.rows
        score = one.score
        if wanted.class_id:
            rows = [r for r in rows if r.class_id == wanted.class_id]
            if not rows:
                continue
            score = sum(r.score for r in rows) / len(rows)
        # A reviewer who changed a text corrected it, but no two people write the same words.
        counted = rows
        if wanted.against != "final":
            counted = [r for r in rows if not r.is_written] or rows
        different = [r for r in counted if not r.is_alike]
        found.compared += 1
        for r in counted:
            totals = found.classes[r.class_id]
            totals.compared += 1
            totals.differed += not r.is_alike
            totals.total += r.score
            totals.only_a += r.a_count - r.matched
            totals.only_b += r.b_count - r.matched
        mixups = _ordered(one.mixups, wanted)
        found.mixups.update(mixups)
        for m, n in mixups.items():
            found.items[m][item_id] += n
        _add_uses(found, one, wanted, item_id)
        found.alike += not different and not mixups
        count = mixups[wanted.mixup] if wanted.mixup else 0
        if count or (wanted.mixup is None and different):
            asked = _about(wanted.mixup) if wanted.mixup else ()
            shown = sorted(different or counted, key=lambda r: (r.class_id not in asked, r.score))
            # What they wrote may say why they differ.
            shown += [r for r in rows if r.is_written and not r.is_alike and r not in counted]
            found.examples.append(Example(task_id, a, b, score, count, shown))
    found.examples.sort(key=lambda e: (-e.count, e.score, str(e.task_id)))


def _add_uses(found: Findings, one: Compared, wanted: Wanted, item_id: uuid.UUID) -> None:
    for meaning, uses in one.uses.items():
        if wanted.class_id not in (None, meaning[0] or meaning[1]):
            continue
        totals = found.uses[meaning]
        totals.a, totals.b = totals.a + uses.a, totals.b + uses.b
        totals.both += uses.both
        items = found.alike_in[meaning]
        if uses.both and len(items) < _ALIKE and item_id not in items:
            items.append(item_id)


def _about(m: Mixup) -> set[str]:
    """Return the classes or the question that a mix-up is about."""
    return {m.a, m.b} if m.question_id is None else {m.question_id, m.question_id.split("/")[0]}


def _ordered(mixups: Counter[Mixup], wanted: Wanted) -> Counter[Mixup]:
    """Leave out what is about another class, and between any two people, who said what."""
    kept: Counter[Mixup] = Counter()
    for m, n in mixups.items():
        if wanted.class_id in (None, *_about(m)):
            kept[m if wanted.has_order else Mixup(m.question_id, *sorted((m.a, m.b)))] += n
    return kept


def _keep_one_per_task(found: Findings) -> None:
    """Show each item once, with the two people who agree least about it."""
    seen: set[uuid.UUID] = set()
    kept = [e for e in found.examples if e.task_id not in seen and not seen.add(e.task_id)]  # type: ignore[func-returns-value]
    found.examples = kept
