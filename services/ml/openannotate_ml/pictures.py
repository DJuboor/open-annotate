"""The pictures a model learns from, small and ready, and how each one is varied.

They are kept in one file of raw pixels, larger than the model looks at, so that a part of a
picture can be cut out and still be sharp.
"""

from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import torch
from numpy.typing import NDArray
from PIL import Image

from openannotate_ml.losses import Target
from openannotate_ml.scores import Truth

Array = NDArray[Any]
MEAN = np.array([0.485, 0.456, 0.406], np.float32)
DEVIATION = np.array([0.229, 0.224, 0.225], np.float32)
_VISIBLE = 0.3  # objects of which less is left at the edge of a cut are not learned from


@dataclass
class Known:
    """What people marked in a picture. All coordinates are shares of its size, 0 to 1."""

    classes: Array
    boxes: Array  # n, 4: left, top, right and bottom edges
    ignored: Array  # crowds, as boxes
    ignored_classes: Array
    unsure: Array  # classes of which more can be there than marked
    rings: list[list[Array]] = field(default_factory=list)  # the outlines of each object
    ignored_rings: list[list[Array]] = field(default_factory=list)

    def truth(self, mask_size: int = 0) -> Truth:
        """Return it for comparing with what a model says, with masks of that size if it draws."""
        found = Truth(self.boxes, self.classes, self.ignored, self.ignored_classes, self.unsure)
        if mask_size:
            found.masks = filled(self.rings, mask_size)
            found.ignored_masks = filled(self.ignored_rings, mask_size)
        return found


def filled(objects: Sequence[Sequence[Array]], size: int) -> Array:
    """Return which pixels of a square picture lie in the outlines of each object."""
    masks = np.zeros((len(objects), size, size), np.uint8)
    for mask, rings in zip(masks, objects, strict=True):
        points = [np.round((r * size - 0.5) * 16).astype(np.int32) for r in rings]
        cv2.fillPoly(mask, points, 1, shift=4)
    return masks


def prepare(picture: Image.Image, size: int) -> Array:
    """Return a picture as a square of pixels, the way the model has to see it."""
    return np.asarray(picture.resize((size, size), Image.Resampling.BILINEAR))


def as_input(pixels: Sequence[Array]) -> torch.Tensor:
    """Turn squares of pixels into what the model takes."""
    values = (np.stack(pixels).astype(np.float32) / 255 - MEAN) / DEVIATION
    return torch.from_numpy(values).permute(0, 3, 1, 2).contiguous()


class Pictures:
    """Square pictures in one file, in the order they were counted."""

    def __init__(self, path: Path, count: int, size: int, *, keep: bool = False) -> None:
        """Make the file, or keep what is in it."""
        self._size = size
        shape = (max(count, 1), size, size, 3)
        self._pixels = np.memmap(path, np.uint8, "r+" if keep else "w+", shape=shape)

    def put(self, place: int, picture: Image.Image, size: int | None = None) -> None:
        """Keep a picture. One for checking has the size at which the model will look at it.

        Made smaller in two steps it would be a little different, and so would the answers.
        """
        size = size or self._size
        self._pixels[place, :size, :size] = prepare(picture, size)

    def whole(self, places: Sequence[int], size: int) -> torch.Tensor:
        """Return some pictures for checking, for the model to answer."""
        return as_input([self._pixels[i, :size, :size] for i in places])

    def varied(
        self,
        places: Sequence[int],
        known: Sequence[Known],
        classes: int,
        size: int,
        dice: np.random.Generator,
        *,
        may_mirror: bool,
        mask_size: int = 0,
    ) -> tuple[torch.Tensor, list[Target]]:
        """Return pictures cut, mirrored and lit in other ways, and what is in them."""
        pictures, targets = [], []
        for place, mine in zip(places, known, strict=True):
            left, top, right, bottom = 0.0, 0.0, 1.0, 1.0
            if dice.random() < 0.6:
                w, h = dice.uniform(0.5, 1, 2)
                left, top = dice.uniform(0, 1 - w), dice.uniform(0, 1 - h)
                right, bottom = left + w, top + h
            if may_mirror and dice.random() < 0.5:
                left, right = right, left
            picture = _cut(self._pixels[place], (left, top, right, bottom), size)
            light, contrast = dice.uniform(-20, 20), dice.uniform(0.8, 1.2)
            picture = np.clip(picture.astype(np.float32) * contrast + light, 0, 255)
            pictures.append(picture)
            targets.append(_seen(mine, (left, top, right, bottom), classes, mask_size))
        return as_input(pictures), targets


def _cut(pixels: Array, window: tuple[float, float, float, float], size: int) -> Array:
    """Return a part of a picture. It is mirrored when its left edge is right of its right edge."""
    room = pixels.shape[0]
    left, top, right, bottom = (v * room for v in window)
    across, down = (right - left) / size, (bottom - top) / size
    # Where the center of each new pixel is in the old picture.
    place = np.array([[across, 0, left + across / 2 - 0.5], [0, down, top + down / 2 - 0.5]])
    flags = cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP
    return cv2.warpAffine(pixels, place, (size, size), flags=flags, borderMode=cv2.BORDER_REPLICATE)


def _seen(
    known: Known, window: tuple[float, float, float, float], classes: int, mask_size: int
) -> Target:
    """Return what is in a part of a picture, in shares of that part."""
    start = np.array([window[0], window[1]])
    span = np.array([window[2] - window[0], window[3] - window[1]])

    def move(boxes: Array) -> tuple[Array, Array]:
        """Return boxes inside the part, and how much of each is left."""
        ends = (boxes.reshape(-1, 2, 2) - start) / span
        ends = np.sort(ends, axis=1)
        inside = ends.clip(0, 1)
        left = (inside[:, 1] - inside[:, 0]).prod(-1) / np.maximum(
            (ends[:, 1] - ends[:, 0]).prod(-1), 1e-12
        )
        return inside.reshape(-1, 4), left

    boxes, left = move(known.boxes)
    ignored, share = move(known.ignored)
    keep = left >= _VISIBLE
    cut = (left > 0) & ~keep
    ignored = np.concatenate([ignored[share > 0], boxes[cut]])
    ignored_classes = np.concatenate([known.ignored_classes[share > 0], known.classes[cut]])
    unsure = np.zeros(classes, bool)
    unsure[known.unsure] = True
    masks = None
    if mask_size:
        inside = [[(r - start) / span for r in known.rings[i]] for i in np.flatnonzero(keep)]
        masks = filled(inside, mask_size)
    return Target(
        classes=torch.from_numpy(known.classes[keep].astype(np.int64)),
        boxes=centers(torch.from_numpy(boxes[keep].astype(np.float32))),
        ignored=centers(torch.from_numpy(ignored.astype(np.float32))),
        ignored_classes=torch.from_numpy(ignored_classes.astype(np.int64)),
        unsure=torch.from_numpy(unsure),
        masks=None if masks is None else torch.from_numpy(masks),
    )


def centers(boxes: torch.Tensor) -> torch.Tensor:
    """Turn the left, top, right and bottom edges into center and size."""
    return torch.cat([(boxes[:, :2] + boxes[:, 2:]) / 2, boxes[:, 2:] - boxes[:, :2]], 1)
