"""Bitmaps become labels that the product reads back as the same shapes."""

import math

import cv2
import numpy as np
import pytest

from openannotate_ml import shapes
from openannotate_ml.tracks import TrackBuilder, to_bitmap

SIZE = (240, 320)


def drawn(points, size=SIZE):
    """Draw a filled outline, given its corners."""
    image = np.zeros(size, np.uint8)
    cv2.fillPoly(image, [np.round(points).astype(np.int32)], 1)
    return image.astype(bool)


def blob(seed=0):
    noise = np.random.default_rng(seed).random(SIZE).astype(np.float32)
    return cv2.GaussianBlur(noise, (0, 0), 9) > 0.5


def overlap(a, b):
    return np.count_nonzero(a & b) / np.count_nonzero(a | b)


def test_only_the_object_is_looked_at():
    """Given an object in the middle or in a corner of a large picture, its outline is the same."""
    corner, middle = np.zeros((2, 3000, 4000), bool)
    corner[:240, :320] = middle[1000:1240, 2000:2320] = blob()
    shifted = [
        [[x + 2000, y + 1000] for x, y in ring] for ring in shapes.to_polygon(corner)["rings"]
    ]
    assert shapes.to_polygon(middle)["rings"] == shifted
    box = shapes.to_box(corner)
    assert shapes.to_box(middle) == box | {"x": box["x"] + 2000, "y": box["y"] + 1000}


@pytest.mark.parametrize(
    "bitmap", [blob(), ~blob(), np.ones(SIZE, bool), drawn([[0, 0], [9, 0], [0, 9]])]
)
def test_masks_are_read_back_exactly(bitmap, geometry):
    """Given any bitmap, the product decodes the mask to the same pixels, and so does tracks.py."""
    mask = shapes.to_mask(bitmap)
    assert mask["size"] == list(SIZE)
    assert np.array_equal(geometry.decode(mask), bitmap)
    assert np.array_equal(to_bitmap(mask), bitmap)


def test_polygons_have_holes_and_few_points(geometry):
    """Given a ring-shaped object, the polygon has a hole, few points, and the same area."""
    bitmap = np.zeros(SIZE, np.uint8)
    cv2.circle(bitmap, (150, 120), 90, 1, -1)
    cv2.circle(bitmap, (150, 120), 40, 0, -1)
    polygon = shapes.to_polygon(bitmap.astype(bool))

    assert len(polygon["rings"]) == 2
    assert sum(map(len, polygon["rings"])) < 80
    assert overlap(geometry.rasterize("polygon", polygon, SIZE), bitmap.astype(bool)) > 0.97


def test_specks_and_pinholes_are_removed():
    """Given an object with a stray pixel and a pinhole, both go and real parts stay."""
    whole = drawn([[20, 20], [120, 20], [120, 120], [20, 120]])
    whole |= drawn([[200, 50], [240, 50], [240, 90], [200, 90]])
    dirty = whole.copy()
    dirty[200, 300], dirty[60, 60] = True, False
    assert np.array_equal(shapes.clean(dirty), whole)


@pytest.mark.parametrize("angle", [0, 30, -80, 170])
def test_the_box_of_a_line_of_text_turns_with_it(angle, geometry):
    """Given the corners of a turned line, the box covers them and has the angle of the text."""
    box = {"x": 100, "y": 100, "w": 80, "h": 20, "r": angle}
    found = shapes.box_of_text(geometry.corners(box))
    assert geometry.iou("bbox", box, "bbox", found) > 0.99
    assert found.get("r", 0) == pytest.approx(angle, abs=0.1)
    assert found["w"] == pytest.approx(80, abs=0.1)


# --- Tracks ------------------------------------------------------------------------------


def track_of(kind, bitmaps, first=0):
    builder = TrackBuilder(kind)
    for i, bitmap in enumerate(bitmaps):
        builder.add(first + i, bitmap)
    return builder.build()


def worst_overlap(track, kind, bitmaps, geometry, first=0):
    """Return the smallest overlap of what the product shows with what was there."""
    return min(
        overlap(geometry.rasterize(kind, geometry.shape_at(track, first + i)[0], SIZE), bitmap)
        for i, bitmap in enumerate(bitmaps)
    )


def moving(frames=60, turn=0.0, grow=0.0):
    """Draw an L-shaped object that moves evenly, and may turn and grow."""
    corners = np.array([[0, 0], [60, 0], [60, 25], [25, 25], [25, 80], [0, 80]]) - [30, 40]
    bitmaps = []
    for i in range(frames):
        a = math.radians(turn * i)
        rotation = np.array([[math.cos(a), math.sin(a)], [-math.sin(a), math.cos(a)]])
        bitmaps.append(drawn(corners * (1 + grow * i) @ rotation + [70 + 2.5 * i, 110 + 0.4 * i]))
    return bitmaps


@pytest.mark.parametrize("kind", ["bbox", "polygon"])
def test_even_movement_needs_few_keyframes(kind, geometry, contract):
    """Given an object that moves evenly for 60 frames, a handful of keyframes follow it."""
    bitmaps = moving()
    track = track_of(kind, bitmaps, first=100)
    contract.parse_payload(contract.Kind(kind), track)
    assert len(track["keyframes"]) <= 6
    assert (track["keyframes"][0]["frame"], track["end_frame"]) == (100, 159)
    if kind == "polygon":
        assert worst_overlap(track, kind, bitmaps, geometry, first=100) > 0.9  # a pixel off


def test_a_polygon_turns_and_grows_between_keyframes(geometry):
    """Given an object that turns and grows, its points stay on the same corners."""
    bitmaps = moving(turn=1.5, grow=0.005)
    track = track_of("polygon", bitmaps)
    assert len(track["keyframes"]) < 15
    assert len(track["keyframes"][0]["shape"]["rings"][0]) < 20
    assert worst_overlap(track, "polygon", bitmaps, geometry) > 0.93


def test_masks_are_kept_where_they_change(geometry):
    """Given an object that rests for 30 frames and then moves, only the movement has masks."""
    still = moving(frames=1) * 30
    bitmaps = [*still, *moving(frames=20)]
    track = track_of("mask", bitmaps)
    kept = [k["frame"] for k in track["keyframes"]]
    assert kept[0] == 0 and kept[1] > 30
    assert worst_overlap(track, "mask", bitmaps, geometry) > 0.85


@pytest.mark.parametrize("kind", ["bbox", "polygon", "mask"])
def test_an_object_that_disappears_is_hidden_until_it_returns(kind, geometry, contract):
    """Given an object that is out of view in frames 20 to 29, the track hides it there."""
    bitmaps = moving(frames=50)
    empty = np.zeros(SIZE, bool)
    track = track_of(kind, [*bitmaps[:20], *[empty] * 10, *bitmaps[30:]])
    contract.parse_payload(contract.Kind(kind), track)
    shown = [geometry.shape_at(track, i) is not None for i in range(50)]
    assert shown == [True] * 20 + [False] * 10 + [True] * 20


def test_a_hole_that_opens_starts_new_rings(geometry):
    """Given an object that gets a hole halfway, both halves have the right rings."""
    solid = drawn([[50, 50], [200, 50], [200, 200], [50, 200]])
    holed = solid & ~drawn([[100, 100], [150, 100], [150, 150], [100, 150]])
    track = track_of("polygon", [solid] * 10 + [holed] * 10)
    assert [len(k["shape"]["rings"]) for k in track["keyframes"]] == [1, 1, 2, 2]
    assert worst_overlap(track, "polygon", [solid] * 10 + [holed] * 10, geometry) > 0.99


def test_nothing_seen_is_no_track():
    """Given an object that is never there, there is no track."""
    assert track_of("bbox", [np.zeros(SIZE, bool)] * 3) is None
