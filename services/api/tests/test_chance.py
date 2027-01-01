"""How much is more than luck, against published numbers and a bootstrap that is written out."""

import numpy as np
import pytest

from openannotate_server.chance import (
    Draws,
    Ratings,
    cohen_kappa,
    krippendorff_alpha,
    ranged,
)

# Krippendorff, "Computing Krippendorff's Alpha-Reliability" (2011): 4 coders, 12 units.
CODERS = [
    "1 2 3 3 2 1 4 1 2 . . .",
    "1 2 3 3 2 2 4 1 2 5 . 3",
    ". 3 3 3 2 3 4 2 2 5 1 .",
    "1 2 3 3 2 4 4 1 2 5 1 .",
]
UNITS = [
    [int(v) for v in unit if v != "."] for unit in zip(*(c.split() for c in CODERS), strict=True)
]


@pytest.mark.parametrize(
    ("level", "published"), [("nominal", 0.743), ("ordinal", 0.815), ("interval", 0.849)]
)
def test_krippendorffs_alpha_gives_the_published_values(level, published):
    assert krippendorff_alpha(UNITS, level) == pytest.approx(published, abs=0.0005)


def test_alpha_needs_something_to_measure_against():
    assert krippendorff_alpha([[1], [2]], "nominal") is None
    assert krippendorff_alpha([[1, 1], [1, 1]], "interval") is None


def test_cohens_kappa_gives_the_published_value():
    """The grant example of Cohen's kappa: 20 both yes, 5 only A, 10 only B, 15 both no = 0.4."""
    a = [True] * 25 + [False] * 25
    b = [True] * 20 + [False] * 5 + [True] * 10 + [False] * 15
    assert cohen_kappa(a, b) == pytest.approx(0.4)
    assert cohen_kappa([1, 1], [1, 1]) is None


def test_weighted_kappa_forgives_near_misses():
    """Ratings 1 2 3 and 1 2 2: squares 1/3 apart, 2/3 + 2/9 + 1/9 by chance, so 1 - 1/3."""
    assert cohen_kappa([1, 2, 3], [1, 2, 2], ordinal=True) == pytest.approx(1 - (1 / 3) / 1)


@pytest.mark.parametrize("level", ["nominal", "ordinal", "interval"])
def test_a_draw_counts_the_items_it_drew(level):
    """Given 30 items with one to three parts and gaps, alpha in a draw is that of a list in which
    every item stands as often as it was drawn."""
    random = np.random.default_rng(2)
    items = [
        [[int(v) for v in random.integers(1, 5, random.integers(2, 5))] for _ in range(parts)]
        for parts in random.integers(1, 4, 30)
    ]
    ratings, draws = Ratings(level), Draws(len(items), 40)
    for item, parts in enumerate(items):
        for values in parts:
            ratings.add(item, range(len(values)), values)
    drawn = ratings.only(None).alpha(draws)
    for column in (0, 1, 39):
        times = draws.times[:, column]
        units = [p for n, parts in zip(times, items, strict=True) for p in parts * int(n)]
        assert drawn[column] == pytest.approx(krippendorff_alpha(units, level))
    assert draws.times[:, 0].tolist() == [1] * 30, "the first one is the items as they are"


def test_what_never_happened_may_still_happen():
    """Given 5 and 500 items without a difference, the first could still have one in two."""
    for items, low in ((5, 0.478), (500, 0.9926)):
        assert ranged(np.ones(1001), items) == (1, pytest.approx(low, abs=1e-3), 1)
    assert ranged(np.ones(1001), 1) == (1, None, None), "one item has no range"
