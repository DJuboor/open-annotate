"""Scores of models, checked against numbers worked out by hand and against pycocotools."""

import pytest

from openannotate_server.evaluation import Evaluator, average_precision
from openannotate_server.labels import LabelSchema

SCHEMA = LabelSchema.model_validate(
    {
        "classes": [
            {"id": c, "name": c.title(), "color": "#000000", "kinds": ["bbox"]}
            for c in ("car", "bus", "dog")
        ],
        "relations": [
            {"id": "tows", "name": "Tows"},
            {"id": "same_as", "name": "Same as", "means": "same"},
        ],
    }
)


def box(x, y=0, h=10, class_id="car", confidence=None, label_id=None):
    data = {"x": x, "y": y, "w": 10, "h": h}
    label = {"id": label_id, "class_id": class_id, "kind": "bbox", "data": data}
    return label | {"confidence": confidence}


def evaluate(*items, schema=SCHEMA, iou=0.5, min_confidence=0.0):
    """Evaluate items given as (final labels, suggestions)."""
    evaluator = Evaluator(schema, iou=iou, min_confidence=min_confidence)
    for i, (final, suggestions) in enumerate(items):
        evaluator.add(f"item-{i}", final, suggestions)
    found = evaluator.result()
    return found | {"by_class": {c["class_id"]: c for c in found["classes"]}}


# Four cars on two images. From the most confident suggestion on: right, wrong, right (IoU 9/11),
# wrong (the car was found already), right (IoU 8/12).
FIVE = [
    ([box(0), box(100)], [box(0, confidence=0.9), box(50, confidence=0.8)]),
    ([box(0), box(100)], [box(1, confidence=0.7), box(0, h=9, confidence=0.6)]),
]
FIVE[0][1].append(box(100, y=2, confidence=0.5))


def test_average_precision_is_the_one_of_coco():
    """Precision is 1, 1/2, 2/3, 1/2 and 3/5 at a recall of 1/4, 1/4, 1/2, 1/2 and 3/4. The best
    still ahead is 1 at 26 of the 101 recalls, 2/3 at 25, 3/5 at 25 and 0 at 25.
    pycocotools gives 0.570957 for these boxes, and 0.422442 when the IoU must be 0.7."""
    found = evaluate(*FIVE)
    assert found["mean_ap"] == pytest.approx((26 + 25 * 2 / 3 + 25 * 3 / 5) / 101)
    assert found["mean_ap"] == pytest.approx(0.570957, abs=1e-6)
    assert evaluate(*FIVE, iou=0.7)["mean_ap"] == pytest.approx(0.422442, abs=1e-6)
    assert average_precision([], [], 3) == 0 and average_precision([0.5], [False], 0) is None


def test_crowds_are_ignored_as_in_coco():
    """Given one car beside a crowd of cars, what a model finds in the crowd is not counted.

    Of the four suggestions one finds the car, two lie in the crowd, one of them with 6 of its 10
    pixels in width, and one lies outside of both. A bus in the crowd of cars is wrong. pycocotools
    ranks the car last behind one mistake, which is an average precision of 1/2.
    """
    crowd = box(100, h=30) | {"attributes": {"crowd": True}}
    crowd["data"]["w"] = 50
    said = [(300, 0.9), (110, 0.8), (144, 0.7), (0, 0.6)]
    suggestions = [box(x, confidence=c) for x, c in said]
    found = evaluate(
        ([box(0), crowd], [*suggestions, box(110, class_id="bus", confidence=0.5)]),
    )
    car, bus = found["by_class"]["car"], found["by_class"]["bus"]
    assert (car["support"], car["recall"], car["precision"]) == (1, 1, 0.5)
    assert car["average_precision"] == 0.5
    assert bus["precision"] == 0
    assert evaluate(([crowd], []))["by_class"]["car"]["support"] == 0


def test_a_model_is_not_wrong_about_classes_that_nobody_checked():
    """Given a car, and that somebody looked for a bus and did not mark every car, as LVIS has it.

    Of the suggestions beside the car, the second car does not count, the bus is wrong and the
    dog, which nobody looked for, does not count. Without the two questions all three are wrong.
    """
    options = [{"id": c.id, "name": c.name} for c in SCHEMA.classes]
    asked = [
        {"id": i, "title": i, "type": "multiselect", "options": options}
        for i in ("absent", "not_exhaustive")
    ]
    lists = LabelSchema.model_validate(SCHEMA.model_dump() | {"questions": asked})
    said = [
        {"id": None, "class_id": q, "kind": "answer", "data": {"value": [c]}}
        for q, c in (("absent", "bus"), ("not_exhaustive", "car"))
    ]
    model = [box(0), *(box(200, class_id=c, confidence=0.5) for c in ("car", "bus", "dog"))]
    found = evaluate(([box(0), *said], model), schema=lists)["by_class"]
    assert (found["car"]["precision"], found["bus"]["precision"]) == (1, 0)
    assert found["dog"]["precision"] is None
    found = evaluate(([box(0)], model))["by_class"]
    assert [found[c]["precision"] for c in ("car", "bus", "dog")] == [0.5, 0, 0]


def test_precision_recall_and_iou():
    """Of 5 suggestions 3 are right and of 4 cars 3 are found: 3/5, 3/4 and 6/9."""
    car = evaluate(*FIVE)["by_class"]["car"]
    assert (car["precision"], car["recall"], car["support"]) == (0.6, 0.75, 4)
    assert car["f1"] == pytest.approx(2 / 3)
    assert car["mean_iou"] == pytest.approx((1 + 9 / 11 + 8 / 12) / 3)
    bus = evaluate(*FIVE)["by_class"]["bus"]
    assert bus["support"] == 0 and bus["precision"] is bus["average_precision"] is None


def test_a_minimum_confidence_changes_everything_but_average_precision():
    """From 0.7 on there are 3 suggestions, 2 of them right."""
    found = evaluate(*FIVE, min_confidence=0.7)
    car = found["by_class"]["car"]
    assert car["precision"] == pytest.approx(2 / 3) and car["recall"] == 0.5
    assert found["mean_ap"] == evaluate(*FIVE)["mean_ap"]


def test_counts_by_confidence_are_what_each_minimum_would_find():
    car = evaluate(*FIVE)["by_class"]["car"]
    for step in (0, 50, 51, 70, 85, 100):
        there = evaluate(*FIVE, min_confidence=step / 100)["by_class"]["car"]
        hits, suggested = car["hits_from"][step], car["suggested_from"][step]
        assert there["precision"] == (hits / suggested if suggested else None), step
        assert there["recall"] == hits / car["support"], step
    assert "hits_from" not in evaluate(([box(0)], [box(0)]))["by_class"]["car"]


def test_counts_by_confidence_of_answers_ignore_the_minimum():
    """Given answers with 0.9, right, and 0.4, wrong, both count at any minimum confidence."""
    people, judge = _answers("safe", [True, True]), _answers("safe", [True, False])
    for one, confidence in zip(judge, (0.9, 0.4), strict=True):
        one["confidence"] = confidence
    for minimum in (0, 0.5):
        safe = evaluate((people, judge), schema=JUDGE, min_confidence=minimum)["questions"][0]
        assert [safe["suggested_from"][i] for i in (0, 40, 41, 90, 91)] == [2, 2, 1, 1, 0]
        assert [safe["hits_from"][i] for i in (0, 41, 91)] == [1, 1, 0]


def test_suggestions_without_confidence_have_no_average_precision():
    found = evaluate(([box(0)], [box(0)]))
    assert found["by_class"]["car"]["f1"] == 1 and found["mean_ap"] is None


def test_the_confusion_matrix_shows_mix_ups_misses_and_inventions():
    """A car found, a car called a bus, a dog missed, and a dog where nothing is."""
    final = [box(0), box(50), box(100, class_id="dog")]
    model = [box(0), box(51, class_id="bus"), box(200, class_id="dog")]
    found = evaluate((final, model))
    assert found["confusion_labels"] == ["Car", "Bus", "Dog", "Nothing there"]
    assert found["confusion"] == [[1, 1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 1], [0, 0, 1, 0]]
    assert found["confusion_ids"] == ["car", "bus", "dog", "-"]
    assert found["cells"] == {
        f"|{cell}": [("item-0", 1)] for cell in ("car|car", "car|bus", "dog|-", "-|dog")
    }


def test_a_model_may_number_the_speakers_in_its_own_way():
    """Given turns with other numbers, only the one that went to somebody else is wrong."""
    speaker = {"color": "#000000", "kinds": ["segment"], "parent": "who"}
    schema = LabelSchema.model_validate(
        {
            "classes": [
                {**speaker, "id": "who", "name": "Speakers", "kinds": [], "parent": None}
                | {"interchangeable": True},
                {**speaker, "id": "s1", "name": "Speaker 1"},
                {**speaker, "id": "s2", "name": "Speaker 2"},
            ]
        }
    )

    def turns(*who):
        times = [(0, 9000), (9000, 18_000), (18_000, 19_000)]
        return [
            {"id": str(i), "class_id": c, "kind": "segment", "data": {"start_ms": a, "end_ms": b}}
            for i, (c, (a, b)) in enumerate(zip(who, times, strict=True))
        ]

    found = evaluate((turns("s1", "s2", "s1"), turns("s2", "s1", "s1")), schema=schema)
    assert list(found["by_class"]) == ["who"]
    assert found["by_class"]["who"]["precision"] == found["by_class"]["who"]["recall"] == 2 / 3
    assert found["confusion_labels"] == ["Speakers", "Nothing there"]
    assert found["confusion"] == [[2, 1], [1, 0]]


def test_relations_need_both_ends():
    """One of two tow bars joins the same two boxes. Ids of people and models differ."""

    def tow(source, target, label_id):
        data = {"source": source, "target": target}
        return {"id": label_id, "class_id": "tows", "kind": "relation", "data": data}

    final = [box(x, label_id=f"p{x}") for x in (0, 50, 100)]
    model = [box(x, label_id=f"m{x}") for x in (0, 50, 100)]
    final += [tow("p0", "p50", "r1"), tow("p50", "p100", "r2")]
    model += [tow("m0", "m50", "r3"), tow("m100", "m50", "r4")]
    tows = evaluate((final, model))["by_class"]["tows"]
    assert (tows["precision"], tows["recall"], tows["support"]) == (0.5, 0.5, 2)
    assert tows["mean_iou"] is None


def test_the_same_thing_is_counted_by_pairs():
    """Three boxes that are one car make three pairs, however they were joined."""

    def same(source, target):
        data = {"source": source, "target": target}
        return {"id": f"{source}{target}", "class_id": "same_as", "kind": "relation", "data": data}

    final = [box(x, label_id=f"p{x}") for x in (0, 50, 100)]
    model = [box(x, label_id=f"m{x}") for x in (0, 50, 100)]
    everything = [*model, same("m100", "m0"), same("m50", "m0")]
    final += [same("p0", "p50"), same("p50", "p100")]
    found = evaluate((final, everything))["by_class"]["same_as"]
    assert (found["precision"], found["recall"], found["support"]) == (1, 1, 3)
    found = evaluate((final, [*model, same("m50", "m0")]))["by_class"]["same_as"]
    assert (found["precision"], found["recall"]) == (1, pytest.approx(1 / 3))


def test_the_worst_items_come_first():
    """Scores: item 0 is perfect, item 1 misses everything, item 2 has an IoU of 1/3."""
    items = [([box(0)], [box(0)]), ([box(0)], []), ([box(0)], [box(5)])]
    assert evaluate(*items)["worst"] == ["item-1", "item-2"]
    many = evaluate(*[([box(0)], [box(i)]) for i in range(1, 15)])["worst"]
    assert many[0] == "item-9" and len(many) == 10 and "item-0" not in many


def test_only_items_with_a_mistake_are_the_worst():
    """Given a detector, items without a wrong or missed object are left out, also where people
    answered a question and joined objects, as it never says anything about those. A model that
    answers in one item is wrong where it gives another answer, or none."""
    asks = {"id": "done", "title": "Done?", "type": "boolean"}
    schema = SCHEMA.model_validate(SCHEMA.model_dump() | {"questions": [asks]})

    def said(value):
        return {"class_id": "done", "kind": "answer", "data": {"value": value}}

    data = {"source": "a", "target": "b"}
    tows = {"id": "t", "class_id": "tows", "kind": "relation", "data": data}
    joined = [box(0, label_id="a"), box(50, label_id="b"), tows, said(True)]
    found = [box(1, label_id="c"), box(50, label_id="d")]
    nothing = ([said(True)], [])
    missed = ([box(0), box(100), said(True)], [box(0)])
    assert evaluate((joined, found), nothing, missed, schema=schema)["worst"] == ["item-2"]
    answers = [nothing, ([said(True)], [said(True)]), ([said(True)], [said(False)])]
    assert evaluate(*answers, schema=schema)["worst"] == ["item-2", "item-0"]


JUDGE = LabelSchema.model_validate(
    {
        "questions": [
            {"id": "safe", "title": "Safe?", "type": "boolean", "scope": "response"},
            {"id": "score", "title": "Score", "type": "rating", "scope": "response"},
        ]
    }
)


def _answers(question, values):
    return [
        {
            "class_id": question,
            "kind": "answer",
            "data": {"value": value, "target": f"responses/{i}"},
        }
        for i, value in enumerate(values)
    ]


def test_a_judge_is_compared_with_people():
    """The example of Cohen's kappa: 20 yes to both, 5 and 10 mixed, 15 no to both is 0.7 right
    and a kappa of 0.4. Ratings 1 2 3 against 1 2 2 have a weighted kappa of 2/3."""
    people = _answers("safe", [True] * 25 + [False] * 25) + _answers("score", [1, 2, 3, 4])
    judge = _answers("safe", [True] * 20 + [False] * 5 + [True] * 10 + [False] * 15)
    judge += _answers("score", [1, 2, 2])
    found = evaluate((people, judge), schema=JUDGE)
    safe, score = found["questions"]
    assert (safe["accuracy"], safe["support"], safe["answered"]) == (0.7, 50, 50)
    assert safe["kappa"] == pytest.approx(0.4)
    assert safe["confusion_labels"] == ["Yes", "No"]
    assert safe["confusion"] == [[20, 5], [10, 15]]
    assert (score["support"], score["answered"]) == (4, 3), "it did not rate the last response"
    assert score["accuracy"] == pytest.approx(2 / 3) and score["kappa"] == pytest.approx(2 / 3)
    assert score["agreement"] == pytest.approx((1 + 1 + 0.75) / 3)
    assert found["accuracy"] == pytest.approx(37 / 53)
    assert found["confusion"] == [] and found["mean_ap"] is None


def test_a_judge_agrees_with_people_when_it_prefers_the_same_response():
    """Given comparisons, a model is right about who is better, whatever it says by how much."""
    asked = {"questions": [{"id": "better", "title": "Better?", "type": "preference"}]}
    people = _answers("better", [-3, -1, 1, 0])
    judge = _answers("better", [-1, -2, -1, 0])
    found = evaluate((people, judge), schema=LabelSchema.model_validate(asked))
    assert found["accuracy"] == 3 / 4
    [better] = found["questions"]
    assert better["confusion_ids"] == ["-1", "0", "1"]
    assert better["confusion"] == [[2, 0, 0], [0, 1, 0], [1, 0, 0]]
