"""How strong models are, from comparisons of two of them at a time.

Who wins more often than others may only have met weaker ones. So one strength for each model is
fitted to all comparisons together, with Davidson's form of the Bradley-Terry model, which knows
equals: https://doi.org/10.1080/01621459.1970.10481082. It is told as how often a model would be
preferred to an average one of the others, where an equal counts as half.

The ranges come from giving tasks and people other weights at random, again and again, and fitting
each time. Comparisons in one task are alike, and so are the answers of one person.
"""

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any, NamedTuple

import numpy as np
from numpy.typing import NDArray

_DRAWS = 400
_AT_ONCE = 50  # fits that are worked out together
# What every model is given besides its comparisons: so many that it won and as many that it lost.
# With these, a model that won 6 of 6 or 8 of 9 is better than the other one, and one that won 4 of
# 4 or 7 of 8 may not be, as in the exact test. Without them, one that always wins would be
# infinitely strong.
_GIVEN = 2.0
# With fewer decided comparisons, nobody can tell what length does.
_LENGTH_FROM = 50
_WIDEST = 0.5  # a range that says nothing any more

Floats = NDArray[np.float64]


class Comparison(NamedTuple):
    """What one person said about two models in one task."""

    task: Any
    person: Any
    first: str
    second: str
    value: float  # above zero when the first is better, below when the second is
    gap: float | None  # how much longer the first is, from -1 to 1, where that is known


@dataclass(frozen=True)
class Strength:
    """How often a model would be preferred to an average one of the others, and the range."""

    share: float
    low: float
    high: float


def met(rows: Iterable[Comparison]) -> list[list[str]]:
    """Return the models in sets that were compared with each other, directly or through others.

    The set with the most comparisons comes first.
    """
    set_of: dict[str, set[str]] = {}
    count: dict[str, int] = {}
    for row in rows:
        one = set_of.setdefault(row.first, {row.first})
        other = set_of.setdefault(row.second, {row.second})
        count[row.first] = count.get(row.first, 0) + 1
        if one is not other:
            one |= other
            set_of |= dict.fromkeys(other, one)
    sets = {id(s): s for s in set_of.values()}.values()
    return [sorted(s) for s in sorted(sets, key=lambda s: (-sum(count.get(m, 0) for m in s), *s))]


def strengths(rows: Sequence[Comparison], models: Sequence[str]) -> dict[str, Strength]:
    """Return the strength of models that were all compared with each other, see met."""
    return _ranked(rows, models, has_length=False)


def at_equal_length(rows: Sequence[Comparison], models: Sequence[str]) -> dict[str, Strength]:
    """Return the strengths if all answers were equally long, or nothing when that is not known."""
    known = [r for r in rows if r.gap is not None]
    if sum(r.value != 0 for r in known) < _LENGTH_FROM:
        return {}
    if [sorted(models)] != met(known):
        return {}
    found = _ranked(known, models, has_length=True)
    return found if all(s.high - s.low < _WIDEST for s in found.values()) else {}


# --- Fitting -----------------------------------------------------------------------------


@dataclass(frozen=True)
class _Cells:
    """Comparisons of the same two models with the same difference in length, counted together."""

    design: Floats  # cells x numbers to find: 1 and -1 for the models, and the difference in length
    given: Floats  # cells x 2, what the first and the second are given
    of: NDArray[np.int64]  # for each comparison, its cell times 3 plus how it ended
    has_ties: bool

    def counts(self, weights: Floats | None = None) -> Floats:
        """Return how often the first was better, both were equal and the second was better."""
        size = len(self.design) * 3
        return np.bincount(self.of, weights, size).reshape(-1, 3).astype(float)


def _cells(rows: Sequence[Comparison], models: Sequence[str], *, has_length: bool) -> _Cells:
    at = {model: n for n, model in enumerate(models)}
    places: dict[tuple[int, int, float], int] = {}
    of = np.empty(len(rows), np.int64)
    for n, row in enumerate(rows):
        a, b, value, gap = at[row.first], at[row.second], row.value, row.gap or 0.0
        if a > b:
            a, b, value, gap = b, a, -value, -gap
        cell = places.setdefault((a, b, round(gap, 1) if has_length else 0.0), len(places))
        of[n] = cell * 3 + (0 if value > 0 else 1 if value == 0 else 2)
    pairs = {(a, b) for a, b, _ in places}
    others = np.bincount([m for pair in pairs for m in pair], minlength=len(models))
    for a, b in pairs:
        places.setdefault((a, b, 0.0), len(places))  # what is given says nothing about length
    design = np.zeros((len(places), len(models) + has_length))
    given = np.zeros((len(places), 2))
    for (a, b, gap), cell in places.items():
        design[cell, a], design[cell, b] = 1, -1
        if has_length:
            design[cell, -1] = gap
        if gap == 0:
            given[cell] = _GIVEN * 2 / (others[a] + others[b])
    return _Cells(design, given, of, has_ties=bool((of % 3 == 1).any()))


def _fit(cells: _Cells, counts: Floats, start: Floats) -> Floats:
    """Find the strengths that make these counts most likely, for several counts at once.

    Args:
        cells: What was compared.
        counts: How it ended, fits x cells x 3.
        start: Where to begin: the strengths, and last the logarithm of how common equals are.
    """
    x, found = cells.design, np.repeat(start[None], len(counts), 0)
    total = counts.sum(2)
    # Only differences between models count, so something has to hold them in place.
    hold = np.eye(len(start)) * 1e-6
    for _ in range(50):
        first, equal = _chances(found[:, :-1] @ x.T, found[:, -1:])
        score = first + equal / 2
        missing = counts[..., 0] + counts[..., 1] / 2 - total * score
        slope = np.concatenate([missing @ x, (counts[..., 1] - total * equal).sum(1)[:, None]], 1)
        bend = np.zeros((len(counts), len(start), len(start)))
        spread = total * (first + equal / 4 - score**2)
        bend[:, :-1, :-1] = (spread[:, None] * x.T) @ x
        bend[:, -1, :-1] = bend[:, :-1, -1] = (total * equal * (0.5 - score)) @ x
        bend[:, -1, -1] = (total * equal * (1 - equal)).sum(1)
        if not cells.has_ties:
            slope[:, -1] = 0
            bend[:, -1, :] = bend[:, :, -1] = 0
            bend[:, -1, -1] = 1
        step = np.linalg.solve(bend + hold, slope[..., None])[..., 0]
        found += np.clip(step, -1, 1)
        if np.abs(step).max() < 1e-6:
            break
    return found


def _chances(ahead: Floats, ties: Floats) -> tuple[Floats, Floats]:
    """Return how likely the first is better, and how likely both are equal."""
    first, second = np.exp(ahead / 2), np.exp(-ahead / 2)
    equal = np.exp(ties)
    total = first + second + equal
    return first / total, equal / total


def _against_average(found: Floats, models: int) -> Floats:
    """Return for each fit and model how it does against the others on average, as log odds."""
    ahead = found[:, :models, None] - found[:, None, :models]
    first, equal = _chances(ahead, found[:, -1, None, None])
    share = ((first + equal / 2).sum(2) - 0.5) / (models - 1)
    return np.log(share / (1 - share))


# --- Ranges ------------------------------------------------------------------------------


def _ranked(
    rows: Sequence[Comparison], models: Sequence[str], *, has_length: bool
) -> dict[str, Strength]:
    cells = _cells(rows, models, has_length=has_length)
    start = np.zeros(cells.design.shape[1] + 1)
    if not cells.has_ties:
        start[-1] = -30
    given = np.stack([cells.given[:, 0], np.zeros(len(cells.given)), cells.given[:, 1]], 1)
    best = _fit(cells, (cells.counts() + given)[None], start)
    middle = _against_average(best, len(models))[0]
    rng = np.random.default_rng(0)  # the same comparisons give the same ranges

    def drawn(groups: list[Any], *, vary_given: bool) -> Floats:
        """Fit again and again, with a random weight for each group of comparisons."""
        _, of = np.unique(groups, return_inverse=True)
        found = []
        for _ in range(0, _DRAWS, _AT_ONCE):
            weights = rng.exponential(size=(_AT_ONCE, of.max() + 1))
            counts = np.stack([cells.counts(w[of]) for w in weights])
            counts += rng.gamma(given, size=(_AT_ONCE, *given.shape)) if vary_given else given
            found.append(_against_average(_fit(cells, counts, best[0]), len(models)))
        return np.concatenate(found)

    task_of = {task: n for n, task in enumerate(dict.fromkeys(r.task for r in rows))}
    person_of = {person: n for n, person in enumerate(dict.fromkeys(r.person for r in rows))}
    tasks, people = [task_of[r.task] for r in rows], [person_of[r.person] for r in rows]
    draws = drawn(tasks, vary_given=True)
    wider = np.ones(len(models))
    if (count := len(person_of)) > 1:
        # People differ more than chance alone would make them. That comes on top of the tasks.
        # How much they differ is itself not well known from a few, so those count for more, as in
        # the t distribution.
        answers = [t * count + p for t, p in zip(tasks, people, strict=True)]
        by_person = drawn(people, vary_given=False).var(0) * count / (count - 1)
        more = by_person - drawn(answers, vary_given=False).var(0)
        few = 1 + 1.21 / (count - 1) + 1.44 / (count - 1) ** 2
        wider = np.sqrt(1 + few**2 * np.maximum(more, 0) / draws.var(0))
    low, high = np.quantile(draws, [0.025, 0.975], 0)
    low, high = (
        (middle + np.minimum(low - middle, 0) * wider),
        (middle + np.maximum(high - middle, 0) * wider),
    )
    shares = [1 / (1 + np.exp(-v)) for v in (middle, low, high)]
    return {m: Strength(*(float(s[n]) for s in shares)) for n, m in enumerate(models)}
