"""Moving over from Label Studio and back, and from Argilla."""

import json
from dataclasses import replace
from datetime import UTC, datetime
from xml.etree import ElementTree as ET

import numpy as np
import pytest

from openannotate_server import geometry
from openannotate_server.formats import label_studio_masks
from openannotate_server.formats.base import LabelSource, describe
from openannotate_server.formats.label_studio_config import schema_from_config
from openannotate_server.labels import Kind
from tests.formats_help import answer, fitted, given, label, read, record, write
from tests.test_moving import packed
from tests.world import World

SCENE = {
    "classes": [
        {
            "id": "car",
            "name": "Car",
            "color": "#2563EB",
            "kinds": ["bbox", "polygon", "mask"],
            "attributes": [
                {"id": "parked", "name": "Parked?", "type": "boolean"},
                {"id": "make", "name": "Make", "type": "select"}
                | {"options": [{"id": "vw", "name": "Volkswagen"}]},
                {"id": "plate", "name": "Plate", "type": "text"},
            ],
        },
        {
            "id": "person",
            "name": "Person",
            "color": "#F97316",
            "kinds": ["keypoints"],
            "skeleton": {
                "points": [{"id": "nose", "name": "Nose"}, {"id": "l_eye", "name": "Left eye"}],
                "edges": [["nose", "l_eye"]],
            },
        },
    ],
    "questions": [
        {"id": "blurry", "title": "Is it blurry?", "type": "boolean", "explain": True},
        {"id": "stars", "title": "Quality", "type": "rating"},
        {"id": "weather", "title": "Weather", "type": "multiselect"}
        | {"options": [{"id": "sun", "name": "Sunny"}, {"id": "wind", "name": "Windy"}]},
        {"id": "note", "title": "Notes", "type": "text"},
        {"id": "count", "title": "How many?", "type": "number", "min": 0, "max": 9},
    ],
    "relations": [{"id": "behind", "name": "is behind"}],
}


def _close(found, wanted) -> bool:
    """Compare labels whose numbers went through percent and back."""
    if isinstance(wanted, dict):
        return found.keys() == wanted.keys() and all(_close(found[k], wanted[k]) for k in wanted)
    if isinstance(wanted, list | tuple):
        same = len(found) == len(wanted)
        return same and all(_close(a, b) for a, b in zip(found, wanted, strict=True))
    return found == pytest.approx(wanted) if isinstance(wanted, float) else found == wanted


def _round_trip(before, schema):
    """Write a record, read it back, and return the archive, the item and its warnings."""
    out = write("label_studio", schema, before)
    [item], warnings = read("label_studio", out.folder / "tasks.json", "tasks.json")
    assert item.key == before.item.key
    assert not warnings
    [task] = json.loads(out.text("tasks.json"))
    tags = {e.get("name"): e for e in ET.fromstring(out.text("labeling_config.xml")).iter()}
    for result in task["annotations"][0]["result"]:
        if result["type"] != "relation":  # Label Studio drops what does not name one of its tags
            shown = result["to_name"]
            assert shown in tags and shown in tags[result["from_name"]].get("toName").split(",")
    return out, item


def test_images_come_back_the_same():
    """Given every shape, attributes, answers and a relation, a round trip changes nothing."""
    bitmap = np.zeros((480, 640), bool)
    bitmap[10:20, 30:50] = True
    details = {"attributes": {"parked": True, "make": "vw", "plate": "ABC"}, "confidence": 0.75}
    car = label("bbox", "car", details, x=100.0, y=50.0, w=200.0, h=100.0, r=30.0)
    path = label("polygon", "car", rings=[[[1.0, 2.0], [30.0, 4.0], [5.0, 60.0]]])
    before = record(
        "image",
        car,
        path,
        label("mask", "car", **geometry.encode(bitmap)),
        label("keypoints", "person", points={"nose": [10.0, 20.0, 2], "l_eye": [12.0, 18.0, 2]}),
        label("relation", "behind", source=str(car.id), target=str(path.id)),
        answer("blurry", True, note="Shaky"),
        answer("stars", 4),
        answer("weather", ["sun", "wind"]),
        answer("note", "ok"),
        answer("count", 2),
        key="street/1.jpg",
        uri="https://example.com/1.jpg",
        width=640,
        height=480,
    )
    _, item = _round_trip(before, SCENE)
    found = fitted(item, SCENE)
    relation = next(f for f in found if f[0] == "behind")
    assert relation[1] == {"source": str(item.labels[0].id), "target": str(item.labels[1].id)}
    wanted = [g for g in given(before, SCENE) if g[0] != "behind"]
    found.remove(relation)
    assert len(found) == len(wanted)
    assert all(_close(list(f), list(w)) for f, w in zip(found, wanted, strict=True))
    assert item.labels[0].confidence == 0.75


def test_a_turned_box_is_placed_by_its_corner():
    """Given a box turned by 90 degrees, Label Studio wants where its top left corner went."""
    turned = label("bbox", "car", x=100, y=50, w=200, h=100, r=90)  # center 200, 100
    before = record("image", turned, width=400, height=200, uri="https://example.com/1.jpg")
    out = write("label_studio", SCENE, before)
    [task] = json.loads(out.text("tasks.json"))
    value = task["annotations"][0]["result"][0]["value"]
    # The corner turns to 50 right of the center and 100 above it: 250, 0.
    assert value["rectanglelabels"] == ["Car"]
    assert (value["x"], value["y"]) == pytest.approx((62.5, 0), abs=1e-9)
    assert (value["width"], value["height"], value["rotation"]) == (50, 50, 90)


def test_brush_masks_match_those_of_label_studio():
    """Given a small mask, the bytes are those that brush.mask2rle of their SDK gives."""
    bitmap = np.array([[0, 0, 0, 0], [0, 1, 1, 0], [0, 0, 1, 0]], bool)
    theirs = [0, 0, 0, 48, 57, 27, 254, 19, 0, 159, 254, 216, 4, 127, 241, 128, 0]
    assert label_studio_masks.encode(bitmap) == theirs
    assert (label_studio_masks.decode(theirs, 4, 3) == bitmap).all()
    noise = np.random.default_rng(1).random((61, 83)) > 0.5
    assert (label_studio_masks.decode(label_studio_masks.encode(noise), 83, 61) == noise).all()
    with pytest.raises(ValueError, match="does not cover 3 by 3"):
        label_studio_masks.decode(theirs, 3, 3)


def test_a_polygon_with_a_hole_becomes_a_mask():
    """Given a ring in a ring, the pixels are kept and the change is reported."""
    rings = [[[0, 0], [10, 0], [10, 10], [0, 10]], [[4, 4], [6, 4], [6, 6], [4, 6]]]
    shape = label("polygon", "car", rings=rings)
    before = record("image", shape, width=20, height=20, uri="https://example.com/1.jpg")
    out, item = _round_trip(before, SCENE)
    assert geometry.area("mask", item.labels[0].data) == 96
    assert any("became a mask" in w for w in out.warnings)


PEOPLE = {
    "classes": [{"id": "who", "name": "Who", "color": "#2563EB", "kinds": ["span"]}],
    "relations": [{"id": "knows", "name": "knows"}],
}


def test_offsets_count_utf16_units_there_and_code_points_here():
    """Given an emoji before a name, the offsets move by one, and come back."""
    text = "👋🏽 Hi Ann and Bo"
    before = record("text", label("span", "who", start=6, end=9), content={"text": text})
    out, item = _round_trip(before, PEOPLE)
    [task] = json.loads(out.text("tasks.json"))
    value = task["annotations"][0]["result"][0]["value"]
    assert value == {"start": 8, "end": 11, "text": "Ann", "labels": ["Who"]}
    units = text.encode("utf-16-le")
    assert units[16:22].decode("utf-16-le") == "Ann"
    assert fitted(item, PEOPLE) == given(before, PEOPLE)
    # Predictions made in Python count code points. The text next to them shows it.
    value |= {"start": 6, "end": 9}
    [item], _ = read("label_studio", json.dumps(task))
    assert item.labels[0].data == {"start": 6, "end": 9}


def test_audio_and_video_come_back_the_same():
    """Given a transcript, and a car that hides for a while, both survive."""
    schema = {
        "classes": [
            {"id": "speech", "name": "Speech", "color": "#2563EB", "kinds": ["segment"]},
            {"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["bbox"]},
        ]
    }
    said = label("segment", "speech", start_ms=250, end_ms=1000, text="hello")
    before = record("audio", said, key="a.wav", uri="https://example.com/a.wav", duration_ms=2000)
    _, item = _round_trip(before, schema)
    assert fitted(item, schema) == given(before, schema)

    def shape(x: float) -> dict:
        return {"x": x, "y": 10.0, "w": 20.0, "h": 30.0, "r": 0}

    keyframes = [
        {"frame": 0, "shape": shape(10.0)},
        {"frame": 5, "shape": shape(50.0)},
        {"frame": 9, "shape": shape(50.0), "hidden": True},
        {"frame": 20, "shape": shape(70.0)},
    ]
    track = label("bbox", "car", keyframes=keyframes, end_frame=30)
    timed = label("segment", "speech", start_ms=1000, end_ms=2000)
    size = {"width": 100, "height": 200, "fps": 25, "uri": "https://example.com/a.mp4"}
    before = record("video", track, timed, key="a.mp4", **size)
    out, item = _round_trip(before, schema)
    [task] = json.loads(out.text("tasks.json"))
    sequence = task["annotations"][0]["result"][0]["value"]["sequence"]
    assert [(k["frame"], k["enabled"]) for k in sequence] == [
        (1, True),
        (6, True),
        (9, False),  # the last frame it can be seen in, counted from 1
        (21, True),
        (31, False),
    ]
    found, wanted = fitted(item, schema), given(before, schema)
    for frame in (0, 3, 5, 8, 9, 15, 20, 30, 31):
        seen = [geometry.shape_at(labels[0][1], frame) for labels in (found, wanted)]
        assert (seen[0] is None) == (seen[1] is None), frame
        assert seen[0] is None or _close(seen[0][0], seen[1][0]), frame
    assert found[1] == wanted[1]


CHAT_SCHEMA = {
    "classes": PEOPLE["classes"],
    "questions": [
        {"id": "better", "title": "Better?", "type": "preference", "explain": True},
        {"id": "order", "title": "Order", "type": "ranking"},
        {"id": "true", "title": "True?", "type": "boolean", "scope": "response"},
        {"id": "useful", "title": "Useful?", "type": "rating", "scope": "context"},
        {"id": "polite", "title": "Polite?", "type": "boolean", "scope": "message"},
    ],
}


def test_chats_come_back_with_every_answer_in_place():
    """Given answers about messages, responses and sources, each keeps what it is about."""
    content = {
        "messages": [
            {"role": "user", "content": "🙂 Who is Ann?"},
            {"role": "assistant", "content": "One moment"},
        ],
        "responses": [
            {"id": "x", "content": "Ann is a friend.", "model": "secret-1"},
            {"id": "y", "content": "No idea."},
        ],
        "context": [{"text": "Ann knows Bo."}],
    }
    before = record(
        "chat",
        label("span", "who", start=9, end=12, target="messages/0"),
        label("span", "who", start=0, end=3, target="responses/x"),
        answer("better", -2, note="It answers"),
        answer("order", [["x"], ["y"]]),
        answer("true", True, "responses/x"),
        answer("true", False, "responses/y"),
        answer("useful", 5, "context/0"),
        answer("polite", True, "messages/1"),
        content=content,
    )
    out, item = _round_trip(before, CHAT_SCHEMA)
    assert fitted(item, CHAT_SCHEMA) == given(before, CHAT_SCHEMA)
    assert item.content["responses"][1] == {"id": "y", "content": "No idea."}
    assert "secret-1" not in out.text("tasks.json"), "Label Studio shows data to annotators"
    names = [e.get("name") for e in ET.fromstring(out.text("labeling_config.xml")).iter()]
    assert {"true__response_1", "true__response_2", "useful__context_1"} <= set(names)


def test_predictions_keep_the_version_of_their_model():
    """Given suggestions next to the final labels, they become predictions."""
    final = label("span", "who", start=0, end=3)
    guess = label("span", "who", {"confidence": 0.5}, start=4, end=5)
    people = LabelSource([label("span", "who", start=0, end=1)], stage="annotate", user="a@b.c")
    model = LabelSource([guess], stage="suggest", origin="tagger-2")
    before = record("text", final, content={"text": "Ann B"}, everybody=[people, model])
    [task] = json.loads(write("label_studio", PEOPLE, before).text("tasks.json"))
    assert [a["result"][0]["value"]["text"] for a in task["annotations"]] == ["A"]
    [prediction] = task["predictions"]
    assert (prediction["model_version"], prediction["score"]) == ("tagger-2", 0.5)
    assert prediction["result"][0]["value"]["text"] == "B"


def _task(schema, before) -> dict:
    """Return the one task that is written for a record."""
    [task] = json.loads(write("label_studio", schema, before).text("tasks.json"))
    return task


def test_what_each_person_said_is_an_annotation():
    """Given two people, one who skipped and a reviewer who changed a name, all are in the task."""

    def said(start: int, end: int, **more) -> LabelSource:
        return LabelSource([label("span", "who", start=start, end=end)], "annotate", **more)

    ann = said(0, 3, user="ann@example.com", active_ms=1500, submitted_at="2026-01-05T09:00:00Z")
    four, bo = said(4, 5, user="User 4"), said(4, 6, user="Bo Lind")
    skipped = LabelSource([], "annotate", user="cy@example.com", is_skipped=True)
    review = LabelSource(
        [label("span", "who", start=0, end=6)], "review", user="di@example.com", is_final=True
    )
    everybody = [ann, four, bo, skipped, review]
    before = record("text", *review.labels, content={"text": "Ann Bo"}, everybody=everybody)
    out = write("label_studio", PEOPLE, before)
    [task] = json.loads(out.text("tasks.json"))
    made = task["annotations"]
    assert [a.get("completed_by") for a in made] == [
        {"email": "ann@example.com"},
        4,  # as the file that the name is from had it
        None,  # Label Studio refuses the whole file for a person it does not know
        {"email": "cy@example.com"},
        {"email": "di@example.com"},
    ]
    assert task["meta"] == {"completed_by": [None, None, "Bo Lind", None, None]}
    assert [a["was_cancelled"] for a in made] == [False, False, False, True, False]
    assert [a["ground_truth"] for a in made] == [False, False, False, False, True]
    assert (made[0]["lead_time"], made[0]["created_at"]) == (1.5, "2026-01-05T09:00:00Z")
    assert any(w.startswith("Invite the people who labeled") for w in out.warnings)
    # A reviewer who took what somebody said adds nothing, and says that it is right.
    taken = LabelSource([label("span", "who", start=4, end=5)], "review", is_final=True)
    before = record("text", *taken.labels, content={"text": "Ann B"}, everybody=[ann, four, taken])
    assert [a["ground_truth"] for a in _task(PEOPLE, before)["annotations"]] == [False, True]
    # Nobody decided when the task finished by itself.
    alone = LabelSource(ann.labels, "annotate", user="ann@example.com", is_final=True)
    before = record("text", *ann.labels, content={"text": "Ann B"}, everybody=[alone, four])
    assert [a["ground_truth"] for a in _task(PEOPLE, before)["annotations"]] == [False, False]


def test_an_item_that_nobody_opened_has_no_annotation():
    """Given an item to label, an annotation would say that somebody found nothing in it."""
    assert _task(PEOPLE, record("text", content={"text": "Ann"}))["annotations"] == []


def test_origin_says_whether_a_model_or_a_person_made_a_label():
    """Given labels of people, kept suggestions and corrected ones, Label Studio's words say it."""

    def span(end: int, **more):
        return label("span", "who", more, start=0, end=end)

    kept, taken = span(1, source="model"), span(2, source="model")
    suggested = LabelSource([kept, taken], "suggest", origin="tagger")
    accepted = replace(taken, edited=True)  # somebody clicked that it is right
    corrected = span(3, source="model", edited=True)
    labels = [span(4), span(5, source="import"), kept, accepted, corrected]
    ann = LabelSource(labels, "annotate", user="ann@example.com")
    everybody = [suggested, ann]
    task = _task(PEOPLE, record("text", content={"text": "Ann Bo"}, everybody=everybody))
    assert [r["origin"] for r in task["annotations"][0]["result"]] == [
        "manual",
        "manual",
        "prediction",
        "prediction",
        "prediction-changed",
    ]


def test_boxes_are_called_as_in_the_templates_of_label_studio_and_questions_by_their_id():
    """Given shapes, the first kind has the usual name, also when others come later."""

    def names(classes: list[list[str]], questions: list[tuple[str, str]]) -> list[str]:
        schema = {
            "classes": [
                {"id": f"c{n}", "name": f"C{n}", "color": "#2563EB", "kinds": kinds}
                for n, kinds in enumerate(classes)
            ],
            "questions": [
                {"id": id_, "title": id_, "type": type_}
                | ({"options": [{"id": "a", "name": "A"}]} if type_ == "select" else {})
                for id_, type_ in questions
            ],
        }
        size = {"width": 9, "height": 9, "uri": "https://a.b/c.jpg"}
        out = write("label_studio", schema, record("image", **size))
        root = ET.fromstring(out.text("labeling_config.xml"))
        return [e.get("name") for e in root.iter() if e.get("toName")]

    one = names([["bbox"]], [("quality", "select"), ("remark", "text")])
    assert one == ["label", "quality", "remark"]
    more = names([["bbox"], ["polygon"]], [("quality", "select"), ("light", "select")])
    assert more == ["label", "polygon", "mask", "quality", "light"]
    assert names([["polygon"]], []) == ["label", "mask"]
    # A name that a question has already is not given a second time.
    assert names([["bbox"]], [("label", "text")]) == ["bbox", "label"]


def test_metadata_becomes_columns_of_the_data():
    """Given metadata, it is where Label Studio shows it, unless the task needs that name."""
    about = {"camera": "gate", "lux": 3, "text": "a note", "page": "https://a.b/c"}
    before = record("text", content={"text": "Ann"}, metadata=about)
    out, item = _round_trip(replace(before, completed_at="2026-01-05T09:00:00Z"), PEOPLE)
    [task] = json.loads(out.text("tasks.json"))
    assert task["data"] == {"key": "one", "text": "Ann", "camera": "gate", "lux": 3}
    assert task["meta"] == {"text": "a note", "page": "https://a.b/c"}
    assert (item.content, item.metadata) == ({"text": "Ann"}, about)


def test_an_address_beside_what_people_labeled_is_metadata():
    """Given the page that a text or a picture is from, neither is taken for a file at that page."""
    page = "https://example.com/reviews/12"
    chosen = {"type": "choices", "from_name": "tone", "value": {"choices": ["good"]}}
    task = {"id": 3, "data": {"page": page, "text": "Great phone"}, "annotations": []}
    [open_task], _ = read("label_studio", json.dumps([task]))
    results = [chosen | {"to_name": "text"}]
    [labeled], _ = read("label_studio", json.dumps([task | {"annotations": [{"result": results}]}]))
    for item in (open_task, labeled):
        assert (item.key, item.content, item.uri) == ("3", {"text": "Great phone"}, None)
        assert item.metadata == {"page": page}
    data = {"text": "A dog", "page": page, "image": "/data/upload/3/1a2b3c4d-dog.jpg"}
    task = {"id": 4, "data": data, "annotations": [{"result": [chosen | {"to_name": "image"}]}]}
    [picture], _ = read("label_studio", json.dumps([task]))
    assert (picture.key, picture.content, picture.uri) == ("dog.jpg", None, None)
    assert picture.metadata == {"text": "A dog", "page": page}


# --- Samples from the documentation of Label Studio --------------------------------------


def test_predictions_that_are_not_used_are_counted():
    """Given a prediction beside an annotation, and two of another task, the newest one is used."""
    made = {"result": [{"type": "choices", "from_name": "a", "value": {"choices": ["x"]}}]}
    tasks = [
        {"id": 1, "data": {"text": "One"}, "annotations": [made], "predictions": [made]},
        {"id": 2, "data": {"text": "Two"}, "predictions": [made, made]},
    ]
    (one, two), warnings = read("label_studio", json.dumps(tasks))
    assert (one.is_suggested, two.is_suggested) == (False, True)
    assert describe(warnings) == [
        "Left out 1 prediction of tasks that people labeled",
        "Left out 1 prediction of tasks that have a newer one",
    ]


def test_the_documented_image_task_is_read():
    """Given their task with boxes and a choice, sizes and answers are right."""
    size = {"original_width": 600, "original_height": 403, "image_rotation": 0}
    box = {"rotation": 0, "x": 4.98, "y": 12.82, "width": 32.52, "height": 44.91}
    task = {
        "data": {"image": "/static/samples/sample.jpg"},
        "predictions": [
            {
                "model_version": "one",
                "score": 0.5,
                "result": [
                    {
                        "id": "result1",
                        "type": "rectanglelabels",
                        "from_name": "label",
                        "to_name": "image",
                        **size,
                        "value": box | {"rectanglelabels": ["Airplane"]},
                    },
                    {
                        "id": "result3",
                        "type": "choices",
                        "from_name": "choice",
                        "to_name": "image",
                        "value": {"choices": ["Airbus"]},
                    },
                ],
            }
        ],
    }
    [item], _ = read("label_studio", json.dumps([task]))
    assert (item.key, item.content) == ("/static/samples/sample.jpg", None)
    assert (item.size, item.relative) == ((600, 403), False)
    plane, maker = item.labels
    assert (plane.class_name, plane.confidence) == ("Airplane", 0.5)
    assert _close(plane.data, {"x": 29.88, "y": 51.6646, "w": 195.12, "h": 180.9873, "r": 0})
    assert (maker.class_name, maker.data) == ("choice", {"value": ["Airbus"]})


def test_boxes_without_a_size_are_shares_of_the_image():
    """Given their first example, which has no size, the import scales the box."""
    value = {"height": 10.0, "rectanglelabels": ["Moonwalker"], "rotation": 0}
    value |= {"width": 12.5, "x": 50.0, "y": 25.0}
    result = {"from_name": "tag", "id": "Dx_aB91ISN", "source": "$image", "to_name": "img"}
    result |= {"type": "rectanglelabels", "value": value}
    old = {"result": [], "was_cancelled": False, "completed_by": {"email": "ann@example.com"}}
    old |= {"created_at": "2026-01-05T09:00:00Z", "lead_time": 1.5}
    skipped = {"result": [result, result], "was_cancelled": True}
    task = {
        "id": 1,
        "data": {"image": "/data/upload/83/1a2b3c4d-my%20cat.jpg"},
        "annotations": [old, {"result": [result], "completed_by": 7}, skipped],
    }
    [item], warnings = read("label_studio", json.dumps(task))
    assert (item.key, item.relative) == ("my cat.jpg", True)
    assert item.labels[0].data == {"x": 0.5, "y": 0.25, "w": 0.125, "h": 0.1, "r": 0}
    assert not warnings
    ann, seven = item.everybody
    assert (ann.who, ann.labels, ann.active_ms) == ("ann@example.com", [], 1500)
    assert ann.submitted_at == datetime(2026, 1, 5, 9, tzinfo=UTC)
    assert (seven.who, seven.labels) == ("User 7", item.labels)


def test_one_region_in_several_results_is_one_label():
    """Given a shape, its label and what was written about it, as OCR projects have them."""
    shape = {"x": 10, "y": 20, "width": 30, "height": 40, "rotation": 0}
    shared = {"id": "bb1", "to_name": "image", "original_width": 200, "original_height": 100}
    results = [
        shared | {"from_name": "bbox", "type": "rectangle", "value": shape},
        shared
        | {"from_name": "label", "type": "labels", "value": shape | {"labels": ["Handwriting"]}},
        shared
        | {
            "from_name": "transcription",
            "type": "textarea",
            "value": shape | {"text": ["Roasted beans"]},
        },
        {"id": "e1", "from_name": "ellipse", "to_name": "image", "type": "ellipse"}
        | {"original_width": 200, "original_height": 100}
        | {"value": {"x": 50, "y": 50, "radiusX": 10, "radiusY": 20, "rotation": 0}},
        {"type": "relation", "from_id": "bb1", "to_id": "e1", "direction": "left"},
    ]
    task = {"id": 7, "data": {"ocr": "s3://scans/7.png"}, "annotations": [{"result": results}]}
    [item], warnings = read("label_studio", json.dumps([task]))
    text, ellipse, link = item.labels
    assert (text.class_name, text.kind) == ("Handwriting", Kind.BBOX)
    assert text.data == {"x": 20, "y": 20, "w": 60, "h": 40, "r": 0}
    assert text.attributes == {"transcription": ["Roasted beans"]}
    assert (ellipse.class_name, ellipse.kind) == ("ellipse", Kind.POLYGON)
    assert geometry.area("polygon", ellipse.data) == pytest.approx(np.pi * 20 * 20, rel=0.01)
    assert (link.class_name, link.data["source"]) == ("relation", str(ellipse.id))
    assert warnings == {"Ellipses became polygons": 1}


def test_dialogues_taxonomies_and_comparisons_are_read():
    """Given a label across two paragraphs, a taxonomy and a choice of the left text."""
    paragraphs = [{"author": "Ann", "text": "👋 Hello"}, {"author": "Bo", "text": "Hi there"}]
    value = {"start": "0", "end": "1", "startOffset": 3, "endOffset": 2}
    results = [
        {"id": "a", "from_name": "tone", "to_name": "talk", "type": "paragraphlabels"}
        | {"value": value | {"paragraphlabels": ["Greeting"]}},
        {"id": "b", "from_name": "media", "to_name": "talk", "type": "taxonomy"}
        | {"value": {"taxonomy": [["Online", "Paywall", "NY Times"], ["Offline"]]}},
        {"id": "c", "from_name": "pw", "to_name": "t1,t2", "type": "pairwise"}
        | {"value": {"selected": "left"}},
        {"id": "d", "from_name": "rank", "to_name": "results", "type": "ranker"}
        | {"value": {"ranker": {"rank": ["mdn", "wiki", "blog"]}}},
    ]
    task = {"id": 3, "data": {"talk": paragraphs}, "annotations": [{"result": results}]}
    [item], warnings = read("label_studio", json.dumps([task]))
    assert item.content["messages"][0] == {"role": "user", "name": "Ann", "content": "👋 Hello"}
    first, second, media, better, order = item.labels
    assert first.data == {"start": 2, "end": 7, "target": "messages/0"}
    assert second.data == {"start": 0, "end": 2, "target": "messages/1"}
    assert media.data["value"] == ["Online / Paywall / NY Times", "Offline"]
    assert better.data["value"] == -2
    assert order.data["value"] == [["mdn"], ["wiki"], ["blog"]]
    assert len(warnings) == 1


def test_the_small_json_is_refused_with_advice():
    """Given JSON-MIN, which has no regions to rely on, the message says what to export."""
    with pytest.raises(ValueError, match="as JSON, not JSON-MIN"):
        read("label_studio", '[{"image": "https://example.com/a.jpg", "tag": []}]')


# --- Configurations ----------------------------------------------------------------------

CONFIG = """<View>
  <Header value="What do you see?"/>
  <Choices name="choice" toName="image" choice="multiple" required="true">
    <Choice value="Boeing" background="blue"/>
    <Choice value="Airbus" alias="AB" />
  </Choices>
  <Choices name="kind" toName="image" visibleWhen="choice-selected"
           whenTagName="choice" whenChoiceValue="Boeing">
    <Choice value="737"/><Choice value="747"/><Choice value="737"/>
  </Choices>
  <RectangleLabels name="label" toName="image">
    <Label value="Airplane" background="green"/>
    <Label value="小汽车" background="rgba(0, 0, 255, 0.5)"/>
  </RectangleLabels>
  <PolygonLabels name="outline" toName="image"><Label value="Airplane"/></PolygonLabels>
  <KeyPointLabels name="pose" toName="image">
    <Label value="nose"/><Label value="tail"/>
  </KeyPointLabels>
  <TextArea name="text" toName="image" perRegion="true" whenLabelValue="Airplane"/>
  <Taxonomy name="media" toName="image">
    <Choice value="Online"><Choice value="Free"/></Choice>
  </Taxonomy>
  <Rating name="stars" toName="image" maxRating="7"/>
  <Relations><Relation value="part of"/></Relations>
  <Repeater on="$pages"/>
  <Image name="image" value="$image"/>
</View>"""


def test_a_configuration_becomes_a_label_schema():
    """Given most tags for images, classes, questions and conditions are what one would build."""
    found = schema_from_config(CONFIG)
    schema = found.label_schema
    assert found.modality == "image"
    plane, car, pose = schema.classes
    assert (plane.id, plane.color, plane.kinds) == ("Airplane", "#008000", ["bbox", "polygon"])
    assert [(a.id, a.type) for a in plane.attributes] == [("text", "text")]
    assert (car.id, car.name, car.color, car.attributes) == ("class", "小汽车", "#0000FF", [])
    assert [p.id for p in pose.skeleton.points] == ["nose", "tail"]
    choice, kind, media, stars = schema.questions
    assert (choice.title, choice.type, choice.required) == ("What do you see?", "multiselect", True)
    assert [o.name for o in choice.options] == ["Boeing", "AB"], "results hold the alias"
    assert (kind.show_if.field, kind.show_if.any_of) == ("choice", ["Boeing"])
    assert [o.name for o in kind.options] == ["737", "747"], "a choice that is there twice is one"
    assert [o.name for o in media.options] == ["Online", "Online / Free"]
    assert (stars.type, stars.max) == ("rating", 7)
    assert [r.id for r in schema.relations] == ["part_of"]
    assert any("Repeater" in note for note in found.notes)


def test_config_says_that_ellipses_become_outlines():
    """Given ellipses, which no class can be marked with, a note says what they are now."""
    labels = '<EllipseLabels name="wheels" toName="i"><Label value="Wheel"/></EllipseLabels>'
    found = schema_from_config(f'<View><Image name="i" value="$image"/>{labels}</View>')
    assert found.label_schema.classes[0].kinds == ["polygon"]
    assert found.notes == ["'wheels' marks ellipses, which are outlines here"]


def test_yes_and_no_make_a_question_with_two_answers():
    """Given our own fields for a yes or no question, its reason is no question of its own."""
    choices = '<Choice value="Yes"/><Choice value="No"/></Choices>'
    found = schema_from_config(
        f'<View><Image name="i" value="$i"/><Choices name="ok" toName="i">{choices}'
        '<TextArea name="ok__reason" toName="i"/><TextArea name="why" toName="i" '
        'whenTagName="ok" whenChoiceValue="No" visibleWhen="choice-selected"/></View>'
    )
    ok, why = found.label_schema.questions
    assert (ok.id, ok.type) == ("ok", "boolean")
    assert (why.show_if.field, why.show_if.any_of) == ("ok", [False])


def test_headings_become_instructions_and_keys_are_named():
    """Given headings and keys, what people read comes along, and which keys are others now."""
    labels = "".join(
        f'<Label value="{name}" hotkey="{key}"/>'
        for name, key in (("Person", "p"), ("Bus", "2"), ("Car", "ctrl+c"))
    )
    found = schema_from_config(
        '<View><Header value="Mark everything in front of the gate"/><Header value="$title"/>'
        f'<Image name="i" value="$i"/><RectangleLabels name="l" toName="i">{labels}'
        '</RectangleLabels><Header value="How sharp is it?"/><Choices name="q" toName="i">'
        '<Choice value="Good"/><Choice value="Bad"/></Choices><Header>Then  save</Header></View>'
    )
    assert found.label_schema.questions[0].title == "How sharp is it?"
    assert found.instructions == "Mark everything in front of the gate\n\nThen save"
    assert found.keys == "Keys: Person is 1 here (it was P), Car 3 (Ctrl+C)"
    many = "".join(f'<Label value="C{n}" hotkey="{chr(97 + n)}"/>' for n in range(12))
    image = '<Image name="i" value="$i"/>'
    config = f'<RectangleLabels name="l" toName="i">{many}</RectangleLabels>'
    assert schema_from_config(f"<View>{image}{config}</View>").keys == (
        "Keys: the digits choose the classes that are used first, not C0 (A), C1 (B), C2 (C), "
        "C3 (D), C4 (E) and 7 more"
    )
    config = '<RectangleLabels name="l" toName="i"><Label value="A" hotkey="1"/></RectangleLabels>'
    assert schema_from_config(f"<View>{image}{config}</View>").keys is None


@pytest.mark.parametrize(
    ("config", "kinds", "modality"),
    [
        (
            '<View><Labels name="l" toName="t"><Label value="Person"/></Labels>'
            '<Text name="t" value="$text"/></View>',
            ["span"],
            "text",
        ),
        (
            '<View><Labels name="l" toName="a"><Label value="Voice"/></Labels><TextArea name="ta" '
            'toName="a" perRegion="true"/><Audio name="a" value="$audio"/></View>',
            ["segment"],
            "audio",
        ),
        (
            '<View><Rectangle name="r" toName="i"/><Brush name="b" toName="i"/><Labels name="l" '
            'toName="i"><Label value="Tea"/></Labels><Image name="i" value="$i"/></View>',
            ["bbox", "mask"],
            "image",
        ),
    ],
)
def test_labels_take_their_kind_from_what_they_are_about(config, kinds, modality):
    """Given the general Labels tag, the data or the shapes next to it decide."""
    found = schema_from_config(config)
    assert (found.label_schema.classes[0].kinds, found.modality) == (kinds, modality)
    assert not found.label_schema.questions


@pytest.mark.parametrize("schema", [SCENE, CHAT_SCHEMA])
def test_our_own_configuration_gives_the_schema_back(schema):
    """Given the configuration of an export, converting it finds the classes and questions."""
    modality = "image" if schema is SCENE else "chat"
    chat = {"content": {"messages": [], "responses": [{"id": "a", "content": "A"}]}}
    about = {"width": 9, "height": 9, "uri": "https://a.b/c.jpg"} if schema is SCENE else chat
    out = write("label_studio", schema, record(modality, **about))
    found = schema_from_config(out.text("labeling_config.xml")).label_schema
    assert [c.name for c in found.classes] == [
        c["name"] if "skeleton" not in c else c["id"] for c in schema["classes"]
    ]
    if schema is SCENE:
        asked = {q.title: q.type for q in found.questions}
        assert asked == {q["title"]: q["type"] for q in schema["questions"]}
        assert [q.id for q in found.questions] == ["blurry", "stars", "weather", "note", "count"]
        assert [a.id for a in found.classes[0].attributes] == ["parked", "make", "plate"]


async def test_a_team_brings_its_configuration_along(world: World):
    """Given a manager and an annotator, only the manager converts, and errors say what to fix."""
    manager, annotator = await world.person("manager"), await world.person("annotator")
    path = f"/orgs/{world.org.id}/label-studio-config"
    found = await manager.post(path, {"config": CONFIG})
    assert found["modality"] == "image"
    assert [c["name"] for c in found["label_schema"]["classes"]] == ["Airplane", "小汽车", "pose"]
    await annotator.post(path, {"config": CONFIG}, expect=403)
    for config, message in [
        ("<View><Image></View>", "not valid XML"),
        ("<Label/>", "starts with <View>"),
        ('<View><Image name="i" value="$i"/></View>', "no labels and no questions"),
        ('<!DOCTYPE x [<!ENTITY a "b">]><View/>', "no DOCTYPE"),
    ]:
        problem = await manager.post(path, {"config": config}, expect=422)
        assert message in problem["message"]


# --- Argilla -----------------------------------------------------------------------------


def test_argilla_records_are_read():
    """Given records as to_json writes them, the most common answers are used.

    What a model suggested beside them is left out, also for a question that nobody answered.
    """
    user = {"user_id": "6e1b", "status": "submitted"}
    records = [
        {
            "id": "rec-1",
            "fields": {"text": "👋 Hello World, how are you?"},
            "metadata": {"source": "docs"},
            "suggestions": {"label": {"value": "negative", "score": 0.7, "agent": "m"}},
            "responses": {
                "label": [
                    {"value": "negative"} | user,
                    {"value": "positive"} | user | {"user_id": "93aa"},
                    {"value": "positive"} | user | {"user_id": "f00d"},
                    {"value": "negative", "user_id": "1", "status": "discarded"},
                ],
                "span": [{"value": [{"start": 2, "end": 7, "label": "GREETING"}]} | user],
            },
            "vectors": {},
            "status": "completed",
            "_server_id": "0c5b",
        },
        {
            "id": None,
            "_server_id": "77aa",
            "fields": {"instruction": "Say hi", "response-1": "Hi", "response-2": "Hey"},
            "suggestions": {"rating": {"value": 4, "score": None, "agent": None}},
            "responses": {
                "ranking": [
                    {
                        "value": [
                            {"value": "response-1", "rank": 2},
                            {"value": "response-2", "rank": 1},
                        ]
                    }
                    | user
                ]
            },
        },
    ]
    (one, two), warnings = read("argilla", json.dumps(records))
    assert (one.key, one.content) == ("rec-1", {"text": "👋 Hello World, how are you?"})
    assert [(a.class_name, a.data) for a in one.labels] == [
        ("label", {"value": "positive"}),
        ("GREETING", {"start": 2, "end": 7}),
    ]
    assert describe(warnings) == ["Left out 2 suggestions in records that people answered"]
    said = {s.who: [x.data for x in s.labels] for s in one.everybody}
    assert said == {
        "6e1b": [{"value": "negative"}, {"start": 2, "end": 7}],
        "93aa": [{"value": "positive"}],
        "f00d": [{"value": "positive"}],
    }
    assert two.key == "77aa"
    assert two.content == {
        "messages": [{"role": "user", "content": "Say hi"}],
        "responses": [
            {"id": "response-1", "content": "Hi"},
            {"id": "response-2", "content": "Hey"},
        ],
    }
    assert [x.data for x in two.labels] == [{"value": [["response-2"], ["response-1"]]}]


def test_argilla_settings_say_where_spans_are():
    """Given a dataset saved to disk, spans are in the field that their question names.

    Argilla 2 writes rankings as a list without ranks, in the order of the options. That is not
    what people said, so it is left out.
    """
    fields = {"system": "Be brief", "prompt": "2+2?", "completion": "It is 5"}
    span = {"start": 0, "end": 3, "label": "ODD"}
    responses = {
        "words": [{"value": [span], "user_id": "u"}],
        "reply": [{"value": [span | {"start": 6, "end": 7}], "user_id": "u"}],
        "best": [{"value": ["a", "b"], "user_id": "u"}],
    }
    questions = [
        {"name": "words", "settings": {"type": "span", "field": "prompt"}},
        {"name": "reply", "settings": {"type": "span", "field": "completion"}},
        {"name": "best", "settings": {"type": "ranking"}},
    ]
    files = {
        "records.json": json.dumps([{"id": "1", "fields": fields, "responses": responses}]),
        ".argilla/settings.json": json.dumps({"questions": questions}),
    }
    [item], warnings = read("argilla", packed(files), "export.zip")
    [words, reply] = item.labels
    assert item.content["messages"][0]["content"][words.data["start"] : words.data["end"]] == "2+2"
    assert words.data["target"] == "messages/0"
    assert reply.data == {"start": 6, "end": 7, "target": "responses/completion"}
    assert len(item.everybody[0].labels) == 2
    assert list(warnings) == [
        "Left out {n rankings}, because Argilla exports them without the ranks"
    ]


def test_flat_argilla_records_are_read():
    """Given a dataset that was saved as JSON Lines, columns with dots are the answers."""
    row = {
        "id": "a",
        "status": "completed",
        "_server_id": "b",
        "text": "Hello",
        "label.responses": ["greeting"],
        "label.responses.users": ["u"],
        "label.responses.status": ["submitted"],
        "topic.suggestion": "talk",
        "topic.suggestion.score": 0.9,
        "topic.suggestion.agent": "model",
    }
    suggested = {k: v for k, v in row.items() if not k.startswith("label")}
    (item, other), _ = read("argilla", json.dumps([row, suggested | {"id": "c"}]), "data.jsonl")
    assert item.content == {"text": "Hello"}
    found = [(a.class_name, a.data["value"], a.confidence) for a in (*item.labels, *other.labels)]
    assert found == [("label", "greeting", None), ("topic", "talk", 0.9)]
    assert not item.is_suggested and other.is_suggested
    with pytest.raises(ValueError, match="not from Argilla"):
        read("argilla", '{"text": "Hello"}')
