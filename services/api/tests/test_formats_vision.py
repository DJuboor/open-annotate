"""The formats for images, video and 3D, against examples worked out by hand."""

import base64
import csv
import io
import json
import uuid
import zipfile
from pathlib import Path
from xml.etree import ElementTree

import numpy as np
import pytest
import yaml
from PIL import Image

from openannotate_server import formats, geometry
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportItem,
    ExportLabel,
    ImportLabel,
    LabelSource,
    Record,
    Source,
    describe,
    safe_name,
)
from openannotate_server.formats.common import track_of
from openannotate_server.formats.names import NameIndex
from openannotate_server.formats.recognize import recognize
from openannotate_server.label_imports import NewClass, with_new_classes
from openannotate_server.labels import Kind, LabelSchema, Modality

SCHEMA = LabelSchema.model_validate(
    {
        "classes": [
            {"id": "vehicle", "name": "Vehicle", "color": "#111111", "kinds": ["bbox"]},
            {
                "id": "car",
                "name": "Car",
                "color": "#2563EB",
                "kinds": ["bbox", "polygon", "mask", "polyline", "cuboid"],
                "parent": "vehicle",
                "attributes": [
                    {"id": "occluded", "name": "Occluded", "type": "boolean"},
                    {"id": "speed", "name": "Speed", "type": "number", "per_frame": True},
                ],
            },
            {
                "id": "person",
                "name": "Traffic police",
                "color": "#F97316",
                "kinds": ["bbox", "keypoints"],
                "skeleton": {
                    "points": [
                        {"id": "nose", "name": "Nose"},
                        {"id": "left_eye", "name": "Left eye"},
                        {"id": "right_eye", "name": "Right eye"},
                    ],
                    "edges": [["nose", "left_eye"], ["nose", "right_eye"]],
                },
            },
        ],
        "questions": [
            {
                "id": "weather",
                "title": "Weather?",
                "type": "select",
                "options": [{"id": "sun", "name": "Sun"}, {"id": "rain", "name": "Rain"}],
            }
        ],
        "relations": [{"id": "drives", "name": "Drives"}],
    }
)
BOX = {"x": 64, "y": 48, "w": 128, "h": 96}  # of a 640 by 480 image: 0.1 0.1 0.2 0.2
TRIANGLE = {"rings": [[[0, 0], [100, 0], [0, 100]]]}
TWO_PARTS = {
    "rings": [[[0, 0], [20, 0], [20, 20], [0, 20]], [[40, 0], [60, 0], [60, 10], [40, 10]]]
}
DONUT = {
    "rings": [[[10, 10], [50, 10], [50, 50], [10, 50]], [[20, 20], [40, 20], [40, 40], [20, 40]]]
}
FACE = {"points": {"nose": [320, 240, 2], "right_eye": [340, 220, 1]}}


def label(kind: str, data: dict, class_id: str = "car", **more) -> ExportLabel:
    return ExportLabel(uuid.uuid4(), class_id, Kind(kind), data, **more)


def item(key: str = "a.jpg", **more) -> ExportItem:
    values = {"modality": Modality.IMAGE, "media_type": "image/jpeg", "width": 640, "height": 480}
    return ExportItem(uuid.uuid4(), key, **(values | more))


def video(**more) -> ExportItem:
    values = {"modality": Modality.VIDEO, "media_type": "video/mp4", "fps": 25, "frame_count": 10}
    return item("clips/drive.mp4", **(values | more))


def export(
    path: Path,
    format_id: str,
    *records: Record,
    splits: tuple[str, ...] = (),
    schema: LabelSchema = SCHEMA,
    **info,
) -> tuple[zipfile.ZipFile, list[str]]:
    """Write records in a format. Returns the archive and what the format could not hold."""
    archive = Archive(path / f"{format_id}.zip", schema)
    about = ExportInfo(
        "Street", "First", "2026-03-04T05:06:07+00:00", schema, 1, splits=splits, **info
    )
    writer = FORMATS[format_id].writer(archive, about)
    for record in records:
        writer.add(record)
    writer.finish()
    archive.close()
    return zipfile.ZipFile(path / f"{format_id}.zip"), describe(archive.warnings)


def read(path: Path, format_id: str, **options) -> list:
    return list(FORMATS[format_id].reader(Source(path / f"{format_id}.zip", "x.zip", **options)))


def read_text(path: Path, format_id: str, name: str, text: str) -> tuple[list, Source]:
    """Read one file that somebody else wrote."""
    (path / name).write_text(text)
    source = Source(path / name, name)
    return list(FORMATS[format_id].reader(source)), source


def flat(points) -> list[float]:
    return [v for point in points for v in point]


def test_names_are_safe_to_unpack():
    """Given keys with odd paths, file names stay inside the archive and have an extension."""
    assert safe_name("../../etc/passwd", "image/png") == "etc/passwd.png"
    assert safe_name("C:\\data\\a.jpg") == "C_/data/a.jpg"
    assert safe_name("v1.2", "image/jpeg") == "v1.2.jpg"
    assert safe_name("cam 1/scan.pcd") == "cam 1/scan.pcd"


def test_warnings_count_what_was_lost():
    """Given counted messages, they read as sentences with the right plural."""
    counted = {"Rotation was dropped from {n boxes}": 12, "Left out {n masks}": 1, "Odd": 2}
    assert describe(counted) == [
        "Rotation was dropped from 12 boxes",
        "Left out 1 mask",
        "Odd (2 times)",
    ]


# --- OpenAnnotate ------------------------------------------------------------------------


def test_openannotate_keeps_everything(tmp_path: Path):
    """Given labels of every kind and everybody's versions, reading gives back the same."""
    a, b = label("bbox", BOX | {"r": 30.5}), label("keypoints", FACE, "person")
    labels = [
        a,
        b,
        label("polygon", DONUT, attributes={"occluded": True}, source="model", confidence=0.5),
        label("polyline", {"points": [[1, 2], [3, 4]]}, edited=True, source="import"),
        label("mask", geometry.encode(np.eye(5, 7))),
        label("cuboid", {"center": [1, 2, 3], "size": [4, 2, 1], "rotation": [0, 0, 90]}),
        label("span", {"start": 3, "end": 9, "target": "messages/0"}),
        label("segment", {"start_ms": 10, "end_ms": 900, "text": "héllo"}),
        label("relation", {"source": str(a.id), "target": str(b.id)}, "drives"),
        label("answer", {"value": "sun", "note": "Bright"}, "weather"),
    ]
    sets = [LabelSource([a], "annotate", user="ada@example.com", is_final=True, active_ms=5)]
    record = Record(item(metadata={"camera": 1}), labels, split="train", everybody=sets, canary="c")
    archive, warnings = export(tmp_path, "openannotate", record, canary="c")
    assert warnings == []
    line = json.loads(archive.read("labels.jsonl"))
    assert line["key"] == "a.jpg" and line["split"] == "train" and line["canary"] == "c"
    assert line["item"]["metadata"] == {"camera": 1} and line["item"]["width"] == 640
    assert line["label_sets"][0]["user"] == "ada@example.com"
    assert line["label_sets"][0]["labels"] == line["labels"][:1]
    assert LabelSchema.model_validate_json(archive.read("schema.json")) == SCHEMA
    [found] = read(tmp_path, "openannotate")
    again = [
        ExportLabel(
            x.id, x.class_name, x.kind, x.data, x.attributes, x.source, x.confidence, x.edited
        )
        for x in found.labels
    ]
    assert again == labels


# --- COCO --------------------------------------------------------------------------------


def coco_of(archive: zipfile.ZipFile, path: Path, name: str = "annotations/instances.json"):
    from pycocotools.coco import COCO

    archive.extract(name, path)
    return COCO(str(path / name))


def test_coco_boxes_and_polygons(tmp_path: Path):
    """Given a box, a triangle and an object of two parts, COCO's own library agrees on them."""
    labels = [label("bbox", BOX), label("polygon", TRIANGLE), label("polygon", TWO_PARTS)]
    archive, warnings = export(tmp_path, "coco", Record(item("cam/a.jpg"), labels))
    assert warnings == []
    coco = coco_of(archive, tmp_path)
    assert [(c["id"], c["name"], c["supercategory"]) for c in coco.dataset["categories"]] == [
        (1, "Vehicle", ""),
        (2, "Car", "Vehicle"),
        (3, "Traffic police", ""),
    ]
    assert coco.dataset["images"] == [
        {"id": 1, "file_name": "cam/a.jpg", "width": 640, "height": 480}
    ]
    box, triangle, two = coco.loadAnns([1, 2, 3])
    assert box == {
        "id": 1,
        "image_id": 1,
        "category_id": 2,
        "bbox": [64, 48, 128, 96],
        "area": 12288,
        "segmentation": [],
        "iscrowd": 0,
    }
    assert triangle["segmentation"] == [[0, 0, 100, 0, 0, 100]] and triangle["area"] == 5000
    assert two["segmentation"] == [[0, 0, 20, 0, 20, 20, 0, 20], [40, 0, 60, 0, 60, 10, 40, 10]]
    assert two["area"] == 600 and two["bbox"] == [0, 0, 60, 20]
    assert coco.annToMask(two).sum() == pytest.approx(600, rel=0.02)


@pytest.mark.parametrize("format_id", ["coco", "coco_panoptic"])
def test_a_heading_is_the_supercategory_of_its_classes(tmp_path: Path, format_id: str):
    """Given classes under one that nothing is marked with, COCO gets only the name of that one."""
    classes = [
        {"id": "living", "name": "Living things", "color": "#111111", "kinds": []},
        {"id": "dog", "name": "Dog", "color": "#222222", "kinds": ["polygon"], "parent": "living"},
    ]
    schema = LabelSchema.model_validate({"classes": classes})
    archive, _ = export(
        tmp_path, format_id, Record(item(), [label("polygon", DONUT, "dog")]), schema=schema
    )
    [file] = [n for n in archive.namelist() if n.endswith(".json")]
    [category] = json.loads(archive.read(file))["categories"]
    assert (category["id"], category["name"]) == (1, "Dog")
    assert category["supercategory"] == "Living things"


def test_coco_masks_agree_with_cocos_library(tmp_path: Path):
    """Given a donut and random blobs, COCO decodes the same pixels, areas, boxes and overlap."""
    from pycocotools import mask as coco_mask

    rng = np.random.default_rng(5)
    noise = rng.random((48, 64)).repeat(10, 0).repeat(10, 1)
    blobs = [geometry.encode(noise > level) for level in (0.5, 0.8)]
    labels = [label("polygon", DONUT), *(label("mask", b) for b in blobs)]
    empty = label("mask", geometry.encode(np.zeros((480, 640))))
    archive, warnings = export(tmp_path, "coco", Record(item(), [*labels, empty]))
    assert warnings == ["Left out 1 mask without a single pixel"]
    annotations = coco_of(archive, tmp_path).loadAnns([1, 2, 3])
    assert annotations[0]["area"] == 40 * 40 - 20 * 20
    runs = [a["segmentation"] for a in annotations]
    for annotation, own in zip(annotations, labels, strict=True):
        rle = annotation["segmentation"]
        assert annotation["iscrowd"] == 0
        assert coco_mask.area(rle) == annotation["area"]
        assert coco_mask.toBbox(rle).tolist() == annotation["bbox"]
        drawn = geometry.rasterize(own.kind, own.data, (480, 640))
        assert (coco_mask.decode(rle) == drawn).all()
    theirs = coco_mask.iou(runs, runs, [0, 0, 0])
    for i, j in np.ndindex(3, 3):
        ours = geometry.iou("mask", runs[i], "mask", runs[j])
        assert theirs[i, j] == pytest.approx(ours)


def test_coco_rotated_boxes_and_keypoints(tmp_path: Path):
    """Given a box turned a quarter and a face with a missing eye, both follow the documentation."""
    turned = label("bbox", {"x": 100, "y": 100, "w": 40, "h": 20, "r": 90})
    archive, _ = export(
        tmp_path, "coco", Record(item(), [turned, label("keypoints", FACE, "person")])
    )
    coco = coco_of(archive, tmp_path)
    box, face = coco.loadAnns([1, 2])
    assert box["bbox"] == [110, 90, 20, 40] and box["area"] == 800
    assert box["rotated_bbox"] == [120, 110, 40, 20, 90]
    assert box["segmentation"] == [[130, 90, 130, 130, 110, 130, 110, 90]]
    assert face["keypoints"] == [320, 240, 2, 0, 0, 0, 340, 220, 1] and face["num_keypoints"] == 2
    assert face["bbox"] == [320, 220, 20, 20]
    category = coco.loadCats(3)[0]
    assert category["keypoints"] == ["nose", "left_eye", "right_eye"]
    assert category["skeleton"] == [[1, 2], [1, 3]]


PAINTED = LabelSchema.model_validate(
    {
        "classes": [
            {
                "id": "roof",
                "name": "Roof",
                "color": "#112233",
                "kinds": ["bbox"],
                "attributes": [
                    {"id": "material", "name": "Main material", "type": "select"}
                    | {"options": [{"id": "painted_metal", "name": "Painted metal"}]},
                    {"id": "seen", "name": "Seen from", "type": "multiselect"}
                    | {"options": [{"id": "n", "name": "North, up"}, {"id": "s", "name": "South"}]},
                    {"id": "occluded", "name": "Occluded", "type": "boolean"},
                ],
            }
        ]
    }
)


@pytest.mark.parametrize("format_id", ["geojson", "csv", "voc", "cvat", "coco", "labelme"])
def test_attributes_have_the_names_that_people_see(tmp_path: Path, format_id: str):
    """Given options with names, files that people open have those, and reading finds the ids."""
    values = {"material": "painted_metal", "seen": ["n", "s"], "occluded": True}
    if format_id == "labelme":  # has only what is yes or no
        values = {"occluded": True}
    record = Record(item(), [label("bbox", BOX, "roof", attributes=values)])
    archive, _ = export(tmp_path, format_id, record, schema=PAINTED)
    text = "".join(archive.read(n).decode() for n in archive.namelist() if n != "labelmap.txt")
    if format_id != "labelme":
        assert "Painted metal" in text and "Main material" in text and "painted_metal" not in text
    [found] = read(tmp_path, format_id)
    [resolved] = map(NameIndex(PAINTED).resolve, found.labels)
    assert resolved.attributes == values


def test_coco_crowds_are_no_missed_objects(tmp_path: Path):
    """Given groups marked as in our templates, COCO's evaluation ignores them, also after reading.

    One is an outline, which COCO wants as run lengths, and one is a box, as in detection.
    """
    from pycocotools.cocoeval import COCOeval

    marked = {"attributes": {"crowd": True}}
    group, box = label("polygon", TRIANGLE, **marked), label("bbox", BOX, **marked)
    one = label("polygon", TWO_PARTS, attributes={"crowd": False})
    archive, warnings = export(tmp_path, "coco", Record(item(), [group, one, box]))
    assert warnings == []
    coco = coco_of(archive, tmp_path)
    first, second, third = coco.loadAnns([1, 2, 3])
    assert [a["iscrowd"] for a in (first, second, third)] == [1, 0, 1]
    assert first["segmentation"]["size"] == [480, 640] and third["segmentation"] == []
    found = {"image_id": 1, "category_id": 2, "bbox": second["bbox"], "score": 1}
    evaluation = COCOeval(coco, coco.loadRes([found]), "bbox")
    evaluation.evaluate()
    evaluation.accumulate()
    evaluation.summarize()
    assert evaluation.stats[[0, 8]] == pytest.approx(1)
    [again] = read(tmp_path, "coco")
    assert [x.attributes.get("crowd") for x in again.labels] == [True, False, True]


def test_a_crowd_goes_to_the_attribute_that_a_class_has_for_it():
    """Given a class that calls it iscrowd, as COCO does, a crowd in a file gets that attribute."""
    attribute = {"id": "iscrowd", "name": "Group", "type": "boolean"}
    car = {"id": "car", "name": "Car", "color": "#111111", "kinds": ["bbox"]}
    names = NameIndex(LabelSchema.model_validate({"classes": [car | {"attributes": [attribute]}]}))
    found = names.resolve(ImportLabel("Car", Kind.BBOX, BOX, attributes={"crowd": True}))
    assert found.attributes == {"iscrowd": True}


def test_coco_people_without_keypoints(tmp_path: Path):
    """Given a person with a box only, the evaluation of keypoints finds the fields it needs."""
    people = [label("bbox", BOX, "person"), label("keypoints", FACE, "person")]
    archive, warnings = export(tmp_path, "coco", Record(item(), people))
    assert warnings == ["Worked out the box and the area of 1 skeleton from their points"]
    box, face = coco_of(archive, tmp_path).loadAnns([1, 2])
    assert (box["keypoints"], box["num_keypoints"]) == ([0] * 9, 0) and box["bbox"][0] == 64
    assert face["num_keypoints"] == 2


def test_coco_has_people_in_two_files(tmp_path: Path):
    """Given the files of COCO with instances and with keypoints, a person comes once, with both."""
    category = {"id": 1, "name": "person"}
    person = {"id": 5, "image_id": 7, "category_id": 1, "bbox": [1, 2, 3, 4]}
    dog = {"id": 6, "image_id": 7, "category_id": 2, "bbox": [1, 2, 3, 4]}
    pose = {"keypoints": [2, 3, 2, 0, 0, 0], "num_keypoints": 1}
    instances = [category, {"id": 2, "name": "dog"}], [person, dog, person | {"id": 8}]
    joints = {"keypoints": ["nose", "neck"], "skeleton": [[1, 2]]}
    keypoints = [category | joints], [person | pose]
    with zipfile.ZipFile(tmp_path / "coco.zip", "w") as z:
        for name, (categories, found) in {"instances": instances, "keypoints": keypoints}.items():
            about = {"images": [{"id": 7, "file_name": "a.jpg"}], "categories": categories}
            z.writestr(f"annotations/{name}.json", json.dumps(about | {"annotations": found}))
    source = Source(tmp_path / "coco.zip", "coco.zip")
    items = FORMATS["coco"].reader(source)
    labels = [(label.class_name, label.kind) for i in items for label in i.labels]
    assert labels == [
        ("person", Kind.KEYPOINTS),
        ("dog", Kind.BBOX),
        ("person", Kind.BBOX),
    ]
    assert source.skeletons["person"] == (["nose", "neck"], [("nose", "neck")])


POSE_YAML = "names: [Person]\nkpt_shape: [3, 3]\nkpt_names: {0: [nose, neck, hip]}\n"


def test_new_skeletons_keep_the_order_of_the_file(tmp_path: Path):
    """Given a first person without a nose, the class still gets all points as the file has them."""
    joints = {"id": 1, "name": "Person", "keypoints": ["nose", "neck", "hip"], "skeleton": [[1, 2]]}
    person = {"id": 1, "image_id": 1, "category_id": 1, "keypoints": [0, 0, 0, 5, 5, 2, 9, 9, 2]}
    image = {"id": 1, "file_name": "a.jpg"}
    content = {"images": [image], "categories": [joints], "annotations": [person]}
    in_coco = read_text(tmp_path, "coco", "c.json", json.dumps(content))
    with zipfile.ZipFile(tmp_path / "yolo.zip", "w") as z:
        z.writestr("data.yaml", POSE_YAML)
        z.writestr("labels/train/a.txt", "0 0.5 0.5 1 1 0 0 0 0.5 0.5 2 0.9 0.9 2")
    source = Source(tmp_path / "yolo.zip", "x.zip")
    in_yolo = list(FORMATS["yolo"].reader(source)), source
    for (found, *_), about in (in_coco, in_yolo):
        new = NewClass("Person")
        new.learn(found.labels[0])
        [person] = with_new_classes({"classes": []}, [new], about)["classes"]
        assert [p["id"] for p in person["skeleton"]["points"]] == ["nose", "neck", "hip"]


def test_boxes_beyond_the_edge_stay_or_are_reported_as_cut(tmp_path: Path):
    """Given a box that starts 64 by 48 pixels before the image, as in CrowdHuman, formats with
    coordinates in pixels keep it, and those that end at the edge cut it and say so."""
    beyond = Record(item(), [label("bbox", BOX | {"x": -64, "y": -48})])
    for name in ("coco", "csv", "cvat", "labelme", "label_studio"):
        _, warnings = export(tmp_path, name, beyond)
        [found] = read(tmp_path, name)[0].labels
        kept = [found.data[k] for k in ("x", "y", "w", "h")]
        assert kept == pytest.approx([-64, -48, 128, 96], abs=0.01), name
        assert not any("edge" in w for w in warnings), name
    for name in ("yolo", "voc"):
        _, warnings = export(tmp_path, name, beyond)
        assert any(w.startswith("Cut 1 label at the edge") for w in warnings), warnings


def test_what_classes_belong_to_in_coco_becomes_a_heading(tmp_path: Path):
    """Given two kinds of animal and a person in "person", the animals get a heading, which nothing
    can be marked with. One that stands above every class tells nothing apart, so it is left out."""
    pairs = [("cat", "animal"), ("person", "person"), ("dog", "animal")]
    categories = [
        {"id": n, "name": name, "supercategory": above} for n, (name, above) in enumerate(pairs, 1)
    ]
    content = {"images": [{"id": 1, "file_name": "a.jpg"}], "categories": categories}
    _, source = read_text(tmp_path, "coco", "c.json", json.dumps(content))
    new = [NewClass(name, [Kind.BBOX]) for name, _ in pairs]
    schema = LabelSchema.model_validate(with_new_classes({"classes": []}, new, source))
    assert [(c.id, c.parent) for c in schema.classes] == [
        ("animal", None),
        ("cat", "animal"),
        ("person", None),
        ("dog", "animal"),
    ]
    assert [c.id for c in schema.markable] == ["cat", "person", "dog"]
    source.parents = dict.fromkeys(source.classes, "thing")
    assert len(with_new_classes({"classes": []}, new, source)["classes"]) == 3


def test_lvis_says_which_classes_were_looked_for(tmp_path: Path):
    """Given a file of LVIS, its lists of absent and unfinished classes are answers and go back."""
    image = {"id": 5, "coco_url": "http://images.example.com/val2017/000005.jpg"}
    lists = {"neg_category_ids": [2, 3], "not_exhaustive_category_ids": [1]}
    names = ["Vehicle", "Car", "Traffic police"]
    content = {
        "images": [image | {"width": 640, "height": 480} | lists],
        "categories": [{"id": n, "name": name} for n, name in enumerate(names, 1)],
        "annotations": [{"id": 1, "image_id": 5, "category_id": 1, "bbox": [1, 2, 3, 4]}],
    }
    [found], _ = read_text(tmp_path, "coco", "lvis.json", json.dumps(content))
    assert found.key == "000005.jpg"
    options = [{"id": c.id, "name": c.name} for c in SCHEMA.classes]
    asked = [
        {"id": id_, "title": id_, "type": "multiselect", "options": options}
        for id_ in ("absent", "not_exhaustive")
    ]
    schema = LabelSchema.model_validate(SCHEMA.model_dump() | {"questions": asked})
    resolved = [NameIndex(schema).resolve(x) for x in found.labels]
    labels = [label(x.kind, x.data, x.class_name) for x in resolved]
    archive, warnings = export(tmp_path, "coco", Record(item(), labels), schema=schema)
    assert warnings == []
    [again] = json.loads(archive.read("annotations/instances.json"))["images"]
    assert {k: again[k] for k in lists} == lists


def test_coco_round_trip_with_splits(tmp_path: Path):
    """Given labels in two splits, each has its file and reading them gives the shapes back."""
    turned = {"x": 100, "y": 100, "w": 40, "h": 20, "r": 30}
    first = [label("bbox", BOX, attributes={"occluded": True}, confidence=0.25)]
    second = [
        label("polygon", TWO_PARTS),
        label("bbox", turned),
        label("mask", geometry.encode(geometry.rasterize("polygon", DONUT, (480, 640)))),
        label("keypoints", FACE, "person"),
    ]
    archive, _ = export(
        tmp_path,
        "coco",
        Record(item("ä.jpg"), first, split="train"),
        Record(item("b.jpg"), second, split="val"),
        splits=("train", "val", "test"),
    )
    assert json.loads(archive.read("annotations/instances_test.json"))["images"] == []
    b, a = sorted(read(tmp_path, "coco"), key=lambda i: i.key)
    assert (a.key, a.size) == ("ä.jpg", (640, 480))
    [box] = a.labels
    assert (box.class_name, box.kind, box.data) == ("Car", Kind.BBOX, BOX)
    assert (box.confidence, box.attributes) == (0.25, {"occluded": True})
    assert [x.kind for x in b.labels] == ["polygon", "bbox", "mask", "keypoints"]
    assert b.labels[0].data == TWO_PARTS
    assert b.labels[1].data == pytest.approx(turned)
    assert b.labels[2].data == second[2].data
    assert {k: list(v) for k, v in b.labels[3].data["points"].items()} == FACE["points"]


def test_coco_of_documents_has_an_image_per_page(tmp_path: Path):
    """Given boxes on two of three pages, each page is an image, and all come back to one item."""
    pdf = item("a.pdf", modality=Modality.DOCUMENT, page_count=3, width=612, height=792)
    labels = [label("bbox", BOX | {"page": 2}), label("bbox", BOX | {"page": None})]
    archive, warnings = export(tmp_path, "coco", Record(pdf, labels))
    coco = coco_of(archive, tmp_path)
    names = [(i["file_name"], i["document"], i["page"]) for i in coco.dataset["images"]]
    assert names == [(f"a-page-{n}.png", "a.pdf", n) for n in range(3)]
    assert [len(coco.getAnnIds(imgIds=n)) for n in (1, 2, 3)] == [1, 0, 1]
    assert warnings == ["The size of 2 pages is that of the first in their document"]
    [back] = read(tmp_path, "coco")
    assert back.key == "a.pdf"
    assert [x.data for x in back.labels] == [BOX | {"page": 0}, BOX | {"page": 2}]


def test_coco_files_of_other_programs(tmp_path: Path):
    """Given parts that overlap, plain run lengths and a turned box from CVAT, all are right."""
    square, shifted = [0, 0, 20, 0, 20, 20, 0, 20], [10, 0, 30, 0, 30, 20, 10, 20]
    content = {
        "images": [{"id": 7, "file_name": "a.jpg", "width": 4, "height": 5}],
        "annotations": [
            {"id": 1, "image_id": 7, "category_id": 9, "segmentation": [square, shifted]},
            {
                "id": 2,
                "image_id": 7,
                "category_id": 9,
                "segmentation": {"size": [5, 4], "counts": [6, 2, 4, 1, 7]},
                "iscrowd": 1,
            },
            {
                "id": 3,
                "image_id": 7,
                "category_id": 9,
                "bbox": [1, 2, 3, 4],
                "attributes": {"rotation": 45.0},
            },
            {"id": 4, "image_id": 99, "category_id": 9, "bbox": [1, 2, 3, 4]},
        ],
        "categories": [{"id": 9, "name": "Bus"}],
    }
    [found], source = read_text(tmp_path, "coco", "c.json", json.dumps(content))
    union, mask, box = found.labels
    assert geometry.area("polygon", union.data) == 600, "not a hole where the parts overlap"
    assert mask.data == {"size": [5, 4], "counts": "624O3"}
    assert box.data == {"x": 1, "y": 2, "w": 3, "h": 4, "r": 45.0}
    assert describe(source.warnings) == [
        "Left out 1 annotation of images that the file does not list"
    ]


def test_coco_captions(tmp_path: Path):
    """Given several captions for a picture, they are one answer, and one without is not done.

    In a file with boxes, only the boxes are read.
    """
    images = [{"id": n, "file_name": f"{n}.jpg", "width": 4, "height": 5} for n in (1, 2, 3)]
    said = [(1, "A cat."), (2, "A dog."), (1, "A grey cat.\n"), (1, "A cat.")]
    captions = [{"id": n, "image_id": i, "caption": c} for n, (i, c) in enumerate(said)]
    content = {"images": images, "annotations": captions}
    (cat, dog, none), source = read_text(tmp_path, "coco", "captions.json", json.dumps(content))
    [several], [one] = cat.labels, dog.labels
    assert (several.class_name, several.kind, several.is_typed) == ("Caption", "answer", True)
    assert several.data == {"value": ["A cat.", "A grey cat."]}
    assert one.data == {"value": ["A dog."]}
    assert (none.labels, none.is_checked, source.warnings) == ([], False, {})
    content["categories"] = [{"id": 1, "name": "cat"}]
    content["annotations"].append({"id": 9, "image_id": 1, "category_id": 1, "bbox": [1, 2, 3, 3]})
    (cat, *_), source = read_text(tmp_path, "coco", "both.json", json.dumps(content))
    assert [label.kind for label in cat.labels] == ["bbox"]
    assert describe(source.warnings) == ["Left out 4 annotations without a category"]


def test_coco_lines_between_points_from_zero(tmp_path: Path):
    """Given lines that count points from 0, or points that are not there, the rest is read."""
    image = {"id": 7, "file_name": "a.jpg", "width": 4, "height": 5}
    parts = {"keypoints": ["nose", "eye", "ear"], "skeleton": [[0, 1], [1, 2]]}
    empty = {"keypoints": [], "skeleton": [[0, 1]]}
    people = {
        "images": [image],
        "categories": [{"id": 1, "name": "person"} | parts, {"id": 2, "name": "dog"} | empty],
        "annotations": [{"id": 1, "image_id": 7, "category_id": 1, "bbox": [1, 2, 3, 4]}],
    }
    [found], source = read_text(tmp_path, "coco", "people.json", json.dumps(people))
    assert len(found.labels) == 1
    assert source.skeletons["person"][1] == [("nose", "eye"), ("eye", "ear")]
    assert source.skeletons["dog"] == ([], [])


def test_coco_preview_finds_classes_after_many_annotations(tmp_path: Path, monkeypatch):
    """Given a large file with its categories last, a preview knows them without reading it all."""
    from openannotate_server.formats import coco

    monkeypatch.setattr(coco, "_PREVIEW", 3)
    monkeypatch.setattr(coco, "_CHUNK", 200)
    content = {
        "images": [{"id": i, "file_name": f"{i}.jpg"} for i in range(50)],
        "annotations": [
            {"id": i, "image_id": i, "category_id": 1, "bbox": [1, 2, 3, 4]} for i in range(50)
        ],
        "categories": [{"id": 1, "name": "Bus"}],
    }
    path = tmp_path / "c.json"
    path.write_text(json.dumps(content))
    first = next(FORMATS["coco"].reader(Source(path, "c.json", is_preview=True)))
    assert first.key == "0.jpg" and first.labels[0].class_name == "Bus"
    assert sum(len(i.labels) for i in FORMATS["coco"].reader(Source(path, "c.json"))) == 50


@pytest.mark.parametrize("text", ["[1, 2]", '{"images": [{"id": 1', '{"images": []}', "nonsense"])
def test_files_that_are_not_coco_are_refused(tmp_path: Path, text: str):
    """Given something else, reading says so instead of finding nothing."""
    with pytest.raises(ValueError, match=r"c\.json: "):
        read_text(tmp_path, "coco", "c.json", text)


# --- YOLO --------------------------------------------------------------------------------


def yolo(tmp_path: Path, *labels: ExportLabel, **options) -> tuple[list[str], dict, list[str]]:
    record = Record(item("cam/a.jpg"), labels, **options)
    archive, warnings = export(tmp_path, "yolo", record)
    lines = archive.read("labels/train/cam/a.txt").decode().splitlines()
    return lines, yaml.safe_load(archive.read("data.yaml")), warnings


def test_yolo_boxes(tmp_path: Path):
    """Given a box and one that reaches outside, the lines are what YOLO trainers expect."""
    over = {"x": 600, "y": 440, "w": 80, "h": 80}  # 600 to 640 and 440 to 480 are inside
    lines, settings, warnings = yolo(tmp_path, label("bbox", BOX), label("bbox", over))
    assert lines == [
        "1 0.200000 0.200000 0.200000 0.200000",
        "1 0.968750 0.958333 0.062500 0.083333",
    ]
    assert settings == {
        "train": "images/train",
        "val": "images/train",
        "nc": 3,
        "names": {0: "Vehicle", 1: "Car", 2: "Traffic police"},
    }
    cut, no_split = warnings
    assert cut == "Cut 1 label at the edge of the image, because this format ends there"
    assert no_split == "No split is called val, so data.yaml validates on the training images"
    [found] = read(tmp_path, "yolo")
    assert found.key == "train/cam/a" and found.relative
    assert found.labels[0].class_name == "Car"
    assert found.labels[0].data == pytest.approx({"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.2})


def test_yolo_layout_with_splits(tmp_path: Path):
    """Given splits, an image without labels and folders called images, labels are found."""
    records = [
        Record(item("images/a.jpg"), [label("bbox", BOX)], split="train"),
        Record(item("b.png"), [], split="valid"),
    ]
    archive, warnings = export(tmp_path, "yolo", *records, splits=("train", "valid"))
    assert warnings == []
    settings = yaml.safe_load(archive.read("data.yaml"))
    assert (settings["train"], settings["val"]) == ("images/train", "images/valid")
    assert archive.read("labels/valid/b.txt") == b""
    # Trainers turn the path of an image into that of its labels by replacing the last "images".
    place = FORMATS["yolo"].media_path(records[0])
    labels = "/labels/".join(f"/{place}".rsplit("/images/", 1)).removesuffix(".jpg") + ".txt"
    assert labels.lstrip("/") in archive.namelist()


def test_yolo_outlines(tmp_path: Path):
    """Given a triangle, a donut, a mask and a box, one line each encloses the same pixels."""
    blob = geometry.encode(geometry.rasterize("polygon", TWO_PARTS, (480, 640)))
    shapes = [("polygon", TRIANGLE), ("polygon", DONUT), ("mask", blob), ("bbox", BOX)]
    lines, _, warnings = yolo(tmp_path, *(label(k, d) for k, d in shapes))
    assert lines[0] == "1 0.000000 0.000000 0.156250 0.000000 0.000000 0.208333"
    [found] = read(tmp_path, "yolo")
    for (kind, data), again in zip(shapes, found.labels, strict=True):
        assert again.kind == Kind.POLYGON
        rings = [[(x * 640, y * 480) for x, y in ring] for ring in again.data["rings"]]
        drawn = geometry.rasterize("polygon", {"rings": rings}, (480, 640))
        wanted = geometry.rasterize(kind, data, (480, 640))
        assert np.count_nonzero(drawn != wanted) <= 100 * (kind == "polygon")
    assert "Traced the outline of 1 mask, accurate to a pixel" in warnings
    assert "Wrote 1 box as outlines, because other labels are outlines" in warnings


def test_yolo_rotated_boxes(tmp_path: Path):
    """Given a box turned a quarter, the line has its four corners, and they are read as a box."""
    turned = {"x": 160, "y": 120, "w": 320, "h": 120, "r": 90}  # around 320, 180
    lines, _, _ = yolo(tmp_path, label("bbox", turned))
    # x from 260 to 380 and y from 20 to 340, starting where the top left went: top right.
    assert lines == ["1 0.593750 0.041667 0.593750 0.708333 0.406250 0.708333 0.406250 0.041667"]
    [found] = read(tmp_path, "yolo")
    assert found.labels[0].kind == Kind.BBOX and len(found.labels[0].data["rings"][0]) == 4


def test_yolo_poses(tmp_path: Path):
    """Given a face, the line has its box and every keypoint, and data.yaml how to mirror it."""
    lines, settings, _ = yolo(tmp_path, label("keypoints", FACE, "person"), label("bbox", BOX))
    assert lines[0] == (
        "2 0.515625 0.479167 0.031250 0.041667 "
        "0.500000 0.500000 2 0.000000 0.000000 0 0.531250 0.458333 1"
    )
    assert lines[1].startswith("1 0.200000 0.200000 0.200000 0.200000 0.000000 0.000000 0 ")
    assert settings["kpt_shape"] == [3, 3] and settings["flip_idx"] == [0, 2, 1]
    [found] = read(tmp_path, "yolo")
    face, box = found.labels
    assert face.data["points"] == {"nose": (0.5, 0.5, 2), "right_eye": (0.53125, 0.458333, 1)}
    assert box.kind == Kind.BBOX


def test_yolo_predictions_are_read_with_their_confidence(tmp_path: Path):
    """Given lines with a sixth number, it is the confidence; other text is refused."""
    [found], _ = read_text(tmp_path, "yolo", "a.txt", "0 0.5 0.5 0.2 0.2 0.91\n")
    assert found.key == "a" and found.labels[0].confidence == 0.91
    with pytest.raises(ValueError, match=r"b\.txt, line 1: expected numbers"):
        read_text(tmp_path, "yolo", "b.txt", "hello there\n")


# --- VOC, LabelMe, CVAT ------------------------------------------------------------------


def test_voc_counts_pixels_from_one(tmp_path: Path):
    """Given a box over the whole image and a small one, VOC has 1 to 640 and reads back."""
    whole = label("bbox", {"x": 0, "y": 0, "w": 640, "h": 480}, attributes={"occluded": True})
    turned = label("bbox", {"x": 100, "y": 100, "w": 40, "h": 20, "r": 90})
    record = Record(item("cam/a.jpg"), [whole, label("bbox", BOX), turned], split="train")
    archive, warnings = export(tmp_path, "voc", record, splits=("train",))
    assert warnings == ["Rotation was dropped from 1 box"]
    root = ElementTree.fromstring(archive.read("Annotations/cam/a.xml"))
    assert root.findtext("filename") == "cam/a.jpg" and root.findtext("size/width") == "640"
    first, second, third = root.findall("object")
    assert [e.text for e in first.find("bndbox")] == ["1", "1", "640", "480"]
    assert (first.findtext("name"), first.findtext("occluded")) == ("Car", "1")
    assert [e.text for e in second.find("bndbox")] == ["65", "49", "192", "144"]
    assert [e.text for e in third.find("bndbox")] == ["111", "91", "130", "130"]
    assert archive.read("ImageSets/Main/train.txt") == b"cam/a\n"
    names = [line.split(":")[0] for line in archive.read("labelmap.txt").decode().splitlines()]
    assert names[0] == "# label" and "Car" in names, "other programs know no classes but VOC's"
    [found] = read(tmp_path, "voc")
    assert found.key == "cam/a.jpg" and found.size == (640, 480)
    assert [x.data for x in found.labels[:2]] == [whole.data, BOX]
    assert found.labels[0].attributes == {"occluded": True}


def test_voc_of_the_original_data_set(tmp_path: Path):
    """Given an object as in VOC, its pose comes back, and what has no place here is reported."""
    text = """<annotation><filename>a.jpg</filename>
      <size><width>640.0</width><height>480</height></size>
      <object><name>car</name><pose>Left</pose><truncated>1</truncated><difficult>0</difficult>
        <bndbox><xmin>1</xmin><ymin>1</ymin><xmax>10</xmax><ymax>20</ymax></bndbox>
        <part><name>head</name></part></object></annotation>"""
    [found], source = read_text(tmp_path, "voc", "a.xml", text)
    assert found.size == (640, 480), "some programs write 640.0"
    assert found.labels[0].attributes == {"truncated": True, "pose": "Left"}
    assert describe(source.warnings) == [
        "Left out 1 part of objects, such as the head and hands of a person"
    ]
    archive, _ = export(
        tmp_path, "voc", Record(item(), [label("bbox", BOX, attributes=found.labels[0].attributes)])
    )
    root = ElementTree.fromstring(archive.read("Annotations/a.xml"))
    assert root.findtext("object/pose") == "Left" and root.find("object/attributes") is None


def test_labelme_round_trip(tmp_path: Path):
    """Given every shape LabelMe has, the file says it the way LabelMe does and reads back."""
    blob = geometry.encode(geometry.rasterize("polygon", DONUT, (480, 640)))
    path = {"points": [[1, 2], [3, 4], [5, 9]]}
    labels = [
        label("bbox", BOX, attributes={"occluded": True}),
        label("polygon", TWO_PARTS),
        label("polyline", path),
        label("mask", blob),
        label("polygon", DONUT),
    ]
    archive, warnings = export(tmp_path, "labelme", Record(item("cam/a.jpg"), labels))
    assert warnings == ["Wrote 1 polygon as masks, because they have holes"]
    content = json.loads(archive.read("cam/a.json"))
    assert content["imagePath"] == "a.jpg" and content["imageWidth"] == 640
    rectangle, part, other, strip, mask, _ = content["shapes"]
    assert rectangle["points"] == [[64, 48], [192, 144]]
    assert (rectangle["shape_type"], rectangle["flags"]) == ("rectangle", {"Occluded": True})
    assert part["group_id"] == other["group_id"] == 2
    assert strip["shape_type"] == "linestrip"
    assert mask["points"] == [[10, 10], [49, 49]], "the last row and column belong to it"
    [found] = read(tmp_path, "labelme")
    assert found.key == "cam/a.jpg"
    assert [x.kind for x in found.labels] == ["bbox", "polygon", "polyline", "mask", "mask"]
    assert [x.data for x in found.labels] == [BOX, TWO_PARTS, path, blob, blob]


def test_labelme_shapes_of_version_7(tmp_path: Path):
    """Given a turned box and masks that reach over the edges, all are read as shown."""
    picture = io.BytesIO()
    Image.fromarray(np.ones((10, 12), np.uint8)).save(picture, "PNG")
    mask = {"shape_type": "mask", "mask": base64.b64encode(picture.getvalue()).decode()}
    corners = [[20, 10], [30, 20], [25, 25], [15, 15]]
    shapes = [
        {"shape_type": "oriented_rectangle", "points": corners},
        mask | {"points": [[-4.6, -3], [6.4, 6]]},
        mask | {"points": [[55, 35], [66, 44]]},
        mask | {"points": [[80, 35], [91, 44]]},
    ]
    content = {
        "imagePath": "a.jpg",
        "imageWidth": 60,
        "imageHeight": 40,
        "shapes": [{"label": "Car", "flags": {}, "group_id": None} | s for s in shapes],
    }
    [found], _ = read_text(tmp_path, "labelme", "a.json", json.dumps(content))
    box, first, second, outside = found.labels
    assert box.kind == "bbox" and box.data["r"] == pytest.approx(45)
    assert geometry.decode(first.data)[:7, :7].all() and geometry.decode(first.data).sum() == 49
    assert geometry.decode(second.data)[35:, 55:].all() and geometry.decode(second.data).sum() == 25
    assert geometry.decode(outside.data).sum() == 0


def test_cvat_images(tmp_path: Path):
    """Given every shape CVAT has for images, the XML says it the way CVAT does and reads back."""
    turned = {"x": 100, "y": 100, "w": 40, "h": 20, "r": 30}
    bitmap = np.zeros((480, 640), bool)
    bitmap[10, 20:23] = bitmap[11, 21] = True
    labels = [
        label("bbox", turned, attributes={"occluded": True, "speed": 3.5}),
        label("polygon", TWO_PARTS),
        label("polyline", {"points": [[1, 2], [3, 4]]}),
        label("keypoints", FACE, "person"),
        label("mask", geometry.encode(bitmap)),
    ]
    records = [Record(item("cam/a.jpg"), labels, split="train"), Record(item("b.jpg"), [])]
    archive, warnings = export(tmp_path, "cvat", *records, splits=("train",))
    assert warnings == []
    root = ElementTree.fromstring(archive.read("annotations.xml"))
    assert root.findtext("version") == "1.1"
    assert root.find("meta/task/labels/label[2]/name").text == "Car"
    first, second = root.findall("image")
    assert (first.get("name"), first.get("width"), first.get("subset")) == (
        "cam/a.jpg",
        "640",
        "train",
    )
    assert len(second) == 0
    box = first.find("box")
    assert [box.get(k) for k in ("xtl", "ytl", "xbr", "ybr")] == [
        "100.00",
        "100.00",
        "140.00",
        "120.00",
    ]
    assert (box.get("rotation"), box.get("occluded"), box.get("label")) == ("30.00", "1", "Car")
    assert box.find("attribute[@name='Speed']").text == "3.5"
    mask = first.find("mask")
    assert mask.get("rle") == "0, 3, 1, 1, 1", "along the rows, starting outside"
    assert [mask.get(k) for k in ("left", "top", "width", "height")] == ["20", "10", "3", "2"]
    a, b = read(tmp_path, "cvat")
    assert (a.key, a.size, b.labels) == ("cam/a.jpg", (640, 480), [])
    assert [x.kind for x in a.labels] == ["bbox", "polygon", "polyline", "keypoints", "mask"]
    assert a.labels[0].data == pytest.approx(turned)
    assert a.labels[0].attributes == {"occluded": "true", "Speed": "3.5"}
    assert a.labels[1].data == TWO_PARTS
    assert {k: list(v) for k, v in a.labels[3].data["points"].items()} == FACE["points"]
    assert a.labels[4].data == labels[4].data


TRACK = {
    "keyframes": [
        {"frame": 1, "shape": {"x": 0, "y": 0, "w": 10, "h": 10}, "attributes": {"speed": 1}},
        {"frame": 3, "shape": {"x": 20, "y": 0, "w": 10, "h": 10}},
        {"frame": 5, "shape": {"x": 20, "y": 0, "w": 10, "h": 10}, "hidden": True},
        {"frame": 7, "shape": {"x": 40, "y": 0, "w": 10, "h": 10}},
    ],
    "end_frame": 8,
}


def test_cvat_tracks(tmp_path: Path):
    """Given a track that hides and ends early, every visible frame is listed and it reads back."""
    archive, warnings = export(tmp_path, "cvat", Record(video(), [label("bbox", TRACK)]))
    assert warnings == []
    track = ElementTree.fromstring(archive.read("clips/drive.xml")).find("track")
    found = [(b.get("frame"), b.get("outside"), b.get("keyframe"), b.get("xtl")) for b in track]
    assert found == [
        ("1", "0", "1", "0.00"),
        ("2", "0", "0", "10.00"),
        ("3", "0", "1", "20.00"),
        ("4", "0", "0", "20.00"),
        ("5", "1", "1", "20.00"),
        ("7", "0", "1", "40.00"),
        ("8", "0", "0", "40.00"),
        ("9", "1", "1", "40.00"),
    ]
    [again] = read(tmp_path, "cvat")
    assert again.key == "clips/drive.mp4"
    data = again.labels[0].data
    assert data["end_frame"] == 8
    assert [k["frame"] for k in data["keyframes"]] == [1, 3, 5, 7]
    for frame in range(10):
        ours, theirs = geometry.shape_at(TRACK, frame), geometry.shape_at(data, frame)
        assert (ours and ours[0]) == pytest.approx(theirs and theirs[0])
    assert data["keyframes"][0]["attributes"] == {"Speed": "1"}


def test_cvat_tracks_say_everything_on_their_shapes(tmp_path: Path):
    """Given a track, its shapes have what CVAT looks for there and not on the track.

    These are the attributes, also one that is not set any more, and the keyframes of each joint.
    """
    joints = {"nose": [1, 2, 2], "left_eye": [3, 4, 1]}
    keyframes = [
        {"frame": 0, "shape": {"points": joints}},
        {"frame": 2, "shape": {"points": {"nose": [5, 2, 2]}}},
        {"frame": 4, "shape": {"points": joints}, "hidden": True},
    ]
    person = label("keypoints", {"keyframes": keyframes}, "person")
    car = label("bbox", TRACK, attributes={"occluded": True})
    archive, _ = export(tmp_path, "cvat", Record(video(), [person, car]))
    face, box = ElementTree.fromstring(archive.read("clips/drive.xml")).findall("track")
    found = [
        [(j.get("label"), j.get("keyframe"), j.get("outside"), j.get("points")) for j in shape]
        for shape in face
    ]
    assert found[0] == [("nose", "1", "0", "1.00,2.00"), ("left_eye", "1", "0", "3.00,4.00")]
    assert found[1] == [("nose", "0", "0", "3.00,2.00"), ("left_eye", "0", "0", "3.00,4.00")]
    assert found[2] == [("nose", "1", "0", "5.00,2.00"), ("left_eye", "1", "1", "3.00,4.00")]
    assert [j[1:3] for j in found[4]] == [("1", "1"), ("1", "1")], "a hidden skeleton has no joint"
    assert box.find("attribute") is None
    values = [{a.get("name"): a.text for a in shape} for shape in box]
    assert values[0] == {"occluded": "true", "Speed": "1"}
    assert values[2] == {"occluded": "true", "Speed": None}


def test_cvat_tracks_keep_shapes_that_stay(tmp_path: Path):
    """Given masks, which stay until the next keyframe, CVAT has no room to move them before it."""
    blobs = [
        geometry.encode(geometry.rasterize("bbox", BOX | {"x": x}, (480, 640))) for x in (9, 99)
    ]
    keyframes = [{"frame": f, "shape": s} for f, s in zip((0, 4), blobs, strict=True)]
    record = Record(video(), [label("mask", {"keyframes": keyframes, "end_frame": 5})])
    archive, _ = export(tmp_path, "cvat", record)
    track = ElementTree.fromstring(archive.read("clips/drive.xml")).find("track")
    assert [shape.get("keyframe") for shape in track] == ["1", "0", "0", "1", "1", "0", "1"]


def test_cvat_project_with_two_videos(tmp_path: Path):
    """Given the export of a project, each track goes to the video of its task.

    CVAT repeats the attributes of a track on every shape, and only joints say that a skeleton left.
    """
    box = '<box frame="{}" keyframe="1" outside="0" occluded="0" xtl="1" ytl="1" xbr="3" ybr="3">'
    box += '<attribute name="color">red</attribute><attribute name="door">{}</attribute></box>'
    joint = '<points label="nose" keyframe="{}" outside="{}" occluded="0" points="{},2"/>'
    skeleton = '<skeleton frame="{}" keyframe="{}">' + joint + "</skeleton>"
    text = f"""<annotations><meta><project><name>Cars</name><tasks>
        <task><id>4</id><name>one</name><source>a.mp4</source></task>
        <task><id>7</id><name>two</name><source>b.mp4</source></task></tasks></project></meta>
        <track id="0" label="Car" task_id="7">{box.format(0, "shut")}{box.format(5, "open")}</track>
        <track id="1" label="Person" task_id="4">{skeleton.format(0, 1, 1, 0, 1)}
        {skeleton.format(3, 0, 1, 0, 9)}{skeleton.format(6, 1, 1, 1, 9)}</track></annotations>"""
    (a, b), _ = read_text(tmp_path, "cvat", "annotations.xml", text)
    assert (a.key, b.key) == ("a.mp4", "b.mp4")
    [car], [person] = b.labels, a.labels
    assert car.attributes == {"color": "red"}
    assert [k["attributes"] for k in car.data["keyframes"]] == [{"door": "shut"}, {"door": "open"}]
    places = [(k["frame"], k["shape"]["points"]["nose"][0]) for k in person.data["keyframes"]]
    assert places == [(0, 1), (3, 9)] and person.data["end_frame"] == 5


# --- CSV, masks, image folder, MOT, KITTI ------------------------------------------------


def test_csv_boxes(tmp_path: Path):
    """Given a box and an image without any, there is a row for both and they read back."""
    turned = BOX | {"r": 15.5}
    one = label("bbox", turned, attributes={"occluded": True}, confidence=0.5)
    archive, warnings = export(
        tmp_path,
        "csv",
        Record(item(), [one, label("polygon", TRIANGLE)]),
        Record(item("b.jpg"), []),
    )
    assert warnings == ["Kept only the box around 1 polygon"]
    rows = list(csv.DictReader(io.StringIO(archive.read("labels.csv").decode())))
    assert [rows[0][k] for k in ("image", "class", "x", "y", "width", "height", "rotation")] == [
        "a.jpg", "Car", "64.0", "48.0", "128.0", "96.0", "15.5",
    ]  # fmt: skip
    assert (rows[1]["width"], rows[2]["image"], rows[2]["class"]) == ("100.0", "b.jpg", "")
    a, b = read(tmp_path, "csv")
    assert a.labels[0].data == turned and a.labels[0].attributes == {"Occluded": True}
    assert a.labels[0].confidence == 0.5 and b.labels == []


def test_csv_has_a_column_for_each_attribute(tmp_path: Path):
    """Given attributes, each has a column next to the JSON with all of them.

    What was read back is the same, yes and no included, and a cell that somebody changed counts.
    """
    said = {"occluded": True, "speed": 3}
    boxes = [label("bbox", BOX, attributes=said), label("bbox", BOX, attributes={"speed": 4})]
    archive, _ = export(tmp_path, "csv", Record(item(), boxes))
    text = archive.read("labels.csv").decode()
    rows = list(csv.DictReader(io.StringIO(text)))
    assert [(r["attribute: Occluded"], r["attribute: Speed"]) for r in rows] == [
        ("true", "3"),
        ("", "4"),
    ]
    [found], source = read_text(tmp_path, "csv", "t.csv", text)
    assert [x.attributes for x in found.labels] == [{"Occluded": True, "Speed": 3}, {"Speed": 4}]
    assert not source.warnings
    [found], _ = read_text(tmp_path, "csv", "t.csv", text.replace(",,4\n", ",,5\n"))
    names = NameIndex(SCHEMA)
    assert names.resolve(found.labels[1]).attributes == {"speed": 5}


def test_csv_of_other_programs(tmp_path: Path):
    """Given the table TensorFlow uses, width and height are those of the image."""
    text = "filename,width,height,class,xmin,ymin,xmax,ymax\na.jpg,640,480,Car,64,48,192,144\n"
    [found], _ = read_text(tmp_path, "csv", "t.csv", text)
    assert (found.key, found.size) == ("a.jpg", (640, 480)) and found.labels[0].data == BOX
    with pytest.raises(ValueError, match="no columns for the box"):
        read_text(tmp_path, "csv", "u.csv", "image,class\na.jpg,Car\n")
    with pytest.raises(ValueError, match="the first line names no column for the image"):
        read_text(tmp_path, "csv", "v.csv", "a.jpg,Car,64,48,128,96\n")


@pytest.mark.parametrize("apart, half", [(";", "0,5"), (";", "0.5"), ("\t", "0.5")])
def test_csv_with_other_separators(tmp_path: Path, apart: str, half: str):
    """Given what Excel writes in much of Europe, or tabs, the box is the same as with commas."""
    rows = [("image", "class", "x", "y", "width", "height", "confidence")]
    rows.append(("a.jpg", "Car", "64", "48", "128", "96", half))
    text = "".join(apart.join(row) + "\n" for row in rows)
    [found], _ = read_text(tmp_path, "csv", "t.csv", text)
    assert (found.labels[0].data, found.labels[0].confidence) == (BOX, 0.5)


def test_csv_tracks(tmp_path: Path):
    """Given a track, there is a row per visible frame, and reading keeps the gap."""
    export(tmp_path, "csv", Record(video(), [label("bbox", TRACK)]))
    [found] = read(tmp_path, "csv")
    [track] = found.labels
    for frame in range(10):
        ours, theirs = geometry.shape_at(TRACK, frame), geometry.shape_at(track.data, frame)
        assert (ours and ours[0]["x"]) == (theirs and theirs[0]["x"])


def test_coco_panoptic(tmp_path: Path):
    """Given a donut over a group, every pixel has one segment, and reading gives the same back.

    A label that another one covers is reported, and the number of a segment is spread over the
    three colors.
    """
    square = {"rings": [[[0, 0], [60, 0], [60, 60], [0, 60]]]}
    group = label("polygon", square, attributes={"crowd": True})
    hidden = label("polygon", {"rings": [[[12, 12], [18, 12], [18, 18], [12, 18]]]})
    archive, warnings = export(
        tmp_path, "coco_panoptic", Record(item(), [group, hidden, label("polygon", DONUT)])
    )
    assert warnings == ["Left out 1 label that others cover completely"]
    content = json.loads(archive.read("annotations/panoptic.json"))
    [annotation] = content["annotations"]
    assert annotation["image_id"] == content["images"][0]["id"] == 1, "a whole number"
    below, donut = annotation["segments_info"]
    assert (below["area"], below["iscrowd"], below["bbox"]) == (3600 - 1200, 1, [0, 0, 60, 60])
    assert (donut["area"], donut["iscrowd"], donut["bbox"]) == (1200, 0, [10, 10, 40, 40])
    colors = np.array(Image.open(io.BytesIO(archive.read("annotations/panoptic/a.png"))))
    assert colors[15, 15].tolist() == [donut["id"], 0, 0]
    [found] = read(tmp_path, "coco_panoptic")
    assert found.key == "a.jpg" and found.size == (640, 480)
    assert [x.attributes for x in found.labels] == [{"crowd": True}, {}]
    assert geometry.decode(found.labels[1].data).sum() == 1200
    with zipfile.ZipFile(tmp_path / "coco_panoptic.zip") as z:
        assert recognize(Source(tmp_path / "coco_panoptic.zip", "x.zip")).id == "coco_panoptic"
        lone = z.read("annotations/panoptic.json").decode()
    with pytest.raises(ValueError, match="Put them into one ZIP file"):
        read_text(tmp_path, "coco_panoptic", "p.json", lone)


def test_masks(tmp_path: Path):
    """Given two overlapping shapes, pixels have the number of the class and object on top."""
    square = {"rings": [[[0, 0], [30, 0], [30, 30], [0, 30]]]}
    labels = [label("polygon", DONUT), label("polygon", square), label("bbox", BOX)]
    archive, warnings = export(tmp_path, "masks", Record(item(), labels, split="val"))
    assert warnings == ["Left out 1 box, which this format has no place for"]
    picture = Image.open(io.BytesIO(archive.read("semantic/val/a.png")))
    assert picture.mode == "P" and picture.getpalette()[6:9] == [0x25, 0x63, 0xEB]
    classes = np.asarray(picture)
    objects = np.asarray(Image.open(io.BytesIO(archive.read("instance/val/a.png"))))
    assert classes.shape == (480, 640)
    assert (classes[45, 45], classes[25, 35], classes[5, 5]) == (2, 0, 2)
    assert (objects[45, 45], objects[25, 25], objects[15, 15]) == (1, 2, 2)
    assert np.count_nonzero(objects == 2) == 900
    table = archive.read("classes.csv").decode().splitlines()
    assert table[1:3] == ["0,background,,#000000", "1,Vehicle,vehicle,#111111"]
    assert archive.read("instances.csv").decode().splitlines()[1].startswith("val/a.jpg,1,2,Car,")


def test_image_folder(tmp_path: Path):
    """Given a box and an answer, the line has both in the columns Hugging Face shows."""
    labels = [label("bbox", BOX), label("answer", {"value": "sun"}, "weather")]
    record = Record(item(), labels, split="train", media_path="train/a.jpg")
    archive, warnings = export(tmp_path, "imagefolder", record, splits=("train", "test"))
    assert warnings == []
    assert json.loads(archive.read("train/metadata.jsonl")) == {
        "file_name": "a.jpg",
        "weather": "sun",
        "objects": {"bbox": [[64, 48, 128, 96]], "categories": ["Car"], "area": [12288]},
    }
    assert "test/metadata.jsonl" not in archive.namelist(), "load_dataset refuses it"


def test_mot(tmp_path: Path):
    """Given a track, there is a line per visible frame, and frames and pixels count from 1."""
    archive, _ = export(tmp_path, "mot", Record(video(), [label("bbox", TRACK)], split="train"))
    lines = archive.read("train/clips/drive/gt/gt.txt").decode().splitlines()
    assert lines[:2] == ["2,1,1,1,10,10,1,2,1", "3,1,11,1,10,10,1,2,1"]
    assert [int(line.split(",")[0]) for line in lines] == [2, 3, 4, 5, 8, 9]
    settings = archive.read("train/clips/drive/seqinfo.ini").decode()
    assert "name=drive\n" in settings and "frameRate=25\nseqLength=10\n" in settings
    assert archive.read("train/clips/drive/gt/labels.txt").decode().splitlines()[1] == "Car"


def test_mot_works_out_what_is_visible(tmp_path: Path):
    """Given boxes that nobody rated, what is in front and the edge of the picture hide them."""

    def track(x: float, y: float, w: float, h: float, **more: object) -> ExportLabel:
        shape = {"x": x, "y": y, "w": w, "h": h}
        return label("bbox", {"keyframes": [{"frame": 0, "shape": shape}], "end_frame": 0}, **more)

    item = video()
    assert item.width and item.height
    labels = [
        track(0, 0, 100, 100),
        track(50, 20, 100, 100),  # lower, so in front: hides 50 x 80 of the first
        track(80, 60, 10, 70),  # hides 10 x 40 of the first again, and 10 x 60 of the second
        track(item.width - 10, 0, 40, 50),
    ]
    archive, _ = export(tmp_path, "mot", Record(item, labels, split="train"))
    lines = archive.read("train/clips/drive/gt/gt.txt").decode().splitlines()
    assert [float(line.split(",")[-1]) for line in lines] == [0.6, 0.94, 1, 0.25]


# As in MOT17: a person who is out of sight for a while, a reflection that is not scored, and
# somebody else after that.
MOT = """\
1,1,11,21,30.5,60,1,1,1
2,1,13,21,30.5,60,1,1,0.5
3,1,15,21,30.5,60,1,1,0.5
6,1,21,21,30.5,60,1,1,0.25
2,2,101,1,10,20,0,12,1
3,2,101,1,10,20,0,12,1
3,7,201,1,10,20,1,3,1
"""


def _zip(path: Path, files: dict[str, str | bytes]) -> Source:
    with zipfile.ZipFile(path, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return Source(path, path.name)


def test_mot_reads_the_files_of_the_benchmark(tmp_path: Path):
    """Given two sequences with detections beside them, each is a video with its own tracks."""
    ini = "[Sequence]\nname=MOT17-02\nframeRate=30\nseqLength=9\nimWidth=1920\nimHeight=1080\n"
    source = _zip(
        tmp_path / "MOT17.zip",
        {
            "MOT17/train/MOT17-02/gt/gt.txt": MOT,
            "MOT17/train/MOT17-02/det/det.txt": "1,-1,5,5,10,10,0.9,-1,-1,-1\n",
            "MOT17/train/MOT17-02/seqinfo.ini": ini,
            "MOT17/train/MOT17-04/gt/gt.txt": "",
        },
    )
    assert recognize(source).id == "mot"
    first, second = FORMATS["mot"].reader(source)
    assert (first.key, first.size) == ("MOT17/train/MOT17-02", (1920, 1080))
    assert (second.key, second.labels) == ("MOT17/train/MOT17-04", [])
    person, reflection = first.labels[:2]
    assert [x.class_name for x in first.labels] == ["Pedestrian", "Reflection", "Car"]
    assert (person.attributes, reflection.attributes) == ({}, {"ignore": True, "visibility": 1})
    assert person.data["end_frame"] == 5
    found = [geometry.shape_at(person.data, n) for n in range(6)]
    assert [f and f[0]["x"] for f in found] == [10, 12, 14, None, None, 20]
    assert [f and f[1].get("visibility") for f in found] == [1, 0.5, 0.5, None, None, 0.25]
    assert len(reflection.data["keyframes"]) == 2


def test_cvat_tracks_that_show_nothing_are_counted(tmp_path: Path):
    """Given a track that is outside in all of its frames, a warning says that it is left out."""
    text = """<annotations><meta><task><size>9</size></task></meta>
      <track id="0" label="Car"><box frame="0" outside="1" occluded="0" keyframe="1"
        xtl="1" ytl="1" xbr="5" ybr="5" /></track></annotations>"""
    items, source = read_text(tmp_path, "cvat", "a.xml", text)
    assert not any(i.labels for i in items)
    assert describe(source.warnings) == ["Left out 1 track without a visible shape"]


def test_mot_of_one_video(tmp_path: Path):
    """Given a ZIP file that is the folder of one video, as from CVAT, it gives the name."""
    source = _zip(tmp_path / "drive.zip", {"gt/gt.txt": MOT, "gt/labels.txt": "person\n"})
    assert [item.key for item in FORMATS["mot"].reader(source)] == ["drive"]


def test_yolo_of_darknet_with_other_splits(tmp_path: Path):
    """Given a split called Holdout, its list of images is not taken for labels."""
    files = {
        "obj.names": "cat\ndog\n",
        "Holdout.txt": "data/obj_Holdout_data/a.jpg\n",
        "obj_Holdout_data/a.txt": "1 0.5 0.5 0.2 0.2\n",
    }
    source = _zip(tmp_path / "yolo.zip", files)
    assert recognize(source).id == "yolo"
    [found] = FORMATS["yolo"].reader(source)
    assert [x.class_name for x in found.labels] == ["dog"]


def test_mot_there_and_back(tmp_path: Path):
    """Given labels of the benchmark, writing them gives the same lines with its class numbers."""
    schema = LabelSchema.model_validate(
        {
            "classes": [
                {
                    "id": name.lower(),
                    "name": name,
                    "color": "#111111",
                    "kinds": ["bbox"],
                    "attributes": [
                        {"id": "ignore", "name": "Ignore", "type": "boolean"},
                        {"id": "visibility", "name": "Visibility", "type": "number"},
                    ],
                }
                for name in ("Dog", "Car", "Reflection", "Pedestrian")
            ]
        }
    )
    [found], _ = read_text(tmp_path, "mot", "gt.txt", MOT.replace(",7,", ",3,"))
    labels = [
        label("bbox", x.data, x.class_name.lower(), attributes=x.attributes) for x in found.labels
    ]
    archive = Archive(tmp_path / "again.zip")
    writer = FORMATS["mot"].writer(archive, ExportInfo("Street", "First", "", schema, 1))
    writer.add(Record(video(), labels))
    archive.close()
    assert archive.warnings == {}
    written = zipfile.ZipFile(tmp_path / "again.zip")
    again = written.read("train/clips/drive/gt/gt.txt").decode()
    assert again == MOT.replace(",7,", ",3,")
    names = written.read("train/clips/drive/gt/labels.txt").decode().splitlines()
    assert (names[0], names[11], names[13]) == ("Pedestrian", "Reflection", "Dog")


def test_mot_results_and_other_programs(tmp_path: Path):
    """Given results of a tracker and frames from 0, they are suggestions with a confidence."""
    text = "0,4,1,1,10,10,0.8,-1,-1,-1\n0,4,2,2,10,10,0.8,-1,-1,-1\n1,4,1,1,10,10,0.6,-1,-1,-1\n"
    [found], source = read_text(tmp_path, "mot", "MOT17-02.txt", text + "1,5,1,1,0,10,1,-1,-1,-1\n")
    assert (found.key, found.is_suggested, len(found.labels)) == ("MOT17-02", True, 1)
    assert found.labels[0].confidence == pytest.approx(0.7)
    assert [k["frame"] for k in found.labels[0].data["keyframes"]] == [0, 1]
    assert describe(source.warnings) == [
        "Counted the frames of 1 video from 0, as the file does",
        "Left out 1 box of an object that has another one in the same frame",
        "Left out 1 box without a size",
    ]
    with pytest.raises(ValueError, match=r"yolo.txt, line 1"):
        read_text(tmp_path, "mot", "yolo.txt", "0 0.5 0.5 0.2 0.2\n")


def test_mot_says_which_attributes_it_drops(tmp_path: Path):
    """Given an attribute that changes in a track, the export says by its name that it is lost."""
    _, warnings = export(tmp_path, "mot", Record(video(), [label("bbox", TRACK)]))
    assert warnings == ['"Speed" was dropped from 1 label']


def test_mot_has_the_visibility_of_the_template(tmp_path: Path):
    """Given the choices of the template for tracking, the column for visibility has them."""
    template = Path(formats.__file__).parents[1] / "templates/video-tracking.yaml"
    schema = LabelSchema.model_validate(yaml.safe_load(template.read_text())["label_schema"])
    box, frames = {"x": 0, "y": 0, "w": 9, "h": 9}, ((0, "full"), (1, "partly"), (2, "barely"))
    track = {
        "keyframes": [
            {"frame": n, "shape": box, "hidden": False, "attributes": {"visibility": seen}}
            for n, seen in frames
        ],
        "end_frame": 2,
    }
    said = label("bbox", track, "person", attributes={"activity": "walking"})
    archive, warnings = export(tmp_path, "mot", Record(video(), [said]), schema=schema)
    lines = archive.read("train/clips/drive/gt/gt.txt").decode().splitlines()
    assert [line.rpartition(",")[2] for line in lines] == ["1", "0.75", "0.25"]
    assert warnings == ['"Activity" was dropped from 1 label']


def test_tracks_keep_only_the_keyframes_they_need():
    """Given a box in every frame, only turns and changed attributes are keyframes."""
    seen = {n: ({"x": min(n, 50) * 2, "y": 0, "w": 9, "h": 9}, {}) for n in range(100)}
    seen |= {n: (seen[n][0], {"speed": 1}) for n in range(70, 100)}
    track = track_of(seen)
    assert [k["frame"] for k in track["keyframes"]] == [0, 50, 70, 99]
    for n, (box, attributes) in seen.items():
        shape, values = geometry.shape_at(track, n)
        assert ([shape[k] for k in "xywh"], values) == (
            pytest.approx([box[k] for k in "xywh"], abs=0.01),
            attributes,
        )


def test_davis_keeps_one_number_per_object(tmp_path: Path):
    """Given masks that hide, change and overlap, each object has its number in every frame."""

    def square(x: int) -> dict:
        bitmap = np.zeros((48, 64), bool)
        bitmap[4:14, x : x + 10] = True
        return geometry.encode(bitmap)

    first = {
        "keyframes": [
            {"frame": 0, "shape": square(0)},
            {"frame": 3, "shape": square(0), "hidden": True},
            {"frame": 5, "shape": square(30)},
        ],
        "end_frame": 7,
    }
    second = {"keyframes": [{"frame": 1, "shape": square(5)}]}
    clip = video(width=64, height=48)
    labels = [label("mask", first), label("mask", second), label("bbox", TRACK)]
    archive, warnings = export(tmp_path, "davis", Record(clip, labels))
    assert warnings == ["Left out 1 box, which this format has no place for"]
    pictures = [
        np.asarray(Image.open(io.BytesIO(archive.read(f"Annotations/clips/drive/{n:05}.png"))))
        for n in range(10)
    ]
    assert [n for n, p in enumerate(pictures) if (p == 1).any()] == [0, 1, 2, 5, 6, 7]
    assert [n for n, p in enumerate(pictures) if (p == 2).any()] == list(range(1, 10))
    assert (pictures[1][5, 2], pictures[1][5, 7]) == (1, 2), "the last one is on top"
    objects = json.loads(archive.read("meta.json"))["videos"]["clips/drive"]["objects"]
    assert objects["1"]["category"] == "Car"
    assert objects["1"]["frames"][2:4] == ["00002", "00005"]

    source = Source(tmp_path / "davis.zip", "x.zip")
    assert recognize(source).id == "davis"
    [again] = FORMATS["davis"].reader(source)
    assert (again.key, again.size) == ("clips/drive", (64, 48))
    assert [x.class_name for x in again.labels] == ["Car", "Car"]
    for n, picture in enumerate(pictures):
        for number, track in enumerate(again.labels, 1):
            found = geometry.shape_at(track.data, n)
            area = geometry.decode(found[0]) if found else np.zeros((48, 64), bool)
            assert np.array_equal(area, picture == number)


def test_davis_with_every_fifth_frame(tmp_path: Path):
    """Given frames that are labeled now and then, as in YouTube-VOS, objects stay in between."""

    def png(*numbers: int) -> bytes:
        out = io.BytesIO()
        Image.fromarray(np.array([[0, *numbers]], np.uint8)).save(out, "PNG")
        return out.getvalue()

    source = _zip(
        tmp_path / "vos.zip",
        {
            "train/Annotations/0a/00000.png": png(1, 0),
            "train/Annotations/0a/00005.png": png(1, 255),
            "train/Annotations/0a/00010.png": png(0, 3),
            "train/meta.json": '{"videos": {"0a": {"objects": {"1": {"category": "owl"}}}}}',
        },
    )
    [found] = FORMATS["davis"].reader(source)
    owl, other = found.labels
    assert (owl.class_name, other.class_name) == ("owl", "Object")
    assert (len(owl.data["keyframes"]), owl.data["end_frame"]) == (1, 9)
    assert (other.data["keyframes"][0]["frame"], other.data["end_frame"]) == (10, 10)
    assert describe(source.warnings) == ["Left out the areas in 1 frame that are not to be scored"]


def test_davis_2016_has_one_object_in_white(tmp_path: Path):
    """Given videos with no number but 255, it is the object, and not an area to leave out."""
    out = io.BytesIO()
    Image.fromarray(np.array([[0, 255]], np.uint8)).save(out, "PNG")
    source = _zip(tmp_path / "davis.zip", {"Annotations/480p/bear/00000.png": out.getvalue()})
    [found] = FORMATS["davis"].reader(source)
    assert len(found.labels) == 1 and describe(source.warnings) == []


def test_kitti_boxes(tmp_path: Path):
    """Given a box in an image, the line has the values KITTI uses for what is not known."""
    labels = [label("bbox", BOX, "person"), label("bbox", BOX, attributes={"occluded": True})]
    archive, _ = export(tmp_path, "kitti", Record(item(), labels, split="train"), splits=("train",))
    first, second = archive.read("training/label_2/a.txt").decode().splitlines()
    assert first == (
        "Traffic_police -1.00 3 -10.00 64.00 48.00 192.00 144.00 "
        "-1.00 -1.00 -1.00 -1000.00 -1000.00 -1000.00 -10.00"
    )
    assert second.startswith("Car -1.00 1 ")
    assert archive.read("ImageSets/train.txt") == b"a\n"


def test_kitti_cuboids(tmp_path: Path):
    """Given a cuboid, reading it the way KITTI is read gives the same cuboid back."""
    cuboid = {"center": [10, 5, -0.5], "size": [4, 2, 1.5], "rotation": [0, 0, 30]}
    scan = item("scan.pcd", modality=Modality.POINTCLOUD, media_type="application/x-pcd")
    archive, warnings = export(tmp_path, "kitti", Record(scan, [label("cuboid", cuboid)]))
    assert warnings == []
    [line] = archive.read("training/label_2/scan.txt").decode().splitlines()
    height, width, length, x, y, z, turn = map(float, line.split()[8:])
    assert (height, width, length) == (1.5, 2, 4)
    # 5 m to the left is x -5; the bottom is 1.25 m below the sensor; 10 m ahead is z 10.
    assert (x, y, z) == (-5, 1.25, 10)
    assert turn == pytest.approx(-np.radians(30) - np.pi / 2, abs=0.0001)
    calibration = dict(
        row.split(": ") for row in archive.read("training/calib/scan.txt").decode().splitlines()
    )
    to_camera = np.array(calibration["Tr_velo_to_cam"].split(), float).reshape(3, 4)
    bottom = to_camera[:, :3].T @ np.array([x, y, z])
    assert (bottom + np.array([0, 0, height / 2])).tolist() == cuboid["center"]
    assert np.degrees(-(turn + np.pi / 2)) == pytest.approx(30, abs=0.01)


def test_kitti_tracks_of_a_drive(tmp_path: Path):
    """Given a parked car and a sensor that drives past, each scan has the car where it sees it.

    The sensor goes 2 m and turns by 90 degrees to the left in 2 scans, and the car has one
    keyframe. In the last scan it is hidden. Reading the file gives the same boxes back.
    """
    poses = np.stack([np.eye(4)] * 4)
    for n, turn in enumerate(np.arange(4) * np.pi / 4):
        poses[n, 0, 3] = n
        poses[n, :2, :2] = [[np.cos(turn), -np.sin(turn)], [np.sin(turn), np.cos(turn)]]
    shape = {"center": [10, 5, -0.5], "size": [4, 2, 1.5], "rotation": [0, 0, 0]}
    track = {"keyframes": [{"frame": 0, "shape": shape, "hidden": False}], "end_frame": 2}
    values = {"modality": Modality.POINTCLOUD, "media_type": "application/zip", "frame_count": 4}
    drive = item("trip.zip", poses=poses, fps=10, **values)
    archive, warnings = export(tmp_path, "kitti", Record(drive, [label("cuboid", track)]))
    assert warnings == []
    text = archive.read("training/label_02/trip.txt").decode()
    lines = [line.split() for line in text.splitlines()]
    assert [line[:3] for line in lines] == [[str(n), "0", "Car"] for n in range(3)]
    # From 2 m ahead and turned to the left, the car is 5 m ahead and 8 m to the right.
    x, _, z = map(float, lines[2][13:16])
    assert (x, z) == pytest.approx((8, 5), abs=0.001)

    with zipfile.ZipFile(tmp_path / "back.zip", "w") as z_:
        z_.writestr("label_02/trip.txt", text)
        z_.writestr("calib/trip.txt", archive.read("training/calib/trip.txt"))
    source = Source(tmp_path / "back.zip", "back.zip")
    source.modality = Modality.POINTCLOUD
    [found] = FORMATS["kitti"].reader(source)
    [back] = found.labels
    assert [k["frame"] for k in back.data["keyframes"]] == [0, 1, 2]
    last = back.data["keyframes"][2]["shape"]
    assert last["center"] == pytest.approx([5, -8, -0.5], abs=0.001)
    assert last["rotation"][2] == pytest.approx(-90, abs=0.01)


def test_kitti_counts_what_a_drive_loses_once(tmp_path: Path):
    """Given an object in 3 scans with an attribute that KITTI lacks, one label lost it.

    Given the same file without a calibration, one cuboid is left out.
    """
    shape = {"center": [10, 5, -0.5], "size": [4, 2, 1.5], "rotation": [0, 9, 0]}
    track = {"keyframes": [{"frame": 0, "shape": shape, "hidden": False}], "end_frame": 2}
    values = {"modality": Modality.POINTCLOUD, "media_type": "application/zip", "frame_count": 3}
    labels = [label("cuboid", track, attributes={"color": "red"})]
    archive, warnings = export(tmp_path, "kitti", Record(item("trip.zip", **values), labels))
    assert sorted(warnings) == [
        '"color" was dropped from 1 label',
        "Roll and pitch were dropped from 1 cuboid",
    ]
    path = tmp_path / "trip.txt"
    path.write_bytes(archive.read("training/label_02/trip.txt"))
    source = Source(path, "trip.txt")
    source.modality = Modality.POINTCLOUD
    [found] = FORMATS["kitti"].reader(source)
    assert (found.labels, describe(source.warnings)) == (
        [],
        ["Left out 1 cuboid without a calibration, which belongs into calib/"],
    )


def test_kitti_reads_a_drive_beside_single_scans(tmp_path: Path):
    """Given an export with a drive and a scan, each file is read as what it is."""
    shape = {"center": [10, 5, -0.5], "size": [4, 2, 1.5], "rotation": [0, 0, 0]}
    track = {"keyframes": [{"frame": 0, "shape": shape, "hidden": False}], "end_frame": 1}
    values = {"modality": Modality.POINTCLOUD, "media_type": "application/zip", "frame_count": 2}
    drive = Record(item("trip.zip", **values), [label("cuboid", track)])
    single = item("scan.pcd", modality=Modality.POINTCLOUD, media_type="application/x-pcd")
    export(tmp_path, "kitti", drive, Record(single, [label("cuboid", shape)]))
    source = Source(tmp_path / "kitti.zip", "kitti.zip")
    source.modality = Modality.POINTCLOUD
    found = {i.key: i.labels for i in FORMATS["kitti"].reader(source)}
    assert len(found["trip"][0].data["keyframes"]) == 2
    assert found["scan"][0].data["center"] == pytest.approx(shape["center"])


# A camera that is tilted and turned a little, as real ones are.
CALIBRATION = """\
P2: 721.5 0 609.6 44.86 0 721.5 172.9 0.2164 0 0 1 0.00275
R0_rect: 0.99992 0.00984 -0.00745 -0.00987 0.99994 -0.00427 0.00740 0.00435 0.99996
Tr_velo_to_cam: 0.00753 -0.99997 -0.00062 -0.004 0.0148 0.00073 -0.99989 -0.076 0.99986 0.00752 \
0.01481 -0.272
"""
KITTI_FRAME = """\
Car 0.34 2 -1.58 587.01 173.33 614.12 200.12 1.65 1.67 3.64 -0.65 1.71 46.70 -1.59
Cyclist 0.00 3 -2.46 665.45 160.00 717.93 217.99 1.72 0.47 1.65 2.45 1.35 22.10 -2.35
DontCare -1 -1 -10 503.89 169.71 590.61 190.13 -1 -1 -1 -1000 -1000 -1000 -10
"""
LEVELS = [{"id": n, "name": f"Level {n}"} for n in "012"]


def kitti_schema(occluded: dict, *kinds: str) -> LabelSchema:
    attributes = [
        {"id": "truncated", "name": "Truncated", "type": "number"},
        {"id": "occluded", "name": "Occluded"} | occluded,
    ]
    made = [
        {"id": n, "name": n, "color": "#111111", "kinds": kinds, "attributes": attributes}
        for n in ("Car", "Cyclist", "DontCare")
    ]
    return LabelSchema.model_validate({"classes": made})


def kitti_frame(path: Path, modality: Modality, *, calibrated: bool = True) -> tuple:
    """Read the frame. Returns its labels as they can be exported, and the warnings."""

    def fits(schema: LabelSchema) -> list[ExportLabel]:
        names = [NameIndex(schema).resolve(x) for x in found.labels]
        return [label(x.kind, x.data, x.class_name, attributes=x.attributes) for x in names]

    with zipfile.ZipFile(path / "frames.zip", "w") as z:
        z.writestr("training/label_2/000007.txt", KITTI_FRAME)
        if calibrated:
            z.writestr("training/calib/000007.txt", CALIBRATION)
    source = Source(path / "frames.zip", "frames.zip")
    source.modality = modality
    assert recognize(source, [modality]).id == "kitti"
    [found] = FORMATS["kitti"].reader(source)
    assert found.key == "000007"
    return fits, describe(source.warnings)


@pytest.mark.parametrize("occluded", [{"type": "number"}, {"type": "select", "options": LEVELS}])
def test_kitti_comes_back_the_same(tmp_path: Path, occluded: dict):
    """Given a frame of KITTI and the calibration of its scan, the same lines come back.

    What a scan has no place for is reported.
    """
    fits, warnings = kitti_frame(tmp_path, Modality.POINTCLOUD)
    assert warnings == [
        "Left out the box in the image of 2 cuboids",
        "Left out 1 area called DontCare, as a scan has no place for them",
    ]
    schema = kitti_schema(occluded, "cuboid")
    labels = fits(schema)
    assert labels[0].data["size"] == [3.64, 1.67, 1.65]
    assert labels[0].data["center"][:2] == pytest.approx([46.9, 0.7], abs=0.6)
    assert labels[0].attributes["truncated"] == 0.34 and "occluded" not in labels[1].attributes
    metadata = {"calib": CALIBRATION, "image_size": [1242, 375]}
    scan = item("000007.bin", modality=Modality.POINTCLOUD, metadata=metadata)
    archive, warnings = export(tmp_path, "kitti", Record(scan, labels), schema=schema)
    assert warnings == [] and archive.read("training/calib/000007.txt").decode() == CALIBRATION
    lines = archive.read("training/label_2/000007.txt").decode().splitlines()
    for ours, theirs in zip(lines, KITTI_FRAME.splitlines()[:2], strict=True):
        a, b = ours.split(), theirs.split()
        assert (a[:3], a[8:]) == (b[:3], b[8:])
        assert list(map(float, a[4:8])) == pytest.approx(list(map(float, b[4:8])), abs=8)


def test_kitti_boxes_come_back_the_same(tmp_path: Path):
    """Given a project with pictures, the boxes are read, also those of areas nobody labeled."""
    fits, warnings = kitti_frame(tmp_path, Modality.IMAGE, calibrated=False)
    assert warnings == ["Kept only the box in the image of 2 cuboids"]
    schema = kitti_schema({"type": "number"}, "bbox")
    archive, _ = export(tmp_path, "kitti", Record(item("000007.png"), fits(schema)), schema=schema)
    lines = archive.read("training/label_2/000007.txt").decode().splitlines()
    for ours, theirs in zip(lines, KITTI_FRAME.splitlines(), strict=True):
        a, b = ours.split(), theirs.split()
        assert (a[0], a[4:8]) == (b[0], b[4:8])
        assert list(map(float, a[1:3])) == list(map(float, b[1:3]))


def test_kitti_says_what_is_missing(tmp_path: Path):
    """Given cuboids without a calibration or in another format, nothing is guessed."""
    fits, warnings = kitti_frame(tmp_path, Modality.POINTCLOUD, calibrated=False)
    assert fits(kitti_schema({"type": "number"}, "cuboid")) == []
    assert "Left out 2 cuboids without a calibration, which belongs into calib/" in warnings
    with pytest.raises(ValueError, match="KITTI has 15 columns"):
        read_text(tmp_path, "kitti", "a.txt", "0 0.5 0.5 0.1 0.1\n")
    scan = item("a.bin", modality=Modality.POINTCLOUD, metadata={"calib": "P2: 1 2"})
    _, warnings = export(tmp_path, "kitti", Record(scan, []))
    assert warnings == ["Ignored the calibration of 1 scan, which is not one of KITTI"]


def test_kitti_box_of_a_car_beside_the_camera(tmp_path: Path):
    """Given a car that begins behind the camera, its box ends at the edge of the image."""
    beside = {"center": [2, 3, -1], "size": [4.2, 1.8, 1.5]}
    behind = beside | {"center": [-20, 3, -1]}
    metadata = {"calib": CALIBRATION, "image_size": [1242, 375]}
    scan = item("a.bin", modality=Modality.POINTCLOUD, metadata=metadata)
    labels = [label("cuboid", beside), label("cuboid", behind)]
    archive, _ = export(tmp_path, "kitti", Record(scan, labels))
    first, second = archive.read("training/label_2/a.txt").decode().splitlines()
    left, _, right, bottom = map(float, first.split()[4:8])
    assert (left, bottom) == (0, 374) and 200 < right < 620
    assert second.split()[4:8] == ["0.00"] * 4


def test_formats_say_what_they_cannot_hold(tmp_path: Path):
    """Given labels of every kind, each format writes what it can and reports all others."""
    labels = [
        label("bbox", BOX | {"r": 5}, attributes={"speed": 3}),
        label("polygon", DONUT),
        label("polyline", {"points": [[1, 2], [3, 4]]}),
        label("keypoints", FACE, "person"),
        label("mask", geometry.encode(np.ones((480, 640)))),
        label("answer", {"value": "sun"}, "weather"),
    ]
    for chosen in FORMATS.values():
        if chosen.writer is None or chosen.lossless or Modality.IMAGE not in chosen.modalities:
            continue
        _, warnings = export(tmp_path, chosen.id, Record(item(), labels))
        for lost in {x.kind for x in labels} - chosen.kinds:
            noun = {"bbox": "box", "polyline": "path", "keypoints": "skeleton"}.get(lost, lost)
            assert any(noun in w for w in warnings), f"{chosen.id} says nothing about {lost}"
        assert chosen.how_to_load, chosen.id


def test_activitynet_there_and_back(tmp_path: Path):
    """Given moments, the file is a ground truth of the benchmark, and reading gives them back."""
    schema = LabelSchema.model_validate(
        {"classes": [{"id": "jump", "name": "Long jump", "color": "#111111", "kinds": ["segment"]}]}
    )
    moment = label("segment", {"start_ms": 1500, "end_ms": 4040}, "jump")
    record = Record(video(duration_ms=9500), [moment], split="val")
    archive, warnings = export(tmp_path, "activitynet", record, schema=schema)
    assert warnings == []
    assert json.loads(archive.read("activitynet.json"))["database"]["clips/drive"] == {
        "duration": 9.5,
        "subset": "validation",
        "resolution": "640x480",
        "annotations": [{"segment": [1.5, 4.04], "label": "Long jump"}],
    }
    source = Source(tmp_path / "activitynet.zip", "x.zip")
    assert recognize(source).id == "activitynet"
    [found] = read(tmp_path, "activitynet")
    [again] = found.labels
    assert (found.key, again.class_name, again.data) == ("clips/drive", "Long jump", moment.data)


def test_activitynet_reads_what_a_detector_found(tmp_path: Path):
    """Given the results that are sent to the benchmark, they are suggestions with a score."""
    results = {"v1": [{"label": "Long jump", "score": 0.61, "segment": [0.5, 2]}], "v2": []}
    content = json.dumps({"version": "1.3", "results": results, "external_data": {}})
    items, _ = read_text(tmp_path, "activitynet", "results.json", content)
    assert [(i.key, i.is_suggested, len(i.labels)) for i in items] == [
        ("v1", True, 1),
        ("v2", True, 0),
    ]
    assert items[0].labels[0].confidence == 0.61
