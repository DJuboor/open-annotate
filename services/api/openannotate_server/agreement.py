"""How much people agree about an item, from 0 to 1.

Objects of the same class are matched one to one, the most similar first (see similarity.py for
what similar means). A matched pair scores its similarity; when the objects have attributes or a
transcript, half of that depends on whether those agree as well. The score of all objects is

    2 * (sum over matched pairs) / (objects of one person + objects of the other)

so an object only one person marked costs as much as a pair that does not overlap.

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
from collections.abc import Collection, Hashable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import chain, combinations
from statistics import fmean
from typing import Any, Literal, NamedTuple

import numpy as np
from numpy.typing import NDArray

from openannotate_server.checks import Label, is_empty, is_last, value_problem
from openannotate_server.labels import Kind, LabelSchema, ObjectClass, Question, RelationType
from openannotate_server.similarity import (
    Marked,
    assign,
    frames_of,
    match,
    order_of_pairs,
    preferred,
    scale_of,
    shape_of,
    shared_time,
    similarity,
    similarity_of_details,
    similarity_of_values,
)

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


@dataclass
class Comparison:
    """How two sets of labels compare."""

    # For each class, twice the sum of the scores of matched pairs, and the number of objects.
    objects: dict[str, tuple[float, int]]
    answers: dict[Asked, float]
    written: dict[Asked, float]  # answers in people's own words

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

    def read(self, labels: Iterable[AnyLabel]) -> LabelSet:
        """Sort labels by what they can be compared with.

        Answers that no longer fit the schema, because it changed since, are left out.
        """
        found = LabelSet()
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
        objects: dict[str, tuple[float, int]] = {}
        partner: dict[str, str] = {}
        for key in sorted(a.objects.keys() | b.objects.keys()):
            left, right = a.objects.get(key, []), b.objects.get(key, [])
            score = 0.0
            shapes_a, shapes_b = [m.shape for m in left], [m.shape for m in right]
            for i, j, overlap in match(similarity(shapes_a, shapes_b, frames)):
                partner[left[i].id] = right[j].id
                fields = self.attributes.get(key[0], [])
                details = similarity_of_details(fields, left[i], right[j], frames)
                score += overlap if details is None else overlap * (1 + details) / 2
            _add(objects, self.counted_as(key[0]), 2 * score, len(left) + len(right))
        there = b.relations_as(b)
        here = a.relations_as(b, partner)
        for relation in {r for r, _, _ in (*a.relations, *b.relations)}:
            same = sum(n for key, n in (here & there).items() if key[0] == relation)
            total = sum(r[0] == relation for r in (*a.relations, *b.relations))
            _add(objects, relation, 2 * same, total)
        first, second = self.up_to_the_end(a.answers, b.answers)
        answers: dict[Asked, float] = {}
        written: dict[Asked, float] = {}
        for asked in first.keys() | second.keys():
            question = self.questions[asked[0]]
            into = written if question.type == "text" else answers
            into[asked] = similarity_of_values(question, first.get(asked), second.get(asked))
        return Comparison(objects, answers, written)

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


def _add(totals: dict[str, tuple[float, int]], key: str, score: float, count: int) -> None:
    before = totals.get(key, (0.0, 0))
    totals[key] = (before[0] + score, before[1] + count)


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


# --- Agreement beyond chance -------------------------------------------------------------

Level = Literal["nominal", "ordinal", "interval"]


def krippendorff_alpha(units: Iterable[Sequence[Any]], level: Level) -> float | None:
    """Return Krippendorff's alpha: 1 is perfect agreement, 0 is what guessing would give.

    Args:
        units: For each thing that was judged, the values people gave it. Leave out missing ones.
        level: Nominal values are the same or not. Ordinal values have an order. For interval
            values the distance counts; they are numbers, or vectors of numbers of one length.

    Returns:
        None when nobody judged the same thing, or everybody always gave the same value, because
        then there is nothing to measure against.
    """
    pairable = [u for u in units if len(u) >= 2]
    if not pairable:
        return None
    sizes = np.array([len(u) for u in pairable])
    unit = np.repeat(np.arange(len(sizes)), sizes)
    values = [v for u in pairable for v in u]
    observed, expected = _disagreement(values, unit, sizes, level)
    return None if expected <= 1e-12 else 1 - observed / expected


def _disagreement(
    values: list[Any], unit: NDArray[np.int64], sizes: NDArray[np.int64], level: Level
) -> tuple[float, float]:
    """Return the mean disagreement within units, and that between values drawn at random.

    Both are sums over all pairs of values. Written with sums of squares they take one pass.
    """
    n = len(values)
    if level == "nominal":
        codes = _codes(values)
        width = int(codes.max()) + 1
        cells, counts = np.unique(unit * width + codes, return_counts=True)
        same = np.bincount(cells // width, counts.astype(float) ** 2, len(sizes))
        within = sizes.astype(float) ** 2 - same
        between = n**2 - float((np.bincount(codes).astype(float) ** 2).sum())
    else:
        points = np.asarray(values, float).reshape(n, -1)
        if level == "ordinal":
            # The distance between two ranks is the number of values between their middles.
            _, codes, counts = np.unique(points[:, 0], return_inverse=True, return_counts=True)
            points = (np.cumsum(counts) - counts / 2)[codes.ravel()][:, None]
        points = points - points.mean(0)
        squares = np.bincount(unit, (points**2).sum(1), len(sizes))
        sums = np.stack([np.bincount(unit, column, len(sizes)) for column in points.T], 1)
        within = 2 * (sizes * squares - (sums**2).sum(1))
        between = 2 * n * float((points**2).sum())
    return float((within / (sizes - 1)).sum() / n), between / (n * (n - 1))


def _codes(values: Sequence[Hashable]) -> NDArray[np.int64]:
    """Number the distinct values."""
    seen: dict[Hashable, int] = {}
    return np.array([seen.setdefault(v, len(seen)) for v in values], np.int64)


def cohen_kappa(a: Sequence[Any], b: Sequence[Any], *, ordinal: bool = False) -> float | None:
    """Return Cohen's kappa for two people who judged the same things.

    Ordinal values are weighted: the square of the distance between two answers counts.

    Returns:
        None when there is nothing to compare or both always gave the same answer.
    """
    if not a:
        return None
    if ordinal:
        x, y = np.asarray(a, float), np.asarray(b, float)
        observed = float(((x - y) ** 2).mean())
        expected = float(x.var() + y.var() + (x.mean() - y.mean()) ** 2)
    else:
        codes = _codes([*a, *b])
        x, y = codes[: len(a)], codes[len(a) :]
        width = int(codes.max()) + 1
        observed = float((x != y).mean())
        shares = np.bincount(x, minlength=width) / len(a), np.bincount(y, minlength=width) / len(b)
        expected = 1 - float(shares[0] @ shares[1])
    return None if expected <= 1e-12 else 1 - observed / expected


LEVELS: dict[str, Level] = {
    "select": "nominal",
    "boolean": "nominal",
    "text": "nominal",
    "multiselect": "interval",
    "number": "interval",
    "rating": "ordinal",
    "preference": "ordinal",
    "ranking": "ordinal",
}


def judgments(question: Question, value: Any) -> dict[Any, Any]:
    """Return an answer as values that can be counted, by what each of them is about.

    Most answers are one value. A ranking is one judgment for every two responses. Options of a
    multiselect are a vector of zeros and ones, whose distance is the number that differ.
    """
    if question.type == "ranking":
        return dict(order_of_pairs(value))
    if question.type == "multiselect":
        return {None: tuple(int(o.id in value) for o in question.options)}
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
        ordinal = question.type != "multiselect" and LEVELS[question.type] != "nominal"
        return cohen_kappa(self.a, self.b, ordinal=ordinal)


# --- Rubrics -----------------------------------------------------------------------------


def rubrics_of(schema: LabelSchema) -> dict[str, list[Question]]:
    """Return the criteria of each rubric: the questions of a group that have a weight."""
    found: dict[str, list[Question]] = defaultdict(list)
    for q in schema.questions:
        if q.group and q.weight and _share_of_scale(q, q.min or 0) is not None:
            found[q.group].append(q)
    return dict(found)


def _share_of_scale(question: Question, value: Any) -> float | None:
    """Return where an answer lies between the worst (0) and the best (1) one."""
    if question.type == "boolean":
        return float(bool(value))
    low, high = scale_of(question)
    if question.type not in ("rating", "number", "preference") or low is None or high is None:
        return None
    return (value - low) / (high - low) if high > low else None


def rubric_scores(
    criteria: Sequence[Question], answers: Mapping[Asked, Any]
) -> dict[str | None, float]:
    """Return the weighted score of a rubric for every part of an item it was filled in for.

    The best answer to every criterion gives 1. A criterion with a negative weight is a penalty,
    so it takes away from the score. Criteria without an answer are left out.
    """
    points: dict[str | None, float] = defaultdict(float)
    possible: dict[str | None, float] = defaultdict(float)
    for q in criteria:
        for (question_id, target), value in answers.items():
            if question_id == q.id and (share := _share_of_scale(q, value)) is not None:
                assert q.weight is not None
                points[target] += q.weight * share
                possible[target] += max(q.weight, 0)
    return {t: points[t] / possible[t] for t in points if possible[t] > 0}


# --- Agreement over many items -----------------------------------------------------------


@dataclass
class _Mean:
    total: float = 0
    count: int = 0

    def add(self, value: float) -> None:
        self.total += value
        self.count += 1

    @property
    def value(self) -> float | None:
        return self.total / self.count if self.count else None


Pair = tuple[str, str]


class Tally:
    """Collects how people agree over the items of a project, a few at a time."""

    def __init__(self, schema: LabelSchema) -> None:
        self._comparer = Comparer(schema)
        self._rubrics = rubrics_of(schema)
        self._scores: dict[str, _Mean] = defaultdict(_Mean)  # by class or question
        self._items: Counter[str] = Counter()
        self._ratings: dict[str, list[list[Any]]] = defaultdict(list)
        # By class: how many items were labeled by n people of whom k used the class.
        self._presence: dict[str, Counter[tuple[int, int]]] = defaultdict(Counter)
        self._sizes: Counter[int] = Counter()
        self._pairs: dict[Pair, _Mean] = defaultdict(_Mean)
        self._pair_answers: dict[Pair, dict[str, Judged]] = defaultdict(lambda: defaultdict(Judged))
        self._pair_presence: dict[Pair, dict[str, Counter[tuple[bool, bool]]]] = defaultdict(
            lambda: defaultdict(Counter)
        )
        self._rubric_scores: dict[str, _Mean] = defaultdict(_Mean)
        self._rubric_ratings: dict[str, list[list[float]]] = defaultdict(list)
        self._rubric_items: Counter[str] = Counter()

    def add(self, labels: Mapping[str, Iterable[AnyLabel]]) -> None:
        """Add an item, with the labels of each person by their id."""
        people = sorted(labels)
        sets = [self._comparer.read(labels[p]) for p in people]
        self._sizes[len(sets)] += 1
        used = [{self._comparer.counted_as(c) for c in s.used()} for s in sets]
        for class_id, k in Counter(c for one in used for c in one).items():
            self._presence[class_id][len(sets), k] += 1
        self._add_ratings(sets)
        self._add_rubrics(sets)
        seen: set[str] = set()
        for (i, j), found in self._comparer.compare_all(sets).items():
            pair = (people[i], people[j])
            seen.update(question for question, _ in found.written)
            if found.is_only_written:
                continue
            self._pairs[pair].add(found.score)
            for class_id, (score, count) in found.objects.items():
                self._scores[class_id].add(score / count)
                here = class_id in used[i], class_id in used[j]
                self._pair_presence[pair][class_id][here] += 1
                seen.add(class_id)
            for asked, score in found.answers.items():
                self._scores[asked[0]].add(score)
                seen.add(asked[0])
                if asked in sets[i].answers and asked in sets[j].answers:
                    question = self._comparer.questions[asked[0]]
                    both = sets[i].answers[asked], sets[j].answers[asked]
                    self._pair_answers[pair][asked[0]].add(question, *both)
        self._items.update(seen)

    def _add_ratings(self, sets: Sequence[LabelSet]) -> None:
        units: dict[tuple[Asked, Any], list[Any]] = defaultdict(list)
        for s in sets:
            for asked, answer in s.answers.items():
                question = self._comparer.questions[asked[0]]
                if question.type == "text":
                    continue
                for about, value in judgments(question, answer).items():
                    units[asked, about].append(value)
        for (asked, _), values in units.items():
            self._ratings[asked[0]].append(values)

    def _add_rubrics(self, sets: Sequence[LabelSet]) -> None:
        for group, criteria in self._rubrics.items():
            units: dict[str | None, list[float]] = defaultdict(list)
            for s in sets:
                for target, score in rubric_scores(criteria, s.answers).items():
                    units[target].append(score)
            compared = [u for u in units.values() if len(u) >= 2]
            self._rubric_items[group] += bool(compared)
            for scores in compared:
                self._rubric_ratings[group].append(scores)
                for a, b in combinations(scores, 2):
                    self._rubric_scores[group].add(max(1 - abs(a - b), 0))

    def result(self) -> dict[str, Any]:
        """Return the agreement per class, question, rubric, pair and person."""
        return {
            "classes": self._classes(),
            "rubrics": [
                {
                    "group": group,
                    "criteria": [q.id for q in criteria],
                    "agreement": self._rubric_scores[group].value,
                    "alpha": krippendorff_alpha(self._rubric_ratings[group], "interval"),
                    "item_count": self._rubric_items[group],
                }
                for group, criteria in self._rubrics.items()
            ],
            "pairs": [
                {
                    "a": pair[0],
                    "b": pair[1],
                    "agreement": scores.value,
                    "kappa": self._kappa(pair, scores.count),
                    "item_count": scores.count,
                }
                for pair, scores in sorted(self._pairs.items(), key=lambda x: -x[1].count)
            ],
            "people": self._people(),
        }

    def _classes(self) -> list[dict[str, Any]]:
        schema = self._comparer.schema
        rows: list[dict[str, Any]] = []
        titles = schema.titles
        for q in schema.questions:
            alpha = krippendorff_alpha(self._ratings[q.id], LEVELS[q.type])
            row = {"class_id": q.id, "name": titles[q.id], "metric": "alpha", "alpha": alpha}
            rows.append(row | {"group": q.group, "weight": q.weight})
        for mark in self._comparer.marks:
            metric = "f1" if isinstance(mark, RelationType) else "iou"
            alpha = self._alpha_of_presence(mark.id)
            row = {"class_id": mark.id, "name": mark.name, "metric": metric, "alpha": alpha}
            rows.append(row | {"group": None, "weight": None})
        for row in rows:
            row["agreement"] = self._scores[row["class_id"]].value
            row["item_count"] = self._items[row["class_id"]]
        return rows

    def _alpha_of_presence(self, class_id: str) -> float | None:
        """Return the alpha of "is there one in this item?", with items without any included."""
        used = self._presence[class_id]
        units = Counter(used)
        for people, items in self._sizes.items():
            units[people, 0] = items - sum(n for (m, _), n in used.items() if m == people)
        total = sum(m * n for (m, _), n in units.items())
        yes = sum(k * n for (_, k), n in units.items())
        if yes in (0, total):
            return None
        observed = sum(n * 2 * k * (m - k) / (m - 1) for (m, k), n in units.items()) / total
        return 1 - observed / (2 * yes * (total - yes) / (total * (total - 1)))

    def _kappa(self, pair: Pair, items: int) -> float | None:
        """Return the mean kappa of two people over questions and classes, by how often asked."""
        found: list[tuple[float | None, int]] = []
        for question_id, judged in self._pair_answers[pair].items():
            question = self._comparer.questions[question_id]
            found.append((judged.kappa(question), len(judged.a)))
        for used in self._pair_presence[pair].values():
            both, first, second = used[True, True], used[True, False], used[False, True]
            p, q = (both + first) / items, (both + second) / items
            expected = p * (1 - q) + q * (1 - p)
            kappa = 1 - (first + second) / items / expected if expected > 1e-12 else None
            found.append((kappa, items))
        known = [(k, n) for k, n in found if k is not None]
        return sum(k * n for k, n in known) / sum(n for _, n in known) if known else None

    def _people(self) -> dict[str, float]:
        """Return how much each person agrees with the others on the same items."""
        means: dict[str, _Mean] = defaultdict(_Mean)
        for pair, scores in self._pairs.items():
            for person in pair:
                means[person].total += scores.total
                means[person].count += scores.count
        return {person: m.total / m.count for person, m in means.items()}
