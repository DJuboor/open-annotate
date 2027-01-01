"""How much people agree about an item, from 0 to 1.

Objects of the same class are matched one to one, the most similar first (see similarity.py for
what similar means). A matched pair scores its similarity; when the objects have attributes or a
transcript, half of that depends on whether those agree as well. The score of all objects is

    2 * (sum over matched pairs) / (objects of one person + objects of the other)

so an object only one person marked costs as much as a pair that does not overlap.

Some things are compared by time instead, because where people cut them says nothing. Speech, which
is speakers and every class whose stretches are written down, scores the time that both gave to the
same class:

    2 * (time both gave to it) / (time one person gave to it + time the other gave to it)

Half of that depends on the words, all that somebody says in a recording one after the other. It
weighs as much as the stretches that both made. Recordings in equal parts, such as the half minutes
of a night, score the share of parts that have the same class for both, of all that at least one
of them labeled (see timeline.py). What is marked beside the parts, such as an apnea, counts as an
object like any other.

Beside the score, every comparison carries what papers report about such data, as fractions that
add up over items (see Comparison).

Some classes only tell things apart, such as Speaker 1 and Speaker 2. Who got which number says
nothing, so the numbers of one person are first given to the other's in the way in which most is
shared: the most time for segments, as in scores for who speaks when, and the most overlap for
everything else. Over many items such classes are counted together, under their heading, because
Speaker 1 of one recording is not Speaker 1 of the next.

A relation matches when it has the same type and joins the same two matched objects.

Relations with the meaning "same" say which objects are one thing. In which order people joined
those does not matter, so every two objects of a thing count as one such relation, and a relation
to any object of a thing is one to the thing.

Answers score by the type of their question: exact for select and boolean, shared options for
multiselect, distance on the scale for numbers, and rank correlation for rankings. An answer only
one person gave scores 0, and a question nobody answered does not count. When an answer ends a
question, such as the first mistake of a solution, nothing after it counts for either person.

Two people never write the same words, so written answers say nothing about agreement and are left
out. Only where somebody is compared with a known answer, and that is nothing but a text, they have
to be the same.

When an item has both objects and answers, each half counts the same.

A mean hides the one question that people answer differently among nine they agree about, and the
ten boxes that only one of two people drew when both gave the same answer. So each question, and
everything that people marked, is also looked at by itself, see Agreement.least. Where people
compare two responses, that is only about which one they prefer: how much better it is, and what
decided it, are no reason to have a reviewer look at it.
"""

from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import chain, combinations
from statistics import fmean
from typing import Any, NamedTuple

import numpy as np

from openannotate_server.chance import (
    Answers,
    Crossed,
    Draws,
    Keep,
    Level,
    Number,
    PairShares,
    Ratings,
    Shares,
    beyond,
    cohen_kappa,
    ranged,
)
from openannotate_server.checks import (
    Label,
    criterion_in,
    is_empty,
    is_last,
    targets_of,
    value_problem,
)
from openannotate_server.labels import (
    OWN_WORDS,
    Kind,
    LabelSchema,
    ObjectClass,
    Question,
    RelationType,
)
from openannotate_server.measures import Fractions, of_edges, of_objects, of_texts
from openannotate_server.similarity import (
    Marked,
    assign,
    frames_of,
    match,
    order_of_pairs,
    over_time,
    preferred,
    scale_of,
    shape_of,
    shared_by_time,
    shared_time,
    similarity,
    similarity_of_attributes,
    similarity_of_details,
    similarity_of_values,
)
from openannotate_server.timeline import Table, in_parts, side_by_side
from openannotate_server.wording import spoken

# Two marks that share this much are one thing, whatever they are called.
SAME_THING = 0.5

AnyLabel = Label | dict[str, Any]
Asked = tuple[str, str | None]  # a question and the part of the item it is about
Relation = tuple[str, str, str]  # its type, and the objects it joins


# --- Comparing two sets of labels --------------------------------------------------------


@dataclass
class LabelSet:
    """What one person or model said about an item, ready to be compared."""

    objects: dict[tuple[str, str], list[Marked]] = field(default_factory=lambda: defaultdict(list))
    relations: list[Relation] = field(default_factory=list)
    things: dict[str, list[str]] = field(default_factory=dict)  # the objects one is the same as
    same: set[str] = field(default_factory=set)  # the relation types that say so
    answers: dict[Asked, Any] = field(default_factory=dict)

    def renamed(self, names: Mapping[str, str]) -> "LabelSet":
        """Return the same labels with other classes."""
        objects: dict[tuple[str, str], list[Marked]] = defaultdict(list)
        for (class_id, family), group in self.objects.items():
            name = names.get(class_id, class_id)
            objects[name, family] = [replace(m, class_id=name) for m in group]
        return replace(self, objects=objects)

    def used(self) -> set[str]:
        """Return the classes and relation types that occur."""
        return {c for c, _ in self.objects} | {r[0] for r in self.relations}

    def join(self, types: set[str]) -> None:
        """Replace relations of these types by one for every two objects that they make the same."""
        links = [r for r in self.relations if r[0] in types]
        if not links:
            return
        self.same = types
        for _, a, b in links:
            one, other = self.things.get(a, [a]), self.things.get(b, [b])
            if one is not other:
                one.extend(other)
                self.things.update(dict.fromkeys(one, one))
        kinds = {a: relation for relation, a, _ in links} | {
            b: relation for relation, _, b in links
        }
        self.relations = [r for r in self.relations if r[0] not in types]
        for thing in {id(t): t for t in self.things.values()}.values():
            self.relations += [(kinds[thing[0]], a, b) for a, b in combinations(thing, 2)]

    def relations_as(
        self, other: "LabelSet", partner: Mapping[str, str] | None = None
    ) -> Counter[Relation]:
        """Count the relations here, as relations between objects of the other set.

        Args:
            other: The other set, or this one.
            partner: The object of the other set for each object here that has one. Without it the
                other set is this one.
        """

        def there(end: str) -> str:
            return end if partner is None else partner.get(end, "")

        def thing(end: str) -> str:
            found = next(filter(None, map(there, self.things.get(end, [end]))), "")
            return other.things.get(found, [found])[0]

        counts: Counter[Relation] = Counter()
        for relation, a, b in self.relations:
            if relation in self.same:
                first, last = sorted((there(a), there(b)))
                counts[relation, first, last] += 1
            else:
                counts[relation, thing(a), thing(b)] += 1
        return counts


OfClass = dict[tuple[str, str | None], tuple[float, float]]


@dataclass
class Comparison:
    """How two sets of labels compare."""

    # For each class, twice the sum of the scores of matched pairs, and the number of objects. What
    # is compared by time has its score times the number of stretches, and that number.
    objects: dict[str, tuple[float, float]] = field(default_factory=dict)
    answers: dict[Asked, float] = field(default_factory=dict)
    written: dict[Asked, float] = field(default_factory=dict)  # answers in people's own words
    # What the field of this data reports, as the two parts of a fraction that add up over items:
    # (how much was the same, how much there was), by the name of the measure and the class. The
    # class is None for a measure about everything that was marked. services/web/src/pages/
    # projects/quality/measures.ts says what each of them is.
    measures: OfClass = field(default_factory=dict)
    # What the first called something and what the second called it, None for nothing, with how much
    # there was of it: equal parts, milliseconds of speech, or objects. Classes that are compared by
    # time have their own id here, speakers the numbers of the first. All others go by what they
    # are counted as, and only two that share at least half of their place are one thing.
    table: Table = field(default_factory=Counter)
    # How much is wrong if the first is right, and how much the first has of it: der, wer and cer.
    errors: OfClass = field(default_factory=dict)

    @property
    def is_only_written(self) -> bool:
        """Return whether there is nothing here that two people can agree about."""
        return bool(self.written) and not self.answers and not self.objects

    @property
    def marked(self) -> float:
        """Return how much the objects and relations agree. Two people without any agree."""
        if not self.objects:
            return 1.0
        scores, counts = zip(*self.objects.values(), strict=True)
        return sum(scores) / sum(counts)

    @property
    def score(self) -> float:
        """Return the agreement from 0 to 1. Two empty sets agree."""
        if self.is_only_written:
            return fmean(self.written.values())
        halves = []
        if self.objects:
            halves.append(self.marked)
        if self.answers:
            halves.append(fmean(self.answers.values()))
        return fmean(halves) if halves else 1.0


def _place(target: str) -> int:
    """Return which message or turn a target such as "messages/2" or "turns/0" is."""
    return int(target.split("/")[1])


class Comparer:
    """Compares sets of labels made with one label schema."""

    def __init__(self, schema: LabelSchema) -> None:
        self.schema = schema
        self.attributes = {c.id: c.attributes for c in schema.classes}
        self.questions = {q.id: q for q in schema.questions}
        self.same = {r.id for r in schema.relations if r.means == "same"}
        self.numbered = _numbered(schema)  # the heading of each class that only tells things apart
        self.parts = schema.parts  # how long a part is, for the classes that are for whole parts

    def counted_as(self, class_id: str) -> str:
        """Return what a class is counted as over many items: itself, or its heading."""
        return self.numbered.get(class_id, class_id)

    @property
    def marks(self) -> list[ObjectClass | RelationType]:
        """What objects and relations are counted as, in the order of the schema."""
        by_id = {c.id: c for c in self.schema.classes}
        ids = dict.fromkeys(self.counted_as(c.id) for c in self.schema.markable)
        return [*(by_id[i] for i in ids), *self.schema.relations]

    def names_for(self, a: LabelSet, b: LabelSet, frames: Sequence[int]) -> dict[str, str]:
        """Return what each numbered class of b is called in a, where that is something else."""
        groups: dict[str, list[str]] = defaultdict(list)
        for class_id, heading in self.numbered.items():
            groups[heading].append(class_id)
        names: dict[str, str] = {}
        for members in groups.values():
            used = {c for c, _ in (*a.objects, *b.objects)}
            if used.isdisjoint(members):
                continue
            place = {c: i for i, c in enumerate(members)}
            shared = np.zeros((len(members), len(members)))
            for (mine, family), left in a.objects.items():
                for (theirs, other), right in b.objects.items():
                    if mine in place and theirs in place and family == other:
                        shared[place[theirs], place[mine]] += _shared(left, right, frames)
            # Whoever has no counterpart gets a number that is free, best the one there was.
            free = [c not in {used for used, _ in a.objects} for c in members]
            least = 1e-6 * max(shared.max(), 1)
            pairs = assign(shared + least * np.array(free) + least / 2 * np.eye(len(members)))
            names |= {members[i]: members[j] for i, j in enumerate(pairs) if i != j}
        return names

    def aligned(self, a: LabelSet, b: LabelSet, frames: Sequence[int]) -> LabelSet:
        """Return b with the numbers of a, see names_for."""
        names = self.names_for(a, b, frames) if self.numbered else {}
        return b.renamed(names) if names else b

    def read(self, labels: Iterable[AnyLabel], nothing_ticked: Iterable[Asked] = ()) -> LabelSet:
        """Sort labels by what they can be compared with.

        Answers that no longer fit the schema, because it changed since, are left out.

        Args:
            labels: What somebody said.
            nothing_ticked: Questions with several options of which this person saw all and chose
                none, which is an answer too. See shown.py.
        """
        found = LabelSet(answers={asked: [] for asked in nothing_ticked})
        for label in labels:
            if isinstance(label, dict):
                label_id, confidence = label.get("id"), label.get("confidence")
                class_id, kind, data = label["class_id"], label["kind"], label["data"]
                attributes = label.get("attributes")
            else:
                label_id, confidence = label.id, getattr(label, "confidence", None)
                class_id, kind, data = label.class_id, label.kind, label.data
                attributes = label.attributes
            if kind == Kind.ANSWER:
                question, value = self.questions.get(class_id), data.get("value")
                if question and not is_empty(value) and not value_problem(question, value):
                    found.answers[class_id, data.get("target")] = value
            elif kind == Kind.RELATION:
                found.relations.append((class_id, str(data["source"]), str(data["target"])))
            else:
                shape = shape_of(str(kind), data)
                marked = Marked(str(label_id), class_id, shape, attributes or {}, confidence)
                found.objects[class_id, shape.family].append(marked)
        (found.answers,) = self.up_to_the_end(found.answers)
        found.join(self.same)
        return found

    def up_to_the_end(self, *answers: dict[Asked, Any]) -> list[dict[Asked, Any]]:
        """Leave out what comes after an answer that ends its question, such as the first mistake.

        With several sets, the one that ends first counts for all: whoever saw the mistake earlier
        never said anything about the steps after it, so nobody disagrees there.
        """
        ends: dict[str, int] = {}
        for (question, target), value in chain.from_iterable(a.items() for a in answers):
            if target and is_last(self.questions[question], value):
                ends[question] = min(ends.get(question, _place(target)), _place(target))
        if not ends:
            return list(answers)
        return [
            {(q, t): v for (q, t), v in a.items() if q not in ends or not t or _place(t) <= ends[q]}
            for a in answers
        ]

    def compare(self, a: LabelSet, b: LabelSet, frames: Sequence[int]) -> Comparison:
        """Compare two sets of labels for one item."""
        b = self.aligned(a, b, frames)
        found = Comparison()
        partner: dict[str, str] = {}
        timed: tuple[list[Marked], list[Marked]] = ([], [])
        spare: dict[str, tuple[list[Marked], list[Marked]]] = defaultdict(lambda: ([], []))
        for key in sorted(a.objects.keys() | b.objects.keys()):
            class_id, family = key
            left, right = a.objects.get(key, []), b.objects.get(key, [])
            shapes_a, shapes_b = [m.shape for m in left], [m.shape for m in right]
            is_over_time = family.startswith("track")
            over = over_time(shapes_a, shapes_b, frames) if is_over_time else None  # type: ignore[arg-type]
            pairs = match(over.score if over else similarity(shapes_a, shapes_b, frames))
            partner |= {left[i].id: right[j].id for i, j, _ in pairs}
            counted, is_part = self.counted_as(class_id), class_id in self.parts
            if (left or right)[0].shape.kind == Kind.SEGMENT and family == "range" and not is_part:
                _report(found.measures, counted, of_edges(left, right, pairs))
            if self.is_by_time([*left, *right]):
                timed[0].extend(left)
                timed[1].extend(right)
                continue
            fields, score = self.attributes.get(class_id, []), 0.0
            for i, j, overlap in pairs:
                details = similarity_of_details(fields, left[i], right[j], frames)
                score += overlap if details is None else overlap * (1 + details) / 2
            _add(found.objects, counted, 2 * score, len(left) + len(right))
            _report(found.measures, counted, of_objects(left, right, pairs, over))
            if family == "region":
                read = [f.id for f in fields if f.type == "text"]
                _compare_texts(found, counted, read, [(left[i], right[j]) for i, j, _ in pairs])
            if pairs:
                found.table[counted, counted] += len(pairs)
            taken = {i for i, _, _ in pairs}, {j for _, j, _ in pairs}
            spare[family][0].extend(m for i, m in enumerate(left) if i not in taken[0])
            spare[family][1].extend(m for j, m in enumerate(right) if j not in taken[1])
        for left, right in spare.values():
            self._call(found, left, right, frames)
        if timed[0] or timed[1]:
            self._compare_times(found, *timed)
        there = b.relations_as(b)
        here = a.relations_as(b, partner)
        for relation in {r for r, _, _ in (*a.relations, *b.relations)}:
            same = sum(n for key, n in (here & there).items() if key[0] == relation)
            total = sum(r[0] == relation for r in (*a.relations, *b.relations))
            _add(found.objects, relation, 2 * same, total)
        first, second = self.up_to_the_end(a.answers, b.answers)
        for asked in first.keys() | second.keys():
            question = self.questions[asked[0]]
            into = found.written if question.type in OWN_WORDS else found.answers
            into[asked] = similarity_of_values(question, first.get(asked), second.get(asked))
        return found

    def is_by_time(self, marked: Sequence[Marked]) -> bool:
        """Return whether only the time these have counts, and not where they were cut.

        Args:
            marked: What both sides marked with one class, in one way.
        """
        one = marked[0]
        if one.shape.kind != Kind.SEGMENT or one.shape.family == "moment":
            return False
        # Beside the stages of a night, an apnea is a thing that has a beginning and an end.
        if self.parts:
            return one.class_id in self.parts
        return one.class_id in self.numbered or any(m.transcript for m in marked)

    @property
    def part_ms(self) -> float | None:
        """How long the parts are that a recording is labeled in, if it has any."""
        return next(iter(self.parts.values()), None)

    def _call(
        self, found: Comparison, left: list[Marked], right: list[Marked], frames: Sequence[int]
    ) -> None:
        """Count what has no counterpart in its class: under another name, or only one has it."""
        first = [self.counted_as(m.class_id) for m in left]
        second = [self.counted_as(m.class_id) for m in right]
        overlaps = similarity([m.shape for m in left], [m.shape for m in right], frames)
        # Something called Mouse 2 in place of Mouse 1 is one that is missing and one too many.
        is_other = np.array(first, object)[:, None] != np.array(second, object)[None]
        pairs = match(np.where((overlaps >= SAME_THING) & is_other, overlaps, 0))
        found.table.update((first[i], second[j]) for i, j, _ in pairs)
        taken = {i for i, _, _ in pairs}, {j for _, j, _ in pairs}
        found.table.update((c, None) for i, c in enumerate(first) if i not in taken[0])
        found.table.update((None, c) for j, c in enumerate(second) if j not in taken[1])

    def times(self, left: Sequence[Marked], right: Sequence[Marked]) -> Table:
        """Return for how long, or for how many equal parts, what was called what."""
        first, second = ([(m.class_id, *m.shape.range) for m in s] for s in (left, right))  # type: ignore[union-attr]
        if self.part_ms is not None:
            first, second = in_parts(first, second, self.part_ms)
        return side_by_side(first, second)

    def _compare_times(
        self, found: Comparison, left: Sequence[Marked], right: Sequence[Marked]
    ) -> None:
        """Compare stretches whose borders say nothing: speech, and recordings in equal parts."""
        part, table = self.part_ms, self.times(left, right)
        found.table.update(table)
        marks = Counter(self.counted_as(m.class_id) for m in (*left, *right))
        for counted in marks:
            # The time in which both, the first and the second say it, and at least one of them.
            both = by_first = by_second = either = counts = 0.0
            for said, time in table.items():
                mine, theirs = (c is not None and self.counted_as(c) == counted for c in said)
                both += time * (mine and said[0] == said[1])
                by_first, by_second = by_first + time * mine, by_second + time * theirs
                either += time * (mine or theirs)
                # Where each says something else, half of the time counts for each of the two.
                counts += time * (mine or theirs if None in said else (mine + theirs) / 2)
            details = self._said(found, counted, left, right)
            alike = both if details is None else both * (1 + details) / 2
            _report(found.measures, counted, {"same_time": (both, either)}, everything=False)
            if part is None:
                marked, there = marks[counted], (by_first + by_second) / 2
            else:
                marked, there = counts * marks.total() / table.total(), counts
            _add(found.objects, counted, marked * alike / there, marked)
            _report(found.measures, counted, {"overlap": (marked * both / there, marked)})
            if counted in self.numbered.values():
                _report(found.errors, counted, {"der": (either - both, by_first)})
        same = sum(time for (x, y), time in table.items() if x == y)
        _report(found.measures, None, {"same_time": (same, table.total())})

    def _said(
        self, found: Comparison, counted: str, left: Sequence[Marked], right: Sequence[Marked]
    ) -> float | None:
        """Compare what is written with the time of a class: its words and its attributes.

        Returns:
            How much is the same, from 0 to 1, or None when nothing was written.
        """
        texts: list[tuple[str, str]] = []
        scores: list[tuple[float, float]] = []  # of attributes, with the time they are about
        for class_id in sorted({m.class_id for m in (*left, *right)}):
            if self.counted_as(class_id) != counted:
                continue
            mine, theirs = (
                sorted((m for m in s if m.class_id == class_id), key=lambda m: m.shape.range)  # type: ignore[union-attr]
                for s in (left, right)
            )
            one, other = (spoken(" ".join(m.transcript or "" for m in s)) for s in (mine, theirs))
            if one or other:
                texts.append((one, other))
            fields = self.attributes.get(class_id, [])
            if fields and mine and theirs:
                shared = shared_by_time([m.shape for m in mine], [m.shape for m in theirs])  # type: ignore[arg-type]
                for i, j in zip(*np.nonzero(shared), strict=True):
                    of = mine[i].attributes, theirs[j].attributes
                    score = similarity_of_attributes(fields, *of)
                    if score is not None:
                        scores.append((score, float(shared[i, j])))
        same, wrong = of_texts(texts)
        _report(found.measures, counted, same)
        _report(found.errors, counted, wrong)
        known = [same["words"][0] / same["words"][1]] if texts else []
        if scores:
            known.append(sum(s * t for s, t in scores) / sum(t for _, t in scores))
        return fmean(known) if known else None

    def compare_all(self, sets: Sequence[LabelSet]) -> dict[tuple[int, int], Comparison]:
        """Compare every two of several sets of labels for one item."""
        shapes = [m.shape for s in sets for group in s.objects.values() for m in group]
        frames = frames_of(shapes)
        return {
            (i, j): self.compare(sets[i], sets[j], frames)
            for i, j in combinations(range(len(sets)), 2)
        }


def _numbered(schema: LabelSchema) -> dict[str, str]:
    """Return the heading of every class that only tells things apart."""
    by_id = {c.id: c for c in schema.classes}
    found = {}
    for one in schema.markable:
        above = by_id.get(one.parent or "")
        while above is not None and above.kinds:
            above = by_id.get(above.parent or "")
        if above is not None and above.interchangeable:
            found[one.id] = above.id
    return found


def _shared(left: Sequence[Marked], right: Sequence[Marked], frames: Sequence[int]) -> float:
    """Return how much two groups of objects have in common."""
    shapes = [m.shape for m in left], [m.shape for m in right]
    if left[0].shape.kind == Kind.SEGMENT:
        return shared_time(*shapes)  # type: ignore[arg-type]
    return float(similarity(*shapes, frames).sum())


def _add[K](totals: dict[K, tuple[float, float]], key: K, score: float, count: float) -> None:
    before = totals.get(key, (0.0, 0))
    totals[key] = (before[0] + score, before[1] + count)


def _report(
    into: OfClass, class_id: str | None, found: Fractions, *, everything: bool = True
) -> None:
    """Add fractions for a class, and for everything unless they are only about the class."""
    for name, (same, total) in found.items():
        if total or same:
            for about in {class_id, None} if everything else {class_id}:
                _add(into, (name, about), same, total)


def _compare_texts(
    found: Comparison,
    counted: str,
    fields: Sequence[str],
    pairs: Sequence[tuple[Marked, Marked]],
) -> None:
    """Compare what two people read at the same places of a picture."""

    def read(marked: Marked, name: str) -> str:
        return " ".join(str(marked.attributes.get(name) or "").split())

    same, wrong = of_texts((read(a, f), read(b, f)) for a, b in pairs for f in fields)
    _report(found.measures, counted, same)
    _report(found.errors, counted, wrong)


def compare(a: Sequence[AnyLabel], b: Sequence[AnyLabel], schema: LabelSchema) -> float:
    """Return how similar two sets of labels for one item are."""
    comparer = Comparer(schema)
    return comparer.compare_all([comparer.read(a), comparer.read(b)])[0, 1].score


class Agreement(NamedTuple):
    """How much several people agree about one item."""

    mean: float | None  # over every pair of people; None for one person or only written answers
    least: float | None  # the same, or that about the one thing they agree least about; see above
    central: int  # whose labels agree most with everybody else's


def among(sets: Sequence[Sequence[AnyLabel]], comparer: Comparer) -> Agreement:
    """Compare what several people said about one item."""
    said = [comparer.read(s) for s in sets]
    compared = comparer.compare_all(said)
    totals = [0.0] * len(sets)
    for (i, j), found in compared.items():
        totals[i] += found.score
        totals[j] += found.score
    central = totals.index(max(totals))
    scores = [c.score for c in compared.values() if not c.is_only_written]
    if not scores:
        return Agreement(None, None, central)
    mean = fmean(scores)
    if sides := _by_side([s.answers for s in said], comparer.questions):
        return Agreement(mean, min(sides), central)
    marked = fmean(c.marked for c in compared.values())
    return Agreement(mean, min(mean, marked, *_by_question(compared.values())), central)


def _by_question(compared: Collection[Comparison]) -> list[float]:
    """Return how much people agree about each question that somebody answered.

    People who both gave no answer agree.
    """
    apart: dict[Asked, float] = defaultdict(float)
    for one in compared:
        for asked, score in one.answers.items():
            apart[asked] += 1 - score
    parts: dict[str, list[float]] = defaultdict(list)
    for (question, _), distance in apart.items():
        parts[question].append(1 - distance / len(compared))
    return [fmean(p) for p in parts.values()]


def _by_side(said: Sequence[dict[Asked, Any]], questions: Mapping[str, Question]) -> list[float]:
    """Return for each comparison that somebody made how many pairs of people prefer the same."""
    asked = {a for answers in said for a in answers if questions[a[0]].type == "preference"}
    sides = [[preferred(s[a]) if a in s else None for s in said] for a in asked]
    return [fmean(float(x == y) for x, y in combinations(side, 2)) for side in sides]


def against_gold(
    labels: Sequence[Label], gold: Sequence[dict[str, Any]], schema: LabelSchema
) -> float:
    """Return how close labels are to a known answer."""
    return compare(labels, gold, schema)


# --- Answers that can be counted ---------------------------------------------------------

LEVELS: dict[str, Level] = {
    "select": "nominal",
    "boolean": "nominal",
    "text": "nominal",
    "rubric": "nominal",
    "multiselect": "nominal",
    "number": "interval",
    "rating": "ordinal",
    "preference": "ordinal",
    "ranking": "ordinal",
}


def judgments(question: Question, value: Any) -> dict[Any, Any]:
    """Return an answer as values that can be counted, by what each of them is about.

    Most answers are one value. A ranking is one judgment for every two responses. Options of a
    multiselect are a vector of zeros and ones.
    """
    if question.type == "ranking":
        return dict(order_of_pairs(value))
    if question.type == "multiselect":
        return {None: tuple(int(o.id in value) for o in question.options)}
    if question.type == "rubric":
        return {None: tuple((c["criterion"], c.get("points", 1)) for c in value)}
    return {None: " ".join(value.split()) if question.type == "text" else value}


@dataclass
class Judged:
    """Answers of two people, or a person and a model, to the same question."""

    a: list[Any] = field(default_factory=list)
    b: list[Any] = field(default_factory=list)

    def add(self, question: Question, first: Any, second: Any) -> None:
        """Add what both said about one item."""
        mine, theirs = judgments(question, first), judgments(question, second)
        for about in mine.keys() & theirs.keys():
            self.a.append(mine[about])
            self.b.append(theirs[about])

    def kappa(self, question: Question) -> float | None:
        """Return Cohen's kappa, weighted when the answers have an order."""
        return cohen_kappa(self.a, self.b, ordinal=LEVELS[question.type] != "nominal")


# --- Rubrics -----------------------------------------------------------------------------


def rubrics_of(schema: LabelSchema) -> dict[str, list[Question]]:
    """Return the criteria of each rubric: the questions of a group that have a weight."""
    found: dict[str, list[Question]] = defaultdict(list)
    for q in schema.questions:
        if q.group and q.weight and share_of_scale(q, q.min or 0) is not None:
            found[q.group].append(q)
    return dict(found)


def share_of_scale(question: Question, value: Any) -> float | None:
    """Return where an answer lies between the worst (0) and the best (1) one."""
    if question.type == "boolean":
        return float(bool(value))
    low, high = scale_of(question)
    if question.type not in ("rating", "number", "preference") or low is None or high is None:
        return None
    return (value - low) / (high - low) if high > low else None


def share_of_points(parts: Iterable[tuple[float, float]]) -> float | None:
    """Return the score of a rubric, from 0 to 1: the points reached, of those that can be.

    This is the rule of HealthBench. What can be reached is the sum of the points above zero.
    Points below zero are a penalty: whoever meets such a criterion loses them, and no score goes
    below 0. Without any points above zero there is no score.

    Args:
        parts: The points of each criterion, and how much of it was met, from 0 to 1.
    """
    parts = list(parts)
    possible = sum(max(points, 0) for points, _ in parts)
    reached = sum(points * share for points, share in parts)
    return max(reached / possible, 0.0) if possible else None


def rubric_scores(
    criteria: Sequence[Question], answers: Mapping[Asked, Any]
) -> dict[str | None, float]:
    """Return the weighted score of a rubric for every part of an item it was filled in for.

    Criteria without an answer are left out. See share_of_points for the rule.
    """
    parts: dict[str | None, list[tuple[float, float]]] = defaultdict(list)
    for q in criteria:
        for (question_id, target), value in answers.items():
            if question_id == q.id and (share := share_of_scale(q, value)) is not None:
                assert q.weight is not None
                parts[target].append((q.weight, share))
    found = {target: share_of_points(said) for target, said in parts.items()}
    return {target: score for target, score in found.items() if score is not None}


def counted_criteria(schema: LabelSchema) -> Question | None:
    """Return the question whose answers give the points of criteria that came with an item.

    That is the first one about criteria with yes or no, or with a scale.
    """
    asked = (q for q in schema.questions if q.scope == "criterion")
    return next((q for q in asked if share_of_scale(q, q.min or 0) is not None), None)


def criteria_scores(
    question: Question, content: dict[str, Any] | None, answers: Mapping[Asked, Any]
) -> dict[str | None, float]:
    """Return what each response scores by the criteria of its item.

    The target of a score is the response, or None for an item without responses. Criteria without
    an answer are left out.
    """
    parts: dict[str | None, list[tuple[float, float]]] = defaultdict(list)
    for target in targets_of(question, content or {}):
        value, criterion = answers.get((question.id, target)), criterion_in(content, target)
        if criterion is None or target is None or value is None:
            continue
        if (share := share_of_scale(question, value)) is not None:
            judged = target.partition("criteria/")[0].rstrip("/") or None
            parts[judged].append((criterion.get("points", 1), share))
    found = {judged: share_of_points(said) for judged, said in parts.items()}
    return {judged: score for judged, score in found.items() if score is not None}


# --- Agreement over many items -----------------------------------------------------------

Pair = tuple[int, int]  # the numbers of two people, the smaller one first
_ALL = ""  # in place of a class or question: everything that people said
# How many pairs of different items say how much people agree who guess.
_CHANCE_PAIRS = 5_000
_CHANCE_PAIRS_PER_ITEM = 5
# Labels that are kept for that. Items come in random order, so the first ones are a sample.
_CHANCE_LABELS = 20_000
# Pairs of people that get a number beyond chance: those with the most items in common.
MOST_PAIRS = 1_000
# When this share of the answers is the same one, the others are rare.
_USUAL = 0.9
# A question with more possible answers has no AC1.
_MOST_ANSWERS = 50
# How narrow a range should be: this much to both sides.
NARROW = 0.1

_DISTANCES = {
    "select": "the same answer or another",
    "boolean": "the same answer or another",
    "multiselect": "how many options differ (Hamming)",
    "number": "the square of the difference",
    "rating": "the square of the difference in rank",
    "preference": "the square of the difference in rank",
    "ranking": "the square of the difference in rank, for every two responses",
}


@dataclass
class _Kept:
    """What people said about an item, kept to compare it with other items."""

    item: int
    size: tuple[float, ...]
    sets: list[LabelSet]


class Tally:
    """Collects how people agree over the items of a project, a few at a time.

    Every item weighs the same, however many people labeled it and however many parts it has.
    """

    def __init__(self, schema: LabelSchema) -> None:
        self._comparer = Comparer(schema)
        self._rubrics = rubrics_of(schema)
        self._of_items = counted_criteria(schema)  # the question about criteria of the items
        self._people: dict[str, int] = {}
        self._item = 0  # the number of the next one
        self._helped: list[bool] = []  # whether somebody saw suggestions, by item
        self._sizes: list[int] = []  # how many people labeled it, by item
        self._shares: dict[str, Shares] = defaultdict(Shares)  # by class and question
        self._whole = Shares()  # all of them, also of people who both said nothing
        self._used: Counter[str] = Counter()  # items with a class or question
        self._last_use: dict[str, int] = {}
        self._used_by: dict[str, set[int]] = defaultdict(set)
        self._ratings = {q.id: Ratings(LEVELS[q.type]) for q in schema.questions}
        self._presence: dict[str, Shares] = defaultdict(Shares)  # people who used a class at all
        self._pairs: dict[Pair, Shares] = defaultdict(Shares)
        self._pair_shares: dict[Pair, dict[str, Shares]] = defaultdict(lambda: defaultdict(Shares))
        self._measures: dict[tuple[str, str | None], Shares] = defaultdict(Shares)
        self._crossed = Crossed()
        self._rubric_shares: dict[str, Shares] = defaultdict(Shares)
        self._rubric_ratings: dict[str, Ratings] = defaultdict(lambda: Ratings("interval"))
        self._kept: list[_Kept] = []
        self._kept_labels = 0

    def add(
        self,
        labels: Mapping[str, Iterable[AnyLabel]],
        *,
        nothing_ticked: Mapping[str, Iterable[Asked]] | None = None,
        size: tuple[float, ...] = (),
        duration_ms: float | None = None,
        saw_suggestions: bool = False,
        content: dict[str, Any] | None = None,
    ) -> None:
        """Add an item, with the labels of each person by their id.

        Args:
            labels: What each of them said.
            nothing_ticked: The questions that each saw and left empty, see Comparer.read.
            size: How large the item is, in whatever way. Labels of items of about the same size
                are compared to see how much people agree who guess.
            duration_ms: How long the recording is. Of one in equal parts, those in which nobody
                labeled anything count as well.
            saw_suggestions: Whether somebody started from what a model suggested.
            content: What the item holds, where it brings its own criteria.
        """
        for person in sorted(labels):
            self._people.setdefault(person, len(self._people))
        people = sorted(labels, key=self._people.__getitem__)
        who, empty = [self._people[p] for p in people], nothing_ticked or {}
        sets = [self._comparer.read(labels[p], empty.get(p, ())) for p in people]
        self._helped.append(saw_suggestions)
        self._sizes.append(len(sets))
        used = Counter(c for s in sets for c in {self._comparer.counted_as(c) for c in s.used()})
        for class_id, k in used.items():
            self._presence[class_id].add(self._item, k, len(sets))
        self._add_ratings(who, sets)
        self._add_rubrics(who, sets, content)
        length = self._comparer.part_ms
        self._add_pairs(who, sets, duration_ms / length if length and duration_ms else None)
        if self._kept_labels < _CHANCE_LABELS:
            self._kept.append(_Kept(self._item, size, sets))
            self._kept_labels += sum(
                1 + len(s.answers) + sum(map(len, s.objects.values())) for s in sets
            )
        self._item += 1

    def _add_pairs(
        self, who: Sequence[int], sets: Sequence[LabelSet], length: float | None
    ) -> None:
        """Add how every two people compare. An item counts once, with the mean of its pairs.

        Args:
            who: The people.
            sets: What each of them said.
            length: How many equal parts the item has, if it is labeled in such parts.
        """
        scores: dict[str, list[float]] = defaultdict(list)
        whole: list[float] = []
        parts: dict[tuple[str, str | None], list[tuple[float, float]]] = defaultdict(list)
        compared = self._comparer.compare_all(sets)
        for (i, j), found in compared.items():
            pair = (who[i], who[j])
            for question, _ in found.written:
                self._use(question, pair)
            if found.is_only_written:
                continue
            whole.append(found.score)
            self._pairs[pair].add(self._item, found.score)
            for row, values in _by_row(found).items():
                scores[row] += values
                self._use(row, pair)
                self._pair_shares[pair][row].add(self._item, fmean(values))
            for key, both in found.measures.items():
                parts[key].append(both)
            if length:
                parts_of = self._parts_of(found, length)
                for (a, b), amount in parts_of.items():
                    self._crossed.add(self._item, pair, a, b, amount / len(compared))
        if whole:
            self._whole.add(self._item, fmean(whole))
        for row, values in scores.items():
            self._shares[row].add(self._item, fmean(values))
        for key, several in parts.items():
            same, there = (sum(x) / len(compared) for x in zip(*several, strict=True))
            self._measures[key].add(self._item, same, there)

    def _parts_of(self, found: Comparison, length: float) -> Table:
        """Return how many equal parts of an item are what for the first and for the second."""
        in_parts = {c for name, c in found.measures if name == "same_time"}
        # Moments stand in the same table, and are no parts.
        table: Table = Counter(
            {
                (a, b): n
                for (a, b), n in found.table.items()
                if {self._comparer.counted_as(c) for c in (a, b) if c} <= in_parts
            }
        )
        table[None, None] = max(length - table.total(), 0)  # type: ignore[assignment]
        return table

    def _use(self, row: str, people: Iterable[int]) -> None:
        if self._last_use.get(row) != self._item:
            self._last_use[row] = self._item
            self._used[row] += 1
        self._used_by[row].update(people)

    def _add_ratings(self, who: Sequence[int], sets: Sequence[LabelSet]) -> None:
        units: dict[tuple[Asked, Any], dict[int, Any]] = defaultdict(dict)
        for person, s in zip(who, sets, strict=True):
            for asked, answer in s.answers.items():
                question = self._comparer.questions[asked[0]]
                if question.type == "multiselect":
                    units[asked, None][person] = frozenset(answer)
                elif question.type not in OWN_WORDS:
                    for about, value in judgments(question, answer).items():
                        units[asked, about][person] = value
        for (asked, _), said in units.items():
            self._ratings[asked[0]].add(self._item, list(said), list(said.values()))

    def _add_rubrics(
        self, who: Sequence[int], sets: Sequence[LabelSet], content: dict[str, Any] | None
    ) -> None:
        scores = {
            group: [rubric_scores(criteria, s.answers) for s in sets]
            for group, criteria in self._rubrics.items()
        }
        if of_items := self._of_items:
            scores[of_items.title] = [criteria_scores(of_items, content, s.answers) for s in sets]
        for group, by_person in scores.items():
            units: dict[str | None, dict[int, float]] = defaultdict(dict)
            for person, found in zip(who, by_person, strict=True):
                for target, score in found.items():
                    units[target][person] = score
            close = []
            for said in units.values():
                self._rubric_ratings[group].add(self._item, list(said), list(said.values()))
                close += [max(1 - abs(a - b), 0) for a, b in combinations(said.values(), 2)]
            if close:
                self._rubric_shares[group].add(self._item, fmean(close))

    # --- What comes out

    def result(self) -> dict[str, Any]:
        """Return the agreement as a whole, and per class, question, rubric, pair and person."""
        draws = Draws(self._item)
        chance = self._by_chance(draws)
        classes = self._classes(draws, chance)
        known = [row["class_id"] for row in classes if row["agreement"] is not None]
        # Where there is one thing to agree about, its own number says how much people agree.
        row = known[0] if len(known) == 1 else _ALL
        alone = ~np.array(self._helped, bool)
        names = {m.id: m.name for m in self._comparer.schema.classes}
        return {
            **_with_range("agreement", self._whole.number(draws)),
            "beyond_chance": self._as_a_whole(row, draws, chance),
            "suggestions": None
            if alone.all()
            else {
                "item_count": int(alone.sum()),
                **_with_range("agreement", self._whole.number(draws, alone)),
                "beyond_chance": self._as_a_whole(row, draws, chance, alone),
            },
            "suggested_items": int((~alone).sum()),
            "classes": classes,
            "measures": [
                {
                    "measure": name,
                    "class_id": class_id,
                    "class_name": names.get(class_id or ""),
                    **number._asdict(),
                    "item_count": shares.items(),
                    "people": len(
                        self._used_by[class_id]
                        if class_id
                        else set().union(*(self._used_by[m.id] for m in self._comparer.marks))
                    ),
                }
                for (name, class_id), shares in self._measures.items()
                if (number := shares.number(draws))
            ],
            "rubrics": [
                {
                    "group": group,
                    "criteria": [q.id for q in criteria],
                    **_with_range("agreement", self._rubric_shares[group].number(draws)),
                    **_as_alpha(_alpha_of(self._rubric_ratings[group], draws)),
                    "item_count": self._rubric_shares[group].items(),
                }
                for group, criteria in [
                    *self._rubrics.items(),
                    *([(self._of_items.title, [self._of_items])] if self._of_items else []),
                ]
            ],
            "pairs": self._compared_pairs(row, draws, chance),
            **self._agreement_of_people(),
        }

    def _by_chance(self, draws: Draws) -> PairShares:
        """Compare what people said about different items of about the same size."""
        kept = sorted(self._kept, key=lambda k: k.size)
        n = len(kept)
        if n < 2:
            nothing = np.zeros(0, np.int64)
            return PairShares(nothing, nothing, draws)
        random = np.random.default_rng(1)
        count = min(_CHANCE_PAIRS, _CHANCE_PAIRS_PER_ITEM * n)
        first = random.integers(0, n, count)
        step = random.integers(1, min(max(n // 10, 5), n - 1) + 1, count) * random.choice(
            [-1, 1], count
        )
        is_inside = (first + step >= 0) & (first + step < n)
        second = np.where(is_inside, first + step, first - step) % n
        numbers = np.array([k.item for k in kept])
        found = PairShares(numbers[first], numbers[second], draws)
        picks = random.random((count, 2))
        for pair, (i, j) in enumerate(zip(first.tolist(), second.tolist(), strict=True)):
            a, b = (
                kept[k].sets[int(pick * len(kept[k].sets))]
                for k, pick in zip((i, j), picks[pair], strict=True)
            )
            (one,) = self._comparer.compare_all([a, b]).values()
            # The same part of two items is a pair of answers. One that only one item has is none.
            one.answers = {
                asked: score
                for asked, score in one.answers.items()
                if asked in a.answers and asked in b.answers
            }
            for row, values in _by_row(one).items():
                found.add(row, pair, fmean(values))
        return found

    def _classes(self, draws: Draws, chance: PairShares) -> list[dict[str, Any]]:
        schema, titles = self._comparer.schema, self._comparer.schema.titles
        rows: list[dict[str, Any]] = []
        for q in schema.questions:
            row = {"class_id": q.id, "name": titles[q.id], "metric": "alpha"}
            row |= {"group": q.group, "weight": q.weight, "presence": None}
            rows.append(row | self._about_answers(q, draws))
        sizes = np.array(self._sizes, np.int64)
        for mark in self._comparer.marks:
            presence = self._presence[mark.id].presence(draws, sizes)
            row = {"class_id": mark.id, "name": mark.name, "group": None, "weight": None}
            row["metric"] = "f1" if isinstance(mark, RelationType) else "iou"
            row["presence"] = presence and presence._asdict()
            rows.append(row | {"gwet": None, "icc": None, "rare": None})
        for row in rows:
            class_id = row["class_id"]
            row |= _with_range("agreement", self._shares[class_id].number(draws))
            beyond = self._beyond_chance(class_id, draws, chance)
            row |= {"alpha": beyond.pop("value"), **beyond}
            row |= {"item_count": self._used[class_id], "people": len(self._used_by[class_id])}
        return rows

    def _about_answers(self, q: Question, draws: Draws) -> dict[str, Any]:
        """Return the other numbers that papers have about the answers to a question."""
        found: dict[str, Any] = {"gwet": None, "icc": None, "rare": None}
        ratings = self._ratings[q.id]
        answers = ratings.only(None)
        if not len(ratings):
            return found
        possible = _possible(q)
        if 2 <= len(possible) <= _MOST_ANSWERS:
            number = ranged(answers.gwet(draws, ratings.numbered(possible)), answers.items)
            name = "AC1" if ratings.level == "nominal" else "AC2"
            found["gwet"] = number and {"name": name, **number._asdict()}
        if q.type == "number":
            drawn, items, people = answers.icc(draws)
            number = ranged(drawn, items)
            found["icc"] = number and {**number._asdict(), "item_count": items, "people": people}
        if q.type != "ranking":
            found["rare"] = _rare(answers, list(ratings.codes))
        return found

    def _beyond_chance(
        self, row: str, draws: Draws, chance: PairShares, keep: Keep = None
    ) -> dict[str, Any]:
        """Return how much of an agreement is more than luck, and what that number is called."""
        questions, luck = self._comparer.questions, chance.drawn(row)
        by_chance = None if np.isnan(luck[0]) else float(luck[0])
        if row in questions:
            kind = questions[row].type
            if kind in OWN_WORDS:
                return _BEYOND | {"by_chance": None}
            number = _alpha_of(self._ratings[row], draws, keep)
            name = {"level": LEVELS[kind], "distance": _DISTANCES[kind]}
            name["coefficient"] = "krippendorff_alpha"
        elif members := self._exclusive(row):
            number = self._crossed.number(draws, members, keep)
            name = {"level": "nominal", "distance": "the same class or another, by how long"}
            name["coefficient"] = "krippendorff_alpha"
        else:
            shares = self._shares[row]
            number = ranged(beyond(1 - shares.drawn(draws, keep), 1 - luck), shares.items(keep))
            name = {"coefficient": "distance_alpha", "level": None}
            name["distance"] = "1 - how much is the same"
        return _BEYOND | (number._asdict() if number else {}) | name | {"by_chance": by_chance}

    def _exclusive(self, row: str) -> set[str]:
        """Return the classes of a row that exclude each other, such as the stages of a night.

        Empty when there are none, or when the row is about anything else as well.
        """
        if not len(self._crossed):
            return set()
        in_parts = {c for name, c in self._measures if name == "same_time"}
        if not (self._shares.keys() - {_ALL} if row == _ALL else {row}) <= in_parts:
            return set()
        classes = {c.id: self._comparer.counted_as(c.id) for c in self._comparer.schema.markable}
        return {c for c, counted in classes.items() if row in (_ALL, counted)}

    def _as_a_whole(
        self, row: str, draws: Draws, chance: PairShares, keep: Keep = None
    ) -> dict[str, Any]:
        """Return the number beyond chance of the project, and how many more items it needs.

        It is about the items in which somebody said something.
        """
        found, shares = self._beyond_chance(row, draws, chance, keep), self._shares[row]
        items, low, high = shares.items(keep), found["low"], found["high"]
        more = None
        if low is not None and high - low > 2 * NARROW:
            more = items * ((high - low) / 2 / NARROW) ** 2 - items  # the root of the items counts
        return {
            **found,
            **_with_range("agreement", shares.number(draws, keep)),
            "item_count": items,
            "more_items": None if more is None else _rounded_up(more),
        }

    def _compared_pairs(self, whole: str, draws: Draws, chance: PairShares) -> list[dict[str, Any]]:
        """Return how much each two people agree, those with the most items in common first."""
        most = sorted(self._pairs.items(), key=lambda one: -one[1].items())[:MOST_PAIRS]
        people = list(self._people)
        kappas = {
            q: ratings.only(None).in_pairs().by_people()
            for q, ratings in self._ratings.items()
            if len(ratings)
        }
        lucks = {row: 1 - chance.drawn(row) for row in self._shares}
        order = [m.id for m in (*self._comparer.schema.questions, *self._comparer.marks)]
        found = []
        for pair, scores in most:

            def about(row: str, pair: Pair = pair) -> dict[str, Any]:
                shares = self._pair_shares[pair][row]
                number: Number | None
                name = "cohen_kappa"
                if row in kappas:
                    both = kappas[row].get(pair)
                    number = both and ranged(both.kappa(draws), shares.items(), both.unseen())
                elif members := self._exclusive(row):
                    number = self._crossed.number(draws, members, pair=pair)
                else:
                    drawn = beyond(1 - shares.drawn(draws), lucks[row])
                    number, name = ranged(drawn, shares.items()), "distance_alpha"
                value, low, high = number or (None, None, None)
                return {"kappa": value, "low": low, "high": high, "coefficient": name}

            rows = self._pair_shares[pair]
            found.append(
                {
                    "a": people[pair[0]],
                    "b": people[pair[1]],
                    "agreement": scores.value,
                    **(
                        about(whole)
                        if whole in rows
                        else {"kappa": None, "low": None, "high": None}
                    ),
                    "item_count": scores.items(),
                    "by_class": [
                        {
                            "class_id": row,
                            "agreement": rows[row].value,
                            **about(row),
                            "item_count": rows[row].items(),
                        }
                        for row in order
                        if row in rows
                    ],
                }
            )
        return found

    def _agreement_of_people(self) -> dict[str, dict[str, float]]:
        """Return how much each person agrees with the others, and how often they were compared."""
        means: dict[int, list[float]] = defaultdict(list)
        for pair, scores in self._pairs.items():
            for person in pair:
                means[person] += scores.parts
        people = list(self._people)
        return {
            "people": {people[person]: fmean(parts) for person, parts in means.items()},
            "comparisons": {people[person]: len(parts) for person, parts in means.items()},
        }


_BEYOND = dict.fromkeys(("value", "low", "high", "coefficient", "level", "distance"))


def _by_row(found: Comparison) -> dict[str, list[float]]:
    """Return how much two people agree, by class and question and as a whole."""
    rows = {c: [score / count] for c, (score, count) in found.objects.items()}
    for (question, _), score in found.answers.items():
        rows.setdefault(question, []).append(score)
    return rows | {_ALL: [found.score]} if rows else {}


def _with_range(name: str, number: Number | None) -> dict[str, float | None]:
    value, low, high = number or (None, None, None)
    return {name: value, f"{name}_low": low, f"{name}_high": high}


def _as_alpha(number: Number | None) -> dict[str, float | None]:
    value, low, high = number or (None, None, None)
    return {"alpha": value, "low": low, "high": high}


def _alpha_of(ratings: Ratings, draws: Draws, keep: Keep = None) -> Number | None:
    """Return alpha, or None for a single thing: what else people say is what luck would give."""
    answers = ratings.only(keep)
    if len(answers.size) < 2:
        return None
    return ranged(answers.alpha(draws), answers.items, answers.unseen())


def _rounded_up(n: float) -> int:
    """Return a number with two digits that say something, as nobody knows it better."""
    step = 10 ** max(len(str(int(n))) - 2, 0)
    return -int(-n // step) * step


def _possible(q: Question) -> list[Any]:
    """Return all answers to a question that has one of a few."""
    if q.type == "select":
        return [o.id for o in q.options]
    if q.type == "boolean":
        return [False, True]
    if q.type == "rating":
        assert q.min is not None and q.max is not None
        return list(range(int(q.min), int(q.max) + 1))
    return list(q.comparisons()) if q.type == "preference" else []


def _rare(answers: Answers, codes: Sequence[Any]) -> dict[str, Any] | None:
    """Return how people share the rare answers to a question, when nearly all are the same one.

    Args:
        answers: What people said.
        codes: What the codes of nominal answers stand for.
    """
    if (found := answers.usual()) is None:
        return None
    most, is_other = found
    if not 0 < is_other.mean() <= 1 - _USUAL:
        return None
    gave = np.bincount(answers.unit, is_other, len(answers.size))
    others = (
        []
        if most < 0 and codes
        else np.unique((answers.code if codes else answers.value)[is_other])
    )
    return {
        "usual": None if most < 0 and codes else codes[most] if codes else most,
        "other": None if len(others) != 1 else codes[int(others[0])] if codes else int(others[0]),
        "item_count": len(np.unique(answers.item[gave > 0])),
        # When one person gives a rare answer, how often another does too.
        "agreement": float((gave * (gave - 1) / (answers.size - 1)).sum() / gave.sum()),
    }
