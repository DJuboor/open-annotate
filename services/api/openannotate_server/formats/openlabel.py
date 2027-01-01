"""OpenLABEL 1.0.0 of ASAM: one JSON file for each drive, with its boxes scan by scan.

A box is ten numbers: its middle, its turn as a quaternion that ends with w, and its size along x, y
and z. It lies in the coordinates of the lidar, and each frame says how these lead into the world.
Every camera is a stream with its lens, and a coordinate system at its place beside the lidar.
"""

from typing import Any

import numpy as np

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    Record,
    register,
)
from openannotate_server.formats.common import every_frame, leave_out, stem
from openannotate_server.formats.driving import as_pose, lens_of, scans_of
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.poses import Poses, in_first_scan, moved, place_of, quaternion_of

_LIDAR, _WORLD = "lidar", "world"


def _way(there: Poses) -> dict[str, Any]:
    return {"matrix4x4": [float(v) for v in there.ravel()]}


def _attributes(values: dict[str, Any]) -> dict[str, Any]:
    """Return attributes sorted by what their values are."""
    found: dict[str, list[dict[str, Any]]] = {}
    for name, value in values.items():
        match value:
            case None | "" | []:
                continue
            case bool():
                kind = "boolean"
            case int() | float():
                kind = "num"
            case list():
                kind = "vec"
            case _:
                kind = "text"
        found.setdefault(kind, []).append({"name": name, "val": value})
    return found


def _stream(camera: dict[str, Any], inner: Poses) -> dict[str, Any]:
    lens = camera.get("lens", {})
    size = {"width_px": camera["width"], "height_px": camera["height"]}
    numbers = lens.get("distortion", [])
    if lens.get("kind") == "fisheye":
        about = size | {
            "lens_coeffs": numbers or [0, 0, 0, 0],
            "center_x_px": float(inner[0, 2]),
            "center_y_px": float(inner[1, 2]),
            # The standard has one length for both directions, and the matrix beside it has two.
            "camera_matrix": [float(v) for v in inner.ravel()],
        }
        return {"type": "camera", "stream_properties": {"intrinsics_fisheye": about}}
    matrix = np.column_stack([inner, np.zeros(3)])
    about = size | {"camera_matrix": [float(v) for v in matrix.ravel()]}
    if numbers:
        about["distortion_coeffs"] = numbers + [0] * (5 - len(numbers))
    return {"type": "camera", "stream_properties": {"intrinsics_pinhole": about}}


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._canary = info.canary
        self._classes = unique_names(info.schema.classes)
        self._names = AttributeNames(info.schema)

    def add(self, record: Record) -> None:
        item, drive = record.item, record.item.drive or {}
        scans, origin = scans_of(item), as_pose(drive.get("origin"))
        poses = np.array([as_pose(scan.get("pose")) for scan in scans])
        cameras = {name: lens_of(camera) for name, camera in drive.get("cameras", {}).items()}
        systems = {
            _WORLD: {"type": "scene_cs", "parent": "", "children": [_LIDAR]},
            _LIDAR: {"type": "sensor_cs", "parent": _WORLD, "children": list(cameras)},
        }
        streams: dict[str, Any] = {_LIDAR: {"type": "lidar"}}
        for name, (inner, there) in cameras.items():
            place = {"type": "sensor_cs", "parent": _LIDAR, "pose_wrt_parent": _way(there)}
            systems[name] = place | {"children": []}
            streams[name] = _stream(drive["cameras"][name], inner)
        frames = {
            str(n): {"frame_properties": self._frame(drive, scan, origin), "objects": {}}
            for n, scan in enumerate(scans)
        }
        objects = {}
        for label in record.labels:
            if label.kind != Kind.CUBOID or (len(scans) > 1 and "keyframes" not in label.data):
                leave_out(self._archive, label.kind)
                continue
            id_, name = str(label.id), self._classes[label.class_id]
            is_track, seen = "keyframes" in label.data, []
            track = label.data if is_track else {"keyframes": [{"frame": 0, "shape": label.data}]}
            for moment in every_frame(in_first_scan(track, poses), len(scans)):
                if moment.is_hidden or moment.frame >= len(scans):
                    continue
                seen.append(moment.frame)
                shape = moved(moment.shape, np.linalg.inv(poses[moment.frame]))
                there = place_of(shape)
                w, *turn = quaternion_of(there)
                box = {
                    "name": "box",
                    "val": [*there[:3, 3].tolist(), *turn, w, *shape["size"]],
                    "coordinate_system": _LIDAR,
                }
                values = self._names.of(label.class_id, label.attributes | moment.attributes)
                if attributes := _attributes(values):
                    box["attributes"] = attributes
                frames[str(moment.frame)]["objects"][id_] = {"object_data": {"cuboid": [box]}}
            if seen:
                objects[id_] = {
                    "name": f"{name} {len(objects) + 1}",
                    "type": name,
                    "frame_intervals": _runs(seen),
                    "coordinate_system": _LIDAR,
                }
        metadata = {"schema_version": "1.0.0", "name": item.key}
        if self._canary:
            metadata["comment"] = self._canary
        content = {
            "metadata": metadata,
            "coordinate_systems": systems,
            "streams": streams,
            "frame_intervals": _runs(range(len(scans))),
            "objects": objects,
            "frames": frames,
        }
        folder = f"{record.split}/" if record.split else ""
        self._archive.write(f"{folder}{stem(record.name)}.json", {"openlabel": content})

    @staticmethod
    def _frame(drive: dict[str, Any], scan: dict[str, Any], origin: Poses) -> dict[str, Any]:
        """Return when a scan and its pictures were taken, and from where."""
        start = drive.get("start", 0)

        def taken(name: str, about: dict[str, Any], there: Poses) -> dict[str, Any]:
            ways[f"{name}_to_{_WORLD}"] = {
                "src": name,
                "dst": _WORLD,
                "transform_src_to_dst": _way(origin @ there),
            }
            sync = {"timestamp": start + about.get("ms", scan["ms"]) / 1000}
            uri = {"uri": about["file"]} if "file" in about else {}
            return uri | {"stream_properties": {"sync": sync}}

        ways: dict[str, Any] = {}
        here = as_pose(scan.get("pose"))
        streams = {_LIDAR: taken(_LIDAR, scan, here)}
        for camera in scan.get("pictures", {}):
            shot = scan.get("shots", {}).get(camera, {})
            _, beside = lens_of(drive["cameras"][camera])
            there = as_pose(shot["pose"]) if "pose" in shot else here
            streams[camera] = taken(camera, shot, there @ beside)
        return {"timestamp": start + scan["ms"] / 1000, "streams": streams, "transforms": ways}

    def finish(self) -> None:
        """Everything is written already."""


def _runs(frames: Any) -> list[dict[str, int]]:
    """Return frames that follow each other as their first and last."""
    found: list[dict[str, int]] = []
    for frame in frames:
        if found and frame == found[-1]["frame_end"] + 1:
            found[-1]["frame_end"] = frame
        else:
            found.append({"frame_start": frame, "frame_end": frame})
    return found


register(
    Format(
        id="openlabel",
        name="ASAM OpenLABEL",
        description="A JSON file per drive with cuboids, cameras and poses, as OpenLABEL 1.0.0.",
        modalities=frozenset({Modality.POINTCLOUD}),
        kinds=frozenset({Kind.CUBOID}),
        writer=_Writer,
        needs_drives=True,
        how_to_load=(
            "There is one file for each drive or scan, in a folder for each split. It follows the\n"
            "JSON schema of ASAM OpenLABEL 1.0.0, which the library vcd opens:\n\n"
            "    import json\n"
            "    data = json.load(open('drive.json'))['openlabel']\n"
            "    data['frames']['0']['objects']\n\n"
            "Objects have a cuboid in every frame that shows them: x, y, z, the quaternion qx,\n"
            "qy, qz, qw, and the size along x, y and z, in meters, as the lidar sees them.\n"
            "Attributes are beside the cuboid, as they can change. The transforms of a frame lead\n"
            "from the lidar and from each camera, at the time of its picture, into the world.\n"
            "camera_matrix and the numbers of the lens are those of OpenCV."
        ),
    )
)
