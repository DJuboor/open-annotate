"""How good the boxes or outlines of a detector are, by the rules of COCO.

pycocotools gives the same numbers. It is not used here because it wants files and a compiler.
evaluation.py of OpenAnnotate counts the same way, so both say the same about a model.
"""

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np
from numpy.typing import NDArray

Array = NDArray[Any]
_OVERLAPS = np.linspace(0.5, 0.95, 10)
_MOST = 100  # objects of one class in one picture that count
_STEPS = np.arange(1, 100) / 100


def _no_boxes() -> Array:
    return np.zeros((0, 4))


def _none() -> Array:
    return np.zeros(0, np.int64)


@dataclass
class Truth:
    """What is in a picture. Boxes are left, top, right and bottom edges.

    Masks say which pixels of a small copy of the picture an object covers. They are only there for
    a model that draws outlines, and are then compared in place of the boxes.
    """

    boxes: Array
    classes: Array
    ignored: Array = field(default_factory=_no_boxes)  # crowds
    ignored_classes: Array = field(default_factory=_none)
    unsure: Array = field(default_factory=_none)  # classes of which more can be there than marked
    masks: Array | None = None
    ignored_masks: Array | None = None


@dataclass
class Said:
    """What the model found in a picture."""

    boxes: Array
    classes: Array
    sureness: Array
    masks: Array | None = None


@dataclass
class ClassScore:
    """How good the model is at one class. found and right are shares, at Score.sureness."""

    objects: int
    ap50: float | None
    ap: float | None
    found: float | None
    right: float | None


@dataclass
class Score:
    """How good the model is."""

    ap50: float
    ap: float
    sureness: float  # from which on its answers are used: where found and right are best together
    found: float  # share of the objects that it finds
    right: float | None  # share of what it finds that is right
    classes: list[ClassScore]


@dataclass
class _Ranked:
    """The answers about one class in all pictures, the surest first. Rows are overlaps."""

    sureness: Array
    right: Array
    counts: Array  # false for those that are neither right nor wrong
    objects: int


def rate(pictures: Sequence[tuple[Truth, Said]], classes: int) -> Score:
    """Return how good the model is on some pictures."""
    ranked = [_ranked(pictures, c) for c in range(classes)]
    precisions = [_precisions(r) for r in ranked]
    known = [p for p in precisions if p is not None]
    counts = np.array([_counts(r) for r in ranked])  # class, (objects, said, right), step
    objects, said, right = counts.sum(0)
    best = int(np.argmax(right / np.maximum(objects + said, 1)))

    def share(part: float, whole: float) -> float | None:
        return float(part / whole) if whole else None

    return Score(
        ap50=float(np.mean([p[0] for p in known])) if known else 0.0,
        ap=float(np.mean(known)) if known else 0.0,
        sureness=float(_STEPS[best]),
        found=share(right[best], objects[best]) or 0.0,
        right=share(right[best], said[best]),
        classes=[
            ClassScore(
                objects=int(o[0]),
                ap50=None if p is None else float(p[0]),
                ap=None if p is None else float(p.mean()),
                found=share(r[best], o[best]),
                right=share(r[best], s[best]),
            )
            for p, (o, s, r) in zip(precisions, counts, strict=True)
        ],
    )


def _ranked(pictures: Sequence[tuple[Truth, Said]], class_: int) -> _Ranked:
    """Match what was said about a class with what is there."""
    sureness, right, counts = [np.zeros(0)], [np.zeros((10, 0), bool)], [np.zeros((10, 0), bool)]
    objects = 0
    for truth, said in pictures:
        real = truth.classes == class_
        objects += int(real.sum())
        mine = np.flatnonzero(said.classes == class_)
        mine = mine[np.argsort(-said.sureness[mine], kind="stable")][:_MOST]
        if not len(mine):
            continue
        if said.masks is None:
            overlap, shapes = _overlap, said.boxes[mine]
            wanted, crowds = truth.boxes, truth.ignored
        else:
            overlap, shapes = _overlap_of_masks, said.masks[mine]
            wanted, crowds = truth.masks, truth.ignored_masks
        hits = _hits(overlap(shapes, wanted[real]))
        excused = np.full_like(hits, class_ in truth.unsure)
        crowds = crowds[truth.ignored_classes == class_]
        if len(crowds):
            excused |= overlap(shapes, crowds, of_the_first=True).max(1) >= _OVERLAPS[:, None]
        sureness.append(said.sureness[mine])
        right.append(hits)
        counts.append(hits | ~excused)
    all_ = np.concatenate(sureness)
    order = np.argsort(-all_, kind="stable")
    return _Ranked(
        all_[order],
        np.concatenate(right, 1)[:, order],
        np.concatenate(counts, 1)[:, order],
        objects,
    )


def _hits(overlaps: Array) -> Array:
    """Return whether each answer finds an object, at every overlap that COCO asks for.

    The surest answer comes first, and takes the object it fits best of those that are left.
    """
    hits = np.zeros((len(_OVERLAPS), len(overlaps)), bool)
    if not overlaps.shape[1]:
        return hits
    for row, least in zip(hits, _OVERLAPS, strict=True):
        left = overlaps.copy()
        for i in np.flatnonzero(overlaps.max(1) >= least):
            best = left[i].argmax()
            if left[i, best] >= least:
                row[i] = True
                left[:, best] = -1
    return hits


def _precisions(ranked: _Ranked) -> Array | None:
    """Return the average precision at every overlap: the mean at 101 levels of recall."""
    if not ranked.objects:
        return None
    result = np.zeros(len(_OVERLAPS))
    for i, (right, counts) in enumerate(zip(ranked.right, ranked.counts, strict=True)):
        hits = np.cumsum(right[counts])
        if not len(hits):
            continue
        precision = hits / np.arange(1, len(hits) + 1)
        best = np.maximum.accumulate(precision[::-1])[::-1]
        at = np.searchsorted(hits / ranked.objects, np.linspace(0, 1, 101))
        result[i] = np.append(best, 0)[at].mean()
    return result


def _counts(ranked: _Ranked) -> Array:
    """Return how many objects there are, were said and are right, from each sureness on."""
    counts = ranked.counts[0]
    from_ = np.searchsorted(-ranked.sureness[counts], -_STEPS, side="right")
    right = np.append(0, np.cumsum(ranked.right[0][counts]))[from_]
    return np.stack([np.full(len(_STEPS), ranked.objects), from_, right])


def _overlap(a: Array, b: Array, *, of_the_first: bool = False) -> Array:
    """Return the IoU of every pair of boxes, or how much of the first lies in the second."""
    low = np.maximum(a[:, None, :2], b[None, :, :2])
    high = np.minimum(a[:, None, 2:], b[None, :, 2:])
    both = np.clip(high - low, 0, None).prod(-1)
    first, second = (a[:, 2:] - a[:, :2]).prod(-1), (b[:, 2:] - b[:, :2]).prod(-1)
    whole = first[:, None] if of_the_first else first[:, None] + second[None] - both
    return both / np.maximum(whole, 1e-12)


def _overlap_of_masks(a: Array, b: Array, *, of_the_first: bool = False) -> Array:
    """Return the same for every pair of masks."""
    flat_a, flat_b = (m.reshape(len(m), -1).astype(np.float32) for m in (a, b))
    both = flat_a @ flat_b.T
    first, second = flat_a.sum(1), flat_b.sum(1)
    whole = first[:, None] if of_the_first else first[:, None] + second[None] - both
    return both / np.maximum(whole, 1e-12)
