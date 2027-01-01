"""What the server makes of a scan, with a stand-in for TotalSegmentator."""

import numpy as np
import pytest
from openannotate.files import Volume

from openannotate_ml import shapes
from openannotate_ml.protocol import ItemRef, PredictRequest
from organs import server, tasks


def scan(kind="CT"):
    """Return 6 slices of 4 rows and 5 columns, where every voxel differs."""
    matrix = np.diag([0.8, 0.7, 5.0, 1.0])
    values = np.arange(120, dtype=np.int16).reshape(6, 4, 5)
    return Volume(values, "HU", kind, (5.0, 0.7, 0.8), matrix)


def ask(*names):
    item = ItemRef(id="i", modality="volume", url="http://app/scan", media_type="x")
    classes = [{"id": f"c{n}", "name": name} for n, name in enumerate(names)]
    return server.predict(PredictRequest(item=item, task="detect", classes=classes))


@pytest.fixture
def looked(monkeypatch, tmp_path):
    """Answer for the program: each thing is where the test says."""
    (tmp_path / "scan").write_bytes(b"")
    asked, found = [], {}

    def look(_source, task, names):
        asked.append((task, names))
        return {name: found.get(name, np.zeros((6, 4, 5), bool)) for name in names}

    monkeypatch.setattr(server, "_look", look)
    monkeypatch.setattr(server.files, "path", lambda _item: tmp_path / "scan")
    monkeypatch.setattr(server.copies, "read", lambda _content: scan())
    return asked, found


def test_each_slice_of_an_organ_gets_its_mask(looked):
    """Given a spleen on slices 1, 2 and 5, the slices in between are left out of its track."""
    asked, found = looked
    spleen = found["spleen"] = np.zeros((6, 4, 5), bool)
    spleen[1, 1:3, 1:4] = spleen[2, 2, 2] = spleen[5, 0, 0] = True
    [label] = ask("spleen", "liver").labels
    assert label.class_id == "c0" and label.data["end_frame"] == 5
    frames = [(k["frame"], k.get("hidden", False)) for k in label.data["keyframes"]]
    assert frames == [(1, False), (2, False), (3, True), (5, False)]
    assert (shapes.from_mask(label.data["keyframes"][0]["shape"]) == spleen[1]).all()
    assert asked == [("total", ["spleen", "liver"])], "one look finds both"


def test_a_lung_is_all_its_lobes(looked):
    """The model for CT knows the lobes, and people ask for a lung. Cysts have their own model."""
    asked, found = looked
    for n, name in enumerate(("lung_upper_lobe_left", "lung_lower_lobe_left")):
        found[name] = np.zeros((6, 4, 5), bool)
        found[name][n] = True
    [label] = ask("lung_left", "kidney_cyst_left").labels
    assert [k["frame"] for k in label.data["keyframes"]] == [0, 1]
    assert [task for task, _ in asked] == ["total", "kidney_cysts"]


def test_scans_lie_as_in_the_file():
    """A place in the picture is the same place in the patient, where NIfTI counts x and y back."""
    image = server.as_nifti(scan())
    column, row, slice_ = 3, 2, 4
    assert image.dataobj[column, row, slice_] == scan().values[slice_, row, column]
    assert (image.affine @ [column, row, slice_, 1])[:3] == pytest.approx([-2.4, -1.4, 20])


def test_nothing_is_offered_that_needs_a_license():
    """The chambers of the heart, tissue types and the face need one."""
    names = set(tasks.names())
    assert {"kidney_left", "liver", "vertebrae_L1", "lung_left", "prostate"} <= names
    assert not names & {"heart_myocardium", "subcutaneous_fat", "face", "aneurysm"}
