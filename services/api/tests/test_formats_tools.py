"""Exports of labeling tools that only OpenAnnotate reads: Labelbox and SageMaker Ground Truth."""

import json
from typing import Any

import pytest

from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import Source
from openannotate_server.formats.recognize import recognize
from openannotate_server.labels import Kind
from tests.formats_help import read
from tests.test_moving import packed


def lines(*rows: dict[str, Any]) -> str:
    return "\n".join(map(json.dumps, rows))


def shape(kind: str, name: str, /, n: int = 1, asked: Any = (), **where: Any) -> dict[str, Any]:
    """Return an object as Labelbox writes it."""
    about = {"feature_id": f"f{n}", "feature_schema_id": "s", "name": name, "value": name.lower()}
    return about | {"annotation_kind": kind, "classifications": list(asked)} | where


def radio(name: str, answer: str, *inner: Any, **more: Any) -> dict[str, Any]:
    chosen = {"name": answer, "value": answer.lower(), "classifications": list(inner)}
    return {"feature_id": f"c-{name}", "name": name, "radio_answer": chosen} | more


def checklist(name: str, *answers: str) -> dict[str, Any]:
    chosen = [{"name": a, "classifications": []} for a in answers]
    return {"feature_id": f"c-{name}", "name": name, "checklist_answers": chosen}


def typed(name: str, content: str) -> dict[str, Any]:
    return {"feature_id": f"c-{name}", "name": name, "text_answer": {"content": content}}


def said(who: str = "", *, day: int = 1, skipped: bool = False, **annotations: Any):
    """Return what somebody labeled in a data row."""
    empty = {"objects": [], "classifications": [], "relationships": []}
    label: dict[str, Any] = {"label_kind": "Default", "annotations": empty | annotations}
    if who:
        at = f"2024-04-{day:02}T16:21:26.000+00:00"
        label["label_details"] = {"created_by": who, "created_at": at}
        label["performance_details"] = {"seconds_to_create": 18, "skipped": skipped}
    return label


def data_row(*labels: Any, name: str = "cat.jpg", mime: str = "image/jpeg", **more: Any):
    address = f"https://storage.example.com/{name}?Expires=1"
    about = {"id": "d1", "external_id": name, "row_data": address} | more.pop("data_row", {})
    size = {"height": 80, "width": 100} if mime.startswith(("image", "video")) else {}
    media = size | {"mime_type": mime} | more.pop("media", {})
    projects = {"p1": {"name": "Pets", "labels": list(labels)}}
    return {"data_row": about, "media_attributes": media, "projects": projects} | more


BOX = {"bounding_box": {"top": 10.0, "left": 20.0, "height": 50.0, "width": 40.0}}
TEXT = "👋 Ann Lee joined Acme."


def found(item) -> list[tuple]:
    return [(x.class_name, x.kind, x.data, x.attributes) for x in item.labels]


def test_labelbox_shapes_with_attributes_and_answers():
    """Given each kind of shape, a box with questions of its own and answers with others in them,
    attributes belong to the box, and every question about the picture is answered by itself."""
    corners = [{"x": 1, "y": 2}, {"x": 9, "y": 2}, {"x": 9, "y": 8}]
    asked = [checklist("Colors", "Black", "White"), typed("Tag", "Tom")]
    row = data_row(
        said(
            objects=[
                shape("ImageBoundingBox", "Cat", 1, [radio("Pose", "Sits"), *asked], **BOX),
                shape("ImagePolygon", "Dog", 2, polygon=corners),
                shape("ImagePolyline", "Leash", 3, line=corners[:2]),
                shape("ImagePoint", "Nose", 4, point={"x": 5, "y": 6}),
            ],
            classifications=[
                radio("Place", "Inside", radio("Room", "Kitchen")),
                typed("Note", "A"),
            ],
            relationships=[
                shape(
                    "ImageUnidirectionalRelationship",
                    "holds",
                    9,
                    unidirectional_relationship={"source": "f2", "target": "f3"},
                )
            ],
        )
    )
    [item], warnings = read("labelbox", lines(row), "export.ndjson")
    ring = [[1, 2], [9, 2], [9, 8]]
    dog, leash = (str(item.labels[n].id) for n in (1, 2))
    assert (item.key, item.size, item.uri) == ("cat.jpg", (100, 80), row["data_row"]["row_data"])
    assert found(item) == [
        (
            "Cat",
            Kind.BBOX,
            {"x": 20, "y": 10, "w": 40, "h": 50},
            {"Pose": "Sits", "Colors": ["Black", "White"], "Tag": "Tom"},
        ),
        ("Dog", Kind.POLYGON, {"rings": [ring]}, {}),
        ("Leash", Kind.POLYLINE, {"points": ring[:2]}, {}),
        ("Nose", Kind.KEYPOINTS, {"points": {"point": [5, 6, 2]}}, {}),
        ("Place", Kind.ANSWER, {"value": "Inside"}, {}),
        ("Room", Kind.ANSWER, {"value": "Kitchen"}, {}),
        ("Note", Kind.ANSWER, {"value": "A"}, {}),
        ("holds", Kind.RELATION, {"source": dog, "target": leash}, {}),
    ]
    assert warnings == {}


def test_labelbox_keeps_people_apart():
    """Given two people, one of whom labeled again, and one who skipped, each has their newest
    labels, and the item has the newest of all."""
    cat, dog = (shape("ImageBoundingBox", name, **BOX) for name in ("Cat", "Dog"))
    row = data_row(
        said("ann@example.com", day=3, objects=[dog]),
        said("ann@example.com", day=1, objects=[cat]),
        said("ben@example.com", day=2, objects=[cat]),
        said("cy@example.com", day=4, skipped=True),
    )
    [item], _ = read("labelbox", lines(row))
    assert {s.who: [x.class_name for x in s.labels] for s in item.everybody} == {
        "ann@example.com": ["Dog"],
        "ben@example.com": ["Cat"],
        "cy@example.com": [],
    }
    assert [s.who for s in item.everybody if s.is_skipped] == ["cy@example.com"]
    assert ([x.class_name for x in item.labels], item.people) == (["Dog"], 2)
    assert item.everybody[0].active_ms == 18_000


def test_labelbox_counts_masks_and_what_it_cannot_read():
    """Given a mask and a shape on a map, both are counted, and a picture that has nothing else
    does not count as looked at. One that somebody left empty does."""
    mask = shape("ImageSegmentationMask", "Cat", mask={"url": "https://api.example.com/m/1"})
    place = shape("GeospatialBox", "Roof", 2, bounding_box={"type": "Polygon", "coordinates": []})
    rows = [data_row(said(objects=[mask, place])), data_row(said(), name="b.jpg"), data_row()]
    (masked, empty, new), warnings = read("labelbox", lines(*rows))
    assert [i.is_unread for i in (masked, empty, new)] == [True, False, False]
    assert [i.is_checked for i in (masked, empty, new)] == [False, True, False]
    assert [message[:16] for message in warnings] == ["Left out {n mask", "Left out {n labe"]


def test_labelbox_reads_one_project_and_says_which():
    """Given data rows in two projects, the one with more labels is read and the other counted."""
    cat = said(objects=[shape("ImageBoundingBox", "Cat", **BOX)])
    other = {"name": "Mood", "labels": [said(classifications=[radio("Mood", "Calm")])]}
    first, second = data_row(name="a.jpg"), data_row(cat, cat)
    for row in (first, second):
        row["projects"] = {"p0": {"name": "Old", "labels": []}, "p2": other, **row["projects"]}
    del second["projects"]["p2"]
    items, warnings = read("labelbox", lines(first, second))
    assert [len(i.labels) for i in items] == [0, 1]
    [(message, n)] = warnings.items()
    assert ("only the project 'Pets'" in message, "of 'Mood'" in message, n) == (True, True, 1)


def test_labelbox_texts_with_and_without_their_files():
    """Given entities whose end is their last character, they are placed in the text of the row or
    of a file beside the export, also when the emoji before them counts as two."""
    entity = {"location": {"start": 3, "end": 9, "token": "Ann Lee"}}
    label = said(objects=[shape("TextEntity", "Person", **entity)])
    inline = data_row(label, name="1", mime="text/plain", data_row={"row_data": TEXT})
    away = data_row(label, name="mail.txt", mime="text/plain")
    [one], _ = read("labelbox", lines(inline))
    [two], _ = read("labelbox", packed({"x/a.json": lines(away), "x/mail.txt": TEXT}), "x.zip")
    for item in (one, two):
        assert (item.content, item.labels[0].data) == ({"text": TEXT}, {"start": 2, "end": 9})
    [three], _ = read("labelbox", lines(away))
    assert (three.content, three.labels[0].data) == (None, {"start": 3, "end": 10})


def test_labelbox_conversations_need_their_files():
    """Given an entity and an answer about a message, they find it in the file of the conversation.
    Without that file they are left out and counted."""
    place = {"message_id": "m-7", "location": {"start": 0, "end": 4}}
    chosen = {"conversational_radio_answer": {"name": "Rude"}, "message_id": "m-7", "name": "Tone"}
    row = data_row(
        said(
            objects=[shape("ConversationalTextEntity", "Greeting", conversational_location=place)],
            classifications=[chosen],
        ),
        name="talk.json",
        mime="application/vnd.labelbox.conversational",
    )
    messages = [
        {"messageId": "m-3", "content": "Yes?", "user": {"userId": "1", "name": "Shop"}},
        {"messageId": "m-7", "content": "Hello there", "user": {"userId": "2", "name": "Ann"}},
    ]
    files = {"export.ndjson": lines(row), "talk.json": {"version": 1, "messages": messages}}
    [item], _ = read("labelbox", packed(files), "x.zip")
    assert item.content["messages"][1] == {"role": "user", "content": "Hello there", "name": "Ann"}
    assert found(item) == [
        ("Greeting", Kind.SPAN, {"start": 0, "end": 5, "target": "messages/1"}, {}),
        ("Tone", Kind.ANSWER, {"value": "Rude", "target": "messages/1"}, {}),
    ]
    [item], warnings = read("labelbox", lines(row))
    assert (item.key, item.uri, item.is_unread) == ("talk.json", None, True)
    assert list(warnings.values()) == [2]


@pytest.mark.parametrize("has_every_frame", [True, False])
def test_labelbox_tracks_keep_their_keyframes(has_every_frame: bool):
    """Given an object in two ranges of frames, with or without the frames between its keyframes,
    the track has the keyframes counted from 0 and is hidden in between."""

    def frame(n: int) -> dict[str, Any]:
        box = {"top": 0, "left": 10 * n, "height": 5, "width": 5}
        return {"objects": {"f1": shape("VideoBoundingBox", "Car", bounding_box=box)}}

    keys = [8, 1, 5, 9]
    there = [1, 2, 3, 4, 5, 8, 9] if has_every_frame else sorted(keys)
    goal = radio("Event", "Goal")
    frames = {str(n): frame(n) | {"classifications": [goal] if n > 5 else []} for n in there}
    label = said(
        frames=frames,
        segments={"f1": [[1, 5], [8, 9]], "c-Event": [[8, 9]]},
        key_frame_feature_map={"f1": keys},
    )
    row = data_row(label, name="a.mp4", mime="video/mp4", media={"frame_rate": 10})
    [item], _ = read("labelbox", lines(row))
    track, event = item.labels
    at = [(k["frame"], k["shape"]["x"], k.get("hidden", False)) for k in track.data["keyframes"]]
    assert at == [(0, 10, False), (4, 50, False), (5, 50, True), (7, 80, False), (8, 90, False)]
    assert track.data["end_frame"] == 8
    assert (event.class_name, event.kind) == ("Event", Kind.SEGMENT)
    assert (event.data, event.attributes) == ({"start_ms": 700, "end_ms": 900}, {"Event": "Goal"})


def test_labelbox_parts_of_a_recording():
    """Given what was typed about a part of a sound, it becomes a segment with that text."""
    words = typed("Speaker 1", "Good morning")
    label = said(
        timestamp={"6157": {"classifications": [words]}, "9000": {"classifications": [words]}},
        segments={"c-Speaker 1": [[6157, 9000]]},
        classifications=[radio("Quality", "Good")],
    )
    [item], _ = read("labelbox", lines(data_row(label, name="a.mp3", mime="audio/mpeg")))
    assert found(item) == [
        ("Quality", Kind.ANSWER, {"value": "Good"}, {}),
        (
            "Speaker 1",
            Kind.SEGMENT,
            {"start_ms": 6157, "end_ms": 9000, "text": "Good morning"},
            {},
        ),
    ]


# --- Ground Truth ------------------------------------------------------------------------


def about(kind: str, *, by: str = "yes", day: int = 1, **more: Any) -> dict[str, Any]:
    """Return the metadata of a label."""
    at = f"2018-10-{day:02}T22:18:13.527256"
    return {"type": f"groundtruth/{kind}", "human-annotated": by, "creation-date": at} | more


def boxes(left: int, *classes: int) -> dict[str, Any]:
    size = [{"width": 100, "height": 80, "depth": 3}]
    box = {"left": left, "top": 10, "width": 40, "height": 50}
    return {"image_size": size, "annotations": [{"class_id": c} | box for c in classes]}


PICTURE = {"source-ref": "s3://bucket/pets/cat.jpg"}
NAMES = {"class-map": {"0": "dog", "5": "bone"}}


def test_ground_truth_boxes_of_people_and_of_a_model():
    """Given boxes by people and by automated labeling, classes have their names, and only those of
    the model are suggestions with a confidence."""
    sure = {"objects": [{"confidence": 0.8}, {"confidence": 0.9}]} | NAMES
    rows = [
        PICTURE
        | {"pets": boxes(20, 0, 5), "pets-metadata": about("object-detection", by=by) | sure}
        for by in ("yes", "no")
    ]
    (people, model, _), warnings = read("ground_truth", lines(*rows, PICTURE), "output.manifest")
    assert (people.key, people.uri, people.size) == (*[PICTURE["source-ref"]] * 2, (100, 80))
    where = {"x": 20, "y": 10, "w": 40, "h": 50}
    assert [(x.class_name, x.data) for x in people.labels] == [("dog", where), ("bone", where)]
    assert (people.is_suggested, [x.confidence for x in people.labels]) == (False, [None, None])
    assert (model.is_suggested, [x.confidence for x in model.labels]) == (True, [0.8, 0.9])
    assert warnings == {}


def test_ground_truth_takes_the_last_result():
    """Given boxes that were called bad and then adjusted, the adjusted ones count. Without an
    adjustment, what a check said is an answer, and a job about something else stays."""
    first = {"pets": boxes(20, 0), "pets-metadata": about("object-detection") | NAMES}
    checked = {
        "check": "1",
        "check-metadata": about(
            "label-verification",
            day=2,
            **{"class-name": "bad", "worker-feedback": [{"comment": "x"}]},
        ),
    }
    better = {
        "adjusted-pets": boxes(30, 0),
        "adjusted-pets-metadata": about(
            "object-detection", day=3, **{"adjustment-status": "adjusted"}
        )
        | NAMES,
    }
    place = {"place": 0, "place-metadata": about("image-classification", **{"class-name": "yard"})}
    rows = [PICTURE | better | first | checked | place, PICTURE | first | checked]
    (adjusted, only_checked), warnings = read("ground_truth", lines(*rows))
    assert [(x.class_name, x.data.get("x", x.data.get("value"))) for x in adjusted.labels] == [
        ("place", "yard"),
        ("dog", 30),
    ]
    assert [x.class_name for x in only_checked.labels] == ["dog", "check"]
    assert only_checked.labels[1].data == {"value": "bad"}
    assert sorted(warnings) == [
        "Left out {n comments} of workers",
        "Took the last result for {n items} that several jobs worked on",
    ]


def test_ground_truth_texts():
    """Given a text with a class, several classes and entities, all come along, with metadata."""
    entities = [{"label": "Date", "startOffset": 9, "endOffset": 17}]
    labels = [{"label": "Date", "shortDisplayName": "dt"}, {"label": "People"}]
    row = {
        "source": "Launched Nov 2017. By whom?",
        "ticket": 7,
        "mood": 1,
        "mood-metadata": about("text-classification", **{"class-name": "neutral"}),
        "topics": [0, 5],
        "topics-metadata": about("text-classification-multilabel") | NAMES,
        "names": {"annotations": {"labels": labels, "entities": entities}},
        "names-metadata": about("text-span", entities=[{"confidence": 0}]),
    }
    [item], _ = read("ground_truth", lines(row))
    assert (item.key, item.content) == ("Launched Nov 2017 By whom?", {"text": row["source"]})
    assert item.metadata == {"ticket": 7}
    assert found(item) == [
        ("mood", Kind.ANSWER, {"value": "neutral"}, {}),
        ("topics", Kind.ANSWER, {"value": ["dog", "bone"]}, {}),
        ("Date", Kind.SPAN, {"start": 9, "end": 17}, {}),
    ]


def test_ground_truth_counts_masks():
    """Given masks, which are only addresses, the picture is not taken for one without anything."""
    colors = {"internal-color-map": {"1": {"class-name": "cat", "hex-color": "#ff0000"}}}
    row = PICTURE | {"m-ref": "s3://b/m.png", "m-ref-metadata": about("semantic-segmentation")}
    row["m-ref-metadata"] |= colors
    [item], warnings = read("ground_truth", lines(row))
    assert (item.labels, item.is_unread, item.is_checked) == ([], True, False)
    [message] = warnings
    assert message.startswith("Left out the masks of {n images}")


def test_exports_of_tools_are_recognized(tmp_path):
    """Given the files as people have them, also a whole folder of a job, they are recognized and
    only the output is read."""
    pets = PICTURE | {"pets": boxes(20, 0), "pets-metadata": about("object-detection") | NAMES}
    # Some rows at the beginning have no label.
    manifest = lines(PICTURE, pets)
    folder = {
        "job/annotations/intermediate/1/output.manifest": manifest,
        "job/annotations/worker-response/iteration-1/0/a.json": {"answers": []},
        "job/manifests/output/output.manifest": manifest,
    }
    export = lines(data_row(said()))
    for name, content, wanted, n in [
        ("output.manifest", manifest.encode(), "ground_truth", 2),
        ("job.zip", packed(folder), "ground_truth", 2),
        ("Export.ndjson", export.encode(), "labelbox", 1),
        ("Export.json", export.encode(), "labelbox", 1),
        ("labels.zip", packed({"pets/Export.json": export, "pets/a.json": "[]"}), "labelbox", 1),
    ]:
        (tmp_path / name).write_bytes(content)
        source = Source(tmp_path / name, name)
        assert recognize(source).id == wanted
        assert len(list(FORMATS[wanted].reader(source))) == n


def test_a_broken_line_is_named():
    """Given a box without a side and a data row that is something else, the sentence says where."""
    broken = PICTURE | {"pets": {"annotations": [{"class_id": 0}]}}
    broken["pets-metadata"] = about("object-detection") | NAMES
    with pytest.raises(ValueError, match=r"labels.json, line 1: 'left' is missing"):
        read("ground_truth", lines(broken))
    with pytest.raises(ValueError, match=r"labels.json, line 2: "):
        read("labelbox", lines(data_row(), {"data_row": 5}))
