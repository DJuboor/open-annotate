"""Drives as cars and robots record them: nuScenes in and out, times of their own, and lenses."""

import io
import json
import math
import struct
import uuid
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import yaml
from PIL import Image

import openannotate_server
from openannotate_server.db import session
from openannotate_server.media.pointclouds import cloud_of
from openannotate_server.models import Dataset, ItemState, Project
from tests import sample_files as sample
from tests.formats_help import label, record, write
from tests.test_exports import download, make
from tests.test_imports import bucket, run
from tests.test_label_imports import bring_in
from tests.test_media import driven, processed, stored
from tests.world import World

START = 1_598_988_253_000_000  # microseconds
EAST = [1, 0, 0, 0]  # a turn, as nuScenes writes it
TURNED = [math.sqrt(0.5), 0, 0, math.sqrt(0.5)]  # by 90 degrees to the left
AHEAD = [0.5, -0.5, 0.5, -0.5]  # from across, down and ahead to ahead, left and up
LENS = [-0.3, 0.1, 0.001, -0.002, 0]
INNER = [[700, 0, 100], [0, 700, 50], [0, 0, 1]]


def token(*parts: object) -> str:
    return uuid.uuid5(uuid.NAMESPACE_OID, "/".join(map(str, parts))).hex


def jpeg() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (200, 100), (30, 90, 200)).save(out, "JPEG")
    return out.getvalue()


def data_set(*, t4: bool = False) -> dict[str, bytes]:
    """Return a data set with a drive of 3 scans, 0.5 s and 10 m apart, and a scan between them.

    The camera fires 40 ms after the scanner. One car drives ahead at the same speed and begins to
    brake, and another one is parked. T4 has more columns, and names no sample for what is between.
    """
    version = "annotation" if t4 else "v1.0-mini"
    tables: dict[str, list[dict[str, Any]]] = {
        "log": [{"token": "l", "logfile": "a", "location": "x"}],
        "scene": [{"token": "scene", "name": "scene-0001", "log_token": "l"}],
        "sensor": [
            {"token": "s1", "channel": "LIDAR_CONCAT" if t4 else "LIDAR_TOP", "modality": "lidar"},
            {"token": "s2", "channel": "CAM_FRONT", "modality": "camera"},
            {"token": "s3", "channel": "RADAR_FRONT", "modality": "radar"},
        ],
        "calibrated_sensor": [
            {"token": "c1", "sensor_token": "s1", "translation": [1, 0, 2], "rotation": TURNED},
            {
                "token": "c2",
                "sensor_token": "s2",
                "translation": [1.5, 0, 1.5],
                "rotation": AHEAD,
                "camera_intrinsic": INNER,
            }
            | ({"camera_distortion": LENS} if t4 else {}),
            {"token": "c3", "sensor_token": "s3", "translation": [3, 0, 0], "rotation": EAST},
        ],
        "category": [
            {"token": "car", "name": "car" if t4 else "vehicle.car"},
            {"token": "bendy", "name": "vehicle.bus.bendy"},
        ],
        "attribute": [
            {"token": "a1", "name": "vehicle.moving"},
            {"token": "a2", "name": "vehicle.stopped"},
            {"token": "a3", "name": "vehicle.parked"},
        ],
        "visibility": [{"token": "1", "level": "v0-40"}, {"token": "4", "level": "v80-100"}],
        "instance": [
            {"token": token("moving"), "category_token": "car"},
            {"token": token("parked"), "category_token": "bendy"},
        ],
        "sample": [],
        "sample_data": [],
        "ego_pose": [],
        "sample_annotation": [],
    }
    files: dict[str, bytes] = {}

    def take(sensor: str, channel: str, ms: int, sample_: str, *, is_key: bool) -> None:
        folder, end = "samples" if is_key else "sweeps", "jpg" if sensor == "c2" else "pcd.bin"
        name, id_ = f"{folder}/{channel}/{channel}_{ms}.{end}", token(channel, ms)
        files[name] = jpeg() if sensor == "c2" else sample.kitti(5)
        place = [411_000 + ms / 50, 1_180_000, 0]  # 20 m/s
        tables["ego_pose"].append({"token": id_, "translation": place, "rotation": EAST})
        row = {"token": id_, "sample_token": sample_, "ego_pose_token": id_}
        row |= {"calibrated_sensor_token": sensor, "timestamp": START + ms * 1000}
        tables["sample_data"].append(row | {"is_key_frame": is_key, "filename": name})

    scanner = tables["sensor"][0]["channel"]
    for n in range(3):
        ms, id_ = n * 500, token("sample", n)
        tables["sample"].append(
            {"token": id_, "timestamp": START + ms * 1000, "scene_token": "scene"}
        )
        take("c1", scanner, ms, id_, is_key=True)
        take("c2", "CAM_FRONT", ms + 40, id_, is_key=True)
        take("c3", "RADAR_FRONT", ms, id_, is_key=True)
        if n < 2:
            take("c1", scanner, ms + 250, "" if t4 else id_, is_key=False)
        for name, x in (("moving", 411_020 + 10 * n), ("parked", 411_030)):
            size = [1.9, 4.5, 1.5] if name == "moving" else [2.9, 12, 3]
            box = {"token": token(name, n), "sample_token": id_, "instance_token": token(name)}
            box |= {"translation": [x, 1_180_003, 1], "size": size, "rotation": TURNED}
            box |= {"visibility_token": "1" if n == 0 else "4", "num_lidar_pts": 9}
            does = "a3" if name == "parked" else "a1" if n < 2 else "a2"
            tables["sample_annotation"].append(box | {"attribute_tokens": [does]})
    if t4:
        files["info.json"] = json.dumps({"num_pts_feats": 5}).encode()
        for row in tables["sample_data"]:
            row |= {"is_valid": True, "info_filename": "info.json"}
    for name, rows in tables.items():
        files[f"{version}/{name}.json"] = json.dumps(rows).encode()
    return files


def rows_of(files: dict[str, bytes], table: str) -> list[dict[str, Any]]:
    [name] = [n for n in files if n.endswith(f"/{table}.json")]
    return json.loads(files[name])


def boxes_of(files: dict[str, bytes]) -> dict[tuple[str, str], tuple]:
    """Return what is known about the boxes of a data set, by object and sample."""
    names = {
        table: {r["token"]: r["name"] for r in rows_of(files, table)}
        for table in ("category", "attribute")
    }
    kinds = {r["token"]: names["category"][r["category_token"]] for r in rows_of(files, "instance")}
    return {
        (b["instance_token"], b["sample_token"]): (
            kinds[b["instance_token"]],
            [names["attribute"][a] for a in b["attribute_tokens"]],
            b["visibility_token"],
            [*b["translation"], *b["size"], *b["rotation"]],
        )
        for b in rows_of(files, "sample_annotation")
    }


async def project_of(world: World, dataset: Dataset) -> Project:
    """Create a project with the template for driving, in which a bus can say which one it is."""
    owner = await world.person("owner")
    template = Path(openannotate_server.__file__).parent / "templates/driving-3d.yaml"
    schema = yaml.safe_load(template.read_text())["label_schema"]
    [bus] = [c for c in schema["classes"] if c["id"] == "bus"]
    bus["attributes"] = [*bus["attributes"], {"id": "category", "name": "Kind", "type": "text"}]
    body = {"name": "Driving", "modality": "pointcloud", "label_schema": schema}
    body["dataset_id"] = str(dataset.id)
    made = await owner.post(f"/orgs/{world.org.id}/projects", body, 201)
    await world.run_jobs()
    async with session() as db:
        return await db.get_one(Project, uuid.UUID(made["id"]))


def unpacked(data: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


@pytest.mark.parametrize("t4", [False, True], ids=["nuscenes", "t4"])
async def test_nuscenes_comes_in_and_goes_out_the_same(world: World, t4: bool):
    """Given the files of nuScenes or T4, its export has the same boxes, files, times and places."""
    files, dataset = data_set(t4=t4), await world.dataset()
    content = sample.zipped(files)
    uri = await world.upload("city.zip", content)
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["errors"]) == (1, [])
    await world.run_jobs()
    [item] = (await world.items_of(dataset)).values()
    assert (item.key, item.state, item.frame_count) == ("city/scene-0001.zip", ItemState.READY, 3)
    header, _ = driven(await stored(item.view_key))
    assert [s["ms"] for s in header["scans"]] == [0, 500, 1000]
    assert [len(s.get("between", [])) for s in header["scans"]] == [1, 1, 0]
    shot = header["scans"][1]["shots"]["CAM_FRONT"]
    # The car drives along x of the world, which is to the right of its scanner.
    assert (shot["ms"], shot["pose"][7]) == (540, pytest.approx(-10.8))
    assert header["cameras"]["CAM_FRONT"]["lens"]["distortion"] == (LENS if t4 else [])

    project = await project_of(world, dataset)
    owner = await world.person("owner")
    options = {"format": "auto", "use_as": "final"}
    done = await bring_in(world, owner, project, content, "city.zip", **options)
    assert (done["result"]["labels"], done["result"]["problems"]) == (2, [])
    export = await make(world, owner, project, "nuscenes", include_media=True)
    again = unpacked(await download(owner, export))
    names = {"car": "vehicle.car"}  # what the class of T4 is in the template
    expected = {
        object_: (names.get(kind, kind), *more, pytest.approx(box, abs=1e-4, rel=1e-12))
        for object_, (kind, *more, box) in boxes_of(files).items()
    }
    assert boxes_of(again) == expected
    sensors = {n for n in files if n.startswith(("samples/", "sweeps/")) and "RADAR" not in n}
    assert {n for n in again if n.startswith(("samples/", "sweeps/"))} == sensors
    places = {r["token"]: r["translation"] for r in rows_of(again, "ego_pose")}
    for row in rows_of(again, "sample_data"):
        ms = int(row["filename"].rpartition("_")[2].partition(".")[0])
        assert row["timestamp"] == START + ms * 1000
        assert places[row["ego_pose_token"]] == pytest.approx([411_000 + ms / 50, 1_180_000, 0])
        kept = again[row["filename"]]
        assert kept == files[row["filename"]] if row["filename"].endswith("bin") else kept


async def test_drives_of_a_bucket_stay_there(world: World):
    """Given a data set of nuScenes in a bucket, drives read it there, and exports copy it."""
    files = data_set()
    dataset = await bucket(world, {f"cars/{name}": data for name, data in files.items()})
    result = await run(world, dataset, source="bucket")
    assert (result["created"], result["errors"]) == (1, [])
    await world.run_jobs()
    [item] = (await world.items_of(dataset)).values()
    assert (item.key, item.state) == ("cars/scene-0001.zip", ItemState.READY), item.error
    assert item.size_bytes < 10_000, "only the list of its files is stored"
    header, _ = driven(await stored(item.view_key))
    assert len(header["scans"]) == 3 and len(header["scans"][0]["pictures"]) == 1
    owner, project = await world.person("owner"), await project_of(world, dataset)
    options = {"include_media": True, "states": ["todo"]}
    export = await make(world, owner, project, "nuscenes", **options)
    again = unpacked(await download(owner, export))
    scan = "samples/LIDAR_TOP/LIDAR_TOP_500.pcd.bin"
    assert np.frombuffer(again[scan], "<f4") == pytest.approx(np.frombuffer(files[scan], "<f4"))


def drive_json(**more: Any) -> bytes:
    """Return a drive that goes 20 m/s along y of the scanner, with a picture 40 ms after each."""
    scans = [
        {
            "file": f"{n}.bin",
            "time": n / 10,
            "pose": [[1, 0, 0, 0], [0, 1, 0, 2 * n], [0, 0, 1, 0]],
            "images": {"front": {"file": f"{n}.jpg", "time": n / 10 + 0.04}},
        }
        for n in range(3)
    ]
    ahead = [[1, 0, 0, 0], [0, 0, 1, 0], [0, -1, 0, 0]]  # the camera looks along y
    about = {"scans": scans, "cameras": {"front": {"matrix": INNER, "pose": ahead, **more}}}
    files = {"drive.json": json.dumps(about)}
    for n in range(3):
        files |= {f"{n}.bin": sample.kitti(), f"{n}.jpg": jpeg()}
    return sample.zipped(files)


async def test_a_picture_has_the_time_and_place_it_was_taken_at(world: World):
    """Given times of pictures, where the scanner was then comes from the scans around them."""
    found = await processed(
        world,
        {
            "a.zip": drive_json(lens="fisheye", distortion=[0.1, 0, 0, 0]),
            "b.zip": drive_json(distortion=[0.1, 0.2]),
        },
    )
    header, _ = driven(await stored(found["a.zip"].view_key))
    shots = [scan["shots"]["front"] for scan in header["scans"]]
    assert [shot["ms"] for shot in shots] == pytest.approx([40, 140, 240])
    # After the last scan it goes on as it went.
    assert [shot["pose"][7] for shot in shots] == pytest.approx([0.8, 2.8, 4.8])
    assert header["cameras"]["front"]["lens"]["kind"] == "fisheye"
    assert found["b.zip"].state == ItemState.FAILED
    assert "distortion" in found["b.zip"].error


def seen_in(copy: bytes) -> list[int]:
    """Return the scan of each point of a whole drive."""
    (length,) = struct.unpack_from("<I", copy, 4)
    count = json.loads(copy[8 : 8 + length])["count"]
    return np.frombuffer(copy, "<u2", count * 3, 8 + length + count * 12)[::3].tolist()


async def test_all_scans_of_a_drive_are_added_up(world: World):
    """Given three scans with poses, one cloud has their points in the world, and who saw them."""
    item = (await processed(world, {"a.zip": drive_json()}))["a.zip"]
    header, rest = driven(await stored(item.view_key))
    at, size = header["whole"]
    cloud = cloud_of(rest[at : at + size])
    each = [sample.POINTS + np.array([0, 2 * n, 0]) for n in range(3)]
    assert cloud.positions.min(axis=0) == pytest.approx(np.concatenate(each).min(axis=0), abs=0.05)
    assert cloud.positions.max(axis=0) == pytest.approx(np.concatenate(each).max(axis=0), abs=0.05)
    assert sorted(Counter(seen_in(rest[at : at + size])).items()) == [(0, 6), (1, 6), (2, 6)]
    bare = (await processed(world, {"b.zip": sample.zipped({"1.bin": sample.kitti()})}))["b.zip"]
    header, _ = driven(await stored(bare.view_key))
    assert "whole" not in header, "nobody knows where its scans belong"


def test_openlabel_has_boxes_scan_by_scan_and_cameras_with_their_lens():
    """Given a parked car and a scanner that drives past, each frame has the box as it sees it."""
    place = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]
    further = [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0]
    lens = {
        "kind": "pinhole",
        "matrix": [*INNER[0], *INNER[1], *INNER[2]],
        "distortion": LENS,
        "pose": place,
    }
    matrix = [*INNER[0], 0, *INNER[1], 0, *INNER[2], 0]
    drive = {
        "start": 100.5,
        "origin": [1, 0, 0, 5000, 0, 1, 0, 0, 0, 0, 1, 0],
        "cameras": {"front": {"width": 200, "height": 100, "matrix": matrix, "lens": lens}},
        "scans": [
            {"ms": 0, "pose": place, "pictures": {}},
            {
                "ms": 100,
                "pose": further,
                "pictures": {"front": [0, 9]},
                "shots": {"front": {"file": "1.jpg", "ms": 140, "pose": further}},
            },
        ],
    }
    first = {"center": [10, 3, 0], "size": [4, 2, 1.5], "rotation": [0, 0, 90]}
    then = first | {"center": [8, 3, 0]}
    frames = [
        {"frame": 0, "shape": first, "attributes": {"activity": "parked"}},
        {"frame": 1, "shape": then, "attributes": {"activity": "moving"}},
    ]
    poses = np.array([np.eye(4), np.eye(4)])
    poses[1, 0, 3] = 2
    options = [{"id": "parked", "name": "Parked"}, {"id": "moving", "name": "Moving"}]
    activity = {"id": "activity", "name": "activity", "type": "select", "options": options}
    classes = [{"id": "car", "name": "Car", "kinds": ["cuboid"], "attributes": [activity]}]
    about = {"drive": drive, "poses": poses, "frame_count": 2, "fps": 10}
    car = label("cuboid", "car", keyframes=frames)
    made = write("openlabel", {"classes": classes}, record("pointcloud", car, key="trip", **about))
    found = json.loads(made.text("trip.json"))["openlabel"]
    boxes = [
        found["frames"][n]["objects"][str(car.id)]["object_data"]["cuboid"][0] for n in ("0", "1")
    ]
    half = math.sqrt(0.5)
    assert boxes[0]["val"] == pytest.approx([10, 3, 0, 0, 0, half, half, 4, 2, 1.5])
    assert boxes[1]["val"][:3] == pytest.approx([8, 3, 0])
    assert [b["attributes"]["text"][0]["val"] for b in boxes] == ["Parked", "Moving"]
    about = found["streams"]["front"]["stream_properties"]["intrinsics_pinhole"]
    assert (about["distortion_coeffs"], about["width_px"]) == (LENS, 200)
    frame = found["frames"]["1"]["frame_properties"]
    shot = frame["streams"]["front"]["stream_properties"]["sync"]["timestamp"]
    assert (frame["timestamp"], shot) == (100.6, pytest.approx(100.64))
    way = frame["transforms"]["lidar_to_world"]["transform_src_to_dst"]["matrix4x4"]
    assert way[3] == 5002
