"""Boxes in tables as other programs write them, VIA, and image folders of Hugging Face."""

import csv
import io
import json
from pathlib import Path
from typing import Any

import openpyxl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from openannotate_server.formats.base import Source, describe
from openannotate_server.formats.recognize import recognize
from openannotate_server.labels import Kind, Modality
from tests.formats_help import answer, label, read, record, write
from tests.test_moving import packed

IMAGES = {Modality.IMAGE}


def table(*rows: list[Any]) -> str:
    """Return rows as CSV."""
    out = io.StringIO()
    csv.writer(out).writerows(rows)
    return out.getvalue()


def sheet(*rows: list[Any]) -> bytes:
    """Return rows as an Excel file."""
    book = openpyxl.Workbook()
    for row in rows:
        book.active.append(row)
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def found_in(tmp_path: Path, name: str, content: str | bytes | dict[str, Any]) -> tuple:
    """Read a file or an archive the way people send it, without naming its format."""
    content = packed(content) if isinstance(content, dict) else content
    (tmp_path / name).write_bytes(content.encode() if isinstance(content, str) else content)
    source = Source(tmp_path / name, name)
    chosen = recognize(source, IMAGES)
    return chosen.id, list(chosen.reader(source)), source


def boxes(item) -> list[tuple]:
    """Return the class, x, y, width and height of each label."""
    return [(x.class_name, *(round(x.data[k], 3) for k in "xywh")) for x in item.labels]


def test_a_table_without_names_of_columns(tmp_path: Path):
    """Given lines of keras-retinanet, one with only the image says that nothing is in it."""
    text = "/set/a.jpg,10,20,50,60,cat\n/set/a.jpg,1.5,2,3,4,dog\n/set/b.jpg,,,,,\n"
    files = {"annotations.csv": text, "classes.csv": "cat,0\ndog,1\nbird,2\n"}
    format_id, [a, b], source = found_in(tmp_path, "set.zip", files)
    assert (format_id, a.key, b.key) == ("csv", "/set/a.jpg", "/set/b.jpg")
    assert boxes(a) == [("cat", 10, 20, 40, 40), ("dog", 1.5, 2, 1.5, 2)]
    assert b.labels == [] and b.is_checked
    assert list(source.classes) == ["cat", "dog", "bird"] and not source.warnings
    # An image without anything can come first.
    _, [b, a], _ = found_in(tmp_path, "turned.csv", "b.jpg,,,,,\na.jpg,10,20,50,60,cat\n")
    assert b.labels == [] and boxes(a) == [("cat", 10, 20, 40, 40)]


def test_a_table_without_names_and_with_sizes(tmp_path: Path):
    """Given lines of SKU-110K, the last two numbers are the size of the image."""
    line = "train_0.jpg,208,537,422,814,object,3024,3024\n"
    _, [item], _ = found_in(tmp_path, "train.csv", line)
    assert item.size == (3024, 3024) and boxes(item) == [("object", 208, 537, 214, 277)]


@pytest.mark.parametrize(
    "cells, expected, said",
    [
        (["[60.0, 30.0, 30.0, 20.0]", "[0, 0, 40, 50]"], (60, 30, 30, 20), "x, y, width"),
        (["60 30 90 50", "0 0 40 50"], (60, 30, 30, 20), "the left, top, right and bottom"),
        (["60,30,30,40", "0,0,40,50"], (60, 30, 30, 40), "x, y, width"),
        (["(0.6, 0.3, 0.9, 0.5)", "0 0 0.4 0.5"], (0.6, 0.3, 0.3, 0.2), "the left, top"),
    ],
)
def test_four_numbers_in_one_column(tmp_path: Path, cells: list, expected: tuple, said: str):
    """Given a column bbox, the rows decide what its numbers are, and people are told.

    Without a column for the class, everything is an object.
    """
    rows = [["image_id", "width", "height", "bbox", "source"]]
    rows += [["cat1", 100, 80, cell, "usask_1"] for cell in cells]
    _, [item], source = found_in(tmp_path, "train.csv", table(*rows))
    assert item.key == "cat1" and boxes(item)[0] == ("Object", *expected)
    ignored, took = describe(source.warnings)
    assert ignored == "Ignored columns that are not known here: source"
    assert took.startswith(f"Took the four numbers in the column bbox as {said}")


OPEN_IMAGES = table(
    [
        *("ImageID", "Source", "LabelName", "Confidence", "XMin", "XMax", "YMin", "YMax"),
        *("IsOccluded", "IsTruncated", "IsGroupOf", "IsDepiction", "IsInside"),
    ],
    ["0a1b", "xclick", "/m/01yrx", 1, 0.1, 0.5, 0.125, 0.75, 1, 0, 1, -1, 0],
    ["0a1b", "xclick", "/m/02wvth", 1, 0, 1, 0, 1, 0, -1, 0, 0, 0],
)


def test_open_images(tmp_path: Path):
    """Given shares and codes, boxes are relative, and flags that are not set say nothing.

    The names are in a table beside it, with or without a first line. A group is a crowd.
    """
    names = '/m/01yrx,Cat\n/m/02wvth,"Fiat 500 ""topolino"""\n'
    for head in ("", "LabelName,DisplayName\n"):
        files = {"boxes.csv": OPEN_IMAGES, "class-descriptions.csv": head + names}
        _, [item], source = found_in(tmp_path, "set.zip", files)
        assert (item.key, item.relative, item.size) == ("0a1b", True, None)
        assert boxes(item) == [
            ("Cat", 0.1, 0.125, 0.4, 0.625),
            ('Fiat 500 "topolino"', 0, 0, 1, 1),
        ]
        assert [x.attributes for x in item.labels] == [{"occluded": True, "crowd": True}, {}]
        assert source.has_crowds
        assert describe(source.warnings) == ["Ignored columns that are not known here: Source"]
    _, [item], source = found_in(tmp_path, "boxes.csv", OPEN_IMAGES)
    assert item.labels[0].class_name == "/m/01yrx"
    assert any("such as /m/01yrx in place of names" in w for w in source.warnings)


@pytest.mark.parametrize(
    "header",
    [
        "image_name,class_name,x_min,y_min,x_max,y_max",
        "ImageID,LabelName,XMin,YMin,XMax,YMax",
        "img,category_name,left,top,right,bottom",
        "File Name,Label,x1,y1,x2,y2",
    ],
)
def test_columns_that_are_spelled_otherwise(tmp_path: Path, header: str):
    """Given other spellings of the same names, the box is the same."""
    _, [item], source = found_in(tmp_path, "t.csv", header + "\na.jpg,cat,10,20,50,60\n")
    assert item.key == "a.jpg" and boxes(item) == [("cat", 10, 20, 40, 40)]
    assert not source.warnings


def test_boxes_in_a_workbook(tmp_path: Path):
    """Given the same table in Excel, alone or in an archive, it is read like a CSV."""
    rows = [["image", "class", "x", "y", "width", "height"], ["a.jpg", "cat", 10, 20, 40.5, 40]]
    book = sheet(*rows, ["b.jpg", None, None, None, None, None])
    for name, content in (("boxes.xlsx", book), ("set.zip", {"set/boxes.xlsx": book})):
        format_id, [a, b], _ = found_in(tmp_path, name, content)
        assert (format_id, a.key, b.labels) == ("csv", "a.jpg", [])
        assert boxes(a) == [("cat", 10, 20, 40.5, 40)]


def test_what_a_table_lacks_is_said(tmp_path: Path):
    """Given rows without a class or a box and a table of other things, each is told once."""
    text = "image,class,x,y,width,height\na.jpg,No finding,,,,\nb.jpg,,1,2,3,4\nc.jpg,cat,1,2,3,4\n"
    files = {"boxes.csv": text, "sample_submission.csv": "image_id,PredictionString\na,1 2\n"}
    _, items, source = found_in(tmp_path, "set.zip", files)
    assert [(len(i.labels), i.is_unread) for i in items] == [(0, True), (0, True), (1, False)]
    assert describe(source.warnings) == [
        "Left out sample_submission.csv, which has no columns for boxes",
        "Left out 1 row with a class and no box",
        "Left out 1 row with a box and no class",
    ]
    with pytest.raises(ValueError, match=r"t\.csv, line 3: bbox has 3 numbers in place of four"):
        read("csv", "image,bbox\na.jpg,1 2 3 4\na.jpg,1 2 3\n", "t.csv")


# --- VIA -----------------------------------------------------------------------------------


def region(shape: str, attributes: dict[str, Any], **numbers: Any) -> dict[str, Any]:
    return {"shape_attributes": {"name": shape} | numbers, "region_attributes": attributes}


REGIONS = [
    region("rect", {"animal": "cat", "note": "asleep"}, x=60, y=30, width=30, height=20),
    region(
        "polygon",
        {"animal": "dog", "note": "", "parts": {"ear": True, "tail": True}},
        all_points_x=[10, 50, 30, 10],
        all_points_y=[10, 10, 60, 10],
    ),
    region("polyline", {"animal": "cat"}, all_points_x=[1, 2], all_points_y=[3, 4]),
    region("circle", {"animal": "cat"}, cx=50, cy=40, r=10),
    region("ellipse", {"animal": "cat"}, cx=50, cy=40, rx=20, ry=10, theta=1.5707963),
    region("point", {"animal": "cat"}, cx=5, cy=6),
]


def via(regions: Any, **about: Any) -> dict[str, Any]:
    image = {"filename": "cat1.jpg", "size": 5000, "regions": regions, "file_attributes": about}
    return {"cat1.jpg5000": image}


def extent(points: list) -> tuple:
    xs, ys = zip(*points, strict=True)
    return tuple(round(v) for v in (min(xs), min(ys), max(xs), max(ys)))


def test_annotations_of_via(tmp_path: Path):
    """Given every shape, circles and ellipses are outlines. What is chosen most is the class."""
    data = via(REGIONS, caption="A cat", weather={"sun": True, "rain": False}, credit="")
    format_id, [item], source = found_in(tmp_path, "via.json", json.dumps(data))
    assert (format_id, item.key, source.warnings) == ("via", "cat1.jpg", {})
    caption, weather, *shapes = item.labels
    assert (caption.class_name, caption.kind, caption.data) == (
        "caption",
        Kind.ANSWER,
        {"value": "A cat"},
    )
    assert (weather.class_name, weather.data) == ("weather", {"value": ["sun"]})
    assert [(x.class_name, x.kind.value) for x in shapes] == [
        ("cat", "bbox"),
        ("dog", "polygon"),
        ("cat", "polyline"),
        ("cat", "polygon"),
        ("cat", "polygon"),
        ("cat", "keypoints"),
    ]
    box, outline, path, circle, ellipse, point = shapes
    assert box.data == {"x": 60, "y": 30, "w": 30, "h": 20}
    assert (box.attributes, outline.attributes) == ({"note": "asleep"}, {"parts": "ear,tail"})
    assert outline.data["rings"] == [[[10, 10], [50, 10], [30, 60]]]
    assert path.data == {"points": [[1, 3], [2, 4]]}
    assert extent(circle.data["rings"][0]) == (40, 30, 60, 50)
    assert extent(ellipse.data["rings"][0]) == (40, 20, 60, 60), "a quarter of a turn"
    assert point.data == {"points": {"0": (5, 6, 2)}}


def test_a_project_of_via_and_version_1(tmp_path: Path):
    """Given a project, its setup says what the class is and which classes there are.

    What was exported from it as well comes once. Version 1 has regions in an object.
    """
    animal = {"type": "dropdown", "options": {"cat": "", "dog": "", "bird": ""}}
    setup = {"region": {"id": {"type": "text"}, "animal": animal}, "file": {}}
    regions = [region("rect", {"id": "7", "animal": "cat"}, x=1, y=2, width=3, height=4)]
    images = via(regions)
    project = {"_via_settings": {}, "_via_img_metadata": images, "_via_attributes": setup}
    files = {"set/project.json": project, "set/export.json": images}
    _, [item], source = found_in(tmp_path, "set.zip", files)
    assert (item.key, boxes(item)) == ("set/cat1.jpg", [("cat", 1, 2, 3, 4)])
    assert item.labels[0].attributes == {"id": "7"}
    assert list(source.classes) == ["cat", "dog", "bird"]
    old = via({"0": region("rect", {"name": "cat", "x": "y"}, x=1, y=2, width=3, height=4)})
    _, [item], _ = found_in(tmp_path, "old.json", json.dumps(old))
    assert boxes(item) == [("cat", 1, 2, 3, 4)]


def test_a_table_of_via(tmp_path: Path):
    """Given its CSV, with or without a # before the first name, an image without regions is one."""
    head = ["filename", "file_size", "file_attributes", "region_count", "region_id"]
    head += ["region_shape_attributes", "region_attributes"]
    shapes = [json.dumps(REGIONS[0][k]) for k in ("shape_attributes", "region_attributes")]
    for first in ("filename", "#filename"):
        rows = [[first, *head[1:]], ["cat1.jpg", 5000, "{}", 1, 0, *shapes]]
        rows.append(["cat2.jpg", 5000, '{"caption":"Nothing"}', 0, 0, "{}", "{}"])
        format_id, [a, b], _ = found_in(tmp_path, "via.csv", table(*rows))
        assert (format_id, a.key, b.key) == ("via", "cat1.jpg", "cat2.jpg")
        assert a.labels[0].data == {"x": 60, "y": 30, "w": 30, "h": 20}
        assert [x.data for x in b.labels] == [{"value": "Nothing"}] and not b.is_checked


def test_what_via_has_and_nobody_can_read(tmp_path: Path):
    """Given an unknown shape it is counted, and a broken one is named with its image."""
    data = via([region("star", {}, cx=1), region("rect", {}, x=1, y=2, width=3, height=4)])
    _, [item], source = found_in(tmp_path, "via.json", json.dumps(data))
    assert boxes(item) == [("Object", 1, 2, 3, 4)]
    assert describe(source.warnings) == ["Left out shapes of the type star"]
    with pytest.raises(ValueError, match=r"region 1 of cat1\.jpg: 'y' is missing"):
        read("via", json.dumps(via([region("rect", {}, x=1)])), "via.json")


# --- Image folders of Hugging Face -----------------------------------------------------------


def lines(*rows: dict[str, Any]) -> str:
    return "".join(json.dumps(row) + "\n" for row in rows)


BOX = [10.0, 10.0, 40.0, 50.0]


@pytest.mark.parametrize(
    "objects",
    [
        {"bbox": [BOX], "categories": [2], "area": [2000]},
        {"bbox": [BOX], "category": [2], "id": [7]},
        [{"bbox": BOX, "category": 2}],
        json.dumps({"bbox": [BOX], "categories": [2]}),
    ],
)
def test_objects_in_an_image_folder(tmp_path: Path, objects: Any):
    """Given an object of lists or a list of objects, numbers of classes stay numbers."""
    rows = [{"file_name": "0003.png", "objects": objects}, {"file_name": "4.png", "objects": []}]
    files = {"set/train/metadata.jsonl": lines(*rows)}
    format_id, [a, b], source = found_in(tmp_path, "set.zip", files)
    assert (format_id, a.key, a.file) == ("imagefolder", *["set/train/0003.png"] * 2)
    assert boxes(a) == [("2", 10, 10, 40, 50)]
    assert (b.labels, b.is_checked, source.warnings) == ([], True, {})
    assert found_in(tmp_path, "renamed.jsonl", lines(*rows))[0] == "imagefolder"


def test_labels_of_an_image_folder(tmp_path: Path):
    """Given a column label as CSV or Parquet, it is an answer, and other columns are metadata."""
    csv_file = "file_name,label,by\n1.jpg,cat,Ada\n2.jpg,,Ada\n"
    _, [a, b], source = found_in(tmp_path, "metadata.csv", csv_file)
    assert [(x.class_name, x.kind, x.data) for x in a.labels] == [
        ("label", Kind.ANSWER, {"value": "cat"})
    ]
    assert (b.labels, b.is_checked, b.metadata) == ([], False, {"by": "Ada"})
    assert list(source.warnings) == [
        "The column 'by' is no label. New items get it as metadata",
    ]
    feature = {"label": {"names": ["cat", "dog"], "_type": "ClassLabel"}}
    about = {"huggingface": json.dumps({"info": {"features": feature}})}
    rows = pa.table({"file_name": ["1.jpg", "2.jpg"], "label": [1, -1]})
    out = io.BytesIO()
    pq.write_table(rows.replace_schema_metadata(about), out)
    _, [a, b], _ = found_in(tmp_path, "metadata.parquet", out.getvalue())
    assert a.labels[0].data == {"value": "dog"} and b.labels == []


def test_our_image_folder_comes_back():
    """Given our own export with its README, every column is the answer to its question."""
    schema = {
        "classes": [{"id": "car", "name": "Car", "kinds": ["bbox"]}],
        "questions": [
            {"id": "objects", "title": "How many?", "type": "number"},
            {"id": "sharp", "title": "Sharp?", "type": "boolean"},
        ],
    }
    said = [label("bbox", "car", x=1, y=2, w=3, h=4), answer("objects", 3), answer("sharp", False)]
    written = write("imagefolder", schema, record("image", *said, key="a.jpg"))
    files = {name: written.text(name) for name in written.files}
    files["README.txt"] = "Tests: Export 1\n\nexported from OpenAnnotate on 2026-01-01"
    path = written.folder / "back.zip"
    path.write_bytes(packed(files))
    [item], warnings = read("imagefolder", path, "back.zip")
    assert item.key == "train/a.jpg" and not warnings
    car, *answers = item.labels
    assert (car.class_name, car.data) == ("Car", {"x": 1, "y": 2, "w": 3, "h": 4})
    assert {x.class_name: x.data["value"] for x in answers} == {"objects": 3, "sharp": False}


@pytest.mark.parametrize(
    "objects, why",
    [
        (
            {"bbox": [BOX], "categories": [1, 2]},
            "the lists in objects have different lengths",
        ),
        ({"bbox": [[1, 2]], "categories": [1]}, "a bbox is not a list of x, y, width and height"),
    ],
)
def test_broken_objects_are_named_with_their_row(objects: Any, why: str):
    """Given lists that do not fit together, the message says where and why."""
    with pytest.raises(ValueError, match=rf"m\.jsonl, row 1: {why}"):
        read("imagefolder", lines({"file_name": "a.jpg", "objects": objects}), "m.jsonl")
