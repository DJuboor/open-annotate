"""What people said differently about one task, as single questions that a reviewer can settle.

agreement.py says how much people agree, and differences.py what is mixed up over many tasks. This
is for whoever decides about one task: is there a thing at all, what is it, which outline is right,
what does it say.

Labels that are one thing are grouped first. Of one class they are one when they overlap, and of
different classes when they share at least half of their place. Speech is grouped by who speaks
when, however somebody cut it into turns. Every group gives one dispute for each thing that people
said differently about it. So does every answer, every relation between two groups, and every
stretch of a recording that is labeled in equal parts.

Only what people submitted counts, so the disputes stay the same while a reviewer settles them.
"""

import asyncio
import re
import uuid
from collections import defaultdict
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from itertools import chain, groupby, pairwise
from typing import Any, Literal

import numpy as np
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import work
from openannotate_server.agreement import SAME_THING, AnyLabel, Asked, Comparer
from openannotate_server.checks import is_empty, is_shown, turn_of, value_problem
from openannotate_server.differences import ALIKE
from openannotate_server.labels import Attribute, LabelSchema, Question
from openannotate_server.models import Assignment, Project, Task
from openannotate_server.poses import in_world
from openannotate_server.similarity import (
    TURNED,
    Marked,
    Matrix,
    Shape,
    TrackShape,
    attributes_over_time,
    frames_of,
    heading_between,
    match,
    over_time,
    preferred,
    shared_time,
    similarity,
    similarity_of_attributes,
    similarity_of_hidden,
    similarity_of_values,
)
from openannotate_server.timeline import in_parts
from openannotate_server.wording import spoken

# Shapes of one class that have less in common than this are two things, not one drawn twice.
_ONE_THING = 0.2
# Outlines of one thing that have less in common than this are worth a choice, also in a project
# that is content with less.
_LOOSE = 0.7
# Nobody hears where a turn begins more exactly than this, in milliseconds.
_HEARD = 250

About = Literal[
    "there",  # only some of them marked it
    "class",  # what it is, or who speaks
    "attribute",
    "words",  # what somebody says in it
    "place",  # where it is, or when
    "relation",  # how two things are related, or whether they are one
    "order",  # what comes after what
    "part",  # what a stretch of equal parts is
    "answer",
]
# Labels that are one thing, by whose they are. A speaker can have several turns.
Labels = dict[uuid.UUID, list[str]]


@dataclass
class Voice:
    """What some of them said."""

    by: list[uuid.UUID]  # the ids of their work
    value: Any = None  # the class, the value or the answer. None is nothing


@dataclass
class Link:
    """What a thing is joined with, by some of those who marked both."""

    by: list[uuid.UUID]  # the ids of their work
    class_id: str  # the relation
    source: Labels
    target: Labels


@dataclass
class Dispute:
    """One thing that people said differently about."""

    id: str
    about: About
    said: list[Voice]  # what most of them said comes first
    class_id: str | None = None  # of the object, or the question
    # The attribute. Of a place, what is not alike when it is not the outline: "when" for tracks
    # whose times differ more, "front" for cuboids that face the other way, "hidden" for joints,
    # "over_time" for what changes along a track.
    name: str | None = None
    target: str | None = None  # the part of the item that the question is about
    # Of an order, one label of each thing that all of them marked, the same things for everybody.
    labels: Labels = field(default_factory=dict)
    joins: list[Labels] = field(default_factory=list)  # what a relation goes from, and to
    links: list[Link] = field(default_factory=list)  # what comes along with a thing
    time_ms: tuple[int, int] | None = None  # of equal parts


# Labels that are one thing, by the place of whoever made them: one of each person, or turns.
_Thing = dict[int, list[Marked]]


async def disputes_of(
    db: AsyncSession, project: Project, task: Task, review: Assignment | None
) -> list[Dispute]:
    """Return what people said differently about a task.

    Args:
        db: The database.
        project: The project of the task.
        task: The task.
        review: The review that is going on, if there is one. Speakers have the numbers of the
            labels it started from, and of each thing it is told which of these labels it is.
    """
    workflow = work.workflow_of(project)
    people = (await work.label_sets(db, [task.id]))[task.id]
    if len(people) < 2 or workflow.talk:  # everybody has a conversation of their own
        return []
    start = review.based_on if review else None
    if start is None:  # a review that begins now starts from these
        start = (await work.kept_when_settled(db, project, [task])).get(task.id)
    base = await db.get(Assignment, start) if start else None
    sets = [base, *(p for p in people if p.id != base.id)] if base else people
    labels = await work.labels_of_all(db, sets)
    placed = await in_world(db, [(task.id, labels[s.id]) for s in sets])
    return await asyncio.to_thread(
        disputes_in,
        {s.id: some for s, some in zip(sets, placed, strict=True)},
        {p.id for p in people},
        (await work.checker_for(db, project)).schema,
        min(max(work.dispute_limit(workflow), _LOOSE), ALIKE),
    )


def disputes_in(
    sets: Mapping[uuid.UUID, Sequence[AnyLabel]],
    people: Collection[uuid.UUID],
    schema: LabelSchema,
    limit: float,
) -> list[Dispute]:
    """Return what people said differently, in the order in which it comes in the item.

    Args:
        sets: Labels, by whose they are. Speakers have the numbers of the first.
        people: Whose word counts. Of the others it is only told which labels are the same thing.
        schema: The label schema.
        limit: How much two outlines of one thing need to have in common to be alike.
    """
    return list(_Review(sets, people, schema, limit).disputes())


class _Review:
    """Compares several sets of labels for one item."""

    def __init__(
        self,
        sets: Mapping[uuid.UUID, Sequence[AnyLabel]],
        people: Collection[uuid.UUID],
        schema: LabelSchema,
        limit: float,
    ) -> None:
        self.ids, self.schema, self.limit = list(sets), schema, limit
        self.people = [i for i, one in enumerate(self.ids) if one in people]
        self.comparer = Comparer(schema)
        read = [self.comparer.read(labels) for labels in sets.values()]
        self.frames = frames_of([m.shape for s in read for g in s.objects.values() for m in g])
        self.sets = [read[0], *(self.comparer.aligned(read[0], s, self.frames) for s in read[1:])]
        ids = ((a["id"] if isinstance(a, dict) else a.id for a in s) for s in sets.values())
        self.drawn = [{str(label_id): i for i, label_id in enumerate(some)} for some in ids]

    def disputes(self) -> Iterator[Dispute]:
        """Yield what is about things first, then how these are related, and answers last."""
        things = self._things()
        relations = _Relations(self, things)
        for i, thing in enumerate(things):
            for dispute in self._about(thing):
                if dispute.about == "there":
                    dispute.links = relations.of(i)
                yield dispute
        yield from relations.disputes()
        yield from self._parts()
        yield from self._answers()

    def voices(
        self, said: Iterable[tuple[int, Any]], is_same: Callable[[Any, Any], bool]
    ) -> list[Voice]:
        """Gather who said the same. What most said comes first, and something before nothing."""
        found: list[Voice] = []
        for who, value in said:
            same = next((v for v in found if is_same(value, v.value)), None)
            if same is None:
                found.append(same := Voice([], value))
            same.by.append(self.ids[who])
        return sorted(found, key=lambda voice: (-len(voice.by), voice.value is None))

    def labels(self, thing: _Thing) -> Labels:
        """Return whose labels are this thing."""
        return {self.ids[who]: [m.id for m in marks] for who, marks in thing.items()}

    def name_of(self, thing: _Thing) -> str:
        """Return what tells a thing from all others, for the id of a dispute."""
        who, marks = next(iter(thing.items()))
        return f"{self.ids[who]}/{marks[0].id}"

    # --- What is one thing ----------------------------------------------------------------

    def _things(self) -> list[_Thing]:
        """Group the labels that are one thing, in the order in which they come in the item."""
        objects: dict[str, list[list[Marked]]] = defaultdict(lambda: [[] for _ in self.ids])
        turns: list[list[Marked]] = [[] for _ in self.ids]
        for class_id, family in dict.fromkeys(chain.from_iterable(s.objects for s in self.sets)):
            marks = [s.objects.get((class_id, family), []) for s in self.sets]
            is_by_time = self.comparer.is_by_time([*chain.from_iterable(marks)])
            if is_by_time and self.comparer.part_ms is not None:
                continue  # see _parts
            for into, some in zip(turns if is_by_time else objects[family], marks, strict=True):
                into.extend(some)
        things = [*chain.from_iterable(map(self._objects, objects.values())), *_turns(turns)]
        return sorted(things, key=self._comes_at)

    def _comes_at(self, thing: _Thing) -> tuple[int, float, int]:
        """Return when a thing comes, so that the eye has a short way from one to the next.

        First counts the page or message it is on. Then it is when it begins, how far down it is on
        a page, or how far to the right in a picture, and what was drawn earlier comes earlier.
        """
        who, (first, *_) = next(iter(thing.items()))
        shape, drawn = first.shape, self.drawn[who][first.id]
        if isinstance(shape, TrackShape):
            return 0, shape.first, drawn
        number = re.search(r"\d+", str(shape.place or ""))
        begins: float = 0
        if shape.family in ("range", "moment"):
            begins = shape.range[0]
        elif shape.family != "cuboid":
            begins = shape.bounds[0 if shape.place is None else 1]
        return int(number[0]) if number else 0, begins, drawn

    def _objects(self, sides: list[list[Marked]]) -> list[_Thing]:
        """Give every object the one that is most like it: of its class first, and then of any."""
        things: list[_Thing] = []
        for who, left in enumerate(sides):
            for is_same_class in (True, False):
                free = [t for t in things if who not in t]
                if not left or not free:
                    continue
                pairs = self._most_alike(left, free, is_same_class=is_same_class)
                for i, j, _ in pairs:
                    free[j][who] = [left[i]]
                taken = {i for i, _, _ in pairs}
                left = [m for i, m in enumerate(left) if i not in taken]
            things += [{who: [m]} for m in left]
        return things

    def _most_alike(
        self, marks: list[Marked], things: list[_Thing], *, is_same_class: bool
    ) -> list[tuple[int, int, float]]:
        """Pair objects with the things they are."""
        there = [(j, m) for j, t in enumerate(things) for some in t.values() for m in some]
        alike, is_one = self._compare(marks, [m for _, m in there])
        if is_same_class:
            classes = np.array([m.class_id for _, m in there], object)
            is_one &= np.array([m.class_id for m in marks], object)[:, None] == classes[None]
        else:
            is_one = alike >= SAME_THING
        best = np.zeros((len(things), len(marks)))
        np.maximum.at(best, [j for j, _ in there], np.where(is_one, alike, 0).T)
        return match(best.T)

    def _compare(self, left: list[Marked], right: list[Marked]) -> tuple[Matrix, Any]:
        """Return how alike things are, and whether they are one if they have the same class."""
        a, b = [m.shape for m in left], [m.shape for m in right]
        if isinstance(a[0], TrackShape):
            over = over_time(a, b, self.frames)  # type: ignore[arg-type]
            # Whoever followed it for a shorter time still followed the same thing.
            shorter = np.minimum(over.shown[0][:, None], over.shown[1][None])
            is_within = (over.together > 0) & (over.together >= SAME_THING * shorter)
            return over.score, (over.score >= _ONE_THING) | is_within
        alike = similarity(a, b, self.frames)
        # Whoever marks words or a stretch of time means the same by any part of it.
        return alike, (alike > 0) & (alike >= (0 if a[0].family == "range" else _ONE_THING))

    # --- What they said differently about a thing -------------------------------------------

    def _about(self, thing: _Thing) -> Iterator[Dispute]:
        marked = {who: thing[who] for who in self.people if who in thing}
        if not marked:
            return
        classes = self.voices(((w, marks[0].class_id) for w, marks in marked.items()), _is_equal)
        main, key, labels = classes[0].value, self.name_of(thing), self.labels(thing)

        def dispute(about: About, said: list[Voice], name: str | None = None) -> Dispute:
            more = "" if name is None else f"/{name}"
            return Dispute(f"{about}/{key}{more}", about, said, main, name, labels=labels)

        if len(marked) < len(self.people):
            there = ((who, main if who in marked else None) for who in self.people)
            yield dispute("there", self.voices(there, _is_equal))
        if len(classes) > 1:
            yield dispute("class", classes)
        is_one_each = all(len(marks) == 1 for marks in marked.values())
        for voice in classes if is_one_each else ():
            alike = {who: m for who, (m,) in marked.items() if m.class_id == voice.value}
            for asked, said in self._attributes(voice.value, alike):
                found = dispute("attribute", said, asked)
                found.class_id = voice.value
                yield found
        texts = {who: " ".join(m.transcript or "" for m in marks) for who, marks in marked.items()}
        words = self.voices(texts.items(), lambda a, b: spoken(a) == spoken(b))
        if len(words) > 1:
            yield dispute("words", [Voice(v.by, v.value or None) for v in words])
        if is_one_each:
            for name, said in self._places({who: m for who, (m,) in marked.items()}):
                yield dispute("place", said, name)

    def _attributes(
        self, class_id: str, marked: dict[int, Marked]
    ) -> Iterator[tuple[str, list[Voice]]]:
        """Yield the attributes with different values, of those that had to be set."""
        for one in self.comparer.attributes.get(class_id, []):
            values = {who: m.attributes.get(one.id) for who, m in marked.items()}
            said = {
                # A box that nobody ticked means no.
                who: bool(value) if one.type == "boolean" else None if is_empty(value) else value
                for who, value in values.items()
                if not (one.per_frame and isinstance(marked[who].shape, TrackShape))
                and is_shown(one.show_if, marked[who].attributes.get)
                and (is_empty(value) or not value_problem(one, value))
            }
            voices = self.voices(said.items(), lambda a, b, one=one: _is_same_value(one, a, b))
            if len(voices) > 1:
                yield one.id, voices

    def _places(self, marked: dict[int, Marked]) -> Iterator[tuple[str | None, list[Voice]]]:
        """Yield who agrees about where a thing is, and then about what goes with that."""
        who, marks = list(marked), list(marked.values())
        if len(marks) < 2 or marks[0].shape.family == "moment":
            return
        shapes = [m.shape for m in marks]
        place = similarity(shapes, shapes, self.frames)
        if self.comparer.is_by_time(marks):
            ends = np.array([s.range for s in shapes])  # type: ignore[union-attr]
            place = np.where((abs(ends[:, None] - ends) <= _HEARD).all(2), 1, place)
        differ = place < self.limit
        measures: list[tuple[str | None, Matrix]] = [(None, place)]
        if differ.any():
            # Two tracks are as alike as the share of the time in which both are there, times how
            # alike they are then. Asked is about the lower one.
            pairs = [(i, j) for i, j in np.argwhere(differ) if i < j]
            if all(place[i, j] < self._while_both(shapes[i], shapes[j]) ** 2 for i, j in pairs):
                measures = [("when", place)]
        else:
            pairs = [[self._details(a, b) for b in marks] for a in marks]
            names = pairs[0][0].keys()
            measures = [(n, np.array([[p[n] for p in row] for row in pairs])) for n in names]
        for name, alike in measures:
            # Around the one who is most like all the others, or the first of several. Two people
            # are as like each other, so they come in the same order each time.
            order = np.argsort(-alike.sum(1).round(6), kind="stable").tolist()
            said = self.voices(
                ((who[i], i) for i in order),
                lambda i, j, alike=alike: bool(alike[i, j] >= self.limit),
            )
            if len(said) > 1:
                yield name, [Voice(v.by) for v in said]

    def _while_both(self, a: Shape | TrackShape, b: Shape | TrackShape) -> float:
        """Compare the places of two tracks as long as both of them are visible."""
        if not isinstance(a, TrackShape) or not isinstance(b, TrackShape):
            return 0.0
        frames = [frame for frame in self.frames if a.at(frame) and b.at(frame)]
        return float(similarity([a], [b], frames)[0, 0]) if frames else 0.0

    def _details(self, a: Marked, b: Marked) -> dict[str | None, float]:
        """Compare what goes with the place of a thing: see Dispute.name."""
        found: dict[str | None, float | None] = {}
        if a.shape.family.endswith("cuboid"):
            turned = heading_between(a.shape, b.shape, self.frames)
            found["front"] = float(turned is None or turned <= TURNED)
        if a.shape.family.endswith("keypoints"):
            found["hidden"] = similarity_of_hidden(a.shape, b.shape, self.frames)
        if isinstance(a.shape, TrackShape):
            fields = [f for f in self.comparer.attributes.get(a.class_id, []) if f.per_frame]
            is_same = a.class_id == b.class_id
            found["over_time"] = (
                attributes_over_time(fields, a, b, self.frames) if fields and is_same else None
            )
        return {name: 1.0 if score is None else score for name, score in found.items()}

    # --- Equal parts, and answers -------------------------------------------------------------

    def _parts(self) -> Iterator[Dispute]:
        """Yield every stretch of equal parts that is not the same for all."""
        length = self.comparer.part_ms
        if length is None:
            return
        stretches = [
            [
                (m.class_id, *m.shape.range)  # type: ignore[union-attr]
                for marks in self.sets[who].objects.values()
                if self.comparer.is_by_time(marks)
                for m in marks
            ]
            for who in self.people
        ]
        last = max((end for some in stretches for _, _, end in some), default=0)
        called = [
            {part: class_id for class_id, start, end in some for part in range(start, end)}
            for some in in_parts(stretches, length)
        ]
        count = max((part for one in called for part in one), default=-1) + 1
        for said, run in groupby(range(count), key=lambda part: [c.get(part) for c in called]):
            parts = list(run)
            voices = self.voices(zip(self.people, said, strict=True), _is_equal)
            if len(voices) > 1:
                start, end = round(parts[0] * length), round((parts[-1] + 1) * length)
                yield Dispute(f"part/{start}", "part", voices, time_ms=(start, min(end, last)))

    def _answers(self) -> Iterator[Dispute]:
        """Yield every question with different answers, of those who were asked."""
        given = self.comparer.up_to_the_end(*(self.sets[who].answers for who in self.people))
        targets: dict[str, set[str | None]] = defaultdict(set)
        for question_id, target in chain.from_iterable(given):
            targets[question_id].add(target)
        for one in self.schema.questions:
            # Criteria that people wrote are taken one by one.
            for target in sorted(targets[one.id], key=_in_order) if one.type != "rubric" else ():
                said = (
                    (who, answers.get((one.id, target)))
                    for who, answers in zip(self.people, given, strict=True)
                    if _is_asked(one, target, answers)
                )
                voices = self.voices(said, lambda a, b, one=one: _is_same_answer(one, a, b))
                if len(voices) > 1:
                    key = f"answer/{one.id}/{target or ''}"
                    yield Dispute(key, "answer", voices, one.id, target=target)


class _Relations:
    """Compares which things people joined, of those that they marked both of."""

    def __init__(self, review: _Review, things: list[_Thing]) -> None:
        self.review, self.things = review, things
        self.means = {r.id: r.means for r in review.schema.relations}
        # Which thing each label is.
        self.at = [
            {m.id: i for i, thing in enumerate(things) for m in thing.get(who, [])}
            for who in range(len(review.ids))
        ]
        self.first = list(range(len(things)))  # leads to the first of those that are one for all

    def of(self, thing: int) -> list[Link]:
        """Return what people joined a thing with."""
        by: dict[tuple[str, int, int], list[uuid.UUID]] = defaultdict(list)
        for who, relation, a, b in self._ends("link", "same", "order"):
            if thing in (a, b) and a != b:
                by[relation, a, b].append(self.review.ids[who])
        return [
            Link(
                ids,
                relation,
                self.review.labels(self.things[a]),
                self.review.labels(self.things[b]),
            )
            for (relation, a, b), ids in by.items()
        ]

    def disputes(self) -> Iterator[Dispute]:
        """Yield what people take for one thing first, because relations are to any part of it."""
        yield from self._same()
        yield from self._links()
        yield from self._orders()

    def _dispute(self, a: int, b: int, said: list[Voice]) -> Dispute:
        name = next(v.value for v in said if v.value)
        ends = self.things[a], self.things[b]
        key = "/".join(["relation", name, *map(self.review.name_of, ends)])
        return Dispute(key, "relation", said, name, joins=[*map(self.review.labels, ends)])

    def _root(self, thing: int) -> int:
        while self.first[thing] != thing:
            thing = self.first[thing]
        return thing

    def _same(self) -> Iterator[Dispute]:
        """Yield every two things that are one only for some, unless that follows from others."""
        people, names = self.review.people, iter(self.review.comparer.same)
        name = next(names, None)
        if name is None:
            return
        one: dict[int, dict[int, set[int]]] = {
            who: {
                here[i]: {here[o] for o in self.review.sets[who].things.get(i, [i]) if o in here}
                for i in here
            }
            for who in people
            for here in [self.at[who]]
        }
        pairs = {p for who in people for some in one[who].values() for p in pairwise(sorted(some))}
        open_ = []
        for a, b in sorted(pairs):
            asked = [who for who in people if a in one[who] and b in one[who]]
            if all(b in one[who][a] for who in asked):
                first, second = sorted((self._root(a), self._root(b)))
                self.first[second] = first
            else:
                open_.append((a, b, asked))
        known = set()
        for a, b, asked in open_:
            ends = frozenset((self._root(a), self._root(b)))
            if len(ends) == 2 and ends not in known:
                known.add(ends)
                said = ((who, name if b in one[who][a] else None) for who in asked)
                yield self._dispute(a, b, self.review.voices(said, _is_equal))

    def _ends(self, *means: str) -> Iterator[tuple[int, str, int, int]]:
        """Yield the relations with these meanings that everybody has, between things."""
        for who in self.review.people:
            here = self.at[who]
            for relation, source, target in self.review.sets[who].relations:
                if self.means.get(relation) in means and source in here and target in here:
                    yield who, relation, here[source], here[target]

    def _links(self) -> Iterator[Dispute]:
        """Yield every two things that are not joined in the same way for all."""
        names: dict[tuple[int, int], dict[int, set[str]]] = defaultdict(lambda: defaultdict(set))
        places: dict[tuple[int, int], tuple[int, int]] = {}
        for who, relation, a, b in self._ends("link"):
            ends = self._root(a), self._root(b)
            places.setdefault(ends, (a, b))
            names[ends][who].add(relation)
        known = {who: {self._root(i) for i in self.at[who].values()} for who in self.review.people}
        for ends, by in names.items():
            asked = {who: by.get(who, set()) for who in known if known[who].issuperset(ends)}
            shared = set.intersection(*asked.values())
            rest = {who: some - shared for who, some in asked.items()}
            # One relation in place of another is one question, and more of them are one each.
            several = sorted(set().union(*rest.values()))
            if all(len(some) < 2 for some in rest.values()):
                questions = [{who: next(iter(some), None) for who, some in rest.items()}]
            else:
                questions = [
                    {w: n if n in some else None for w, some in rest.items()} for n in several
                ]
            for question in questions:
                voices = self.review.voices(question.items(), _is_equal)
                if len(voices) > 1:
                    yield self._dispute(*places[ends], voices)

    def _orders(self) -> Iterator[Dispute]:
        """Yield the orders that are not the same for all, of what all of them marked."""
        followed: dict[str, dict[int, dict[int, int]]] = defaultdict(lambda: defaultdict(dict))
        for who, relation, a, b in self._ends("order"):
            followed[relation][who][a] = b
        shared = set.intersection(*(set(self.at[who].values()) for who in self.review.people))
        labels = {
            one: [self.things[i][who][0].id for i in sorted(shared)]
            for who, one in enumerate(self.review.ids)
            if shared.issubset(self.at[who].values())
        }
        for relation, by in followed.items():
            said = ((who, _among(by.get(who, {}), shared)) for who in self.review.people)
            voices = self.review.voices(said, _is_equal)
            if len(voices) > 1:
                key, without = f"order/{relation}", [Voice(v.by) for v in voices]
                yield Dispute(key, "order", without, relation, labels=labels)


def _among(after: dict[int, int], some: set[int]) -> dict[int, int]:
    """Return what comes after what, as if there were only some of the things."""
    found = {}
    for one in some & after.keys():
        following, seen = after.get(one), {one}
        while following is not None and following not in some and following not in seen:
            seen.add(following)
            following = after.get(following)
        if following in some:
            found[one] = following
    return found


def _turns(sides: list[list[Marked]]) -> list[_Thing]:
    """Group what one speaker says at one time, however it was cut.

    What only some of them have is then the same as what others heard from somebody else just then.
    """
    marks = sorted(
        ((who, mark) for who, some in enumerate(sides) for mark in some),
        key=lambda one: one[1].shape.range,  # type: ignore[union-attr]
    )
    group = [[i] for i in range(len(marks))]  # one list for all turns that are one thing
    speaking: dict[str, list[int]] = defaultdict(list)  # the turns of each that may go on
    for i, (who, mark) in enumerate(marks):
        going = speaking[mark.class_id]
        going[:] = [j for j in going if _ends_at([marks[j][1]]) > _begins_at([mark])]
        for j in going:
            other, before = marks[j]
            if other != who and group[i] is not group[j] and _share([before], [mark]) >= SAME_THING:
                group[j].extend(joined := group[i])
                for k in joined:
                    group[k] = group[j]
        going.append(i)
    things: list[_Thing] = []
    for some in {id(one): one for one in group}.values():
        thing: _Thing = {who: [] for who in sorted({marks[i][0] for i in some})}
        for i in sorted(some):
            thing[marks[i][0]].append(marks[i][1])
        things.append(thing)
    things.sort(key=lambda thing: min(map(_begins_at, thing.values())))
    for i, thing in enumerate(things):
        end = max(map(_ends_at, thing.values()), default=0)
        for other in things[i + 1 :]:
            if other and min(map(_begins_at, other.values())) >= end:
                break
            if thing and other and thing.keys().isdisjoint(other):
                mine, theirs = next(iter(thing.values())), next(iter(other.values()))
                if _share(mine, theirs) >= SAME_THING:
                    thing |= other
                    other.clear()
    return [dict(sorted(thing.items())) for thing in things if thing]


def _begins_at(marks: Sequence[Marked]) -> int:
    return min(m.shape.range[0] for m in marks)  # type: ignore[union-attr]


def _ends_at(marks: Sequence[Marked]) -> int:
    return max(m.shape.range[1] for m in marks)  # type: ignore[union-attr]


def _share(a: Sequence[Marked], b: Sequence[Marked]) -> float:
    """Return how much of the shorter of two lists of turns is in the other."""
    lengths = [sum(_ends_at([m]) - _begins_at([m]) for m in some) for some in (a, b)]
    return shared_time([m.shape for m in a], [m.shape for m in b]) / max(min(lengths), 1)  # type: ignore[misc]


def _is_equal(a: Any, b: Any) -> bool:
    return bool(a == b)


def _is_same_value(one: Attribute, a: Any, b: Any) -> bool:
    return similarity_of_attributes([one], {one.id: a}, {one.id: b}) in (None, 1)


def _is_same_answer(question: Question, a: Any, b: Any) -> bool:
    if question.type == "preference" and not (is_empty(a) or is_empty(b)):
        return preferred(a) == preferred(b)  # how much better it is, is a matter of taste
    return similarity_of_values(question, a, b) == 1


def _is_asked(question: Question, target: str | None, answers: Mapping[Asked, Any]) -> bool:
    """Return whether somebody with these answers was asked this, see SchemaChecker._asked."""

    def value_of(field: str) -> Any:
        around = (answers.get((field, part)) for part in (target, turn_of(target), None))
        return next((value for value in around if value is not None), None)

    return is_shown(question.show_if, value_of)


def _in_order(target: str | None) -> list[tuple[bool, int, str]]:
    """Return what sorts messages/2 before messages/10."""
    parts = (target or "").split("/")
    return [(p.isdigit(), int(p) if p.isdigit() else 0, p) for p in parts]
