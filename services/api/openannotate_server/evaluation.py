"""How good a model is, measured against labels people made final.

Objects are matched the way COCO does it: in every item and class, suggestions pick the most
similar free label, the most confident suggestion first, and a pair counts from a given IoU.
Keypoints, paths, spans, cuboids and tracks use their own measure in place of IoU, see
similarity.py. Unlike COCO there is no limit of 100 suggestions per image.

A label marked as a crowd is no object to find, see labels.CROWD. Suggestions that find no other
object and lie in a crowd of their class are neither right nor wrong.

Where a schema asks which classes were looked for, see labels.class_lists, a model is not wrong
about the others. As in LVIS, suggestions count in an item only when their class is marked there or
was looked for, and what a model finds beyond the labels does not count for a class of which not
every object is marked.

Precision, recall, F1 and the confusion matrix use suggestions from a minimum confidence on.
Average precision looks at every confidence, so it uses them all.

The items where a model was worst are those in which it missed something, or said something wrong.
Questions and relations that it never says anything about are not its mistakes.

Beside these stands what papers report about the kind of data, from the same functions that compare
two people (see Comparison): the final labels are the first, and the model is the second.
"""

import heapq
from collections import Counter, defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field, replace
from typing import Any

import numpy as np
from numpy.typing import NDArray

from openannotate_server.agreement import (
    AnyLabel,
    Asked,
    Comparer,
    Comparison,
    Judged,
    LabelSet,
    OfClass,
)
from openannotate_server.geometry import area
from openannotate_server.labels import (
    ABSENT,
    NOT_EXHAUSTIVE,
    Kind,
    LabelSchema,
    Question,
    RelationType,
    class_lists,
    is_crowd,
)
from openannotate_server.similarity import (
    Marked,
    Matrix,
    Shape,
    frames_of,
    match,
    preferred,
    similarity,
    similarity_of_details,
    similarity_of_values,
)

WORST = 10
NOTHING = "Nothing there"
NONE = "-"  # in place of a class or answer, where one side has none
OTHERS = "*"  # stands for the classes that a large confusion matrix leaves out
# Confidences from 0 to 1 at which suggestions are counted, in steps of a hundredth.
STEPS = np.arange(101) / 100
_TASKS_PER_CELL = 30
# A confusion matrix of thousands of classes helps nobody and does not fit a page.
_CONFUSION_CLASSES = 100
_OTHERS = "Other classes"


def average_precision(
    confidences: Sequence[float], correct: Sequence[bool], support: int
) -> float | None:
    """Return COCO's average precision: the mean precision at 101 levels of recall.

    Args:
        confidences: The confidence of every suggestion.
        correct: Whether each of them matched a label.
        support: How many labels there are.
    """
    if support == 0:
        return None
    if not confidences:
        return 0.0
    order = np.argsort(-np.asarray(confidences), kind="stable")
    hits = np.cumsum(np.asarray(correct)[order])
    precision = hits / np.arange(1, len(hits) + 1)
    # At each recall, the best precision that is still reached at a higher one.
    best = np.maximum.accumulate(precision[::-1])[::-1]
    at = np.searchsorted(hits / support, np.linspace(0, 1, 101))
    return float(np.append(best, 0.0)[np.minimum(at, len(best))].mean())


# Questions whose answers can be counted in a matrix.
_AREAS = (Kind.BBOX, Kind.POLYGON, Kind.MASK)
_FIXED = ("select", "boolean", "rating", "preference")


def answer_id(value: Any) -> str:
    """Return an answer as part of an address: the id of an option, true, or 4."""
    if isinstance(value, bool):
        return str(value).lower()
    return str(round(value)) if isinstance(value, float) and value.is_integer() else str(value)


def _as_counted(question: Question, answer: Any) -> Any:
    """Return an answer as it is compared: of a comparison, only which response it prefers."""
    return preferred(answer) if question.type == "preference" else answer


def cell_key(question_id: str | None, truth: str, said: str) -> str:
    """Name a cell of a confusion matrix: that of the classes, or that of a question."""
    return "|".join((question_id or "", truth, said))


@dataclass
class _ClassTotals:
    support: int = 0
    suggested: int = 0
    hits: int = 0
    overlap: float = 0
    confidences: list[float] = field(default_factory=list)
    correct: list[bool] = field(default_factory=list)


@dataclass
class _QuestionTotals:
    support: int = 0
    answered: int = 0
    exact: int = 0
    similar: float = 0
    judged: Judged = field(default_factory=Judged)
    confidences: list[float] = field(default_factory=list)
    correct: list[bool] = field(default_factory=list)
    has_confidence: bool = False


def _by_confidence(totals: _ClassTotals | _QuestionTotals) -> dict[str, list[int]]:
    """Return how many suggestions there are, and how many are right, from each confidence on.

    A less sure suggestion never takes a label from a surer one, so this is what an evaluation
    with that minimum confidence would find.
    """
    order = np.argsort(totals.confidences, kind="stable")
    below = np.searchsorted(np.asarray(totals.confidences, float)[order], STEPS)
    right = np.concatenate([[0], np.cumsum(np.asarray(totals.correct, np.int64)[order])])
    return {
        "suggested_from": (len(order) - below).tolist(),
        "hits_from": (right[-1] - right[below]).tolist(),
    }


def _sureness(label: AnyLabel) -> tuple[Asked, float | None]:
    """Return what a suggestion answers, and how sure the model was."""
    if isinstance(label, dict):
        return (label["class_id"], label["data"].get("target")), label.get("confidence")
    return (label.class_id, label.data.get("target")), getattr(label, "confidence", None)


class Evaluator:
    """Compares suggestions with final labels, an item at a time."""

    def __init__(self, schema: LabelSchema, *, iou: float, min_confidence: float) -> None:
        self._comparer, self._titles = Comparer(schema), schema.titles
        self._lists = class_lists(schema)
        self._incomplete: set[str] = set()  # classes of which this item has unmarked objects
        self._iou, self._min_confidence = iou, min_confidence
        self._classes: dict[str, _ClassTotals] = defaultdict(_ClassTotals)
        self._relations: dict[str, _ClassTotals] = defaultdict(_ClassTotals)
        self._questions: dict[str, _QuestionTotals] = defaultdict(_QuestionTotals)
        self._confusion: Counter[tuple[str | None, str | None]] = Counter()
        # Where each mix-up happened: how often in which item, by cell_key.
        self._cells: dict[str, Counter[str]] = defaultdict(Counter)
        self._item = ""
        self._has_confidence = self._has_suggestions = False
        self._compared: list[tuple[str, Comparison]] = []
        self._measures: OfClass = {}
        self._wrong: set[str] = set()  # items in which an object is missed or wrong
        self._given: set[str] = set()  # the questions and relations it says anything about
        self._items = 0

    def add(self, item_id: str, final: Iterable[AnyLabel], suggestions: Iterable[AnyLabel]) -> None:
        """Add an item with its final labels and what the model suggested."""
        self._item = item_id
        suggestions = list(suggestions)
        self._given |= {_sureness(s)[0][0] for s in suggestions}
        truth = self._comparer.read(final)
        model = self._comparer.read(s for s in suggestions if self._counts(s))
        if ABSENT in self._lists:
            checked = {m.class_id for group in truth.objects.values() for m in group}
            checked |= self._listed(ABSENT, truth)
            for key, group in list(model.objects.items()):
                model.objects[key] = [m for m in group if m.class_id in checked]
        self._incomplete = self._listed(NOT_EXHAUSTIVE, truth)
        self._items += 1
        shapes = [m.shape for s in (truth, model) for group in s.objects.values() for m in group]
        frames = frames_of(shapes)
        kept = replace(model, objects=defaultdict(list))
        for key, group in model.objects.items():
            if confident := [m for m in group if self._confidence(m) >= self._min_confidence]:
                kept.objects[key] = confident
        names = self._comparer.names_for(truth, kept, frames)
        model, kept = model.renamed(names), kept.renamed(names)
        partner: dict[str, str] = {}
        ignored: set[str] = set()
        for family in {f for _, f in (*truth.objects, *model.objects)}:
            partner |= self._add_objects(
                [m for (_, f), group in truth.objects.items() if f == family for m in group],
                [m for (_, f), group in model.objects.items() if f == family for m in group],
                frames,
                ignored,
            )
        self._add_relations(truth, model, partner)
        self._add_answers(truth, model)
        self._rank_answers(truth, suggestions)
        for each in (truth, kept):
            for key, group in list(each.objects.items()):
                if left := [m for m in group if m.id not in ignored]:
                    each.objects[key] = left
                else:
                    del each.objects[key]
        compared = self._comparer.compare(truth, kept, frames)
        self._compared.append((item_id, compared))
        for key, (part, whole) in (compared.measures | compared.errors).items():
            before = self._measures.get(key, (0, 0))
            self._measures[key] = before[0] + part, before[1] + whole

    def _listed(self, question: str, truth: LabelSet) -> set[str]:
        """Return the classes that were chosen in a question about classes."""
        options = self._lists.get(question, {})
        return {options[o] for o in truth.answers.get((question, None)) or [] if o in options}

    def _counts(self, suggestion: AnyLabel) -> bool:
        """Leave out answers and relations below the minimum. Objects are still ranked first."""
        if isinstance(suggestion, dict):
            kind, confidence = suggestion["kind"], suggestion.get("confidence")
        else:
            kind, confidence = suggestion.kind, getattr(suggestion, "confidence", None)
        is_object = kind not in (Kind.ANSWER, Kind.RELATION)
        return is_object or confidence is None or confidence >= self._min_confidence

    def _confidence(self, suggestion: Marked) -> float:
        return 1.0 if suggestion.confidence is None else suggestion.confidence

    def _add_objects(
        self,
        truth: list[Marked],
        model: list[Marked],
        frames: Sequence[int],
        ignored: set[str],
    ) -> dict[str, str]:
        """Match the objects of one family. Returns which suggestion found which label.

        The ids of crowds, and of suggestions that are neither right nor wrong, go into ignored.
        """
        model.sort(key=lambda m: -self._confidence(m))
        crowds = [m for m in truth if is_crowd(m.attributes)]
        truth = [m for m in truth if not is_crowd(m.attributes)]
        overlaps = similarity([m.shape for m in truth], [m.shape for m in model], frames)
        found = self._match_within_classes(truth, model, overlaps)
        spare = {j for j, m in enumerate(model) if m.class_id in self._incomplete}
        if crowds:
            spare |= self._in_crowds(crowds, model, frames)
            ignored |= {m.id for m in crowds}
        if spare := spare - found.keys():
            ignored |= {model[j].id for j in spare}
            kept = [j for j in range(len(model)) if j not in spare]
            model, overlaps = [model[j] for j in kept], overlaps[:, kept]
            found = {new: found[old] for new, old in enumerate(kept) if old in found}
        for label in truth:
            self._classes[self._comparer.counted_as(label.class_id)].support += 1
        taken_truth, taken_model = set(), set()
        partner: dict[str, str] = {}
        for j, suggestion in enumerate(model):
            class_id = self._comparer.counted_as(suggestion.class_id)
            totals, i = self._classes[class_id], found.get(j)
            confidence = self._confidence(suggestion)
            self._has_suggestions = True
            self._has_confidence |= suggestion.confidence is not None
            totals.confidences.append(confidence)
            totals.correct.append(i is not None)
            if confidence < self._min_confidence:
                taken_model.add(j)
                continue
            totals.suggested += 1
            if i is not None:
                totals.hits += 1
                totals.overlap += float(overlaps[i, j])
                partner[truth[i].id] = suggestion.id
                taken_truth.add(i)
                taken_model.add(j)
                self._confuse(class_id, class_id)
                fields = self._comparer.attributes.get(suggestion.class_id, [])
                # Without any attribute it is a model that knows none.
                given = fields if suggestion.attributes else []
                details = similarity_of_details(given, truth[i], suggestion, frames)
                if details is not None and details < 1:
                    self._wrong.add(self._item)
        self._add_confusion(truth, model, overlaps, taken_truth, taken_model)
        return partner

    def _in_crowds(
        self, crowds: list[Marked], model: list[Marked], frames: Sequence[int]
    ) -> set[int]:
        """Return the suggestions of which enough lies in a crowd of their class."""
        overlaps = similarity([m.shape for m in crowds], [m.shape for m in model], frames)
        found = set()
        for i, j in zip(*np.nonzero(overlaps), strict=True):
            crowd, suggestion = crowds[i], model[j]
            if crowd.class_id != suggestion.class_id:
                continue
            share = float(overlaps[i, j])
            if isinstance(crowd.shape, Shape) and crowd.shape.kind in _AREAS:
                # From the overlap over both to the overlap over the suggestion alone, as in COCO.
                own = area(suggestion.shape.kind, suggestion.shape.data)
                both = area(crowd.shape.kind, crowd.shape.data) + own
                share = share * both / (1 + share) / own
            if share >= self._iou:
                found.add(int(j))
        return found

    def _match_within_classes(
        self, truth: list[Marked], model: list[Marked], overlaps: Matrix
    ) -> dict[int, int]:
        """Return the label each suggestion found, by their positions."""
        by_class: dict[str, list[int]] = defaultdict(list)
        for i, label in enumerate(truth):
            by_class[label.class_id].append(i)
        found: dict[int, int] = {}
        for j, suggestion in enumerate(model):
            free = by_class.get(suggestion.class_id)
            if not free:
                continue
            values = overlaps[free, j]
            best = int(values.argmax())
            if values[best] >= self._iou:
                found[j] = free.pop(best)
        return found

    def _add_confusion(
        self,
        truth: list[Marked],
        model: list[Marked],
        overlaps: Matrix,
        taken_truth: set[int],
        taken_model: set[int],
    ) -> None:
        """Count what was found under another class, missed, or suggested where nothing is."""
        left = [i for i in range(len(truth)) if i not in taken_truth]
        right = [j for j in range(len(model)) if j not in taken_model]
        labels = [self._comparer.counted_as(truth[i].class_id) for i in left]
        said = [self._comparer.counted_as(model[j].class_id) for j in right]
        rest = overlaps[np.ix_(left, right)]
        # A turn of the wrong speaker is one that is missing and one too many, not a mix-up of the
        # speakers with themselves.
        is_other = np.array(labels, object)[:, None] != np.array(said, object)[None]
        mixed_up = match(np.where((rest >= self._iou) & is_other, rest, 0))
        for i, j, _ in mixed_up:
            self._confuse(labels[i], said[j])
        missed = set(range(len(left))) - {i for i, _, _ in mixed_up}
        made_up = set(range(len(right))) - {j for _, j, _ in mixed_up}
        for i in missed:
            self._confuse(labels[i], None)
        for j in made_up:
            self._confuse(None, said[j])

    def _confuse(self, truth: str | None, said: str | None) -> None:
        self._confusion[truth, said] += 1
        if truth != said:
            self._wrong.add(self._item)
        self._cells[cell_key(None, truth or NONE, said or NONE)][self._item] += 1

    def _add_relations(self, truth: LabelSet, model: LabelSet, partner: dict[str, str]) -> None:
        """Count relations whose type is the same and whose two ends were both found."""
        here = model.relations_as(model)
        there = truth.relations_as(model, partner)
        for relation, _, _ in truth.relations:
            self._relations[relation].support += 1
        for relation, _, _ in model.relations:
            self._relations[relation].suggested += 1
        for (relation, _, _), n in (here & there).items():
            self._relations[relation].hits += n

    def _add_answers(self, truth: LabelSet, model: LabelSet) -> None:
        right, said = self._comparer.up_to_the_end(truth.answers, model.answers)
        for asked, answer in right.items():
            question, totals = self._comparer.questions[asked[0]], self._questions[asked[0]]
            totals.support += 1
            if asked in said:
                wanted, got = (_as_counted(question, v) for v in (answer, said[asked]))
                similar = similarity_of_values(question, wanted, got)
                totals.answered += 1
                totals.similar += similar
                totals.exact += similar == 1
                totals.judged.add(question, wanted, got)
                if question.type in _FIXED:
                    cell = cell_key(question.id, answer_id(wanted), answer_id(got))
                    self._cells[cell][self._item] += 1

    def _rank_answers(self, truth: LabelSet, suggestions: Sequence[AnyLabel]) -> None:
        """Note how sure the model was of each answer, also of those below the minimum."""
        sure = dict(map(_sureness, suggestions))
        for asked, said in self._comparer.read(suggestions).answers.items():
            if asked not in truth.answers:
                continue
            totals, confidence = self._questions[asked[0]], sure[asked]
            question = self._comparer.questions[asked[0]]
            wanted, got = (_as_counted(question, v) for v in (truth.answers[asked], said))
            similar = similarity_of_values(question, wanted, got)
            totals.confidences.append(1.0 if confidence is None else confidence)
            totals.correct.append(similar == 1)
            totals.has_confidence |= confidence is not None

    def _worst(self) -> list[str]:
        """Return the items in which the model is wrong, the worst first."""
        never = self._relations.keys() - self._given
        found = []
        for item_id, compared in self._compared:
            objects = {c: v for c, v in compared.objects.items() if c not in never}
            answers, written = (
                {asked: v for asked, v in part.items() if asked[0] in self._given}
                for part in (compared.answers, compared.written)
            )
            left = Comparison(objects, answers, written)
            if left.score == 1:
                continue  # speech at the same time, in other pieces
            said = written if left.is_only_written else answers
            joined = [s / n for c, (s, n) in objects.items() if c in self._relations]
            if item_id in self._wrong or min([*said.values(), *joined], default=1) < 1:
                found.append((-left.score, item_id))
        return [item_id for _, item_id in heapq.nlargest(WORST, found)]

    # --- Results -------------------------------------------------------------------------

    def result(self) -> dict[str, Any]:
        """Return every score, and the items where the model was worst."""
        classes = [self._class_score(c, t) for c, t in self._in_order(self._classes, objects=True)]
        relations = [
            self._class_score(c, t) for c, t in self._in_order(self._relations, objects=False)
        ]
        precisions = [c["average_precision"] for c in classes if c["average_precision"] is not None]
        questions = [self._question_score(q) for q in self._comparer.schema.questions]
        answered = sum(q["answered"] for q in questions)
        exact = sum(t.exact for t in self._questions.values())
        ids, labels, confusion = self._confusion_matrix()
        return {
            "task_count": self._items,
            "accuracy": exact / answered if answered else None,
            "mean_ap": sum(precisions) / len(precisions) if precisions else None,
            "classes": classes + relations,
            "measures": [
                {"name": name, "class_id": class_id, "value": part / whole, "of": whole}
                for (name, class_id), (part, whole) in self._measures.items()
                if whole
            ],
            "questions": questions,
            "confusion_ids": ids,
            "confusion_labels": labels,
            "confusion": confusion,
            "cells": {k: c.most_common(_TASKS_PER_CELL) for k, c in self._cells.items()},
            "worst": self._worst(),
        }

    def _in_order(
        self, totals: dict[str, _ClassTotals], *, objects: bool
    ) -> list[tuple[str, _ClassTotals]]:
        """Return the totals in the order of the schema, then those of classes it lost since."""
        known = [m.id for m in self._comparer.marks if objects != isinstance(m, RelationType)]
        return [(c, totals.get(c) or _ClassTotals()) for c in dict.fromkeys([*known, *totals])]

    def _name(self, class_id: str) -> str:
        schema = self._comparer.schema
        names = {m.id: m.name for m in (*schema.classes, *schema.relations)}
        return names.get(class_id, class_id)

    def _class_score(self, class_id: str, totals: _ClassTotals) -> dict[str, Any]:
        wrong = totals.suggested - totals.hits + totals.support - totals.hits
        is_relation = class_id in self._relations
        ranked = not is_relation and (self._has_confidence or not self._has_suggestions)
        return {
            "class_id": class_id,
            "name": self._name(class_id),
            "precision": totals.hits / totals.suggested if totals.suggested else None,
            "recall": totals.hits / totals.support if totals.support else None,
            "f1": 2 * totals.hits / (2 * totals.hits + wrong) if totals.hits + wrong else None,
            "average_precision": average_precision(
                totals.confidences, totals.correct, totals.support
            )
            if ranked
            else None,
            "mean_iou": totals.overlap / totals.hits
            if totals.confidences and totals.hits
            else None,
            "support": totals.support,
            **(_by_confidence(totals) if ranked and self._has_confidence else {}),
        }

    def _question_score(self, question: Question) -> dict[str, Any]:
        totals = self._questions[question.id]
        ids, labels, confusion = self._confusion_of_answers(question, totals.judged)
        return {
            "class_id": question.id,
            "name": self._titles[question.id],
            "accuracy": totals.exact / totals.answered if totals.answered else None,
            "agreement": totals.similar / totals.answered if totals.answered else None,
            "kappa": totals.judged.kappa(question),
            "support": totals.support,
            "answered": totals.answered,
            "confusion_ids": ids,
            "confusion_labels": labels,
            "confusion": confusion,
            **(_by_confidence(totals) if totals.has_confidence else {}),
        }

    @staticmethod
    def _confusion_of_answers(
        question: Question, judged: Judged
    ) -> tuple[list[str], list[str], list[list[int]]]:
        """Return how often each answer was given for each final answer, for a fixed choice."""
        if question.type == "select":
            names: dict[Any, str] = {o.id: o.name for o in question.options}
        elif question.type == "boolean":
            names = {True: "Yes", False: "No"}
        elif question.type == "rating" and question.min is not None and question.max is not None:
            names = {v: str(v) for v in range(int(question.min), int(question.max) + 1)}
        elif question.type == "preference":
            names = {-1: "First is better", 0: "Equally good", 1: "Second is better"}
        else:
            return [], [], []
        place = {value: i for i, value in enumerate(names)}
        matrix = np.zeros((len(names), len(names)), np.int64)
        for a, b in zip(judged.a, judged.b, strict=True):
            matrix[place[a], place[b]] += 1
        return [answer_id(v) for v in names], list(names.values()), matrix.tolist()

    def _confusion_matrix(self) -> tuple[list[str], list[str], list[list[int]]]:
        """Return the ids, names and counts of the classes that occur, "nothing there" last."""
        used: Counter[str] = Counter()
        for (label, suggestion), n in self._confusion.items():
            used.update({c: n for c in {label, suggestion} if c is not None})
        if not used:
            return [], [], []
        shown = {c for c, _ in used.most_common(_CONFUSION_CLASSES)}
        order = [c for c, _ in self._in_order(self._classes, objects=True) if c in shown]
        labels = [self._name(c) for c in order]
        ids = list(order)
        if len(used) > len(shown):
            labels.append(_OTHERS)
            ids.append(OTHERS)
        labels.append(NOTHING)
        ids.append(NONE)
        place = {c: i for i, c in enumerate(order)}
        matrix: NDArray[np.int64] = np.zeros((len(labels), len(labels)), np.int64)
        for (label, suggestion), n in self._confusion.items():
            row, column = (
                len(labels) - 1 if c is None else place.get(c, len(labels) - 2)
                for c in (label, suggestion)
            )
            matrix[row, column] += n
        return ids, labels, matrix.tolist()
