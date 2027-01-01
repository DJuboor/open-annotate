"""Areas, overlap and conversions, checked against values worked out by hand and COCO's own."""

import numpy as np
import pytest

from openannotate_server import geometry as g
from openannotate_server.similarity import Shape, similarity

BOX = {"x": 10, "y": 20, "w": 30, "h": 40}
DONUT = {"rings": [[[0, 0], [10, 0], [10, 10], [0, 10]], [[3, 3], [7, 3], [7, 7], [3, 7]]]}


def test_masks_match_coco():
    """Given masks encoded by pycocotools, decoding and encoding them changes nothing."""
    # pycocotools.mask.encode of a 5x4 bitmap with pixels (1,1) (2,1) (2,2) set, and of all ones.
    small = np.zeros((5, 4), bool)
    small[[1, 2, 2], [1, 1, 2]] = True
    assert g.encode(small) == {"size": [5, 4], "counts": "624O3"}
    assert g.text_of([6, 2, 4, 1, 7]) == "624O3"
    assert g.text_of([0, 20]) == "0d0"
    assert g.runs_of("624O3").tolist() == [6, 2, 4, 1, 7]


@pytest.mark.parametrize("fill", [0.0, 0.03, 0.5, 0.97, 1.0])
def test_masks_survive_a_round_trip(fill):
    """Given random bitmaps, encoding, decoding and tracing give back the same pixels."""
    bitmap = np.random.default_rng(7).random((61, 83)) < fill
    assert (g.decode(g.encode(bitmap)) == bitmap).all()
    rings = g.trace(bitmap)
    drawn = g.rasterize("polygon", {"rings": rings}, bitmap.shape) if rings else bitmap & False
    assert (drawn == bitmap).all()


@pytest.mark.parametrize("fill", [0.0, 0.0005, 0.003, 0.5, 1.0])
def test_the_box_around_a_mask_touches_its_outermost_pixels(fill):
    """Given random bitmaps, the bounds computed from the runs are those of the pixels."""
    rng = np.random.default_rng(11)
    for _ in range(20):
        bitmap = rng.random((61, 83)) < fill
        rows, columns = np.flatnonzero(bitmap.any(1)), np.flatnonzero(bitmap.any(0))
        expected = (0, 0, 0, 0)
        if rows.size:
            expected = (columns[0], rows[0], columns[-1] + 1, rows[-1] + 1)
        assert g.bounds_of("mask", g.encode(bitmap)) == expected


def test_overlap_of_every_mix_of_shapes():
    """Given shapes with known areas, IoU is exact whatever they are made of."""
    assert g.iou("bbox", BOX, "bbox", BOX | {"x": 25}) == pytest.approx(1 / 3)
    assert g.iou("bbox", BOX, "polygon", {"rings": [g.corners(BOX)]}) == pytest.approx(1)
    assert g.area("polygon", DONUT) == 84
    mask = g.encode(g.rasterize("polygon", DONUT, (12, 12)))
    assert g.area("mask", mask) == 84
    assert g.iou("mask", mask, "polygon", DONUT) == 1
    square = {"x": 0, "y": 0, "w": 10, "h": 10}
    turned = square | {"r": 45}
    assert g.iou("bbox", square, "bbox", turned) == pytest.approx(0.7071, abs=1e-3)
    assert g.iou("bbox", square, "bbox", square | {"r": 90}) == pytest.approx(1)
    assert g.iou("bbox", BOX, "bbox", BOX | {"x": 500}) == 0


def test_many_boxes_at_once_match_one_by_one():
    """Given two sets of boxes, the matrix holds the same numbers as single comparisons."""
    rng = np.random.default_rng(3)
    a, b = rng.random((5, 4)) * 50, rng.random((7, 4)) * 50
    a[:, 2:] += a[:, :2] + 1
    b[:, 2:] += b[:, :2] + 1
    box = lambda r: {"x": r[0], "y": r[1], "w": r[2] - r[0], "h": r[3] - r[1]}  # noqa: E731
    matrix = similarity(*([Shape("bbox", box(r)) for r in rows] for rows in (a, b)), ())
    for i, j in np.ndindex(matrix.shape):
        assert matrix[i, j] == pytest.approx(g.iou("bbox", box(a[i]), "bbox", box(b[j])))


def test_the_runs_of_many_masks_at_once_are_those_of_each():
    """Given random masks, one of them empty and one full, each has the pixels it was made of."""
    rng = np.random.default_rng(4)
    bitmaps = [rng.random((9, 7)) < share for share in (0.5, 0, 0.1, 1, 0.9)]
    (starts, ends), mask = g.covered_by([g.encode(b) for b in bitmaps])
    for i, bitmap in enumerate(bitmaps):
        found = np.zeros(bitmap.size, bool)
        for start, end in zip(starts[mask == i], ends[mask == i], strict=True):
            found[start:end] = True
        assert (found == bitmap.ravel(order="F")).all()


def test_polygons_split_into_parts_with_their_holes():
    """Given a donut and a separate square, there are two parts and the donut keeps its hole."""
    square = [[20, 0], [25, 0], [25, 5], [20, 5]]
    parts = g.parts_of({"rings": [*DONUT["rings"], square]})
    assert sorted(len(p) for p in parts) == [1, 2]


def test_shapes_end_at_the_edge_of_the_picture():
    """Given shapes that leave a picture of 10 by 10, only what is inside stays."""
    square = {"rings": [[(-5, 2), (5, 2), (5, 8), (-5, 8)], [(1, 4), (2, 4), (2, 5), (1, 5)]]}
    cut = g.within("polygon", square, 10, 10)
    assert g.bounds_of("polygon", cut) == (0, 2, 5, 8)
    assert g.area("polygon", cut) == 5 * 6 - 1
    line = {"points": [(2, 5), (15, 5), (15, 8), (2, 8)]}
    assert g.within("polyline", line, 10, 10)["points"] == [[2, 5], [10, 5], [10, 8], [2, 8]]
    turned = {"x": 8, "y": 2, "w": 4, "h": 4, "r": 45}
    assert g.within("bbox", turned, 10, 10) == turned
    assert g.within("bbox", turned | {"x": 30}, 10, 10) is None
    around = {"rings": [[[-5, 4], [4, -5], [-5, -5]]]}  # only its bounds reach into the picture
    assert g.within("polygon", around, 10, 10) is None


def test_tracks_move_evenly_between_keyframes():
    """Given two keyframes, the shape in between is interpolated and turns the short way."""
    track = {
        "keyframes": [
            {"frame": 0, "shape": BOX | {"r": 350}, "attributes": {"state": "parked"}},
            {"frame": 10, "shape": {"x": 20, "y": 20, "w": 30, "h": 60, "r": 10}},
            {"frame": 20, "shape": BOX, "hidden": True},
        ],
        "end_frame": 30,
    }
    shape, attributes = g.shape_at(track, 5)
    assert shape == {"x": 15, "y": 20, "w": 30, "h": 50, "r": 360}
    assert attributes == {"state": "parked"}
    assert g.shape_at(track, 15)[0]["h"] == 60, "nothing to move toward while it goes out of view"
    assert g.shape_at(track, 25) is None and g.shape_at(track, 31) is None


def test_masks_of_very_large_pictures_need_no_more_memory_than_the_shape():
    """Given a ring with a hole in a picture of 12 gigapixels, then its mask gives it back."""
    left, top = 100_000, 50_000
    hole = [
        (left + 10, top + 10),
        (left + 20, top + 10),
        (left + 20, top + 20),
        (left + 10, top + 20),
    ]
    ring = [(left, top), (left + 40, top), (left + 40, top + 30), (left, top + 30)]
    mask = g.to_mask("polygon", {"rings": [ring, hole]}, (90_000, 130_000))
    assert g.area("mask", mask) == 40 * 30 - 100
    assert g.bounds_of("mask", mask) == (left, top, left + 40, top + 30)
    bitmap, x, y = g.cropped(mask)
    assert (bitmap.shape, x, y) == ((30, 40), left, top)
    assert {frozenset(r) for r in g.to_polygon("mask", mask)["rings"]} == {
        frozenset(ring),
        frozenset(hole),
    }


@pytest.mark.parametrize("fill", [0.02, 0.5, 0.98])
def test_a_mask_and_its_part_say_the_same(fill):
    """Given masks whose runs go on from column to column, then nothing changes by cropping."""
    bitmap = np.random.default_rng(5).random((7, 30)) < fill
    bitmap[:, 10:14] = True
    mask = g.encode(bitmap)
    part, left, top = g.cropped(mask)
    assert g.placed(part, left, top, (7, 30)) == mask
    assert (g.decode(mask) == bitmap).all()
