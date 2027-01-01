"""What is where in one picture, by a small model that needs no graphics card.

The model is D-FINE (Apache-2.0). It looks at a picture once and says for 300 places what could be
there; most of them are nothing.
"""

from collections.abc import Collection
from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray

from openannotate_server.alike import running

ID = "everyday-365"
SIDE = 640  # Pictures are squeezed into a square of this size. The model learned from such ones

_FILE = "model_uint8.onnx"
_SAME = 0.7  # overlap of two boxes that are the same thing found twice

Pixels = NDArray[np.uint8]  # SIDE, SIDE, 3
Floats = NDArray[np.float64]


@dataclass
class Boxes:
    """What was found in one picture, the surest first."""

    boxes: Floats  # x, y, width and height of each, from 0 to 1 of the picture
    scores: Floats  # 0 to 1
    classes: NDArray[np.int64]


def is_installed() -> bool:
    """Return whether the file of the model is there."""
    return running.is_installed(ID)


def look(pixels: Pixels, least: float, only: Collection[int]) -> Boxes:
    """Find things in a picture. This takes a moment of a processor: see running.each.

    Args:
        pixels: RGB, squeezed into a square of SIDE pixels.
        least: How sure the model has to be, from 0 to 1.
        only: The things that are wanted. A place is given to the best of these, so a van that is
            most like a bus is still found by somebody who only asks for cars.
    """
    given = pixels.transpose(2, 0, 1)[None].astype(np.float32) / 255
    model = running.loaded(ID, _FILE, running.session)
    outputs = model.run(["logits", "pred_boxes"], {"pixel_values": given})
    wanted = np.array(sorted(only))
    logits, places = outputs[0][0][:, wanted], outputs[1][0]
    best = logits.argmax(axis=1)
    scores = 1 / (1 + np.exp(-logits[np.arange(len(best)), best]))
    order = np.argsort(-scores)
    order = order[scores[order] >= least]
    x, y, w, h = places[order].astype(float).T
    left, top = np.clip(x - w / 2, 0, 1), np.clip(y - h / 2, 0, 1)
    right, bottom = np.clip(x + w / 2, 0, 1), np.clip(y + h / 2, 0, 1)
    boxes = np.stack([left, top, right - left, bottom - top], axis=1)
    same = overlaps(boxes, boxes)
    keep: list[int] = []
    for i in range(len(order)):
        if not (same[i, keep] > _SAME).any():
            keep.append(i)
    return Boxes(boxes[keep], scores[order][keep].astype(float), wanted[best[order]][keep])


def overlaps(a: Floats, b: Floats, margin: float = 0.0) -> Floats:
    """Return the overlap of each box of a with each of b, as a share of what both cover.

    With a margin, both are made larger by this share of their size on each side.
    """
    a, b = np.reshape(a, (-1, 1, 4)), np.reshape(b, (1, -1, 4))
    low_a, high_a = a[..., :2] - margin * a[..., 2:], a[..., :2] + (1 + margin) * a[..., 2:]
    low_b, high_b = b[..., :2] - margin * b[..., 2:], b[..., :2] + (1 + margin) * b[..., 2:]
    inside = np.clip(np.minimum(high_a, high_b) - np.maximum(low_a, low_b), 0, None).prod(axis=2)
    both = (high_a - low_a).prod(axis=2) + (high_b - low_b).prod(axis=2) - inside
    return inside / np.maximum(both, 1e-9)
