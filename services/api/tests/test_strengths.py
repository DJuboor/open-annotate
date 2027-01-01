"""The order of models: who is strongest, how sure that is, and what length has to do with it."""

import numpy as np
import pytest

from openannotate_server.strengths import Comparison, at_equal_length, met, strengths


def _won(first: str, second: str, often: int, seldom: int, gap: float | None = None):
    """Return comparisons in tasks of their own, by one person."""
    return [
        Comparison((first, second, n), "Ann", first, second, 1 if n < often else -1, gap)
        for n in range(often + seldom)
    ]


def test_the_strongest_is_not_who_met_the_weakest():
    """Given A that beats only C, and B that beats A, B is first, though A won a larger share."""
    rows = _won("A", "C", 240, 60) + _won("B", "A", 60, 40)
    [models] = met(rows)
    found = strengths(rows, models)
    assert sorted(models, key=lambda m: -found[m].share) == ["B", "A", "C"]
    # By hand: B beats A 3 to 2 and A beats C 4 to 1, so B beats C 6 to 1. The little that every
    # model is given takes away less than a hundredth.
    assert found["B"].share == pytest.approx((3 / 5 + 6 / 7) / 2, abs=0.01)
    assert found["A"].share == pytest.approx((2 / 5 + 4 / 5) / 2, abs=0.01)


def test_models_that_never_met_are_ranked_apart():
    """Given two pairs without a common model, there are two sets, and through a third one only."""
    rows = _won("A", "B", 3, 1) + _won("C", "D", 9, 1)
    assert met(rows) == [["C", "D"], ["A", "B"]]
    assert met([*rows, *_won("B", "C", 1, 0)]) == [["A", "B", "C", "D"]]


@pytest.mark.parametrize(
    ("won", "of", "is_better"), [(4, 4, False), (6, 6, True), (7, 8, False), (8, 9, True)]
)
def test_few_comparisons_do_not_make_a_winner(won, of, is_better):
    """Given few comparisons, one is better where the exact test says so, and never for sure."""
    found = strengths(_won("A", "B", won, of - won), ["A", "B"])
    assert (found["A"].low > found["B"].high) is is_better
    assert found["A"].high < 1


def test_equals_count_as_half():
    """Given 40 wins, 40 equals and 20 losses, a model would be preferred 60 times of 100."""
    values = [1] * 40 + [0] * 40 + [-1] * 20
    rows = [Comparison(n, "Ann", "A", "B", v, None) for n, v in enumerate(values)]
    assert strengths(rows, ["A", "B"])["A"].share == pytest.approx(0.6, abs=0.01)


def test_answers_of_one_person_and_of_one_task_are_alike():
    """Given 60 wins of 100, the range is wider when each person or task always says the same."""

    def width(tasks: list[int], people: list[int], values: list[int]) -> float:
        parts = zip(tasks, people, values, strict=True)
        rows = [Comparison(t, p, "A", "B", v, None) for t, p, v in parts]
        found = strengths(rows, ["A", "B"])["A"]
        return found.high - found.low

    each, mixed = list(range(100)), [1, 1, 1, -1, -1] * 20
    plain = width(each, [0] * 100, mixed)
    assert width(each, [n // 20 for n in each], mixed) == pytest.approx(plain, abs=0.02)
    assert width(each, [n % 5 for n in each], mixed) > 2 * plain  # each always says the same
    assert width([n // 10 for n in each], [0] * 100, [1] * 60 + [-1] * 40) > 2 * plain


def test_who_only_writes_more_is_not_stronger_at_equal_length():
    """Given people who go by length alone and a model that often writes more, it wins by that."""
    rng = np.random.default_rng(3)
    gaps = np.clip(rng.normal(0.2, 0.3, 600), -0.9, 0.9)
    wins = rng.random(600) < 1 / (1 + np.exp(-4 * gaps))
    rows = [
        Comparison(n, "Ann", "Long", "Short", 1 if w else -1, float(g))
        for n, (w, g) in enumerate(zip(wins, gaps, strict=True))
    ]
    assert strengths(rows, ["Long", "Short"])["Long"].low > 0.55
    alike = at_equal_length(rows, ["Long", "Short"])["Long"]
    assert alike.low < 0.5 < alike.high
    assert at_equal_length(rows[:40], ["Long", "Short"]) == {}, "too few to tell"
    always = [r._replace(gap=0.3) for r in rows]
    assert at_equal_length(always, ["Long", "Short"]) == {}, "length and model are the same here"
