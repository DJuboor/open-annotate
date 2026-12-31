"""How a project's own model learns to answer a question, from what people answered.

It works on the numbers that search uses to find similar items (see embedder.py), so it needs
nothing but numpy and takes seconds. What it does is linear discriminant analysis: each answer has
a middle, which is the mean of its items, and an item gets the answer whose middle is closest.
Distances count less in directions in which the items of one answer differ anyway.

How far these differences are smoothed, and how much a distance says, has to fit the amount of
answers. A fifth of them is put aside in turn, and what explains those best is taken. That also
makes the chances mean something: of the answers it is 80 % sure of, about 80 % are right.

A question with several answers at once is a question with yes or no for each of its options.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from itertools import product
from typing import Any

import numpy as np

Array = np.ndarray[Any, np.dtype[Any]]

_FOLDS = 5
_HELD = 5000  # answers to compare the choices by. More would not change them
_SMOOTHING = (0.1, 0.3, 0.5, 0.7, 0.9)
_SCALES = np.geomspace(0.003, 1, 16)
_PRIORS = (0.0, 0.5, 1.0)  # how much it counts that some answers are more frequent
_NEVER = -1e9


@dataclass(frozen=True)
class Learned:
    """What was learned about one question."""

    options: list[Any]  # the answers it knows
    several: bool  # any number of them can be right at once
    weights: Array  # a column for each option
    offsets: Array
    surprise: float = 0  # the chance that an item needs an answer that nobody gave yet

    def chances(self, vectors: Array) -> Array:
        """Return how likely each option is, for each item."""
        scores = vectors @ self.weights + self.offsets
        return _shares_or_yes(scores, self.several) * (1 - self.surprise)

    def answers(self, chances: Array) -> tuple[list[Any], Array]:
        """Return the best answer for each item, and how likely it is right."""
        if not self.several:
            best = chances.argmax(1)
            return [self.options[i] for i in best], chances[np.arange(len(best)), best]
        # At least one of them is right, or there would be no answer.
        chosen = chances >= np.minimum(0.5, chances.max(1, keepdims=True))
        rows = [[o for o, x in zip(self.options, row, strict=True) if x] for row in chosen]
        none = (1 - chances).prod(1)
        sure = np.where(chosen, chances, 1 - chances).prod(1) / np.maximum(1 - none, 1e-9)
        return rows, np.minimum(sure, 1)

    def doubts(self, chances: Array) -> Array:
        """Return how close the second best answer comes to the best one, from 0 to 1."""
        if self.several:
            return 1 - np.abs(2 * chances - 1).min(1, initial=1)
        first = np.sort(chances, 1)[:, -2:]
        return 1 - (first[:, -1] - first[:, 0]) if first.shape[1] > 1 else 1 - first[:, 0]


def _shares(scores: Array) -> Array:
    shares = np.exp(scores - scores.max(-1, keepdims=True))
    return shares / shares.sum(-1, keepdims=True)


def _yes(scores: Array) -> Array:
    return 1 / (1 + np.exp(-np.clip(scores, -50, 50)))


@dataclass(frozen=True)
class _Sums:
    """What has to be known about items. A part of them can be taken out again."""

    total: int
    whole: Array  # the sum of all
    counts: Array  # by option
    sums: Array
    products: Array

    @classmethod
    def of(cls, vectors: Array, given: Array) -> "_Sums":
        """Add up items. given says with 0 or 1 which options each of them has."""
        products = (vectors.T @ vectors).astype(np.float64)
        sums = (given.T @ vectors).astype(np.float64)
        return cls(len(given), vectors.sum(0, np.float64), given.sum(0, np.float64), sums, products)

    def without(self, part: "_Sums") -> "_Sums":
        """Return the same without some of the items."""
        return _Sums(
            *(a - b for a, b in zip(vars(self).values(), vars(part).values(), strict=True))
        )


@dataclass(frozen=True)
class _Fit:
    """How to score items, and how frequent the options are."""

    weights: Array
    offsets: Array
    priors: Array


def _fit_one(known: _Sums) -> list[_Fit]:
    """Return a fit for each smoothing, for a question with one answer."""
    n, counts, center = known.total, known.counts, known.whole / known.total
    means = known.sums / np.maximum(counts, 1)[:, None]
    within = (known.products - (means * counts[:, None]).T @ means) / n
    spread, axes = np.linalg.eigh(within)
    away = (means - center) @ axes
    priors = np.where(counts > 0, np.log((counts + 1) / (n + len(counts))), _NEVER)
    found = []
    for smoothing in _SMOOTHING:
        scaled = away / _smooth(spread, smoothing)
        weights = axes @ scaled.T
        found.append(_Fit(weights, -0.5 * (away * scaled).sum(1) - center @ weights, priors))
    return found


def _fit_several(known: _Sums) -> list[_Fit]:
    """Return a fit for each smoothing, for yes or no of each option.

    The differences within yes and within no are those among all items, less what the distance
    between yes and no adds to them. So one decomposition is enough for all options.
    """
    n, counts, center = known.total, known.counts, known.whole / known.total
    yes = known.sums / np.maximum(counts, 1)[:, None]
    no = (known.whole - known.sums) / np.maximum(n - counts, 1)[:, None]
    spread, axes = np.linalg.eigh(known.products / n - np.outer(center, center))
    has_both = (counts > 0) & (counts < n)
    apart = ((yes - no) @ axes) * has_both[:, None]
    share = counts / n
    priors = np.log((counts + 1) / (n - counts + 1))
    found = []
    for smoothing in _SMOOTHING:
        scaled = apart / _smooth(spread, smoothing)
        added = (1 - smoothing) * share * (1 - share) * (apart * scaled).sum(1)
        weights = axes @ (scaled / np.maximum(1 - added, 1e-6)[:, None]).T
        found.append(_Fit(weights, -0.5 * ((yes + no) * weights.T).sum(1), priors))
    return found


def _smooth(spread: Array, smoothing: float) -> Array:
    spread = np.maximum(spread, 0)
    return (1 - smoothing) * spread + smoothing * max(float(spread.mean()), 1e-12)


def learn(
    vectors: Array, answers: Sequence[Any], *, several: bool = False
) -> tuple[Learned, Array, Array]:
    """Learn a question from the answers to it.

    Args:
        vectors: A row for each item.
        answers: What people answered: a value, or a list of them with several.
        several: Whether any number of options can be right at once.

    Returns:
        What was learned; and the places of up to 5,000 of the answers with the chances that it
        gave the options before it knew these answers.
    """
    every = {o for a in answers for o in a} if several else set(answers)
    options = sorted(every, key=str)
    place = {o: i for i, o in enumerate(options)}
    given = np.zeros((len(answers), len(options)), np.float32)
    for row, answer in enumerate(answers):
        given[row, [place[o] for o in (answer if several else [answer])]] = 1
    used = np.flatnonzero(vectors.any(0))  # half of the numbers is for pictures, half for texts
    x, fit = vectors[:, used].astype(np.float32), _fit_several if several else _fit_one
    known = _Sums.of(x, given)
    held = np.random.default_rng(0).permutation(len(x))[:_HELD]
    scores = np.zeros((len(_SMOOTHING), len(held), len(options)), np.float32)
    priors = np.zeros((len(held), len(options)), np.float32)
    for fold in range(_FOLDS):
        part = held[fold::_FOLDS]
        for n, one in enumerate(fit(known.without(_Sums.of(x[part], given[part])))):
            scores[n, fold::_FOLDS] = x[part] @ one.weights + one.offsets
            priors[fold::_FOLDS] = one.priors
    truth = given[held]
    best = np.full(len(options) if several else 1, np.inf)
    chosen = np.zeros((3, len(best)))
    kept = np.zeros_like(priors)
    # An answer given once says nothing about how well the others are told apart.
    seen = np.ones(len(held), bool) if several else (priors * truth).sum(1) > _NEVER
    for n, scale, prior in product(range(len(_SMOOTHING)), _SCALES, _PRIORS):
        chances = _shares_or_yes(_mix(scores[n], priors, scale, prior), several)
        if several:
            loss = -np.log(np.where(truth > 0, chances, 1 - chances) + 1e-9).mean(0)
        else:
            loss = -np.log((chances * truth).sum(1)[seen] + 1e-9).mean(keepdims=True)
        better = loss < best
        best = np.where(better, loss, best)
        chosen[:, better] = np.array([[n], [scale], [prior]])
        kept = np.where(better, chances, kept)
    fits = fit(known)
    smoothing, scale, prior = np.broadcast_to(chosen, (3, len(options)))
    columns = [(fits[int(n)], i) for i, n in enumerate(smoothing)]
    weights = np.zeros((vectors.shape[1], len(options)), np.float32)
    weights[used] = np.stack([f.weights[:, i] for f, i in columns], 1) * scale
    offsets = np.array(
        [
            _mix(f.offsets[i], f.priors[i], s, p)
            for (f, i), s, p in zip(columns, scale, prior, strict=True)
        ]
    )
    surprise = 0.0 if several else float((known.counts == 1).sum() / len(x))
    learned = Learned(options, several, weights, offsets.astype(np.float32), surprise)
    return learned, held, kept * (1 - surprise)


def _mix(scores: Any, priors: Any, scale: Any, prior: Any) -> Any:
    """Put what the items say and what is frequent together. What was never seen stays out."""
    return np.where(priors > _NEVER, scale * scores + prior * priors, _NEVER)


def _shares_or_yes(scores: Array, several: bool) -> Array:
    return _yes(scores) if several else _shares(scores)
