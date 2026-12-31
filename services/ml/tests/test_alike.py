"""Finding what looks like an example, on invented pictures where the right answer is known."""

import numpy as np
import pytest

from openannotate_ml import alike, shapes


def seen(places):
    """What a detector would say about places: (x, y, which kind of thing, how well a name fits)."""
    looks = np.zeros((len(places), 256))
    looks[:, 0] = 5  # what all have in common
    for i, (_, _, kind, _) in enumerate(places):
        looks[i, 1 + kind] = 1
    names = np.array([name for *_, name in places])
    boxes = np.array([[x - 20.0, y - 20, x + 20, y + 20] for x, y, *_ in places])
    return alike.Seen(boxes=boxes, names=names, things=names, looks=looks)


def test_like_things_are_found_once_and_without_the_example():
    """Given an example among other things with the same name, only its kind comes first."""
    places = [(100, 100, 0, 0.3), (300, 100, 0, 0.3), (304, 102, 0, 0.2), (700, 100, 1, 0.3)]
    places += [(100, 300, 2, 0.01), (300, 300, 2, 0.01), (500, 300, 1, 0.01)]
    said = seen(places)
    example = said.boxes[[0]]
    like = alike.likeness(said, example)
    left, sure = alike.best_of(said.boxes, alike.scores(said, like), example)
    assert [i for i, s in zip(left, sure, strict=True) if s >= 0.5] == [1]


def test_a_large_picture_is_seen_in_parts():
    """Given a small example in a large picture, every place is whole in some part."""
    assert alike.parts_for([0, 0, 40, 40], (900, 700)) == [(0, 0, 900, 700)]
    assert len(alike.parts_for([0, 0, 900, 700], (4000, 2000))) == 1
    size = (4000, 2000)
    parts = alike.parts_for([2980, 980, 3020, 1020], size)
    x, y = np.meshgrid(np.arange(20, 3980, 90), np.arange(20, 1980, 90))
    middles = np.stack([x.ravel(), y.ravel()], axis=1).astype(float)
    boxes = np.concatenate([middles - 20, middles + 20], axis=1)
    whole = [
        alike.wholly_in(boxes, p, size)
        & (boxes[:, :2] >= p[:2]).all(1)
        & (boxes[:, 2:] <= p[2:]).all(1)
        for p in parts
    ]
    assert np.any(whole, axis=0).all()


def test_small_things_are_outlined_from_close_up():
    """Given three small boxes, those close together share a part. Large ones take the picture."""
    small = np.array([[80, 80, 120, 120], [120, 100, 160, 140], [1900, 400, 1940, 440]], float)
    parts = alike.close_ups(small, (2000, 1000))
    assert [inside for _, inside in parts] == [[0, 1], [2]]
    large = np.array([[0, 0, 900, 900]], float)
    assert alike.close_ups(large, (2000, 1000)) == [((0, 0, 2000, 1000), [0])]


@pytest.mark.parametrize(
    ("w", "h", "r", "turned"), [(60, 20, 0, 30), (60, 20, 200, 210), (20, 60, 90, 120)]
)
def test_boxes_are_turned_like_the_example(w, h, r, turned):
    """Given an example that is turned, the box around a mask has the same side as its front."""
    y, x = np.mgrid[:200, :200] + 0.5
    along = (x - 100) * np.cos(np.pi / 6) + (y - 100) * np.sin(np.pi / 6)
    across = -(x - 100) * np.sin(np.pi / 6) + (y - 100) * np.cos(np.pi / 6)
    box = shapes.to_turned_box((abs(along) < 30) & (abs(across) < 10), {"w": w, "h": h, "r": r})
    assert box["w"] == pytest.approx(w, abs=2) and box["h"] == pytest.approx(h, abs=2)
    assert box["r"] == pytest.approx(turned, abs=2)
