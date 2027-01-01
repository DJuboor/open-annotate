"""Outlines in 3D from clicks: what a model that keeps a scan open answers."""

import json
import struct
import zlib

import numpy as np
import pytest
from fastapi.testclient import TestClient

from openannotate_ml import shapes
from openannotate_ml.files import Files
from openannotate_ml.protocol import Capability, Mark, PredictResponse
from openannotate_ml.serving import create_app
from openannotate_ml.sessions import Sessions, drawn, index_of

SHAPE = (6, 20, 30)  # slices, rows, columns


def scan_file(slices: int, height: int, width: int) -> bytes:
    """Return an empty scan as OpenAnnotate keeps it, see openannotate_server.media.volumes."""
    picture = zlib.compress(bytes(2 * height * width))
    about = {"height": height, "width": width, "color": False, "kind": "CT", "spacing": None}
    about |= {"at": [[0, len(picture)]] * slices, "slope": 1, "intercept": 0, "matrix": None}
    header = json.dumps(about).encode()
    return b"OAVL" + struct.pack("<I", len(header)) + header + picture


class Blocks:
    """A model that puts a block around each point, or takes it away, and counts what is closed."""

    closed = 0

    def __init__(self, volume):
        self.shape, self.marks = volume.values.shape, []

    def mark(self, mark):
        self.marks.append(mark)
        return self._solid()

    def undo(self):
        self.marks.pop()
        return self._solid()

    def clear(self):
        self.marks.clear()

    def close(self):
        Blocks.closed += 1

    def _solid(self):
        solid = np.zeros(self.shape, bool)
        for mark in self.marks:
            n, y, x = index_of(mark.places[0], self.shape)
            solid[max(0, n - 1) : n + 2, y - 2 : y + 3, x - 2 : x + 3] = mark.inside
        return solid


@pytest.fixture
def ask(files):
    """Ask a server that keeps two scans open at most."""
    (files.folder / "scan").write_bytes(scan_file(*SHAPE))
    able = Capability(task="segment", modalities=["volume"], kinds=["mask"], model="blocks")
    able.sessions = True
    scans = Sessions(Files(["127.0.0.1"]), Blocks, at_most=2)
    client = TestClient(create_app([able], lambda request: PredictResponse(), scans=scans))
    item = {"id": "1", "modality": "volume", "url": files.url("scan")}
    item["media_type"] = "application/vnd.openannotate.volume"

    def _ask(path="", body=None):
        return client.post(f"/sessions{path}", json={"item": item} if not path else body)

    _ask.client = client
    return _ask


def point(x, y, n, inside=True):
    return {"kind": "point", "places": [[x, y, n]], "inside": inside}


def slices_of(answer):
    assert answer.status_code == 200, answer.text
    found = {one["slice"]: one["mask"] for one in answer.json()["slices"]}
    return {n: mask and shapes.from_mask(mask).sum() for n, mask in found.items()}


def test_clicks_change_an_outline_and_only_the_changed_slices_come_back(ask):
    """Given an open scan, a click outlines three slices, and another one takes some away again."""
    at = f"/{ask().json()['id']}"
    assert slices_of(ask(f"{at}/marks", point(10.5, 10.5, 2))) == {1: 25, 2: 25, 3: 25}
    assert slices_of(ask(f"{at}/marks", point(10.5, 10.5, 4, False))) == {3: None}
    assert slices_of(ask(f"{at}/undo")) == {3: 25}
    assert slices_of(ask(f"{at}/clear")) == {1: None, 2: None, 3: None}
    assert slices_of(ask(f"{at}/marks", point(20, 10, 0))) == {0: 25, 1: 25}


def test_scans_that_are_not_open_any_more_say_so(ask):
    """Given room for two scans, the third one closes the first, whose next click answers 404."""
    Blocks.closed = 0
    first, *others = (f"/{ask().json()['id']}" for _ in range(3))
    assert Blocks.closed == 1
    assert ask(f"{first}/marks", point(1, 1, 1)).status_code == 404
    for at in others:
        assert ask(f"{at}/marks", point(1, 1, 1)).status_code == 200
        assert ask.client.delete(f"/sessions{at}").status_code == 204
    assert Blocks.closed == 3


def test_places_outside_of_the_scan_are_refused(ask):
    """Given a click beyond the last slice, the answer says what is wrong."""
    at = f"/{ask().json()['id']}"
    refused = ask(f"{at}/marks", point(1, 1, 7))
    assert (refused.status_code, refused.json()["detail"]) == (
        422,
        "A place lies outside of the scan.",
    )


def test_marks_of_every_plane_become_voxels():
    """Given a box on a slice, a ring on a column and a line on a row, each fills its own part."""
    box, part = drawn(Mark(kind="box", places=[(2, 3, 4), (6.5, 5.5, 4)]), SHAPE)
    assert (part, box.sum()) == ((slice(4, 5), slice(3, 6), slice(2, 7)), 15)
    ring = [(7.5, 2, 0), (7.5, 12, 0), (7.5, 12, 4), (7.5, 2, 4)]
    lasso, part = drawn(Mark(kind="lasso", places=ring), SHAPE)
    assert (part, lasso.sum()) == ((slice(0, 5), slice(2, 13), slice(7, 8)), 55)
    line, part = drawn(Mark(kind="stroke", places=[(0, 9, 1), (4, 9, 5)]), SHAPE)
    assert (part, line.sum()) == ((slice(1, 6), slice(9, 10), slice(0, 5)), 5)
