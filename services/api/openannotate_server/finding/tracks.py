"""Turns boxes that were found in the frames of a video into tracks with few keyframes.

Boxes of one frame go to the objects they overlap, first the boxes that the model is sure of, then
the others, as ByteTrack does it. An object that finds no box waits for a while where it would be
by now. When the video is over, objects that were lost and found again are joined, those that were
seen too shortly or are too unsure are left out, and only the keyframes stay that an even movement
cannot replace.
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np
from numpy.typing import NDArray

from openannotate_server.finding.detector import Boxes, Floats, overlaps

# Frames of a second of video that are looked at. With half as many, between 9 % (ships) and 64 %
# (a street from a moving camera) of what was followed was lost or broke apart in the sample videos.
LOOKS = 10
UNSURE = 0.2  # boxes below it are not looked at
SURE = 0.4  # boxes that are looked at first. Only such a box begins an object

_OVERLAP = 0.2  # of a box and where the object would be by now
_MARGIN = 0.3  # what both are made larger by on each side, as a share of their size
_WAIT = 0.5  # seconds that an object without a box waits for one
_JOIN = 2.0  # seconds between two that may be one
_SHORTEST = 1.0  # seconds it has to be there to be suggested
_FILL = 1.0  # seconds without a box after which it counts as hidden
_LOOSE = 0.1  # how far an edge may be from where it was found, as a share of the box's size


@dataclass
class Found:
    """One object: where it was seen.

    places says which of the boxes in the frame each of its boxes was.
    """

    frames: list[int] = field(default_factory=list)
    boxes: list[Floats] = field(default_factory=list)
    scores: list[float] = field(default_factory=list)
    classes: list[int] = field(default_factory=list)
    places: list[int] = field(default_factory=list)
    speed: Floats = field(default_factory=lambda: np.zeros(4))  # per frame

    def add(self, frame: int, box: Floats, score: float, kind: int, place: int = 0) -> None:
        """Add a box, and learn the speed from it."""
        if self.frames:
            now = (box - self.boxes[-1]) / (frame - self.frames[-1])
            weight = max(0.3, 1 / len(self.frames))
            self.speed = self.speed * (1 - weight) + now * weight
        self.frames.append(frame)
        self.boxes.append(box)
        self.scores.append(score)
        self.classes.append(kind)
        self.places.append(place)

    def at(self, frame: int) -> Floats:
        """Return where the object would be by now. Its size stays."""
        last = self.boxes[-1]
        moved = last + self.speed * (frame - self.frames[-1])
        center = moved[:2] + moved[2:] / 2
        return np.concatenate([center - last[2:] / 2, last[2:]])

    def kind(self) -> int:
        """Return the class that most of the boxes speak for, the surer ones more."""
        return int(np.bincount(self.classes, self.scores).argmax())

    def sure(self) -> float:
        """Return how sure the model was in the tenth of the frames in which it was surest."""
        return float(np.quantile(self.scores, 0.9))


def _pairs(likeness: Floats, least: float) -> list[tuple[int, int]]:
    """Pair rows with columns, the most alike first."""
    found = []
    likeness = likeness.copy()
    while likeness.size and likeness.max() >= least:
        row, column = np.unravel_index(likeness.argmax(), likeness.shape)
        found.append((int(row), int(column)))
        likeness[row], likeness[:, column] = -1, -1
    return found


class Follower:
    """Takes what was found in the frames of a video in order, and gives the objects.

    Only a box that the model is this sure of begins an object.
    """

    def __init__(self, frames_per_second: float, sure: float = SURE) -> None:
        self._rate = frames_per_second
        self._sure = sure
        self._open: list[Found] = []
        self._done: list[Found] = []

    def add(self, frame: int, seen: Boxes) -> None:
        """Add what was found in the next frame that was looked at."""
        wait = _WAIT * self._rate
        self._done += [f for f in self._open if frame - f.frames[-1] > wait]
        waiting = [f for f in self._open if frame - f.frames[-1] <= wait]
        is_sure = seen.scores >= self._sure
        sure, unsure = np.flatnonzero(is_sure), np.flatnonzero(~is_sure)
        left = self._go_on(waiting, frame, seen, sure, _MARGIN)
        self._go_on([f for f in waiting if f.frames[-1] != frame], frame, seen, unsure, 0)
        for i in left:
            waiting.append(Found())
            waiting[-1].add(frame, seen.boxes[i], seen.scores[i], seen.classes[i], i)
        self._open = waiting

    @staticmethod
    def _go_on(
        objects: Sequence[Found], frame: int, seen: Boxes, which: NDArray[np.int64], margin: float
    ) -> list[int]:
        """Give some boxes to the objects they fit, and return those that are left."""
        if not objects or not len(which):
            return which.tolist()
        expected = np.array([f.at(frame) for f in objects])
        taken = _pairs(overlaps(expected, seen.boxes[which], margin), _OVERLAP)
        for row, column in taken:
            i = which[column]
            objects[row].add(frame, seen.boxes[i], seen.scores[i], seen.classes[i], i)
        return np.delete(which, [column for _, column in taken]).tolist()

    def finish(self) -> list[Found]:
        """Return the objects that are worth a look, in the order in which they appear."""
        joined = _join(self._done + self._open, self._rate)
        long = [f for f in joined if f.frames[-1] - f.frames[0] >= _SHORTEST * self._rate]
        return sorted((f for f in long if f.sure() >= self._sure), key=lambda f: f.frames[0])


def _join(objects: list[Found], rate: float) -> list[Found]:
    """Join objects where one goes on where another one was lost."""
    objects = [f for f in objects if len(f.frames) > 1]
    if not objects:
        return []
    starts = np.array([f.frames[0] for f in objects])
    ends = np.array([f.frames[-1] for f in objects])
    backwards = []
    for one in objects:  # the same in reverse, to see where it came from
        back = Found()
        for frame, place in list(zip(one.frames, one.boxes, strict=True))[:10][::-1]:
            back.add(-frame, place, 1, 0)
        backwards.append(back)
    likeness = np.full((len(objects), len(objects)), -1.0)
    for i, first in enumerate(objects):
        for j in np.flatnonzero((starts > ends[i]) & (starts - ends[i] <= _JOIN * rate)):
            ahead = overlaps(first.at(starts[j]), objects[j].boxes[0], _MARGIN)[0, 0]
            behind = overlaps(backwards[j].at(-ends[i]), first.boxes[-1], _MARGIN)[0, 0]
            likeness[i, j] = max(ahead, behind) if min(ahead, behind) > 0 else -1
    after = dict(_pairs(likeness, 0.3))
    later = set(after.values())
    joined = []
    for i, one in enumerate(objects):
        if i in later:
            continue
        while i in after:
            i = after[i]
            one.frames += objects[i].frames
            one.boxes += objects[i].boxes
            one.scores += objects[i].scores
            one.classes += objects[i].classes
            one.places += objects[i].places
        joined.append(one)
    return joined


# --- Few keyframes -----------------------------------------------------------------------


def to_track(
    found: Found,
    rate: float,
    step: int,
    last_frame: int,
    picture: Floats,
    shape_of: Callable[[int, int], dict[str, Any] | None] | None = None,
) -> dict[str, Any]:
    """Return an object as a track of the label contract.

    Args:
        found: Where it was seen, in pixels.
        rate: Frames per second of the video.
        step: How many frames lie between two that were looked at.
        last_frame: The last one of the video.
        picture: Its width, height, width and height, which no edge goes beyond.
        shape_of: Returns the outline of a box, by its frame and its place there. Then every look
            has a keyframe with its own outline, because outlines do not move evenly.
    """
    frames = np.array(found.frames)
    boxes = np.array(found.boxes)
    keyframes: list[dict[str, Any]] = []
    gaps = np.flatnonzero(np.diff(frames) > max(_FILL * rate, step))
    for part in np.split(np.arange(len(frames)), gaps + 1):
        if keyframes:
            last = keyframes[-1]
            keyframes.append({"frame": last["frame"] + 1, "shape": last["shape"], "hidden": True})
        if shape_of:
            shapes = ((int(frames[i]), shape_of(int(frames[i]), found.places[i])) for i in part)
            keyframes += [{"frame": frame, "shape": shape} for frame, shape in shapes if shape]
            continue
        edges = np.concatenate([boxes[part, :2], boxes[part, :2] + boxes[part, 2:]], axis=1)
        edges = np.clip(_steady(frames[part], edges, reach=max(0.1 * rate, step)), 0, picture)
        size = np.maximum(np.sqrt(np.prod(edges[:, 2:] - edges[:, :2], axis=1)), 1)
        for i in _needed(frames[part], edges, np.maximum(_LOOSE * size, 1.5)):
            x, y, right, bottom = edges[i].tolist()
            shape = {"x": x, "y": y, "w": max(right - x, 1), "h": max(bottom - y, 1)}
            shape = {key: round(value, 1) for key, value in shape.items()}
            keyframes.append({"frame": int(frames[part][i]), "shape": shape})
    for keyframe in keyframes:
        keyframe["computed"] = "followed"
    # Between the last frame that was looked at and the next one, it was still there.
    return {"keyframes": keyframes, "end_frame": min(int(frames[-1]) + step - 1, last_frame)}


def _steady(frames: NDArray[np.int64], edges: Floats, reach: float) -> Floats:
    """Calm edges that tremble: each becomes what a line through its neighbors says."""
    calm = edges.copy()
    for i, frame in enumerate(frames):
        near = np.abs(frames - frame) <= 2 * reach
        if near.sum() < 3:
            continue
        x = frames[near] - frame
        weight = 1 - np.abs(x) / (2 * reach + 1)
        mean = weight @ x / weight.sum()
        values = weight @ edges[near] / weight.sum()
        spread = weight @ (x - mean) ** 2
        slope = (weight * (x - mean)) @ edges[near] / spread if spread else 0
        calm[i] = values - slope * mean
    return calm


def _needed(frames: NDArray[np.int64], edges: Floats, most: Floats) -> list[int]:
    """Return which positions to keep: the worst one is added until all are near enough."""
    keep, spans = {0, len(frames) - 1}, [(0, len(frames) - 1)]
    while spans:
        first, last = spans.pop()
        if last - first < 2:
            continue
        inside = np.arange(first + 1, last)
        share = (frames[inside] - frames[first]) / (frames[last] - frames[first])
        even = edges[first] + (edges[last] - edges[first]) * share[:, None]
        off = np.abs(even - edges[inside]).max(axis=1) / most[inside]
        worst = int(off.argmax())
        if off[worst] > 1:
            keep.add(first + 1 + worst)
            spans += [(first, first + 1 + worst), (first + 1 + worst, last)]
    return sorted(keep)
