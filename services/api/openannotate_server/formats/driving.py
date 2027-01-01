"""What the formats for driving share: the scans of a drive, its cameras, and its objects."""

from typing import Any

import numpy as np

from openannotate_server.formats.base import ExportItem, ImportLabel
from openannotate_server.poses import Poses


def as_pose(rows: list[float] | None) -> Poses:
    """Return a 4 x 4 pose as the copy of a drive has it, which is none for a scan by itself."""
    return np.vstack([np.reshape(rows, (3, 4)), np.eye(4)[3]]) if rows else np.eye(4)


def scans_of(item: ExportItem) -> list[dict[str, Any]]:
    """Return the scans of a drive with a time each, or the one scan that an item is."""
    fps = item.fps or 2
    scans = (item.drive or {}).get("scans") or [{}]
    return [{"ms": 1000 * n / fps} | scan for n, scan in enumerate(scans)]


def lens_of(camera: dict[str, Any]) -> tuple[Poses, Poses]:
    """Return the 3 x 3 matrix of a camera, and the way from it to the scan."""
    if lens := camera.get("lens"):
        return np.reshape(lens["matrix"], (3, 3)), as_pose(lens["pose"])
    whole = np.reshape(camera["matrix"], (3, 4))
    # The matrix is the one of the lens, which has zeros below its diagonal, times a turn.
    turn, inner = np.linalg.qr(np.linalg.inv(whole[:, :3]))
    inner = np.linalg.inv(inner)
    signs = np.diag(np.sign(np.diag(inner)))
    inner, turn = inner @ signs, signs @ turn.T
    if np.linalg.det(turn) < 0:
        turn, whole = -turn, -whole
    pose = np.eye(4)
    pose[:3, :3] = turn.T
    pose[:3, 3] = -np.linalg.solve(whole[:, :3], whole[:, 3])
    return inner / inner[2, 2], pose


def followed(seen: dict[int, ImportLabel]) -> ImportLabel:
    """Return one label with a keyframe in every scan that has the object.

    Nobody can leave some out here: how a box moves in between depends on how the sensor moved.
    """
    keyframes: list[dict[str, Any]] = []
    frames = sorted(seen)
    # What is the same in every scan is said once.
    whole = {
        id_: value
        for id_, value in seen[frames[0]].attributes.items()
        if all(x.attributes.get(id_) == value for x in seen.values())
    }
    for before, frame in zip([None, *frames], frames, strict=False):
        if before is not None and frame > before + 1:
            keyframes.append(keyframes[-1] | {"frame": before + 1, "hidden": True})
        values = {i: v for i, v in seen[frame].attributes.items() if i not in whole}
        keyframes.append({"frame": frame, "shape": seen[frame].data, "attributes": values})
    first = seen[frames[0]]
    sure = [x.confidence for x in seen.values() if x.confidence is not None]
    score = sum(sure) / len(sure) if sure else None
    data = {"keyframes": keyframes, "end_frame": frames[-1]}
    return ImportLabel(first.class_name, first.kind, data, whole, confidence=score)
