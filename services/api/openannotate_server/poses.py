"""Where the sensor of a drive was at each scan, and what labels look like from the world.

The keyframes of a cuboid that somebody followed through a drive lie in the coordinates of the
sensor at the time of each scan. In between, the cuboid moves evenly through the world. So before
anything looks at a frame between two keyframes, the keyframes are moved into the world, which is
what the first scan saw. The editor does the same, see scans.ts.
"""

import json
import math
import struct
import uuid
from collections.abc import Sequence
from types import SimpleNamespace
from typing import Any

import numpy as np
import obstore
from numpy.typing import NDArray
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.labels import Kind
from openannotate_server.models import Item, Task
from openannotate_server.storage import own

Data = dict[str, Any]
Poses = NDArray[np.float64]  # scans x 4 x 4

_known: dict[str, Poses | None] = {}  # by view_key, whose file never changes


async def poses_in(view_key: str) -> Poses | None:
    """Return the pose of each scan of a drive, or None when nobody knows them."""
    if view_key not in _known:
        store = own().store
        start = bytes(await obstore.get_range_async(store, view_key, start=0, length=8))
        header: Data = {}
        if start[:4] == b"OADR":
            (length,) = struct.unpack("<I", start[4:])
            text = await obstore.get_range_async(store, view_key, start=8, length=length)
            header = json.loads(bytes(text))
        rows = [scan.get("pose") for scan in header.get("scans", [])]
        poses = None
        if rows and all(rows):
            poses = np.zeros((len(rows), 4, 4))
            poses[:, :3] = np.array(rows).reshape(-1, 3, 4)
            poses[:, 3, 3] = 1
        if len(_known) > 500:
            _known.clear()
        _known[view_key] = poses
    return _known[view_key]


def turn(angles: Sequence[float]) -> Poses:
    """Return the 3 x 3 rotation by roll, pitch and yaw in degrees, in that order."""
    (sr, sp, sy), (cr, cp, cy) = np.sin(np.radians(angles)), np.cos(np.radians(angles))
    return np.array(
        [
            [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
            [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
            [-sp, cp * sr, cp * cr],
        ]
    )


def moved(shape: Data, pose: Poses) -> Data:
    """Return a cuboid as it is seen from where a pose leads."""
    m = pose[:3, :3] @ turn(shape.get("rotation") or (0, 0, 0))
    roll = math.degrees(math.atan2(m[2, 1], m[2, 2]))
    pitch = math.degrees(math.asin(max(-1.0, min(1.0, -m[2, 0]))))
    yaw = math.degrees(math.atan2(m[1, 0], m[0, 0]))
    center = pose[:3, :3] @ shape["center"] + pose[:3, 3]
    return {**shape, "center": center.tolist(), "rotation": [roll, pitch, yaw]}


def in_first_scan(track: Data, poses: Poses) -> Data:
    """Return a track of a cuboid whose keyframes lie in the world."""
    keyframes = [
        k | {"shape": moved(k["shape"], poses[min(k["frame"], len(poses) - 1)])}
        for k in track["keyframes"]
    ]
    return track | {"keyframes": keyframes}


def _is_followed(label: Any) -> bool:
    kind, data = (
        (label["kind"], label["data"]) if isinstance(label, dict) else (label.kind, label.data)
    )
    return kind == Kind.CUBOID and "keyframes" in data


def _placed(label: Any, poses: Poses) -> Any:
    """Return a label with its keyframes in the world. The label itself stays as it is."""
    if not _is_followed(label):
        return label
    is_dict = isinstance(label, dict)
    data = in_first_scan(label["data"] if is_dict else label.data, poses)
    if is_dict:
        return label | {"data": data}
    names = ("id", "class_id", "kind", "attributes", "confidence", "source")
    return SimpleNamespace(**{n: getattr(label, n, None) for n in names}, data=data)


async def in_world(
    db: AsyncSession, sets: Sequence[tuple[uuid.UUID, Sequence[Any]]]
) -> list[Sequence[Any]]:
    """Return labels ready to be compared: cuboids that were followed lie in the world.

    Args:
        db: The database.
        sets: Labels with the id of the task they are for.
    """
    wanted = {task_id for task_id, labels in sets if any(map(_is_followed, labels))}
    known: dict[uuid.UUID, Poses] = {}
    if wanted:
        query = select(Task.id, Item.view_key).join(Item, Item.id == Task.item_id)
        for task_id, view_key in await db.execute(query.where(Task.id.in_(wanted))):
            if view_key and (poses := await poses_in(view_key)) is not None:
                known[task_id] = poses
    return [
        [_placed(label, known[task_id]) for label in labels] if task_id in known else labels
        for task_id, labels in sets
    ]
