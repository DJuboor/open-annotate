"""Lance tables: rows become items, and labels become columns of the same rows."""

import io
import json
from datetime import datetime
from pathlib import Path

import lance
import pyarrow as pa
import pytest
from PIL import Image

import openannotate as oa
from openannotate import lance_table


def _picture(shade):
    out = io.BytesIO()
    Image.new("RGB", (64, 48), (shade, 0, 0)).save(out, "PNG")
    return out.getvalue()


def _files(path):
    """Return the files with data and when they were written."""
    return {f.name: f.stat().st_mtime_ns for f in (Path(path) / "data").rglob("*") if f.is_file()}


def test_rows_go_out_and_labels_come_back_as_columns(client, name, tmp_path, lena):
    """Given pictures as blobs, what people say is next to them, and nothing else has changed."""
    path = str(tmp_path / "photos.lance")
    columns = [("shot", pa.int64()), lance.blob_field("frame"), ("camera", pa.string())]
    schema = pa.schema([*columns, ("vector", pa.list_(pa.float32(), 64)), ("raw", pa.binary())])
    rows = [
        pa.array([7, 8, 9]),
        lance.blob_array([_picture(n) for n in (10, 20, 30)]),
        pa.array(["north", "south", None]),
        pa.array([[0.5] * 64] * 3, schema.field("vector").type),
        pa.array([b"x"] * 3),
    ]
    table = lance.write_dataset(pa.table(rows, schema=schema), path, max_rows_per_file=2)
    data = client.datasets.create(name)
    with pytest.raises(ValueError, match="Say which one it is, as in columns"):
        data.add(table)
    with pytest.warns(UserWarning, match="'raw' holds files that were not added"):
        added = data.add(path, columns={"id": "shot", "image": "frame"})
    assert added.created == 3
    items = {item.key: item.metadata for item in data.items()}
    assert items == {"7.png": {"camera": "north"}, "8.png": {"camera": "south"}, "9.png": {}}

    car = oa.Class("Car", "bbox", attributes=[oa.Attribute("Parked", type="boolean")])
    questions = [
        oa.Question("Light", ["Day", "Night"]),
        oa.Question("Seen", ["Rain", "Snow"], type="multiselect"),
        oa.Question("Sharp", type="boolean"),
        oa.Question("Quality", type="rating"),
    ]
    schema = oa.Schema(classes=[car], questions=questions)
    project = client.projects.create(name, dataset=data, schema=schema, review_percent=0)
    with pytest.raises(oa.OpenAnnotateError, match="no finished tasks"):
        project.write_labels(table, on="shot")
    project.add_person("lena@example.com")
    answers = {"light": "night", "seen": ["rain", "snow"], "sharp": False, "quality": 4}
    box = oa.box("car", 1, 2, 30, 20)
    lena(project, box, *oa.labels.as_labels(answers), key="8.png")

    before = _files(path)
    made = project.write_labels(table, on="shot", prefix="oa_", tag="first")
    assert before.items() <= _files(path).items()
    none, row, other = made.to_table([n for n in made.schema.names if n[:3] == "oa_"]).to_pylist()
    assert set(none.values()) == set(other.values()) == {None}
    assert isinstance(row.pop("oa_finished_at"), datetime)
    mark = {"class": "car", "kind": "bbox", "box": [1, 2, 30, 20], "angle": 0}
    marks = [mark | {"attributes": {"parked": None}}]
    said = {f"oa_{question}": value for question, value in answers.items()}
    assert row == said | {"oa_marks": marks, "oa_agreement": None}

    lena(project, *oa.labels.as_labels(answers | {"light": "day"}), key="7.png")
    project.write_labels(path, on="shot", prefix="oa_")
    now, then = lance.dataset(path), lance.dataset(path, version="first")
    assert now.schema.names == then.schema.names
    assert now.to_table()["oa_light"].to_pylist() == ["day", "night", None]
    assert then.to_table()["oa_light"].to_pylist() == [None, "night", None]
    with pytest.raises(ValueError, match="tag first already"):
        project.write_labels(path, on="shot", prefix="oa_", tag="first")
    data.add(path, columns={"id": "shot", "image": "frame"}, replace=True)
    assert "oa_light" not in next(data.items("7.png")).metadata  # nobody sees earlier answers


def test_a_clip_with_a_prompt_is_a_clip(client, name, tmp_path):
    """Given prompts next to addresses of clips, the clips are labeled and stay where they are."""
    clips = {"id": ["a"], "video": ["https://example.com/a.mp4"], "prompt": ["A slow pan"]}
    lance.write_dataset(pa.table(clips), tmp_path / "clips.lance")
    data = client.datasets.create(name)
    data.add(tmp_path / "clips.lance")
    [item] = data.items()
    assert (item.key, item.modality, item.metadata) == ("a", "video", {"prompt": "A slow pan"})


# --- What happens to the table, without a server -----------------------------------------

TOPIC = {"id": "topic", "type": "select", "scope": "item", "explain": False}


def _labels(answers):
    schema = {"questions": [TOPIC], "classes": [], "relations": []}
    tasks = [
        {
            "key": key,
            "agreement": None,
            "completed_at": None,
            "labels": [
                {"id": "1", "kind": "answer", "class_id": "topic", "data": {"value": value}}
            ],
        }
        for key, value in answers.items()
    ]
    columns = lance_table.label_columns(schema, "text", "label_")
    return lance_table.Labels(iter(tasks), columns)


def _write(path, answers, owner="project-1"):
    lance_table.write(lance.dataset(path), _labels(answers), "id", owner, "Labels")


def _topics(path):
    rows = lance.dataset(path).to_table(["id", "label_topic"]).to_pylist()
    return {row["id"]: row["label_topic"] for row in rows if row["label_topic"]}


@pytest.fixture(params=["2.0", "2.2"])
def path(request, tmp_path):
    """Return a table of 30 rows in three fragments, in the format of 2024 and that of today."""
    table = pa.table({"id": range(30)})
    path = str(tmp_path / "t.lance")
    lance.write_dataset(table, path, max_rows_per_file=10, data_storage_version=request.param)
    return path


def test_others_can_write_meanwhile(path, monkeypatch):
    """Given rows that others add and delete at the same time, theirs and ours are there."""
    real, tries = lance.LanceDataset.commit, []

    def commit(*args, **kwargs):
        tries.append(1)
        if len(tries) == 1:
            lance.write_dataset(pa.table({"id": [100]}), path, mode="append")
        elif len(tries) == 2:
            lance.dataset(path).delete("id = 2")
        return real(*args, **kwargs)

    monkeypatch.setattr(lance.LanceDataset, "commit", staticmethod(commit))
    _write(path, {"1": "a", "2": "b", "100": "c"})
    assert _topics(path) == {1: "a", 100: "c"}
    assert len(tries) == 3 and lance.dataset(path).count_rows() == 30


def test_an_interrupted_run_leaves_the_labels_from_before(path, monkeypatch):
    """Given a run that stops after writing, the old labels stay, and the next one cleans up."""
    _write(path, {"1": "a"})
    with monkeypatch.context() as patched:
        patched.setattr(lance.LanceDataset, "alter_columns", lambda *_: 1 / 0)
        with pytest.raises(ZeroDivisionError):
            _write(path, {"1": "b"})
    assert _topics(path) == {1: "a"}
    _write(path, {"25": "c"})
    assert _topics(path) == {25: "c"}
    names = ["id", "label_topic", "label_agreement", "label_finished_at"]
    assert lance.dataset(path).schema.names == names


def test_columns_of_others_are_never_replaced(path):
    """Given a column that somebody else wrote, or ids that fit nothing, nothing is written."""
    _write(path, {"1": "a"})
    version = lance.dataset(path).version
    with pytest.raises(ValueError, match="label_topic already"):
        _write(path, {"1": "b"}, owner="project-2")
    with pytest.raises(ValueError, match="No row of this table has labels"):
        _write(path, {"unknown": "b"})
    with pytest.raises(ValueError, match="Several items of this project are called 1"):
        _write(path, {"1.png": "a", "1.mp4": "b"})
    assert lance.dataset(path).version == version


def test_marks_of_every_kind_have_a_type():
    """Given tracks, spans, moments, relations and attributes that differ by class, all is kept."""
    classes = [
        {"id": "car", "kinds": ["bbox"], "attributes": [{"id": "color", "type": "select"}]},
        {"id": "word", "kinds": ["span"], "attributes": [{"id": "color", "type": "multiselect"}]},
        {"id": "beat", "kinds": ["segment"], "attributes": []},
    ]
    part = TOPIC | {"id": "fits", "type": "boolean", "scope": "response"}
    rubric = TOPIC | {"id": "rubric", "type": "rubric"}
    schema = {"questions": [part, rubric], "classes": classes, "relations": [{"id": "names"}]}
    columns = lance_table.label_columns(schema, "video", "")
    shape = {"x": 1, "y": 2, "w": 3, "h": 4}
    track = {"keyframes": [{"frame": 5, "shape": shape}], "end_frame": 9}
    colors = {"color": ["red", "blue"]}
    given = [
        ("a", "bbox", "car", track, {"color": "red"}),
        ("b", "span", "word", {"start": 0, "end": 3}, colors),
        ("c", "relation", "names", {"source": "b", "target": "a"}, {}),
        ("d", "answer", "fits", {"value": True, "target": "responses/x"}, {}),
        ("e", "answer", "rubric", {"value": [{"id": "1", "criterion": "Short", "points": 2}]}, {}),
        ("f", "segment", "beat", {"start_ms": 2.778, "end_ms": 2.778}, {}),
    ]
    fields = ("id", "kind", "class_id", "data", "attributes")
    labels = [dict(zip(fields, one, strict=True)) for one in given]
    task = {"key": "1", "agreement": 0.5, "completed_at": None, "labels": labels}
    labels = lance_table.Labels(iter([task]), columns)
    [row] = labels.of(pa.array(["1"]), "id", columns.names, b"").to_pylist()
    car, word, beat = row["marks"]
    [frame] = car["keyframes"]
    assert (car["end_frame"], frame["frame"], frame["box"]) == (9, 5, [1, 2, 3, 4])
    assert (car["attributes"], word["start"], word["end"]) == ({"color": "red"}, 0, 3)
    assert json.loads(word["attributes"]["color"]) == ["red", "blue"]
    assert (beat["start_ms"], beat["end_ms"]) == (2.778, 2.778)
    assert row["relations"] == [{"relation": "names", "source": 1, "target": 0}]
    short = {"criterion": "Short", "description": None, "points": 2, "tags": None}
    assert row["rubric"] == [short]
    assert row["fits"] == [{"target": "responses/x", "value": True, "note": None}]
