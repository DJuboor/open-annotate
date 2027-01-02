"""What people said differently about one task, as questions that a reviewer can settle."""

import uuid
from typing import Any

from openannotate_server.disputes import Dispute, disputes_in
from openannotate_server.labels import LabelSchema
from openannotate_server.models import new_id
from tests.test_quality import answer, label
from tests.world import CARS, World, box

ANN, BEN, CEM = (uuid.UUID(int=i) for i in (1, 2, 3))


def found(schema: dict[str, Any], *sets: list[dict[str, Any]], limit: float = 0.7) -> list[Dispute]:
    """Return what Ann, Ben and Cem said differently."""
    people = dict(zip((ANN, BEN, CEM), sets, strict=False))
    return disputes_in(people, set(people), LabelSchema.model_validate(schema), limit)


def briefly(disputes: list[Dispute]) -> list[tuple[Any, ...]]:
    """Return what each is about, and who said what."""
    names = {ANN: "Ann", BEN: "Ben", CEM: "Cem"}
    said = [[(" ".join(names[i] for i in v.by), v.value) for v in d.said] for d in disputes]
    return [(d.about, d.name or d.class_id, *v) for d, v in zip(disputes, said, strict=True)]


def link(relation: str, source: dict[str, Any], target: dict[str, Any]) -> dict[str, Any]:
    """Return a relation between two labels."""
    ends = {"source": source["id"], "target": target["id"]}
    return {"id": str(new_id()), "class_id": relation, "kind": "relation", "data": ends}


def turn(who: str, start: int, end: int, text: str | None = None) -> dict[str, Any]:
    """Return a stretch of time."""
    data = {"start_ms": start, "end_ms": end} | ({"text": text} if text else {})
    return {"id": str(new_id()), "class_id": who, "kind": "segment", "data": data}


async def test_a_reviewer_gets_each_thing_that_two_people_differ_about(world: World):
    """Given two people and a reviewer, each difference names the labels and who said what.

    Whoever labels does not get to know what others said, and where all agree there is nothing.
    """
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    rita = await world.person("reviewer", "Rita")
    project = await world.project(ann, ben, rita, images=2, labels_per_item=2)
    mine = [box(0), box(300), box(600, attributes={"occluded": True}), box(900), answer(True)]
    theirs = [box(300, class_id="person"), box(601), box(912), answer(False)]
    task_id = await label(ann, project, *mine)
    assert await label(ben, project, *theirs) == task_id
    path = f"/tasks/{task_id}/disputes"
    await ann.get(path, expect=404)

    space = await rita.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert space["task"]["id"] == task_id
    whose = {o["user"]["name"]: o["assignment_id"] for o in space["others"]}
    disputes = {d["about"]: d for d in await rita.get(path)}
    said = {
        about: [([n for n in whose if whose[n] in v["by"]], v["value"]) for v in d["said"]]
        for about, d in disputes.items()
    }
    assert said == {
        "there": [(["Ann"], "car"), (["Ben"], None)],
        "class": [(["Ann"], "car"), (["Ben"], "person")],
        "attribute": [(["Ann"], True), (["Ben"], False)],
        "place": [(["Ann"], None), (["Ben"], None)],
        "answer": [(["Ann"], True), (["Ben"], False)],
    }
    assert disputes["there"]["labels"] == {whose["Ann"]: [mine[0]["id"]]}
    assert disputes["class"]["labels"] == {
        whose["Ann"]: [mine[1]["id"]],
        whose["Ben"]: [theirs[0]["id"]],
    }
    assert disputes["attribute"]["name"] == "occluded"

    for person in (ann, ben):
        same = await label(person, project, box(1), answer(True))
    assert await rita.get(f"/tasks/{same}/disputes") == []


def test_most_people_come_first_and_loose_outlines_are_a_choice():
    """Given three people, what two of them said is first, and boxes far apart are two things."""
    a = [box(0), box(300), box(600)]
    b = [box(0, class_id="person"), box(300), box(600)]
    c = [box(0, class_id="person"), box(308), box(1000)]
    assert briefly(found(CARS, a, b, c)) == [
        ("class", "person", ("Ben Cem", "person"), ("Ann", "car")),
        ("there", "car", ("Ann Ben", "car"), ("Cem", None)),
        ("there", "car", ("Ann Ben", None), ("Cem", "car")),
    ]
    assert briefly(found(CARS, a, b, c, limit=0.9))[1] == (
        "place",
        "car",
        ("Ann Ben", None),
        ("Cem", None),
    )


def test_things_come_in_the_order_in_which_the_eye_goes_over_them():
    """Given boxes that Ann drew in any order, a page is asked about from top to bottom.

    One page comes after the other, and in a picture it goes from left to right.
    """

    def asked(boxes: list[dict[str, Any]]) -> list[int]:
        ids = [one["id"] for one in boxes]
        return [ids.index(d.labels[ANN][0]) for d in found(CARS, boxes, [])]

    places = [box(600, 300), box(10, 500), box(300, 10)]
    assert asked(places) == [1, 2, 0]
    for page, one in zip((0, 1, 0), places, strict=True):
        one["data"]["page"] = page
    assert asked(places) == [2, 0, 1]


def test_rounding_does_not_decide_who_comes_first():
    """Given two loose boxes, whoever comes first does so, and not who is 1e-16 more like both."""
    (place,) = found(CARS, [box(14.1, 0.1)], [box(0.1, 0.1)])
    assert briefly([place]) == [("place", "car", ("Ann", None), ("Ben", None))]


def test_where_all_are_like_one_of_them_there_is_no_other_place_to_choose():
    """Given two people on both sides of a third, who is close enough to each, nothing is asked."""
    assert found(CARS, [box(0)], [box(6)], [box(12)]) == []


def test_whoever_follows_a_thing_for_a_shorter_time_differs_in_when_and_not_in_where():
    """Given two people who follow a car alike, and one who stops early, the time is asked.

    So it is with boxes that lie a little apart, as boxes do that are drawn by hand. Where these
    differ more than the times, it is about the place.
    """

    def followed(last: int, x: int = 0) -> dict[str, Any]:
        keyframes = [
            {"frame": 0, "shape": box(x)["data"]},
            {"frame": 9, "shape": box(x + 90)["data"]},
        ]
        return box(0) | {"data": {"keyframes": keyframes, "end_frame": last}}

    who = ("Ann Ben", None), ("Cem", None)
    for other, name in (
        (followed(30), "when"),
        (followed(30, x=12), "when"),
        (followed(75, x=20), "car"),
    ):
        one = found(CARS, [followed(80)], [followed(80)], [other])
        assert briefly(one) == [("place", name, *who)]


def test_what_only_somebody_was_asked_is_no_difference():
    """Given a question that only those who say yes get, its answer waits for that one."""
    schema = {
        "questions": [
            {"id": "hurt", "title": "Anybody hurt?", "type": "boolean"},
            {
                "id": "who",
                "title": "Who?",
                "type": "text",
                "show_if": {"field": "hurt", "any_of": [True]},
            },
        ]
    }
    yes, no = [answer(True, "hurt"), answer("A man", "who")], [answer(False, "hurt")]
    assert briefly(found(schema, yes, no)) == [("answer", "hurt", ("Ann", True), ("Ben", False))]
    both = briefly(found(schema, yes, [answer(True, "hurt")]))
    assert both == [("answer", "who", ("Ann", "A man"), ("Ben", None))]


SPEECH = {
    "classes": [
        {"id": "people", "name": "People", "color": "#000000", "kinds": []}
        | {"interchangeable": True},
        *(
            {"id": f"s{i}", "name": f"Speaker {i}", "color": "#000000", "parent": "people"}
            | {"kinds": ["segment"]}
            for i in (1, 2, 3)
        ),
    ]
}


def test_speech_differs_in_who_speaks_and_in_words_but_not_in_where_it_is_cut():
    """Given other numbers and other cuts, a missing turn, a word and a voice are differences."""
    a = [
        turn("s1", 0, 4000, "Hello there, how are you?"),
        turn("s2", 4200, 8000, "Fine, thanks."),
        turn("s1", 9000, 9400, "Mhm"),
        turn("s1", 10_000, 12_000, "their car"),
        turn("s2", 13_000, 15_000, "Who said that"),
    ]
    b = [
        turn("s2", 0, 2000, "hello there"),
        turn("s2", 2000, 4100, "how are you"),
        turn("s1", 4300, 8000, "fine thanks"),
        turn("s2", 10_100, 12_000, "there car"),
        turn("s2", 13_100, 15_000, "Who said that?"),
    ]
    disputes = found(SPEECH, a, b)
    assert briefly(disputes) == [
        ("there", "s1", ("Ann", "s1"), ("Ben", None)),
        ("words", "s1", ("Ann", "their car"), ("Ben", "there car")),
        ("class", "s2", ("Ann", "s2"), ("Ben", "s1")),
    ]
    longer = [turn("s1", 0, 4000, "Hello there, how is she?"), *a[1:]]
    (words, *_) = found(SPEECH, longer, b)
    assert words.labels == {ANN: [longer[0]["id"]], BEN: [b[0]["id"], b[1]["id"]]}
    late = [*a[:4], turn("s2", 13_800, 15_000, "Who said that")]
    assert [(d.about, d.class_id) for d in found(SPEECH, a, late)] == [("place", "s2")]


def test_equal_parts_differ_in_stretches():
    """Given a night in half minutes, each stretch with the same two stages is one question."""
    stages = [
        {"id": i, "name": i, "color": "#000000", "kinds": ["segment"], "part_ms": 30_000}
        for i in ("wake", "light", "deep")
    ]
    a = [turn("wake", 0, 60_000), turn("light", 60_000, 150_000), turn("deep", 150_000, 190_000)]
    b = [turn("wake", 0, 90_000), turn("deep", 90_000, 180_000)]
    disputes = found({"classes": stages}, a, b)
    assert [(d.time_ms, *((v.value) for v in d.said)) for d in disputes] == [
        ((60_000, 90_000), "light", "wake"),
        ((90_000, 150_000), "light", "deep"),
        ((180_000, 190_000), "deep", None),
    ]


def test_relations_differ_by_what_they_join():
    """Given the same four boxes, another relation is one question, and so is who is who.

    That four things are one in place of two and two is one question, and not one for each pair.
    """
    relations = [
        {"id": i, "name": i, "means": m}
        for i, m in (
            ("tows", "link"),
            ("hits", "link"),
            ("is", "same"),
            ("next", "order"),
        )
    ]
    schema = CARS | {"relations": relations}
    a, b = ([box(300 * i) for i in range(4)] for _ in range(2))
    (one,) = found(
        schema,
        [*a, link("tows", a[0], a[1]), link("tows", a[1], a[2])],
        [*b, link("hits", b[0], b[1]), link("tows", b[1], b[2])],
    )
    assert briefly([one]) == [("relation", "tows", ("Ann", "tows"), ("Ben", "hits"))]
    assert one.joins == [{ANN: [a[i]["id"]], BEN: [b[i]["id"]]} for i in (0, 1)]
    same = found(
        schema,
        [*a, link("is", a[0], a[1]), link("is", a[1], a[2]), link("is", a[2], a[3])],
        [*b, link("is", b[0], b[2]), link("is", b[1], b[3])],
    )
    assert briefly(same) == [("relation", "is", ("Ann", "is"), ("Ben", None))]
    order = found(
        schema,
        [*a, link("next", a[0], a[1]), link("next", a[1], a[2])],
        [*b, link("next", b[1], b[0]), link("next", b[0], b[2])],
    )
    assert briefly(order) == [("order", "next", ("Ann", None), ("Ben", None))]
    assert order[0].labels == {ANN: [one["id"] for one in a], BEN: [one["id"] for one in b]}


def test_what_a_thing_is_joined_with_comes_along():
    """Given a box that only Ann has, it is told what she joined it with, in the labels of both."""
    schema = CARS | {"relations": [{"id": "tows", "name": "tows"}]}
    a, b = [box(0), box(300)], [box(0)]
    (there,) = found(schema, [*a, link("tows", a[1], a[0])], b)
    (tows,) = there.links
    assert (there.about, tows.class_id, tows.by) == ("there", "tows", [ANN])
    assert tows.source == {ANN: [a[1]["id"]]}
    assert tows.target == {ANN: [a[0]["id"]], BEN: [b[0]["id"]]}


def test_labels_of_one_suggestion_can_be_two_things():
    """Given a suggestion that one of two moved to another car, its id does not make it the same."""
    suggested = box(0)
    elsewhere = suggested | {"data": {"x": 500, "y": 10, "w": 50, "h": 50}}
    again = box(1)
    (there,) = found(CARS, [suggested], [elsewhere, again])
    assert (there.about, there.labels) == ("there", {BEN: [suggested["id"]]})
