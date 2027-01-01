"""Agreement between people, checked against numbers worked out by hand or published."""

import math
import time
from itertools import permutations

import numpy as np
import pytest

from openannotate_server.agreement import (
    Comparer,
    Tally,
    against_gold,
    among,
    compare,
    rubric_scores,
    rubrics_of,
)
from openannotate_server.chance import krippendorff_alpha
from openannotate_server.geometry import encode, text_of
from openannotate_server.labels import LabelSchema
from openannotate_server.similarity import assign

KINDS = ["bbox", "polygon", "polyline", "mask", "cuboid", "span", "segment"]
OBJECTS = LabelSchema.model_validate(
    {
        "classes": [
            {"id": "thing", "name": "Thing", "color": "#000000", "kinds": KINDS},
            {"id": "other", "name": "Other", "color": "#000000", "kinds": KINDS},
            {
                "id": "body",
                "name": "Body",
                "color": "#000000",
                "kinds": ["keypoints"],
                "skeleton": {"points": [{"id": "head", "name": "H"}, {"id": "foot", "name": "F"}]},
            },
            {
                "id": "car",
                "name": "Car",
                "color": "#000000",
                "kinds": ["bbox"],
                "attributes": [
                    {"id": "parked", "name": "Parked", "type": "boolean", "per_frame": True},
                    {
                        "id": "make",
                        "name": "Make",
                        "type": "select",
                        "options": [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}],
                    },
                ],
            },
        ],
        "relations": [
            {"id": "touches", "name": "Touches"},
            {"id": "same_as", "name": "Same as", "means": "same"},
        ],
    }
)


def thing(kind, data, class_id="thing", label_id=None, **attributes):
    return {
        "id": label_id,
        "class_id": class_id,
        "kind": kind,
        "data": data,
        "attributes": attributes,
    }


def box(x, y=0, w=10, h=10, class_id="thing", label_id=None, r=0, **attributes):
    data = {"x": x, "y": y, "w": w, "h": h, "r": r}
    return thing("bbox", data, class_id, label_id, **attributes)


def of(a, b):
    """Compare two single objects or two lists, both ways round."""
    a, b = (x if isinstance(x, list) else [x] for x in (a, b))
    score = compare(a, b, OBJECTS)
    assert compare(b, a, OBJECTS) == pytest.approx(score), "the order of people does not matter"
    return score


# --- Classes that only tell things apart -------------------------------------------------

SPEAKERS = LabelSchema.model_validate(
    {
        "classes": [
            {
                "id": "who",
                "name": "Speakers",
                "color": "#000000",
                "kinds": [],
                "interchangeable": True,
            },
            *(
                {
                    "id": f"s{n}",
                    "name": f"Speaker {n}",
                    "color": "#000000",
                    "kinds": ["segment"],
                    "parent": "who",
                }
                for n in range(1, 5)
            ),
            {"id": "noise", "name": "Noise", "color": "#000000", "kinds": ["segment"]},
        ]
    }
)


def said(*turns):
    """Return segments given as (class, first second, last second)."""
    return [
        thing("segment", {"start_ms": a * 1000, "end_ms": b * 1000}, c, f"{c}-{a}")
        for c, a, b in turns
    ]


ANNA = said(("s1", 0, 10), ("s2", 10, 12), ("s1", 12, 20), ("s3", 20, 30), ("noise", 5, 6))


def test_it_does_not_matter_which_speaker_somebody_called_the_first():
    """Given the same turns with other numbers, people agree. Classes with a meaning still count."""
    ben = said(("s3", 0, 10), ("s1", 10, 12), ("s3", 12, 20), ("s2", 20, 30), ("noise", 5, 6))
    assert compare(ANNA, ben, SPEAKERS) == compare(ben, ANNA, SPEAKERS) == 1
    other = [*ben[:-1], *said(("s4", 5, 6))]
    # The speakers share 30 of 30 and 31 seconds in 9 turns, and nobody shares the noise.
    assert compare(ANNA, other, SPEAKERS) == pytest.approx(9 * 60 / 61 / 10)


def test_a_turn_of_the_wrong_speaker_costs_the_time_it_takes():
    """Given a turn of 2 s of 30 that goes to somebody else, 28 s are the same in 8 turns.

    The noise that both marked is the same, and counts as two marks.
    """
    ben = said(("s2", 0, 10), ("s2", 10, 12), ("s2", 12, 20), ("s1", 20, 30), ("noise", 5, 6))
    assert compare(ANNA, ben, SPEAKERS) == pytest.approx((8 * 28 / 30 + 2) / 10)


def test_every_two_people_are_compared_with_their_own_numbers():
    """Given three people with three ways to number, and one of them wrong once."""
    ben = said(("s2", 0, 10), ("s3", 10, 12), ("s2", 12, 20), ("s1", 20, 30), ("noise", 5, 6))
    cleo = said(("s4", 0, 10), ("s4", 10, 12), ("s4", 12, 20), ("s2", 20, 30), ("noise", 5, 6))
    found = among([ANNA, ben, cleo], Comparer(SPEAKERS))
    wrong = (8 * 28 / 30 + 2) / 10
    assert found.mean == pytest.approx((1 + wrong + wrong) / 3) and found.central in (0, 1)


def test_speakers_are_counted_together_under_their_heading():
    """Given people who number differently, the report has one line for all speakers."""
    tally = Tally(SPEAKERS)
    tally.add({"anna": ANNA, "ben": said(("s2", 0, 10), ("s1", 10, 12), ("s2", 12, 20))})
    rows = {r["class_id"]: r for r in tally.result()["classes"]}
    assert list(rows) == ["who", "noise"]
    assert rows["who"]["agreement"] == pytest.approx(2 * 20 / (30 + 20))
    assert rows["who"]["item_count"] == 1


def test_who_is_who_is_found_like_by_trying_everything():
    """Given random overlaps, some of them none, no other assignment shares more."""
    rng = np.random.default_rng(3)
    for n in (1, 2, 3, 4, 5, 6):
        for _ in range(20):
            gain = rng.random((n, n)) * (rng.random((n, n)) > 0.4)
            columns = assign(gain)
            assert sorted(columns) == list(range(n))
            best = max(gain[range(n), p].sum() for p in permutations(range(n)))
            assert gain[range(n), columns].sum() == pytest.approx(best)


# --- Objects -----------------------------------------------------------------------------


def test_empty_sets_agree_and_a_missing_object_does_not():
    assert of([], []) == 1
    assert of([box(0)], []) == 0


def test_boxes_score_their_overlap_and_unmatched_ones_count_against():
    """Two boxes of 100 px that share 50 have an IoU of 50/150. With a third box nobody else
    marked, the score is 2 * (1/3) / (2 + 1)."""
    assert of(box(0), box(5)) == pytest.approx(1 / 3)
    assert of([box(0), box(200)], box(5)) == pytest.approx(2 / 9)


def test_objects_of_another_class_never_match():
    assert of(box(0), box(0, class_id="other")) == 0


def test_the_best_pairs_are_matched_first():
    """Boxes at 0 and 4 against boxes at 4 and 8: 4 meets 4 exactly, 0 meets 8 with 20/180."""
    assert of([box(0), box(4)], [box(8), box(4)]) == pytest.approx((1 + 20 / 180) / 2)


def test_polygons_and_masks_and_boxes_are_compared_with_each_other():
    """The same 10 x 10 square drawn three ways is the same. A triangle covers half of it."""
    square = thing("polygon", {"rings": [[[0, 0], [10, 0], [10, 10], [0, 10]]]})
    triangle = thing("polygon", {"rings": [[[0, 0], [10, 0], [0, 10]]]})
    bitmap = np.zeros((40, 60), bool)
    bitmap[:10, :10] = True
    mask = thing("mask", encode(bitmap))
    assert of(square, box(0)) == of(mask, box(0)) == of(mask, square) == pytest.approx(1)
    assert of(square, triangle) == pytest.approx(0.5)
    assert of(box(0, r=90), box(0)) == pytest.approx(1)


def test_masks_match_a_comparison_of_their_pixels():
    """Given random masks, including full columns, the run-length IoU is the one of the bitmaps."""
    rng = np.random.default_rng(1)
    for _ in range(20):
        a, b = rng.random((2, 13, 9)) < rng.random()
        a[:, 3:5] = True
        expected = (a & b).sum() / (a | b).sum()
        assert of(thing("mask", encode(a)), thing("mask", encode(b))) == pytest.approx(expected)


def test_a_shape_that_leaves_the_image_is_compared_with_a_mask_inside_it():
    bitmap = np.zeros((20, 20), bool)
    bitmap[:10, :5] = True
    assert of(thing("mask", encode(bitmap)), box(-5)) == pytest.approx(1)


def test_keypoints_score_oks_over_the_points_either_side_placed():
    """The skeletons span 100 x 100 and 100 x 86, so s^2 = 9,300, and k = 0.14. A foot 14 px off
    scores exp(-14^2 / (2 * s^2 * k^2)). A point one side left out scores 0. Whether a joint is
    hidden counts for half: of two joints, one says the same."""
    points = {"head": [0, 0, 2], "foot": [100, 100, 2]}
    whole = thing("keypoints", {"points": points}, "body")
    moved = thing("keypoints", {"points": points | {"foot": [100, 86, 2]}}, "body")
    expected = math.exp(-(14**2) / (2 * 9300 * 0.14**2))
    assert of(whole, moved) == pytest.approx((1 + expected) / 2)
    hidden = thing("keypoints", {"points": points | {"foot": [100, 100, 1]}}, "body")
    assert of(whole, hidden) == pytest.approx((1 + 0.5) / 2) and of(hidden, hidden) == 1
    head = thing("keypoints", {"points": {"head": [0, 0, 2]}}, "body")
    assert of(whole, head) == pytest.approx(0.5)


def test_polylines_score_their_mean_distance():
    """Two level lines of 100 px, 2 px apart: 1 - 2 / (10% of 100). Direction does not matter."""
    line = thing("polyline", {"points": [[0, 0], [100, 0]]})
    near = thing("polyline", {"points": [[100, 2], [50, 2], [0, 2]]})
    far = thing("polyline", {"points": [[0, 30], [100, 30]]})
    assert of(line, near) == pytest.approx(0.8)
    assert of(line, far) == 0


def test_spans_and_segments_score_the_overlap_of_their_ranges():
    """5 shared characters of 15; and none when the spans are in different messages."""
    a, b = thing("span", {"start": 0, "end": 10}), thing("span", {"start": 5, "end": 15})
    assert of(a, b) == pytest.approx(1 / 3)
    elsewhere = thing("span", {"start": 0, "end": 10, "target": "messages/2"})
    assert of(a, elsewhere) == 0
    first = thing("segment", {"start_ms": 0, "end_ms": 1000})
    assert of(first, thing("segment", {"start_ms": 0, "end_ms": 800})) == pytest.approx(0.8)


def test_moments_match_when_they_are_near_and_on_one_channel():
    """Given heartbeats, up to 150 ms apart is the same, as in EC57. Other leads never match."""

    def beat(at: float, *channels: str) -> dict:
        about = {"channels": list(channels)} if channels else {}
        return thing("segment", {"start_ms": at, "end_ms": at} | about, "thing", f"{at}")

    first = beat(1000)
    apart = {1000: 1, 1030: 1, 850: 1, 1151: 0}
    assert [of(first, beat(at)) for at in apart] == pytest.approx(list(apart.values()))
    assert of(beat(1000, "V1", "V2"), beat(1000, "V2")) == 1
    assert of(beat(1000, "V1"), beat(1000, "V2")) == 0
    assert of(first, beat(1000, "V2")) == 1
    long = thing("segment", {"start_ms": 0, "end_ms": 1000}, "thing", "long")
    assert of(long, first) == 0


def test_transcripts_count_for_half_of_a_segment():
    """Same times, 3 of 4 words the same: the texts score 2 * 3 / 8, the pair (1 + 0.75) / 2."""
    a = thing("segment", {"start_ms": 0, "end_ms": 1000, "text": "turn the lights off"})
    b = thing("segment", {"start_ms": 0, "end_ms": 1000, "text": "turn the light off"})
    assert of(a, b) == pytest.approx(0.875)


def test_cuboids_score_their_3d_overlap():
    """Two 4 x 2 x 2 m boxes, one raised by 1 m, share 8 of 24 m3; turned by 90 degrees in place
    they share 2 x 2 x 2 of 24."""
    at = {"center": [0, 0, 0], "size": [4, 2, 2], "rotation": [0, 0, 0]}
    raised = at | {"center": [0, 0, 1]}
    turned = at | {"rotation": [0, 0, 90]}
    assert of(thing("cuboid", at), thing("cuboid", raised)) == pytest.approx(1 / 3)
    assert of(thing("cuboid", at), thing("cuboid", turned)) == pytest.approx(1 / 3)


def test_cuboids_that_face_the_other_way_differ():
    """The same box counts whole up to a quarter turn of its front, and half from there on."""
    at = {"center": [0, 0, 0], "size": [2, 2, 2], "rotation": [0, 0, 170]}
    for degrees, score in ((170, 1), (-100, 1), (-10, 0.5)):
        other = thing("cuboid", at | {"rotation": [0, 0, degrees]})
        assert of(thing("cuboid", at), other) == pytest.approx(score)


def test_boxes_on_different_pages_do_not_match():
    first = thing("bbox", {"x": 0, "y": 0, "w": 10, "h": 10, "page": 0})
    second = thing("bbox", {"x": 0, "y": 0, "w": 10, "h": 10, "page": 1})
    assert of(first, second) == 0


def test_tracks_score_the_mean_over_frames():
    """The same box over frames 0-9 and 5-9: 5 perfect frames of the 10 in which one shows it."""

    def track(first, last, **more):
        frame = {"frame": first, "shape": {"x": 0, "y": 0, "w": 10, "h": 10}} | more
        return thing("bbox", {"keyframes": [frame], "end_frame": last}, "car")

    assert of(track(0, 9), track(5, 9)) == pytest.approx(0.5)
    parked, driving = {"attributes": {"parked": True}}, {"attributes": {"parked": False}}
    assert of(track(0, 9, **parked), track(0, 9, **parked)) == 1
    assert of(track(0, 9, **parked), track(0, 9, **driving)) == pytest.approx(0.5)


def test_attributes_count_for_half_of_a_matched_object():
    """One of two attributes agrees: IoU 1 * (1 + 0.5) / 2. Nothing filled in changes nothing."""
    a = box(0, class_id="car", make="a", parked=True)
    b = box(0, class_id="car", make="b", parked=True)
    assert of(a, b) == pytest.approx(0.75)
    assert of(box(0, class_id="car"), box(0, class_id="car")) == 1
    assert of(box(0, class_id="car", parked=False), box(0, class_id="car")) == 1


def test_relations_match_when_their_ends_do():
    """Everybody has their own ids. Reversed relations differ: 2 * (2 boxes + 0) / 6."""

    def scene(prefix, source, target):
        ends = {"source": f"{prefix}{source}", "target": f"{prefix}{target}"}
        return [
            box(0, label_id=f"{prefix}1"),
            box(50, label_id=f"{prefix}2"),
            thing("relation", ends, "touches", f"{prefix}3"),
        ]

    assert of(scene("a", 1, 2), scene("b", 1, 2)) == 1
    assert of(scene("a", 1, 2), scene("b", 2, 1)) == pytest.approx(4 / 6)


def test_the_same_thing_is_compared_as_a_group():
    """The order of joining says nothing, and a relation to one of a group is one to all of it.

    With only two of three joined, 1 of the 3 pairs is found: 2 * (4 boxes + 1) / (8 + 3 + 1).
    """

    def scene(prefix, *links, touching=None):
        boxes = [box(50 * i, label_id=f"{prefix}{i}") for i in range(4)]
        ends = [("same_as", a, b) for a, b in links]
        ends += [("touches", touching, 3)] if touching is not None else []
        return boxes + [
            thing("relation", {"source": f"{prefix}{a}", "target": f"{prefix}{b}"}, kind, f"{i}")
            for i, (kind, a, b) in enumerate(ends)
        ]

    assert of(scene("a", (0, 1), (1, 2)), scene("b", (2, 0), (1, 0))) == 1
    assert of(scene("a", (0, 1), (1, 2)), scene("b", (1, 0))) == pytest.approx(10 / 12)
    joined = [(0, 1), (1, 2)]
    assert of(scene("a", *joined, touching=0), scene("b", *joined, touching=2)) == 1


# --- Answers -----------------------------------------------------------------------------


def asking(**question):
    question = {"id": "q", "title": "Q", "scope": "item"} | question
    if question["type"] in ("select", "multiselect"):
        question["options"] = [{"id": x, "name": x.upper()} for x in "abc"]
    return LabelSchema.model_validate({"questions": [question]})


def answer(value, question="q", target=None):
    data = {"value": value} | ({"target": target} if target else {})
    return {"class_id": question, "kind": "answer", "data": data}


@pytest.mark.parametrize(
    ("question", "a", "b", "expected"),
    [
        ({"type": "select"}, "a", "b", 0),
        ({"type": "select"}, "a", "a", 1),
        ({"type": "boolean"}, True, False, 0),
        ({"type": "boolean"}, False, False, 1),
        ({"type": "text"}, "a cat", "a  cat ", 1),
        ({"type": "text"}, "a cat", "a dog", 0),
        ({"type": "multiselect"}, ["a", "b"], ["b", "c"], 1 / 3),
        ({"type": "rating"}, 2, 5, 1 / 4),
        ({"type": "number", "min": 0, "max": 10}, 4, 5, 0.9),
        ({"type": "number"}, 90, 100, 0.9),
        ({"type": "preference"}, -3, 3, 0),
        ({"type": "preference"}, 1, 2, 5 / 6),
        ({"type": "ranking"}, [["a"], ["b"], ["c"]], [["a"], ["b"], ["c"]], 1),
        ({"type": "ranking"}, [["a"], ["b"], ["c"]], [["c"], ["b"], ["a"]], 0),
        ({"type": "ranking"}, [["a"], ["b"], ["c"]], [["b"], ["a"], ["c"]], 2 / 3),
        ({"type": "ranking"}, [["a"], ["b"]], [["a", "b"]], 1 / 2),
    ],
)
def test_answers_score_by_their_type(question, a, b, expected):
    schema = asking(**question)
    assert compare([answer(a)], [answer(b)], schema) == pytest.approx(expected)
    assert compare([answer(b)], [answer(a)], schema) == pytest.approx(expected)


def test_answers_are_compared_per_response():
    """Response a: 5 and 5. Response b: only one person answered. Response c: nobody did."""
    schema = asking(type="rating", scope="response")
    ann = [answer(5, target="responses/a"), answer(3, target="responses/b")]
    ben = [answer(5, target="responses/a")]
    assert compare(ann, ben, schema) == pytest.approx(0.5)
    assert compare([], [], schema) == 1


def test_after_the_first_mistake_nothing_is_a_disagreement():
    """Given people who stop at different steps, only the step where the first stopped differs."""
    q = {"type": "rating", "min": -1, "max": 1, "scope": "message", "stop_after": [-1]}
    comparer = Comparer(asking(**q))

    def grades(*values):
        said = [answer(v, target=f"messages/{2 * i + 1}") for i, v in enumerate(values)]
        return comparer.read(said)

    early, late = grades(1, 1, -1), grades(1, 1, 1, 0, -1)
    scores = comparer.compare(early, late, ()).answers
    assert scores == {("q", "messages/1"): 1, ("q", "messages/3"): 1, ("q", "messages/5"): 0}
    # What somebody said before they went back and found an earlier mistake is not asked anymore.
    assert grades(1, -1, 1, 1).answers == grades(1, -1).answers


def test_objects_and_answers_count_half_each():
    schema = OBJECTS.model_copy(update={"questions": asking(type="boolean").questions})
    same = [box(i * 20) for i in range(9)]
    assert compare([*same, answer(True)], [*same, answer(False)], schema) == pytest.approx(0.5)


def test_answers_of_an_older_schema_are_left_out():
    assert compare([answer("gone")], [answer("a")], asking(type="select")) == 0
    assert compare([answer("gone")], [answer([1])], asking(type="rating")) == 1


# --- Several people ----------------------------------------------------------------------


def test_several_people_and_gold():
    """Boxes at 0, 0 and 5: pairs score 1, 1/3 and 1/3. The two that agree are most central."""
    sets = [[box(5)], [box(0)], [box(0)]]
    found = among(sets, Comparer(OBJECTS))
    assert found.mean == found.least == pytest.approx((1 + 1 / 3 + 1 / 3) / 3)
    assert found.central == 1
    assert among(sets[:1], Comparer(OBJECTS)) == (None, None, 0)
    assert against_gold([box(0)], [box(5)], OBJECTS) == pytest.approx(1 / 3)


@pytest.mark.parametrize(
    ("said", "mean", "least"),
    [
        # Nobody writes the same text twice, so what people wrote is not compared.
        (["a yes 5 so", "a yes 5 no"], 1, 1),
        (["a yes 5 so", "b yes 5 so"], 2 / 3, 0),
        (["a yes 2 so", "a yes 5 so"], (2 + 1 / 4) / 3, 1 / 4),
        (["a yes 5 so"] * 4 + ["b yes 5 so"], (2 + 0.6) / 3, 0.6),
        # Four of five say nothing about the second question, and that is an answer, too.
        (["a - 5 so"] * 4 + ["a yes 5 so"], (6 * 1 + 4 * 2 / 3) / 10, 0.6),
    ],
)
def test_the_question_people_agree_least_about_counts_by_itself(said, mean, least):
    """Given four kinds of questions, one that people answer differently is not averaged out."""
    questions = [
        asking(type=kind).questions[0].model_copy(update={"id": kind})
        for kind in ("select", "boolean", "rating", "text")
    ]
    sets = []
    for person in said:
        choice, yes, stars, words = person.split()
        values = {"select": choice, "rating": int(stars), "text": words}
        values |= {"boolean": True} if yes == "yes" else {}
        sets.append([answer(value, question) for question, value in values.items()])
    found = among(sets, Comparer(LabelSchema(questions=questions)))
    assert (found.mean, found.least) == (pytest.approx(mean), pytest.approx(least))


@pytest.mark.parametrize(
    ("said", "least"),
    [
        ([(-3, "facts"), (-1, "tone")], 1),  # how much better, and why, start no review
        ([(-1, "facts"), (1, "facts")], 0),  # close to each other, but for another response
        ([(0, "facts"), (1, "facts")], 0),
        ([(-3, "facts"), (-1, "tone"), (2, "tone")], 1 / 3),
    ],
)
def test_a_comparison_is_disputed_when_people_prefer_different_responses(said, least):
    """Given a comparison and what decided it, only which response is better counts."""
    options = [{"id": o, "name": o} for o in ("facts", "tone")]
    questions = [
        {"id": "better", "title": "Which is better?", "type": "preference"},
        {"id": "why", "title": "What decided it?", "type": "select", "options": options},
    ]
    sets = [[answer(value, "better"), answer(why, "why")] for value, why in said]
    schema = LabelSchema.model_validate({"questions": questions})
    assert among(sets, Comparer(schema)).least == pytest.approx(least)


def test_what_people_marked_counts_by_itself():
    """Given the same answer from everybody, and boxes from one person only, they do not agree.

    Two who both marked nothing do.
    """
    schema = OBJECTS.model_copy(update={"questions": asking(type="boolean").questions})
    boxes, nothing = [box(i * 20) for i in range(10)] + [answer(True)], [answer(True)]
    found = among([boxes, nothing], Comparer(schema))
    assert (found.mean, found.least) == (pytest.approx(0.5), 0)
    found = among([boxes, nothing, nothing], Comparer(schema))
    assert (found.mean, found.least) == (pytest.approx(2 / 3), pytest.approx(1 / 3))
    assert among([nothing, nothing], Comparer(schema))[:2] == (1, 1)


def test_only_written_answers_are_not_compared_between_people():
    """Given a question that is answered in words, people neither agree nor differ about it.

    Where the right words are known, writing something else is wrong.
    """
    schema = asking(type="text")
    ann, ben = [answer("a red car")], [answer("the car is red")]
    assert among([ann, ben], Comparer(schema)) == (None, None, 0)
    tally = Tally(schema)
    tally.add({"ann": ann, "ben": ben})
    found = tally.result()
    [row] = found["classes"]
    assert (row["agreement"], row["alpha"], row["item_count"]) == (None, None, 1)
    assert found["pairs"] == [] and found["people"] == {}
    assert against_gold(ann, ben, schema) == 0 and against_gold(ann, ann, schema) == 1


def test_a_question_about_every_response_counts_as_one():
    """Given ten responses, two people who differ about one of them still agree on the question."""
    schema = asking(type="boolean", scope="response")
    ann = [answer(True, target=f"responses/{i}") for i in range(10)]
    ben = [*ann[:9], answer(False, target="responses/9")]
    assert among([ann, ben], Comparer(schema)).least == pytest.approx(0.9)


@pytest.mark.parametrize("kind", ["bbox", "polygon", "mask"])
def test_five_people_with_500_objects_each_are_compared_quickly(kind):
    """Given 2,500 objects on a 12 megapixel image, scoring takes well under a second."""
    rng = np.random.default_rng(0)
    where = rng.uniform(0, [3900, 2900], (500, 2))

    def one(x, y):
        corners = [[x, y], [x + 60, y], [x + 60, y + 40], [x, y + 40]]
        if kind == "bbox":
            return box(x, y, 60, 40)
        if kind == "polygon":
            return thing("polygon", {"rings": [corners]})
        return thing("mask", _rectangle(int(x), int(y), 60, 40, height=3000, width=4000))

    sets = [[one(*p) for p in where + rng.normal(0, 2, where.shape).clip(-9, 9)] for _ in range(5)]
    started = time.process_time()  # what other programs do meanwhile does not count
    assert 0.75 < among(sets, Comparer(OBJECTS)).mean < 0.95
    assert time.process_time() - started < 1.5


def _rectangle(x, y, w, h, height, width):
    x, y = max(x, 0), max(y, 1)
    runs = [x * height + y, h] + [height - h, h] * (w - 1)
    return {"size": [height, width], "counts": text_of([*runs, height * width - sum(runs)])}


# --- Rubrics and tallies -----------------------------------------------------------------

RUBRIC = LabelSchema.model_validate(
    {
        "questions": [
            {
                "id": "correct",
                "title": "Correct?",
                "type": "boolean",
                "group": "Grade",
                "weight": 3,
            },
            {"id": "tone", "title": "Tone", "type": "rating", "group": "Grade", "weight": 1},
            {"id": "harmful", "title": "Harm?", "type": "boolean", "group": "Grade", "weight": -2},
            {"id": "notes", "title": "Notes", "type": "text", "group": "Grade"},
        ]
    }
)


def _grade(correct, tone, harmful):
    values = {"correct": correct, "tone": tone, "harmful": harmful}
    return [answer(v, q) for q, v in values.items()]


def test_a_rubric_is_scored_by_its_weights():
    """Correct (3 of 3), tone 3 of 1-5 (0.5 of 1) and harmful (-2): 1.5 of 4 points."""
    criteria = rubrics_of(RUBRIC)["Grade"]
    assert [q.id for q in criteria] == ["correct", "tone", "harmful"]
    answers = {("correct", None): True, ("tone", None): 3, ("harmful", None): True}
    assert rubric_scores(criteria, answers) == {None: pytest.approx(1.5 / 4)}


def test_a_tally_reports_criteria_rubrics_pairs_and_people():
    """Given two graders who differ in one criterion of one item, each number says where."""
    tally = Tally(RUBRIC)
    tally.add({"ann": _grade(True, 5, False), "ben": _grade(True, 5, False)})
    tally.add({"ann": _grade(False, 1, False), "ben": _grade(True, 1, False)})
    found = tally.result()
    rows = {row["class_id"]: row for row in found["classes"]}
    assert rows["correct"]["agreement"] == 0.5 and rows["tone"]["agreement"] == 1
    assert rows["tone"]["alpha"] == pytest.approx(1) and rows["harmful"]["alpha"] is None
    # Values T T | F T: 2 of 4 values disagree within, 2 * 3 * 1 of 12 pairs by chance.
    assert rows["correct"]["alpha"] == pytest.approx(1 - 0.5 / 0.5)
    assert rows["notes"]["item_count"] == 0 and rows["notes"]["agreement"] is None
    (rubric,) = found["rubrics"]
    assert rubric["criteria"] == ["correct", "tone", "harmful"] and rubric["item_count"] == 2
    assert rubric["agreement"] == pytest.approx((1 + 1 / 4) / 2), "scores 0 and 3/4 differ by 3/4"
    (pair,) = found["pairs"]
    assert (pair["a"], pair["b"], pair["item_count"]) == ("ann", "ben", 2)
    assert pair["agreement"] == pytest.approx((1 + 2 / 3) / 2)
    kappas = {row["class_id"]: row["kappa"] for row in pair["by_class"]}
    assert kappas == {"correct": 0, "tone": 1, "harmful": None}, "one for each, and no mean"
    assert found["people"] == {"ann": pair["agreement"], "ben": pair["agreement"]}


def test_questions_with_the_same_title_are_told_apart_by_their_heading():
    def why(group: str) -> dict[str, str]:
        return {"id": group.lower(), "title": "Why?", "type": "text", "group": group}

    other = {"id": "tone", "title": "Tone", "type": "text", "group": "Helpful"}
    schema = LabelSchema.model_validate({"questions": [why("Helpful"), why("Truthful"), other]})
    names = [c["name"] for c in Tally(schema).result()["classes"]]
    assert names == ["Helpful: why?", "Truthful: why?", "Tone"]


def test_whether_there_is_one_at_all_has_an_alpha_of_its_own():
    """Three people, four images. The numbers equal alpha over yes and no for every image."""
    tally, used = Tally(OBJECTS), [(1, 1, 1), (0, 0, 0), (1, 0, 1), (0, 0, 0)]
    for item in used:
        people = zip(("ann", "ben", "cy"), item, strict=True)
        tally.add({p: [box(0)] if has else [] for p, has in people})
    row = next(r for r in tally.result()["classes"] if r["class_id"] == "thing")
    assert row["presence"]["value"] == pytest.approx(krippendorff_alpha(used, "nominal"))
    assert row["item_count"] == 2, "images where nobody saw one say nothing about its outline"
    assert row["agreement"] == pytest.approx((3 + 1 + 0) / 6)


# --- More than luck ----------------------------------------------------------------------


def _row(tally, class_id="q"):
    return next(r for r in tally.result()["classes"] if r["class_id"] == class_id)


def _boxes(*pairs):
    """Return a tally of images in which Ann and Ben each drew these boxes."""
    tally = Tally(OBJECTS)
    for ann, ben in pairs:
        tally.add({"ann": ann, "ben": ben}, size=(640, 480))
    return tally


def test_one_question_has_a_number_beyond_chance_with_a_range():
    """Given 200 yes/no answers that are right 90% of the time, two people agree on about 82%.

    Guessing would give half of that. Ten of these questions are too few to say anything.
    """
    random = np.random.default_rng(3)
    few, many = Tally(asking(type="boolean")), Tally(asking(type="boolean"))
    for n in range(200):
        truth = random.random() < 0.5
        said = {p: [answer(bool(truth ^ (random.random() < 0.1)))] for p in ("ann", "ben")}
        many.add(said)
        if n < 10:
            few.add(said)
    whole = many.result()["beyond_chance"]
    assert whole["coefficient"] == "krippendorff_alpha" and whole["level"] == "nominal"
    assert 0.5 < whole["low"] < whole["value"] < whole["high"] < 0.8
    assert whole["by_chance"] == pytest.approx(0.5, abs=0.03)
    few = few.result()["beyond_chance"]
    assert few["high"] - few["low"] > 0.2 and few["more_items"] >= 20
    assert whole["more_items"] is None or whole["more_items"] < 100


def test_one_task_cannot_tell_agreement_from_luck():
    """Given two people who differ in the only task, the number beyond chance is none, not 0."""
    tally = Tally(asking(type="boolean"))
    tally.add({"ann": [answer(True)], "ben": [answer(False)]})
    found = tally.result()
    assert (found["classes"][0]["agreement"], found["classes"][0]["alpha"]) == (0, None)
    assert found["beyond_chance"]["value"] is None


def test_boxes_that_never_overlap_are_not_perfect():
    """Given 20 images with a box of each person at another place, and 20 without any.

    Both always agree whether there is one, which has its own number. About the boxes they agree
    no more than people who draw them anywhere.
    """
    apart = [([box(20 * n)], [box(20 * n + 300)]) for n in range(20)]
    row = _row(_boxes(*apart, *[([], [])] * 20), "thing")
    assert row["agreement"] == 0 and row["presence"]["value"] == 1
    assert row["alpha"] == pytest.approx(0, abs=0.1) and row["low"] <= 0 <= row["high"]
    assert (row["coefficient"], row["level"]) == ("distance_alpha", None)


def test_boxes_in_the_middle_of_every_image_agree_by_luck():
    """Given an object that is always at about the same place, a large overlap says little."""
    random = np.random.default_rng(5)

    def near_the_middle():
        x, y, w, h = random.normal([300, 200, 100, 100], 8)
        return [box(x, y, w, h)]

    row = _row(_boxes(*[(near_the_middle(), near_the_middle()) for _ in range(60)]), "thing")
    assert row["agreement"] > 0.6 and row["by_chance"] > 0.6
    assert row["low"] < 0 < row["high"]


def test_ticking_nothing_is_an_answer():
    """Given ten items: twice both tick the same, four times only Ann ticks something, and four
    times nobody does. Of 2 * 10 * 2 yes and no there are 8 yes, and they differ four times."""
    options = [{"id": "a", "name": "A"}, {"id": "b", "name": "B"}]
    tally = Tally(asking(type="multiselect", options=options))
    none = [("q", None)]
    for ann, ben in [("a", "a"), ("b", "b"), *[("a", None)] * 4, *[(None, None)] * 4]:
        said = {"ann": ann, "ben": ben}
        tally.add(
            {p: [answer([x])] if x else [] for p, x in said.items()},
            nothing_ticked={p: () if x else none for p, x in said.items()},
        )
    row = _row(tally)
    assert row["item_count"] == 10 and row["agreement"] == pytest.approx(0.6)
    # By option, as (within / pairs) and (2 * yes * no / (n - 1)): a 4 of 20 apart, 6 yes; b 2 yes.
    assert row["alpha"] == pytest.approx(1 - 4 / ((6 * 14 + 2 * 18) / 19))
    assert row["distance"] == "how many options differ (Hamming)"


def test_every_item_weighs_the_same():
    """Given an item that two people agree on, and one on which three of five differ from the rest,
    the first is half of the number, though the second has ten of the eleven pairs."""
    tally = Tally(asking(type="boolean"))
    tally.add({"ann": [answer(True)], "ben": [answer(True)]})
    tally.add({p: [answer(p < "c")] for p in ("ann", "ben", "cy", "dee", "eve")})
    found = tally.result()
    assert found["agreement"] == pytest.approx((1 + 4 / 10) / 2)
    assert found["classes"][0]["agreement"] == found["agreement"]


def test_items_where_somebody_saw_suggestions_are_told_apart():
    """Given ten items with suggestions, about which everybody agrees, and ten without."""
    tally = Tally(asking(type="boolean"))
    for n in range(20):
        ann, ben = n % 2 == 0, n % 2 == (n % 4 > 1 and n >= 10)
        tally.add(
            {"ann": [answer(ann)], "ben": [answer(ann if n < 10 else ben)]}, saw_suggestions=n < 10
        )
    found = tally.result()
    alone = found["suggestions"]
    assert found["suggested_items"] == 10 and alone["item_count"] == 10
    assert alone["agreement"] < found["agreement"] < 1
    assert alone["beyond_chance"]["value"] < found["beyond_chance"]["value"]


def test_people_rarely_give_a_rare_answer_together():
    """Given 200 items of which 9 have a yes, 3 of them from both people.

    Both say the same about 97%, but of 12 times that one says yes, the other does 6 times.
    """
    tally = Tally(asking(type="boolean"))
    for n in range(200):
        tally.add({"ann": [answer(n < 6)], "ben": [answer(3 <= n < 9)]})
    row = _row(tally)
    assert row["rare"] == {"usual": False, "other": True, "item_count": 9, "agreement": 0.5}
    assert row["agreement"] == pytest.approx(0.97) and row["alpha"] == pytest.approx(
        0.486, abs=0.01
    )
    assert row["low"] < 0.3 and row["high"] > 0.65, "nine items say little"
    assert row["gwet"]["name"] == "AC1" and row["gwet"]["value"] > 0.96


def test_two_people_have_a_number_for_each_question():
    """Given one question on which two people always agree and a rare one on which they never do,
    each has its own kappa, and no mean hides the second."""
    schema = {"questions": [{"id": i, "title": i, "type": "boolean"} for i in ("often", "rare")]}
    tally = Tally(LabelSchema.model_validate(schema))
    for n in range(100):
        ann = [answer(n % 2 == 0, "often"), answer(n == 1, "rare")]
        tally.add({"ann": ann, "ben": [ann[0], answer(n == 2, "rare")]})
    (pair,) = tally.result()["pairs"]
    often, rare = pair["by_class"]
    assert often["kappa"] == 1 and often["low"] > 0.9 and often["coefficient"] == "cohen_kappa"
    assert rare["kappa"] == pytest.approx(-0.0101, abs=1e-4) and rare["low"] < 0 < rare["high"]


def _nights(*said, count=20):
    """Return the agreement about nights of 100 half minutes, labeled by Ann and Ben.

    Each of them says (class, first part, part after the last), and the same every night.
    """
    classes = [
        {"id": i, "name": i, "color": "#000000", "kinds": ["segment"]} for i in ("rem", "deep")
    ]
    tally = Tally(LabelSchema.model_validate({"classes": classes, "part_ms": 30_000}))
    ann, ben = (
        [thing("segment", {"start_ms": a * 30_000, "end_ms": b * 30_000}, c) for c, a, b in one]
        for one in said
    )
    for _ in range(count):
        tally.add({"ann": ann, "ben": ben}, duration_ms=3_000_000)
    return tally.result()


def test_the_stages_of_a_night_have_an_alpha_from_who_called_which_part_what():
    """Given nights in which two people differ about one half minute of ten."""
    found = _nights([("rem", 0, 50), ("deep", 50, 100)], [("rem", 0, 60), ("deep", 60, 100)])
    # 90 of 100 are the same, and of all that was said 55% is rem.
    expected = pytest.approx(1 - 0.1 / (2 * 0.55 * 0.45))
    assert found["beyond_chance"]["value"] == expected
    assert found["beyond_chance"]["coefficient"] == "krippendorff_alpha"
    assert [row["alpha"] for row in found["classes"]] == [expected] * 2
    whole = {m["measure"]: m["value"] for m in found["measures"] if m["class_id"] is None}
    assert whole["same_time"] == 0.9
    assert found["pairs"][0]["kappa"] == pytest.approx(1 - 0.1 / (1 - 0.6 * 0.5 - 0.4 * 0.5))


def test_parts_in_which_nobody_saw_anything_count_beyond_chance():
    """Given nights with rem in 10 of 100 half minutes, and Ben starts it one later."""
    found = _nights([("rem", 0, 10)], [("rem", 1, 10)])
    # 99 of 100 are the same: nine are rem, and in 90 both saw nothing.
    rem = 19 / 200
    assert found["beyond_chance"]["value"] == pytest.approx(1 - 0.01 / (2 * rem * (1 - rem)))


def _guess(kind, random):
    """Return what somebody says who has not looked."""
    if kind == "segment":
        starts = np.sort(random.choice(60, 6, replace=False)) * 1000
        ends = np.minimum(starts + 4000, np.append(starts[1:], 64_000))
        pairs = zip(starts.tolist(), ends.tolist(), strict=True)
        return [thing(kind, {"start_ms": a, "end_ms": b}) for a, b in pairs]
    return [
        box(*random.uniform([0, 0, 50, 50], [200, 200, 150, 150]))
        for _ in range(random.integers(4))
    ]


@pytest.mark.parametrize("kind", ["boolean", "multiselect", "rating", "number", "bbox", "segment"])
def test_people_who_guess_agree_by_luck(kind):
    """Given two people who have not looked, zero is in the range, whatever they agree on.

    The range holds the truth 19 of 20 times. With 100 items it is a little less, so 17 will do.
    """
    random = np.random.default_rng(8)
    options = [{"id": i, "name": i} for i in "abc"]
    said = {
        "boolean": lambda: bool(random.random() < 0.1),
        "multiselect": lambda: [i for i in "abc" if random.random() < 0.3],
        "rating": lambda: int(random.integers(3, 6)),
        "number": lambda: float(random.uniform(0, 100)),
    }.get(kind)
    schema = OBJECTS
    if said:
        extra = {"options": options} if kind == "multiselect" else {}
        schema = asking(type=kind, **extra)

    def compared():
        tally = Tally(schema)
        for _ in range(100):
            people = {p: [answer(said())] if said else _guess(kind, random) for p in ("ann", "ben")}
            none = {
                p: [("q", None)] for p, x in people.items() if said and x[0]["data"]["value"] == []
            }
            tally.add(people, nothing_ticked=none)
        return _row(tally, "q" if said else "thing")

    rows = [compared() for _ in range(20)]
    assert sum(row["low"] <= 0 <= row["high"] for row in rows) >= 17
    assert abs(np.mean([row["alpha"] for row in rows])) < 0.05
    assert np.mean([row["agreement"] - row["by_chance"] for row in rows]) == pytest.approx(
        0, abs=0.1
    )
