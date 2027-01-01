"""Whether a model may judge in place of people, on made-up work of which the truth is known."""

import numpy as np
import pytest

from openannotate_server.judging import Judging, correct, stands_in
from openannotate_server.labels import LabelSchema

GOOD = {"id": "good", "title": "Is it good?", "type": "boolean"}


def _judging(*questions):
    schema = LabelSchema.model_validate({"questions": list(questions or (GOOD,))})
    return Judging(schema, lambda _, a, b: a == b)


def _project(chance, rate, right_about_good, right_about_bad, items, compared):
    """Return what correct() gets for a project where this share of all items is good."""
    good = chance.random(items) < rate
    says = np.where(
        good, chance.random(items) < right_about_good, chance.random(items) >= right_about_bad
    )
    said = {(1, 1): int(says.sum()), (0, 1): int((~says).sum())}
    good, says = good[:compared], says[:compared]
    rows = {
        (1, 1, 0, 0): good & says,
        (0, 1, 0, 0): ~good & says,
        (0, 0, 1, 1): good & ~says,
        (0, 0, 0, 1): ~good & ~says,
    }
    return said, {row: int(which.sum()) for row, which in rows.items() if which.any()}


def test_the_range_of_a_corrected_share_holds_the_truth():
    """Given 200 projects with models that err in different ways, about 95 % of ranges hold it."""
    chance, held = np.random.default_rng(7), 0
    for _ in range(200):
        rate = chance.uniform(0.05, 0.95)
        errors = chance.uniform(0.55, 0.98, 2)
        items, compared = int(chance.integers(500, 8000)), int(chance.integers(60, 400))
        _, low, high, _ = correct(*_project(chance, rate, *errors, items, compared))
        held += low <= rate <= high
    assert 184 <= held <= 200


def test_a_lenient_model_is_corrected():
    """Given a model that says 70 % where 60 % is true, the share is right, and its range narrow."""
    said = {(1, 1): 7000, (0, 1): 3000}
    compared = {(1, 1, 0, 0): 108, (0, 1, 0, 0): 32, (0, 0, 1, 1): 12, (0, 0, 0, 1): 48}
    share, low, high, times = correct(said, compared)
    assert share == pytest.approx(0.6)
    assert 0.54 < low < 0.55 and 0.65 < high < 0.66
    more = {row: round(n * times) for row, n in compared.items()}
    _, low_2, high_2, _ = correct(said, more)
    assert (high_2 - low_2) / (high - low) == pytest.approx(0.5, abs=0.03), "as it promised"


def test_parts_of_an_item_are_not_as_good_as_items():
    """Given 50 items with four responses that are all alike, the range is that of 50 items."""
    alone = correct(
        {(1, 1): 600, (0, 1): 400}, {(1, 1, 0, 0): 24, (0, 1, 0, 0): 6, (0, 0, 0, 1): 20}
    )
    of_four = correct(
        {(4, 4): 600, (0, 4): 400}, {(4, 4, 0, 0): 24, (0, 4, 0, 0): 6, (0, 0, 0, 4): 20}
    )
    assert of_four[2] - of_four[1] == pytest.approx(alone[2] - alone[1], rel=0.15)


def test_a_model_at_the_limit_seldom_passes():
    """Given one that loses exactly 10 of 100 more against all four, it seldom passes for any."""
    chance = np.random.default_rng(3)
    passed = sum(
        stands_in([chance.choice([1, 0, -1], p=[0.25, 0.6, 0.15], size=80) for _ in range(4)]) > 0
        for _ in range(300)
    )
    assert passed <= 21


def test_a_model_is_compared_with_each_person():
    """Given four careful people, a careless one and a model that errs a little more than they do.

    It stands in for the careless one for certain. That the careful ones are no better by 10 of
    100 is not certain, and a model that guesses stands in for nobody.
    """
    chance = np.random.default_rng(5)
    people = {"Ada": 0.97, "Bo": 0.97, "Cy": 0.97, "Di": 0.97, "Ed": 0.6}

    def result(right, items):
        judging = _judging()
        for _ in range(items):
            truth = bool(chance.random() < 0.5)
            said = {who: truth == (chance.random() < p) for who, p in people.items()}
            model = {("good", None): truth == (chance.random() < right)}
            judging.compare(model, {w: {("good", None): v} for w, v in said.items()}, None)
        return judging.result({})["questions"][0]

    middling = result(0.85, 150)
    assert (middling["tested"], middling["as_good"]) == (5, 1)
    assert middling["model"]["share"] < 0.85 and middling["people"]["low"] > 0.6
    assert result(0.97, 300)["as_good"] == 5
    assert result(0.5, 150)["as_good"] == 0
    early = result(0.97, 49)
    assert (early["tested"], early["several"]) == (0, 49), "it takes 50 items"


def test_people_who_answer_alone_say_nothing_about_each_other():
    """Given one answer to each item, the model is compared with people and nothing else."""
    judging = _judging()
    for n in range(40):
        judging.compare({("good", None): True}, {"Ada": {("good", None): n % 4 > 0}}, None)
    [found] = judging.result({"good": [40, 30]})["questions"]
    assert found["people"] is None and found["several"] == 0
    assert found["model"]["share"] == 0.75 and found["orders"]["share"] == 0.75


def test_which_answers_have_a_share():
    """Given options, each has one. A question that may not apply has none, nor do written ones."""
    options = [{"id": "a", "name": "Bills"}, {"id": "b", "name": "Parcels"}]
    judging = _judging(
        {"id": "topic", "title": "Topic", "type": "select", "options": options},
        GOOD | {"show_if": {"field": "topic", "any_of": ["a"]}},
        {"id": "why", "title": "Why?", "type": "text"},
    )
    for n in range(60):
        said = {("topic", None): "a" if n % 2 else "b", ("good", None): True}
        judging.weigh("open", said, None)
        if n < 40:
            judging.learn("open", said, {("topic", None): "a", ("good", None): True}, None)
    topic, good = judging.result({})["questions"]
    assert [(r["name"], r["says"], r["corrected"]) for r in topic["rates"]] == [
        ("Bills", 0.5, 1.0),
        ("Parcels", 0.5, 0.0),
    ]
    assert topic["random"] == 40 and good["rates"] == []
