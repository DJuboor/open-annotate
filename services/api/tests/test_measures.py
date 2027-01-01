"""Scores that fit each kind of data, worked out by hand."""

import numpy as np
import pytest

from openannotate_server.agreement import Comparer, compare
from openannotate_server.evaluation import Evaluator
from openannotate_server.geometry import encode
from openannotate_server.labels import LabelSchema
from openannotate_server.similarity import frames_of
from openannotate_server.wording import apart, spoken, words_of


def schema(*classes, **more):
    """Return a schema with classes given as (id, kind) or (id, kind, what else)."""
    rows = [
        {"id": i, "name": i, "color": "#000000", "kinds": [kind] if kind else []}
        | (rest[0] if rest else {})
        for i, kind, *rest in classes
    ]
    return LabelSchema.model_validate({"classes": rows} | more)


def label(class_id, kind, data, **attributes):
    label.count += 1
    about = {"class_id": class_id, "kind": kind, "data": data, "attributes": attributes}
    return {"id": str(label.count)} | about


label.count = 0


def compared(a, b, of):
    comparer = Comparer(of)
    return comparer.compare_all([comparer.read(a), comparer.read(b)])[0, 1]


# --- Speech ------------------------------------------------------------------------------

TALK = schema(
    ("who", None, {"interchangeable": True}),
    ("s1", "segment", {"parent": "who"}),
    ("s2", "segment", {"parent": "who"}),
    ("noise", "segment"),
)


def turn(class_id, start, end, text=None):
    data = {"start_ms": start, "end_ms": end} | ({"text": text} if text else {})
    return label(class_id, "segment", data)


def test_the_same_speech_cut_in_other_places_is_the_same():
    """Given 150 turns, and somebody who began a new one at each pause, they fully agree."""
    ann = [
        turn(f"s{i % 2 + 1}", i * 4000, i * 4000 + 4000, "one two, three four") for i in range(150)
    ]
    ben = []
    for i in range(150):
        ben.append(turn(f"s{2 - i % 2}", i * 4000, i * 4000 + 1500, "One two"))
        ben.append(turn(f"s{2 - i % 2}", i * 4000 + 1500, i * 4000 + 4000, "three four."))
    assert compare(ann, ben, TALK) == compare(ben, ann, TALK) == 1


def test_speech_scores_its_time_and_half_of_it_its_words():
    """Ann hears 10 s, Ben the first 8 of them: 2 * 8 / 18. Of four words, three are the same.

    Time decides 8/9, and the words 3/4 of one half of it. In a report the time is 8 of 10 s. With
    Ann's labels as the truth 2 of 10 s are missed, and one of four words is wrong.
    """
    found = compared(
        [turn("s1", 0, 10_000, "turn the lights off")],
        [turn("s2", 0, 8000, "Turn the light off!")],
        TALK,
    )
    assert found.score == pytest.approx(8 / 9 * (1 + 3 / 4) / 2)
    assert found.measures["same_time", "who"] == found.measures["same_time", None] == (8000, 10_000)
    assert found.measures["words", "who"] == (3, 4)
    assert found.measures["characters", "who"] == (18, 19)
    assert found.errors["der", "who"] == (2000, 10_000)
    assert found.errors["wer", None] == (1, 4) and found.errors["cer", None] == (1, 19)
    assert found.table == {("s1", "s1"): 8000, ("s1", None): 2000}


def test_speakers_weigh_as_much_as_their_turns():
    """Given 4 turns that are all the same and 2 noises that are not, the score is 4 of 6."""
    ann = [turn("s1", 0, 1000), turn("s2", 1000, 2000), turn("noise", 5000, 6000)]
    ben = [turn("s1", 0, 1000), turn("s2", 1000, 2000), turn("noise", 7000, 8000)]
    assert compare(ann, ben, TALK) == pytest.approx(4 / 6)


def test_who_speaks_while_others_do_is_counted_for_each():
    """Both speakers talk from 1 to 2 s. Ben hears only one of them then, which is a second less."""
    ann = [turn("s1", 0, 2000), turn("s2", 1000, 3000)]
    found = compared(ann, [turn("s1", 0, 2000), turn("s2", 2000, 3000)], TALK)
    assert found.measures["same_time", "who"] == (3000, 4000)
    assert found.table == {("s1", "s1"): 2000, ("s2", "s2"): 1000, ("s2", None): 1000}


@pytest.mark.parametrize(
    ("a", "b", "words", "letters"),
    [
        ("Hello, how are you?", "hello how are you", 0, 0),
        ("so [laughter] yes (??)", "so yes", 0, 0),
        ("the T_N_O_ and don\u2019t", "the TNO and don't", 0, 0),
        ("mm-hm", "mm hm", 0, 0),
        ("harbour", "harbor", 1, 1),
        ("今天天气很好。", "今天天汽很好", 1, 1),
        ("3.5", "35", 2, 1),
        ("की", "का", 1, 1),  # a vowel sign is a letter and no punctuation
        ("a b c", "", 3, 5),
    ],
)
def test_transcripts_differ_in_words_and_not_in_how_they_are_written(a, b, words, letters):
    assert apart(spoken(a), spoken(b)) == apart(spoken(b), spoken(a)) == (words, letters)


def test_long_transcripts_are_compared_in_pieces():
    """Given 3,000 words in which every 50th is another one and every 70th is left out."""
    said = [f"word{i % 400}" for i in range(3000)]
    heard = ["other" if i % 50 == 7 else w for i, w in enumerate(said) if i % 70 != 3]
    expected = sum(i % 50 == 7 and i % 70 != 3 for i in range(3000)) + len(range(3, 3000, 70))
    assert apart(" ".join(said), " ".join(heard))[0] == expected
    assert words_of("one 你好") == ["one", "你", "好"]


# --- Equal parts -------------------------------------------------------------------------

SLEEP = schema(("n1", "segment"), ("n2", "segment"), ("spike", "segment"), part_ms=30_000)


def parts(*stretches, length=30_000):
    """Return stretches given as (class, first part, part after the last)."""
    return [turn(c, a * length, b * length) for c, a, b in stretches]


def test_half_minutes_are_compared_one_by_one():
    """Given 60 half minutes of N2, and one N1 in the middle for Ben, 59 of 60 are the same."""
    ann, ben = parts(("n2", 0, 60)), parts(("n2", 0, 30), ("n1", 30, 31), ("n2", 31, 60))
    found = compared(ann, ben, SLEEP)
    assert found.score == pytest.approx(59 / 60)
    assert found.table == {("n2", "n2"): 59, ("n2", "n1"): 1}
    assert found.measures["same_time", None] == (59, 60)
    assert found.measures["same_time", "n1"] == (0, 1)
    score, count = found.objects["n2"]
    assert score / count == pytest.approx(2 * 59 / (60 + 59))


def test_parts_that_only_one_person_labeled_are_not_the_same():
    """Given 10 parts of which Ben labeled 8, the last one cut short by the end of the night."""
    ann = parts(("n2", 0, 9.4))
    assert compared(ann, parts(("n2", 0, 8)), SLEEP).table == {("n2", "n2"): 8, ("n2", None): 2}
    assert compare(ann, parts(("n2", 0, 8)), SLEEP) == pytest.approx(0.8)
    assert compare(ann, parts(("n2", 0, 9.4)), SLEEP) == 1


def test_moments_between_equal_parts_count_as_much_as_stretches():
    """Given one stretch that is the same and one spike that is not: 2 of 3 marks."""
    ann = [*parts(("n2", 0, 60)), turn("spike", 50, 50)]
    assert compare(ann, parts(("n2", 0, 60)), SLEEP) == pytest.approx(2 / 3)


def test_events_beside_the_parts_of_a_night_are_compared_as_things():
    """Given 10 parts that are the same, and an apnea of 20 s that Ben begins 5 s later.

    The apnea shares 15 of its 20 s and counts as one thing, whatever stage it is in.
    """
    night = schema(("n2", "segment", {"part_ms": 30_000}), ("apnea", "segment"))
    ann = [*parts(("n2", 0, 10)), turn("apnea", 40_000, 60_000)]
    ben = [*parts(("n2", 0, 10)), turn("apnea", 45_000, 60_000)]
    found = compared(ann, ben, night)
    assert found.table == {("n2", "n2"): 10, ("apnea", "apnea"): 1}
    assert found.measures["same_time", None] == (10, 10)
    score, count = found.objects["apnea"]
    assert score / count == pytest.approx(0.75)


# --- Moments and things under another name -----------------------------------------------


def test_a_beat_under_another_name_is_one_mix_up():
    """Given 20 beats 40 ms apart, one of them called V by Ben, and one that only he has."""
    beats = schema(("n", "segment"), ("v", "segment"))
    ann = [turn("n", i * 800, i * 800) for i in range(20)]
    ben = [turn("v" if i == 5 else "n", i * 800 + 40, i * 800 + 40) for i in range(21)]
    found = compared(ann, ben, beats)
    assert found.table == {("n", "n"): 19, ("n", "v"): 1, (None, "n"): 1}
    assert found.measures["moments", "n"] == (38, 40) and found.measures["moments", "v"] == (0, 1)
    assert found.measures["moments", None] == (38, 41)


@pytest.mark.parametrize("kind", ["bbox", "cuboid", "span"])
def test_two_marks_at_one_place_are_one_mix_up(kind):
    """Given a car that Ben calls a bus, and a car elsewhere that only Ann has."""

    def at(class_id, x):
        data = {
            "bbox": {"x": x, "y": 0, "w": 10, "h": 10},
            "cuboid": {"center": [x, 0, 0], "size": [10, 2, 2]},
            "span": {"start": x, "end": x + 10},
        }
        return label(class_id, kind, data[kind])

    found = compared(
        [at("car", 0), at("car", 50)], [at("bus", 1)], schema(("car", kind), ("bus", kind))
    )
    assert found.table == {("car", "bus"): 1, ("car", None): 1}
    assert found.score == 0


# --- Videos and scans --------------------------------------------------------------------


def track(class_id, *keyframes, end, kind="bbox"):
    frames = [{"frame": f, "shape": shape} for f, shape in keyframes]
    return label(class_id, kind, {"keyframes": frames, "end_frame": end})


def square(x, size=10):
    return {"x": x, "y": 0, "w": size, "h": size}


def disk(*columns, size=20):
    bitmap = np.zeros((size, size), bool)
    bitmap[:10, columns] = True
    return encode(bitmap)


def test_slices_count_by_what_is_in_them():
    """Given masks of 20 and 100 pixels, where Ben has half of the small one and all of the other.

    They share 110 of 120 pixels: a small slice costs little. Dice is 2 * 110 / (120 + 110).
    """
    scan = schema(("lesion", "mask"))
    whole = disk(*range(10))
    ann = [track("lesion", (3, disk(0, 1)), (4, whole), end=4, kind="mask")]
    ben = [track("lesion", (3, disk(1)), (4, whole), end=4, kind="mask")]
    found = compared(ann, ben, scan)
    assert found.score == pytest.approx(110 / 120)
    assert found.measures["voxels", "lesion"] == (220, 230)
    assert compared(ann, [], scan).measures["voxels", None] == (0, 120)
    # An outline of the same pixels is compared in the same way.
    ring = {"rings": [[[0, 0], [10, 0], [10, 10], [0, 10]]]}
    outline = [track("lesion", (4, ring), end=4, kind="polygon")]
    assert compared(ann, outline, scan).measures["voxels", "lesion"] == (200, 220)


def test_a_small_lesion_in_a_long_scan_is_not_missed():
    """Given an organ on all of 300 slices and a lesion on three of them, each slice counts."""
    scan = schema(("organ", "mask"), ("lesion", "mask"))
    organ = track("organ", (0, disk(*range(10))), end=299, kind="mask")
    ann = [organ, track("lesion", (151, disk(3)), end=153, kind="mask")]
    ben = [organ, track("lesion", (151, disk(3)), end=152, kind="mask")]
    assert compared(ann, ben, scan).measures["voxels", "lesion"] == (40, 50)


def test_short_tracks_in_long_videos_are_looked_at_in_their_own_frames():
    """Given 20 long tracks and one of 30 frames, half of which Ben has, that one scores a half."""
    video = schema(("car", "bbox"), ("dog", "bbox"))
    long = [track("car", (0, square(50 * i)), end=9999) for i in range(20)]
    ann = [*long, track("dog", (5003, square(0)), end=5032)]
    ben = [*long, track("dog", (5003, square(0)), end=5017)]
    comparer = Comparer(video)
    shapes = [m.shape for one in comparer.read(ann).objects.values() for m in one]
    frames = frames_of(shapes)
    assert len(frames) < 200 and sum(5003 <= f <= 5032 for f in frames) >= 20
    found = compared(ann, ben, video)
    score, count = found.objects["dog"]
    assert score / count == pytest.approx(0.5, abs=0.02)
    assert found.objects["car"] == (pytest.approx(40), 40)


def test_frames_without_any_track_count_for_nobody():
    """Given two tracks of 10 frames with 50 empty ones between them, Ben has one: 10 of 20."""
    video = schema(("car", "bbox"))
    ann = [track("car", (at, square(0)), end=at + 9) for at in (5, 65)]
    assert compared(ann, ann[:1], video).measures["identity", "car"] == (20, 30)


def test_a_track_keeps_its_identity():
    """Given two cars whose identities Ben swaps after 6 of 10 frames, 12 of 20 frames are right."""
    video = schema(("car", "bbox"))
    ann = [track("car", (0, square(x)), end=9) for x in (0, 100)]
    ben = [
        track("car", (0, square(x)), (5, square(x)), (6, square(100 - x)), end=9) for x in (0, 100)
    ]
    found = compared(ann, ben, video)
    assert found.measures["identity", "car"] == (24, 40)
    assert found.score == pytest.approx(6 / 14)


# --- Boxes and text ----------------------------------------------------------------------


def test_f1_counts_boxes_that_share_enough():
    """Given overlaps of 9/11, 6/14 and none at all: one of three boxes reaches 50%, and 75%."""
    boxes = schema(("car", "bbox"))
    ann = [label("car", "bbox", square(x)) for x in (0, 50, 100)]
    ben = [label("car", "bbox", square(x)) for x in (1, 54, 200)]
    found = compared(ann, ben, boxes)
    assert found.measures["same_50", "car"] == found.measures["same_75", None] == (2, 6)
    assert found.measures["overlap", "car"] == (pytest.approx(2 * (9 / 11 + 6 / 14)), 6)


def test_what_is_read_in_a_picture_differs_by_its_characters():
    """Given a total of 9 characters with one comma less, 8 of them are the same."""
    invoice = schema(
        ("total", "bbox", {"attributes": [{"id": "text", "name": "Text", "type": "text"}]})
    )
    ann = [label("total", "bbox", square(0), text="£1,395.28")]
    ben = [label("total", "bbox", square(0), text="£1395.28")]
    found = compared(ann, ben, invoice)
    assert found.score == pytest.approx((1 + 8 / 9) / 2)
    assert found.measures["characters", "total"] == (8, 9)
    assert found.measures["words", "total"] == (0, 1)
    assert found.errors["cer", "total"] == (1, 9)


def test_marked_text_is_exact_only_with_the_same_edges():
    """Given one name that is the same, one with an article, and two that only touch."""
    names = schema(("org", "span"))

    def spans(*places):
        return [label("org", "span", {"start": a, "end": b}) for a, b in places]

    found = compared(spans((0, 10), (20, 30), (40, 45)), spans((0, 10), (16, 30), (45, 50)), names)
    assert found.measures["exact", "org"] == (2, 6)
    assert found.measures["overlap", "org"] == (pytest.approx(2 * (1 + 10 / 14)), 6)
    assert compare(spans((40, 45)), spans((45, 50)), names) == 0


def test_edges_of_sounds_are_compared_in_milliseconds():
    """Given one sound with edges 10 and 30 ms apart, and one that nobody else heard."""
    sounds = schema(("bark", "segment"))
    ann = [turn("bark", 1000, 2000), turn("bark", 8000, 9000)]
    found = compared(ann, [turn("bark", 1010, 2030)], sounds)
    assert found.measures["edges_10", "bark"] == (1, 2)
    assert found.measures["edges_20", "bark"] == (1, 2)
    assert found.measures["edges_50", None] == (2, 2)


# --- Models ------------------------------------------------------------------------------


def evaluated(of, *items, iou=0.5):
    evaluator = Evaluator(of, iou=iou, min_confidence=0)
    for i, (final, said) in enumerate(items):
        evaluator.add(f"item-{i}", final, said)
    return evaluator.result()


def test_a_model_is_measured_as_papers_do():
    """Given two recordings, errors are counted over both: 3 of 20 s, and 1 of 6 words.

    The model cuts the first one in two and is right, so only the second is among the worst.
    """
    first = [turn("s1", 0, 10_000, "one two three four")]
    same = [turn("s2", 0, 4000, "one two"), turn("s2", 4000, 10_000, "three four")]
    second = [turn("s1", 0, 10_000, "five six")], [turn("s1", 0, 7000, "five")]
    found = evaluated(TALK, (first, same), second)
    measures = {(m["name"], m["class_id"]): m["value"] for m in found["measures"]}
    assert measures["der", "who"] == pytest.approx(3 / 20)
    assert measures["wer", None] == pytest.approx(1 / 6)
    assert measures["same_time", None] == pytest.approx(17 / 20)
    assert found["worst"] == ["item-1"]


def test_a_model_can_be_asked_for_exactly_the_same_edges():
    """Given "the United Nations" for "United Nations", it is found at half, but not exactly."""
    names = schema(("org", "span"))
    final = [label("org", "span", {"start": 4, "end": 18})]
    said = [label("org", "span", {"start": 0, "end": 18})]
    assert evaluated(names, (final, said))["classes"][0]["f1"] == 1
    assert evaluated(names, (final, said), iou=1)["classes"][0]["f1"] == 0
    assert evaluated(names, (final, final), iou=1)["classes"][0]["f1"] == 1
    measures = {m["name"]: m["value"] for m in evaluated(names, (final, said))["measures"]}
    assert measures == {"overlap": pytest.approx(14 / 18), "exact": 0}
