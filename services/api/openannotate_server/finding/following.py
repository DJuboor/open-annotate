"""Following through a video what a connected model finds in single frames of it.

A detector knows pictures and not videos. So it is asked about some frames of every second, and
the boxes are linked into tracks in the same way as those of the built-in finder, see tracks.py.
Outlines are linked by the boxes around them, and each one stays as the model drew it.
"""

import asyncio
from collections import deque
from collections.abc import Awaitable, Callable
from functools import partial

import numpy as np

from openannotate_server import geometry
from openannotate_server.finding import tracks
from openannotate_server.finding.detector import Boxes
from openannotate_server.labels import Kind
from openannotate_server.models import Item
from openannotate_server.protocol import PredictedLabel

Look = Callable[[int], Awaitable[list[PredictedLabel]]]
Tell = Callable[[float], Awaitable[None]]


def unsure(least: float) -> float:
    """Return how sure a model has to be of a box that goes on with an object it was sure of."""
    return least / 2


async def in_video(
    item: Item, look: Look, least: float, at_once: int, tell: Tell
) -> list[PredictedLabel]:
    """Find everything in a video, and follow it.

    Args:
        item: The video.
        look: Returns what the model finds in a frame, also what it is unsure of.
        least: How sure it has to be of an object, from 0 to 1.
        at_once: How many frames it looks at at the same time.
        tell: Called after each look with how much is done, from 0 to 1.
    """
    assert item.fps and item.frame_count
    step, size = max(1, round(item.fps / tracks.LOOKS)), np.array([item.width, item.height] * 2)
    follower = tracks.Follower(item.fps, least)
    seen: dict[int, list[PredictedLabel]] = {}
    things: list[tuple[str, str]] = []  # the class and the kind of everything that was found
    looking: deque[tuple[int, asyncio.Task[list[PredictedLabel]]]] = deque()

    async def take() -> None:
        frame, answer = looking[0]
        found = seen[frame] = await answer
        looking.popleft()
        new = dict.fromkeys((x.class_id, x.kind) for x in found)
        things.extend(thing for thing in new if thing not in things)
        edges = np.array([geometry.bounds_of(x.kind, x.data) for x in found]).reshape(-1, 4)
        boxes = np.concatenate([edges[:, :2], edges[:, 2:] - edges[:, :2]], axis=1)
        scores = np.array([1.0 if x.confidence is None else x.confidence for x in found])
        kinds = np.array([things.index((x.class_id, x.kind)) for x in found], np.int64)
        follower.add(frame, Boxes(boxes, scores, kinds))
        await tell(min((frame + step) / item.frame_count, 1))

    try:
        for frame in range(0, item.frame_count, step):
            looking.append((frame, asyncio.create_task(look(frame))))
            if len(looking) >= at_once:
                await take()
        while looking:
            await take()
    finally:
        for _, one in looking:
            one.cancel()

    def outline(kind: str, frame: int, place: int) -> geometry.Data | None:
        one = seen[frame][place]
        return one.data if one.kind == kind else None

    labels = []
    for found in await asyncio.to_thread(follower.finish):
        class_id, kind = things[found.kind()]
        shapes = None if kind == Kind.BBOX else partial(outline, kind)
        data = tracks.to_track(found, item.fps, step, item.frame_count - 1, size, shapes)
        sure = round(found.sure(), 3)
        labels.append(PredictedLabel(class_id=class_id, kind=kind, data=data, confidence=sure))
    return labels
