"""What examples cannot show: interrupted uploads, own models as the server sees them, masks."""

import gzip
import io
import json
import math
import os
import socket
import struct
import subprocess
import tarfile
import threading
import time
import zipfile
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import httpx
import numpy as np
import pytest
from PIL import Image

import openannotate as oa
from openannotate import cli, http
from openannotate.data import is_drive, is_media
from openannotate.serve import ModelServer

API = Path(__file__).parents[3] / "services" / "api"


def test_the_protocol_is_the_one_of_the_server():
    """Model servers are written against a copy, which has to stay the same."""
    ours = (API.parents[1] / "packages/sdk-python/src/openannotate/protocol.py").read_bytes()
    assert ours == (API / "openannotate_server" / "protocol.py").read_bytes()


def test_a_zip_of_scans_is_a_file_to_label_and_no_table(tmp_path):
    inside = {
        "drive.zip": ["lidar/0.bin"],
        "labels.zip": ["annotations.json"],
        "nuscenes.zip": ["samples/LIDAR_TOP/0.pcd.bin", "v1.0-mini/sample_data.json"],
    }
    for name, files in inside.items():
        with zipfile.ZipFile(tmp_path / name, "w") as archive:
            for file in files:
                archive.writestr(file, "")
    assert [name for name in inside if is_drive(tmp_path / name)] == ["drive.zip"]


def test_slides_and_mosaics_are_files_to_label():
    """Given files of slide scanners, whose endings only they use, a folder brings them along."""
    assert all(map(is_media, ["a.svs", "b.NDPI", "c.btf", "d.tif", "e.jp2"]))
    assert not is_media("a.xml")


def test_office_files_come_along_and_old_ones_are_named(client, name, tmp_path):
    """Given a web page, a workbook of measurements and an old Word file, two can be labeled."""
    (tmp_path / "page.html").write_text("<p>Hello</p>")
    (tmp_path / "old.doc").write_bytes(b"x")
    with pytest.warns(UserWarning, match=r"\.doc were left out. Save them as"):
        added = client.datasets.create(name).add(tmp_path, progress=False)
    assert (added.created, added.skipped) == (1, 1)
    make = "import sys, openpyxl; b = openpyxl.Workbook(); b.active.append(['time', 'x'])\n"
    make += "for i in range(30): b.active.append([i, i / 2])\nb.save(sys.argv[1])"
    book = tmp_path / "run.xlsx"
    python = os.environ.get("OPENANNOTATE_TEST_PYTHON")
    command = [python] if python else ["uv", "run", "--project", str(API), "python"]
    subprocess.run([*command, "-c", make, book], cwd=API, check=True)
    dataset = client.datasets.create(f"{name} runs")
    assert dataset.add(book, modality="series", progress=False).created == 1
    dataset.wait(timeout=60)
    assert [(i.modality, i.state) for i in dataset.items()] == [("series", "ready")]


def test_tables_in_a_folder_are_about_the_files_beside_them(client, name, tmp_path):
    """Given photos, a table about them, a README and a price list, the first two go in."""
    for n in range(2):
        Image.new("RGB", (20, 20), (n, 0, 0)).save(tmp_path / f"{n}.png")
    (tmp_path / "train.csv").write_text("image,site,label\n0.png,Lyon,cat\n1.png,Oslo,dog\n")
    (tmp_path / "prices.csv").write_text("city,price\nLyon,12\n")
    (tmp_path / "README.md").write_text("Two photos")
    dataset = client.datasets.create(name)
    with pytest.warns(UserWarning) as said:
        added = dataset.add(tmp_path, progress=False)
    assert str(added) == "2 added, 2 described, 2 skipped"
    # Not those about sockets that an earlier test left open, which come at any time.
    left_out = [str(w.message).split(".")[0] for w in said if w.category is UserWarning]
    assert left_out == ["Left out README", "Left out prices"]
    found = {i.key: (i.metadata["site"], i.tags) for i in dataset.items()}
    assert found == {"0.png": ("Lyon", ["cat"]), "1.png": ("Oslo", ["dog"])}


def test_a_readme_above_sorted_texts_is_no_text(client, name, tmp_path):
    """Given texts in folders, a README above them is left out, and one beside texts is not."""
    for place in ("news/tech/1.txt", "news/sport/1.txt", "news/README.TXT"):
        (tmp_path / place).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / place).write_text(f"About {place}")
    dataset = client.datasets.create(name)
    with pytest.warns(UserWarning, match="Left out news/README.TXT"):
        assert dataset.add(tmp_path, progress=False).created == 2
    (tmp_path / "news" / "2.txt").write_text("A text beside it")
    assert dataset.add(tmp_path, progress=False).created == 2


def test_packed_tables_and_folders_go_in_as_they_are(client, name, tmp_path):
    """Given two tables in a TAR archive and one that is compressed, their rows are items."""
    (tmp_path / "reviews").mkdir()
    for part in ("train", "test"):
        text = f"text,stars\nThe {part} was late,2\n"
        (tmp_path / "reviews" / f"{part}.csv").write_text(text)
    with tarfile.open(tmp_path / "reviews.tgz", "w:gz") as archive:
        archive.add(tmp_path / "reviews", "reviews")
    (tmp_path / "more.csv.gz").write_bytes(gzip.compress(b"text\nThe bus was early\n"))
    dataset = client.datasets.create(name)
    with pytest.warns(UserWarning, match=r"are read as one: reviews/train\.csv, "):
        assert dataset.add(tmp_path / "reviews.tgz", progress=False).created == 2
    assert dataset.add(tmp_path / "more.csv.gz", progress=False).created == 1
    (tmp_path / "broken.tar").write_bytes(b"no archive")
    with pytest.raises(ValueError, match=r"broken\.tar cannot be unpacked"):
        dataset.add(tmp_path / "broken.tar")


def test_recordings_are_items_and_no_tables(client, name, tmp_path):
    """Given: a sheet with a row for each moment, and a PhysioNet record of two files.

    Expected: two time series that open. The signals travel with their header, not as an item.
    """
    (tmp_path / "walk.csv").write_text("time,x\n" + "".join(f"{i / 50},{i}\n" for i in range(200)))
    (tmp_path / "ecg.hea").write_text("ecg 1 100 50\necg.dat 16 200/mV 16 0 0 0 0 II\n")
    (tmp_path / "ecg.dat").write_bytes(bytes(100))
    dataset = client.datasets.create(name)
    assert dataset.add(tmp_path, modality="series", progress=False).created == 2
    dataset.wait(timeout=60)
    found = {i.key: (i.modality, i.state) for i in dataset.items()}
    assert found == {"walk.csv": ("series", "ready"), "ecg.hea": ("series", "ready")}


def test_items_like_another(client, name, tmp_path):
    """Given recordings of two slow waves and two fast ones, each finds the other of its kind."""
    for key, hertz in {"slow-1": 1, "slow-2": 1.1, "fast-1": 8, "fast-2": 9}.items():
        rows = (f"{i / 50},{math.sin(2 * math.pi * hertz * i / 50)}\n" for i in range(1000))
        (tmp_path / f"{key}.csv").write_text("time,x\n" + "".join(rows))
    dataset = client.datasets.create(name)
    dataset.add(tmp_path, modality="series", progress=False)
    items = {item.key: item for item in dataset.wait(timeout=60).items()}
    client.connection.call("POST", f"/datasets/{dataset.id}/index")  # or 45 seconds later by itself
    for _ in range(100):
        try:
            found = dataset.search(like=items["fast-1.csv"], by="shape")
        except oa.OpenAnnotateError:
            time.sleep(0.2)
        else:
            if len(found) == 3:
                break
    (score, closest), (next_score, _), _ = found
    assert closest.key == "fast-2.csv" and score > next_score + 0.1


def test_a_folder_of_robot_episodes(client, name, tmp_path):
    """Given a dataset of LeRobot in a folder, its first episodes are recordings with a camera."""
    write_robots = """
import sys, pathlib
from tests.sample_files import numbered_video
from tests.test_lerobot import CAMERA, robots
files = robots("v2.1", cameras=(CAMERA,))
video = numbered_video(pathlib.Path(sys.argv[1]).parent)
files |= {f"videos/chunk-000/{CAMERA}/episode_00000{n}.mp4": video for n in range(4)}
for name, data in files.items():
    path = pathlib.Path(sys.argv[1]) / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
"""
    python = os.environ.get("OPENANNOTATE_TEST_PYTHON")
    command = [python] if python else ["uv", "run", "--project", str(API), "python"]
    subprocess.run([*command, "-c", write_robots, tmp_path / "bricks"], cwd=API, check=True)
    data = client.datasets.create(name)
    assert data.add(tmp_path / "bricks", limit=2, progress=False).created == 2
    items = sorted(data.wait().items(), key=lambda i: i.key)
    assert [i.key for i in items] == ["bricks/episode_000000", "bricks/episode_000001"]
    assert (items[0].modality, items[0].metadata["robot"]) == ("series", "so101")


def test_a_recording_with_a_video_beside_it(client, name, tmp_path):
    """Given a sheet and a video on this computer, they are one item, and both are opened."""
    write_video = "import sys, pathlib; from tests.sample_files import numbered_video; "
    write_video += "numbered_video(pathlib.Path(sys.argv[1]), 'front.mp4')"
    python = os.environ.get("OPENANNOTATE_TEST_PYTHON")
    command = [python] if python else ["uv", "run", "--project", str(API), "python"]
    subprocess.run([*command, "-c", write_video, tmp_path], cwd=API, check=True)
    sheet = tmp_path / "walk.csv"
    sheet.write_text("time,x\n" + "".join(f"{i / 50},{i}\n" for i in range(200)))
    data = client.datasets.create(name)
    camera = {"name": "Front", "uri": str(tmp_path / "front.mp4")}
    row = {"id": "walk", "file": str(sheet), "beside": [camera]}
    assert data.add([row], progress=False).created == 1
    [item] = data.wait().items()
    assert (item.key, item.modality, item.state) == ("walk.csv", "series", "ready")
    assert "beside" not in item.metadata
    table = tmp_path / "walks.jsonl"  # the same in a table, which names what lies next to it
    table.write_text(json.dumps({"url": "walk.csv", "beside": [camera | {"uri": "front.mp4"}]}))
    data = client.datasets.create(f"{name} table")
    assert data.add(table, progress=False).created == 1
    assert [(i.key, i.state) for i in data.wait().items()] == [("walk.csv", "ready")]


def test_a_folder_with_scans(client, name, tmp_path):
    """Given files without endings that are slices of one scan, they become one item."""
    write_slices = """
import sys, pathlib
from tests import sample_scans
for name, data in sample_scans.ct().items():
    (pathlib.Path(sys.argv[1]) / pathlib.PurePath(name).name).write_bytes(data)
"""
    python = os.environ.get("OPENANNOTATE_TEST_PYTHON")
    command = [python] if python else ["uv", "run", "--project", str(API), "python"]
    folder = tmp_path / "patient-7"
    folder.mkdir()
    subprocess.run([*command, "-c", write_slices, folder], cwd=API, check=True)
    data = client.datasets.create(name)
    added = data.add(folder, metadata={"site": "Lyon"}, progress=False)
    assert (added.created, added.skipped, added.failed) == (1, 0, 0)
    [item] = data.wait().items()
    assert (item.key, item.modality, item.metadata["site"]) == ("patient-7", "volume", "Lyon")


def test_a_schema_keeps_the_length_of_a_part_and_the_channels(tmp_path):
    """Given a night in half minutes with a filtered channel, the saved schema still says so."""
    file = tmp_path / "schema.json"
    lanes = [{"name": "Frontal", "sources": [{"channel": "F4", "minus": ["M1"]}], "low_pass": 35}]
    oa.Schema(classes=[oa.Class("Wake", ["segment"])], part_ms=30_000, lanes=lanes).save(file)
    again = oa.Schema.load(file)
    assert (again.part_ms, again.lanes) == (30_000, lanes)


def test_a_changed_schema_and_new_rows_reach_the_same_project(client, name, tmp_path):
    """Given a script that runs again with more in it, its project gets that and keeps the rest."""
    file = tmp_path / "schema.json"

    def run(topics, texts):
        oa.Schema(questions=[oa.Question("Topic", topics)]).save(file)
        data = client.datasets.create(name, exist_ok=True)
        data.add(texts)
        return client.projects.create(
            name, dataset=data, schema=oa.Schema.load(file), labels_per_item=2, exist_ok=True
        )

    first = run(["Billing", "Delivery"], ["Where is it?"])
    again = run(["Billing", "Delivery"], ["Where is it?"])
    assert again.id == first.id and again.ontology == first.ontology
    assert again.progress["total"] == 1
    third = run(["Billing", "Delivery", "Quality"], ["Where is it?", "It broke."])
    assert third.id == first.id and third.progress["total"] == 2
    assert [o.name for o in third.schema.questions[0].options][-1] == "Quality"
    assert third.ontology["version"] == 2


def test_an_archived_project_is_named_as_one(client, name):
    """Given a script that runs again after its project was archived, no second one is made."""
    schema = [oa.Question("Topic", ["Billing", "Delivery"])]

    def run():
        return client.projects.create(name, modality="text", schema=schema, exist_ok=True)

    project = run()
    project.update(archived=True)
    try:
        for again in (run, lambda: client.projects.get(name)):
            with pytest.raises(oa.NotFound, match=f"{name} is archived. Bring it back"):
                again()
        assert client.projects.get(project.id).id == project.id
    finally:
        project.update(archived=False)  # so that it is deleted with the others


@pytest.mark.parametrize("wrong", ["fotos/", "data/fotos", ["Hello", "./fotos"], ["fotos/"]])
def test_a_folder_that_is_not_there_is_no_text(client, name, wrong):
    """Given a mistyped path, nothing is added. Texts with a slash in a list stay texts."""
    data = client.datasets.create(name)
    with pytest.raises(FileNotFoundError, match=r"There is no file or folder .*fotos"):
        data.add(wrong)
    assert data.refresh().item_count == 0
    assert data.add(["N/A", "24/7", "/imagine a cat"]).created == 3


def test_a_private_space_gets_both_keys(client, server, people):
    """Given a token of Hugging Face, the proxy reads that one and OpenAnnotate its own."""
    with oa.Client(server, people.ada, hf_token="hf_something") as through:
        assert through.me["email"] == client.me["email"]


def test_an_interrupted_upload_goes_on_where_it_stopped(client, name, tmp_path, monkeypatch):
    """Given an upload that broke off, the next one sends only the files that are missing."""
    for n in range(450):
        (tmp_path / f"{n:03}.txt").write_text(f"Text {n}")
    sent, lock = [], threading.Lock()
    real = http.Connection.put_file

    def put(self, *args, **kwargs):
        with lock:
            if len(sent) == 250:
                raise KeyboardInterrupt
            sent.append(1)
        return real(self, *args, **kwargs)

    monkeypatch.setattr(http.Connection, "put_file", put)
    data = client.datasets.create(name)
    with pytest.raises(KeyboardInterrupt):
        data.add(tmp_path, progress=False)
    before = data.refresh().item_count
    assert 0 < before < 450

    sent.clear()
    monkeypatch.setattr(http.Connection, "put_file", real)
    added = data.add(tmp_path, progress=False)
    assert (added.created, added.skipped, added.failed) == (450 - before, before, 0)
    assert data.refresh().item_count == 450


def test_a_mask_survives_the_way_through_the_server(client, name, tmp_path):
    """Given a mask as an array, the same pixels come back."""
    from PIL import Image

    Image.new("RGB", (60, 40)).save(tmp_path / "a.png")
    data = client.datasets.create(name)
    data.add(tmp_path / "a.png")
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Road", "mask")])
    pixels = np.random.default_rng(1).random((40, 60)) > 0.6
    [task] = project.tasks()
    project.import_labels({task.key: oa.mask("Road", pixels)}, source="net")
    [label] = task.label_sets()[0].labels
    assert (label.to_mask() == pixels).all()


def test_a_project_says_which_files_it_left_out(client, name, tmp_path):
    """Given a file that is no picture, the project is made without it and there is a warning."""
    (tmp_path / "torn.jpg").write_bytes(b"not a picture")
    data = client.datasets.create(name)
    data.add(tmp_path / "torn.jpg")
    data.wait()
    with pytest.warns(UserWarning, match=r"cannot be opened got no task: 1\."):
        project = client.projects.create(name, dataset=data, schema=[oa.Class("Road", "bbox")])
    assert project.progress["todo"] == 0
    [torn] = data.items(state="failed")
    assert torn.error


def test_a_served_function_answers_or_says_what_went_wrong():
    """Given numbers as models return them, a failure or a wrong key, the answer is readable."""

    def model(text):
        if text == "Hi":
            raise RuntimeError("no weights")
        place = np.array([1, 2, 3, 4])
        return oa.box("Car", *place, confidence=np.float32(0.5))

    def ask(text, key="secret"):
        item = {"id": "1", "modality": "text", "media_type": "text/plain"}
        body = {
            "task": "detect",
            "item": item | {"content": {"text": text}},
            "classes": [{"id": "car", "name": "Car"}],
        }
        head = {"Authorization": f"Bearer {key}"}
        return httpx.post(f"{server.url}/predict", json=body, headers=head)

    settings = {"takes": "text", "makes": "bbox", "api_key": "secret"}
    with oa.serve(model, port=0, background=True, **settings) as server:
        assert ask("Hi", key="wrong").status_code == 401
        failed = ask("Hi")
        assert (failed.status_code, failed.json()["detail"]) == (500, "RuntimeError: no weights")
        [label] = ask("A car").json()["labels"]
    assert label["class_id"] == "car" and label["confidence"] == 0.5
    assert [label["data"][k] for k in "xywh"] == [1, 2, 3, 4]


def _nifti(voxels, millimeters):
    """Return voxels [x, y, z] as a NIfTI file: x to the right, y to the front, z to the head."""
    head = bytearray(352)
    struct.pack_into("<i", head, 0, 348)
    struct.pack_into("<8h", head, 40, 3, *voxels.shape, 1, 1, 1, 1)
    struct.pack_into("<2h", head, 70, 4, 16)
    struct.pack_into("<8f", head, 76, 1, *millimeters, 0, 0, 0, 0)
    struct.pack_into("<3f", head, 108, 352, 1, 0)
    struct.pack_into("<h", head, 254, 1)
    for row, size in enumerate(millimeters):
        struct.pack_into("<f", head, 280 + 20 * row, size)
    head[344:348] = b"n+1\0"
    return bytes(head) + voxels.astype("<i2").tobytes(order="F")


def test_a_served_function_gets_arrays_of_recordings_drives_and_scans(client, name, tmp_path):
    """Given files with known values, a function gets each value at the place that labels name."""
    rows = "".join(f"{n**2 / 1000},{n}\n" for n in range(100))
    (tmp_path / "uneven.csv").write_text("seconds,force\n" + rows)
    rows = "".join(f"{n / 50},{-n}\n" for n in range(100))
    (tmp_path / "even.csv").write_text("seconds,y\n" + rows)

    points = np.array([(-10, -5, 0, 0), (10, -5, 1, 1), (10, 5, 2, 1), (-10, 5, 3, 0)], "<f4")
    still, moved = np.eye(4)[:3].tolist(), [[1, 0, 0, 2], [0, 1, 0, 0], [0, 0, 1, 0]]
    drive = {"fps": 5, "cameras": {"front": [[100, -700, 0, 0], [50, 0, -700, 0], [1, 0, 0, 0]]}}
    inner = [[700, 0, 100], [0, 700, 50], [0, 0, 1]]
    lens = {"lens": "fisheye", "distortion": [0.1, 0, 0, 0]}
    drive["cameras"]["wide"] = {"matrix": inner, "pose": still, **lens}
    drive["scans"] = [
        {
            "file": f"{n}.bin",
            "pose": pose,
            "time": n / 5,
            "images": {"front": "a.jpg", "wide": {"file": "a.jpg", "time": n / 5 + 0.1}},
        }
        for n, pose in enumerate([still, moved])
    ]
    picture = io.BytesIO()
    Image.new("RGB", (200, 100), "red").save(picture, "JPEG")
    with zipfile.ZipFile(tmp_path / "trip.zip", "w") as archive:
        archive.writestr("drive.json", json.dumps(drive))
        archive.writestr("a.jpg", picture.getvalue())
        for n in range(2):
            archive.writestr(f"{n}.bin", points.tobytes())

    voxels = np.random.default_rng(1).integers(0, 200, (24, 20, 6))
    voxels[5, 7, 2] = 900
    (tmp_path / "scan.nii").write_bytes(_nifti(voxels, (2, 2, 5)))

    def first_look(takes, makes, pattern, **about):
        """Return what a function gets of each file, by its type, and how many it labeled."""
        data = client.datasets.create(f"{name} {takes}")
        data.add(sorted(tmp_path.glob(pattern)), **about)
        classes = [oa.Class(name="Here", kinds=[makes])]
        project = client.projects.create(
            f"{name} {takes}", dataset=data, schema=oa.Schema(classes=classes)
        )
        got = {}

        def model(item, request):
            got[len(got)] = (request.item.media_type, item)

        with oa.serve(model, takes=takes, makes=makes, port=0, background=True) as server:
            connected = client.models.connect(f"{name} {takes}", server.url)
            project.suggest(connected)
            connected.disconnect()
        return list(got.values())

    found = first_look("series", "segment", "*.csv", modality="series")
    assert {kind for kind, _ in found} == {"application/vnd.openannotate.series"}
    [even] = [x for _, x in found if "y" in x.channels]
    [uneven] = [x for _, x in found if "force" in x.channels]
    assert even.channels["y"].rate == 50 and even.duration_ms == 2000
    assert (even.channels["y"].times[50], even.channels["y"].values[50]) == (1000, -50)
    force = uneven.channels["force"]
    assert force.rate is None and np.allclose(force.times, np.arange(100) ** 2)
    assert np.allclose(force.values, np.arange(100))

    [(kind, trip)] = first_look("pointcloud", "cuboid", "*.zip")
    assert kind == "application/vnd.openannotate.pointcloud" and trip.fps == 5
    assert np.allclose(trip.scans[1].points.xyz, points[:, :3])
    assert trip.scans[1].points.intensity.tolist() == [0, 255, 255, 0]
    assert np.allclose(trip.scans[1].pose[:3], moved)
    assert trip.scans[0].pictures["front"][:2] == b"\xff\xd8"
    assert np.allclose(trip.cameras["front"].matrix, drive["cameras"]["front"])
    # The wide camera fired when the car had come half of the way to the next scan.
    assert trip.scans[1].ms == 200 and trip.scans[0].places["wide"][0, 3] == pytest.approx(1)
    lens = trip.cameras["wide"].lens
    assert (lens.kind, lens.distortion) == ("fisheye", [0.1, 0, 0, 0])
    assert np.allclose(lens.matrix, inner) and np.allclose(lens.pose, np.eye(4))

    [(kind, scan)] = first_look("volume", "bbox", "*.nii")
    assert kind == "application/vnd.openannotate.volume"
    at, row, column = np.unravel_index(scan.values.argmax(), scan.values.shape)
    assert scan.values.max() == 900 and scan.values.size == voxels.size
    place = scan.matrix @ (column, row, at, 1)
    assert np.allclose(place, (-10, -14, 10, 1)), "DICOM's x and y go the other way"


def test_a_served_function_says_that_it_cannot_reach_the_file():
    """Given a link to a host that only containers know, the answer names it and what to set."""
    item = {"id": "1", "modality": "image", "media_type": "image/png"}
    item["url"] = "http://app.invalid:8080/files/a.png"
    with oa.serve(
        lambda image: None, takes="image", makes="bbox", port=0, background=True
    ) as server:
        body = {"task": "detect", "item": item, "classes": [{"id": "car", "name": "Car"}]}
        detail = httpx.post(f"{server.url}/predict", json=body).json()["detail"]
    assert "app.invalid" in detail and "OA_INTERNAL_URL" in detail


def test_a_model_proposes_tables_and_a_merged_cell_comes_back(client, name, tmp_path):
    """Given a function that finds a table with a wide header, people get it with every cell."""
    Image.new("RGB", (200, 100), "white").save(tmp_path / "invoice.pdf")
    data = client.datasets.create(name)
    data.add(tmp_path / "invoice.pdf")
    data.wait(timeout=60)
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Table", "table")])
    cells = [
        {"row": 0, "column": 0, "column_span": 2, "header": "column", "text": "Prices"},
        {"row": 1, "column": 0, "text": "Paper"},
        {"row": 1, "column": 1, "text": "12.00"},
    ]

    def find(document):
        assert document.read_bytes().startswith(b"%PDF")
        return oa.table("Table", 10, 20, 100, 40, cells=cells, page=0, confidence=0.9)

    with oa.serve(find, takes="document", makes="table", port=0, background=True) as server:
        project.suggest(client.models.connect(name, server.url))
    [task] = project.tasks()
    [label] = task.label_sets()[0].labels
    assert (label.data["row_lines"], label.data["column_lines"]) == ([20], [50])
    texts = [(c["row"], c["column"], c["column_span"], c["text"]) for c in label.data["cells"]]
    assert texts == [(0, 0, 2, "Prices"), (1, 0, 1, "Paper"), (1, 1, 1, "12.00")]


def test_a_served_function_learns_from_what_people_finish(client, lena):
    """Given one finished text, the model hears of it and then answers a text just like it."""
    data = client.datasets.create("Questions")
    data.add([{"id": "a", "text": "Where is it?"}, {"id": "b", "text": "Where is it?"}, "Thanks"])
    topics = [oa.Question("Topic", ["Delivery", "Quality"])]
    project = client.projects.create("Learning", dataset=data, schema=topics, review_percent=0)
    project.add_person("lena@example.com")
    lena(project, oa.answer("topic", "delivery"), key="a")
    seen = {}

    def answer(text):
        return oa.answer("Topic", seen[text], confidence=0.9) if text in seen else None

    def remember(examples):
        seen.update({e.item: e.answers["topic"] for e in examples})

    with oa.serve(
        answer, takes="text", name="parrot", learn=remember, port=0, background=True
    ) as server:
        project.teach(client.models.connect("parrot", server.url))
        for _ in range(100):
            if 2 in project.sources().values():  # it was asked about the two that are left
                break
            time.sleep(0.3)
    assert seen == {"Where is it?": "delivery"}
    [same] = [t for t in project.tasks() if t.key == "b"]
    opened = client.request("POST", f"/tasks/{same.id}/claim", {})
    assert [x["data"]["value"] for x in opened["annotations"]] == ["delivery"]


def test_a_model_is_disconnected_again(client, name):
    with oa.serve(lambda text: None, takes="text", port=0, background=True) as server:
        model = client.models.connect(name, server.url)
    assert name in [m.name for m in client.models.list()]
    model.disconnect()
    assert name not in [m.name for m in client.models.list()]


def test_a_served_function_answers_messages_piece_by_piece():
    """What it yields is on its way at once, and an error in the middle is the last thing said."""
    go_on = threading.Event()

    def slowly(messages):
        yield f"{len(messages)} "
        go_on.wait(5)
        yield messages[-1]["content"]
        if messages[-1]["content"] == "Boo":
            raise ValueError("too scary")

    def ask(said):
        messages = [{"role": "user", "content": said}]
        with httpx.stream("POST", f"{server.url}/reply", json={"messages": messages}) as answer:
            for line in answer.iter_lines():
                yield json.loads(line)

    with oa.serve(slowly, takes="chat", makes="reply", port=0, background=True) as server:
        answer = ask("Hi")
        assert next(answer) == {"text": "1 "}
        go_on.set()
        assert [*answer] == [{"text": "Hi"}, {"done": True}]
        assert [*ask("Boo")][-1] == {"detail": "ValueError: too scary"}
        only = httpx.post(f"{server.url}/predict", json={})
        assert only.status_code == 404 and "only answers messages" in only.json()["detail"]
    with pytest.raises(ValueError, match="takes"):
        oa.serve(slowly, takes="text", makes="reply", port=0)


def test_requests_that_come_at_once_wait_their_turn():
    """The server asks about 8 items at a time, each over a connection of its own."""
    server = ModelServer(("127.0.0.1", 0), BaseHTTPRequestHandler)  # takes no connection yet
    waiting = [socket.create_connection(server.server_address, timeout=1) for _ in range(30)]
    for connection in waiting:
        connection.close()
    server.server_close()


def test_the_command_explains_errors_and_speaks_json(client, name, tmp_path, capsys):
    """Given --json there is only JSON, and mistakes end with one line and a code."""
    file = tmp_path / f"{name}.jsonl"
    file.write_text('{"text": "One"}\n{"text": "Two"}\n')
    with pytest.raises(SystemExit) as stopped:
        cli.main(["label", str(file)])
    assert stopped.value.code == 1 and "--choose" in capsys.readouterr().err
    cli.main(["label", str(file), "--choose", "Yes,No", "--json"])
    made = json.loads(capsys.readouterr().out)
    assert made["tasks"] == 2 and made["url"].endswith("/label")
    cli.main(["label", str(file), "--json"])  # the same file again
    assert json.loads(capsys.readouterr().out)["project_id"] == made["project_id"]
    with pytest.raises(SystemExit):
        cli.main(["export", name[1:-1].upper(), str(tmp_path / "out")])
    assert f"Did you mean {name}?" in capsys.readouterr().err


def test_an_export_keeps_together_what_belongs_together(client, name, tmp_path):
    """Given mails of five senders, none is in both splits, from Python and from the shell."""
    data = client.datasets.create(name)
    for n in range(20):
        data.add([{"id": f"m-{n}", "text": f"Mail {n}"}], metadata={"sender": f"s-{n % 5}"})
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Person", "span")])
    chosen = {"state": "todo", "splits": {"train": 0.8, "val": 0.2}}
    project.export(to=tmp_path / "a", keep_together="metadata:sender", **chosen)
    shell = ["--splits", "train=0.8,val=0.2", "--state", "todo"]
    cli.main(["export", name, str(tmp_path / "b"), *shell, "--keep-together", "metadata:sender"])
    for folder in ("a", "b"):
        lines = (tmp_path / folder / "labels.jsonl").read_text().splitlines()
        found = {(r["item"]["metadata"]["sender"], r["split"]) for r in map(json.loads, lines)}
        assert sorted(split for _, split in found) == ["train"] * 4 + ["val"]


def test_a_folder_of_yolo_goes_in_as_it_is(client, name, tmp_path):
    """Given a folder with pictures and their labels, both go in without packing anything."""
    for n, folder in enumerate(["train", "val"]):
        for kind in ("images", "labels"):
            (tmp_path / kind / folder).mkdir(parents=True)
        Image.new("RGB", (80, 60), (n, 0, 0)).save(tmp_path / "images" / folder / f"{n}.png")
        (tmp_path / "labels" / folder / f"{n}.txt").write_text(f"{n} 0.5 0.5 0.25 0.5\n")
    (tmp_path / "data.yaml").write_text("names: [car, bus]\n")
    data = client.datasets.create(name)
    with pytest.warns(UserWarning, match="are labels of the pictures beside them"):
        added = data.add(tmp_path, progress=False)
    assert (added.created, added.skipped) == (2, 3)
    data.wait(timeout=60)
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Car", "bbox")])
    result = project.import_labels(tmp_path, source="old", use_as="final", add_classes=True)
    assert result["format"] == "yolo"
    done = {task.key: task.labels[0].class_id for task in project.tasks("done")}
    assert done == {"images/train/0.png": "car", "images/val/1.png": "bus"}


def test_a_folder_for_each_class_there_and_back(client, name, tmp_path):
    """Given sorted pictures, their folders are the answers, and an export has such folders."""
    for n, state in enumerate(["fresh", "fresh", "ripe", "ripe"]):
        (tmp_path / "fruit" / state).mkdir(parents=True, exist_ok=True)
        Image.new("RGB", (8, 8), (n, 0, 0)).save(tmp_path / "fruit" / state / f"{n}.png")
    (tmp_path / "fruit" / "README.md").write_text("Photos of the harvest")
    data = client.datasets.create(name)
    data.add(tmp_path / "fruit", progress=False)
    data.wait()
    schema = [oa.Question("State", ["Fresh", "Ripe"])]
    project = client.projects.create(name, dataset=data, schema=schema)
    result = project.import_labels(tmp_path / "fruit", source="Folders", use_as="final")
    assert (result["format"], result["annotations"]) == ("class_folders", 4)
    project.export("class_folders", tmp_path / "out", media=True)
    files = (tmp_path / "out" / "files.txt").read_text().split()
    assert files == [
        "train/Fresh/fresh__0.png",
        "train/Fresh/fresh__1.png",
        "train/Ripe/ripe__2.png",
        "train/Ripe/ripe__3.png",
    ]
    assert Image.open(tmp_path / "out" / files[3]).getpixel((0, 0)) == (3, 0, 0)


def test_results_of_a_detector_go_in_as_they_are(client, name, tmp_path):
    """Given only numbers, they are matched, and the warning says how instead of what is missing."""
    Image.new("RGB", (8, 8)).save(tmp_path / "000000000007.png")
    data = client.datasets.create(name)
    data.add(tmp_path / "000000000007.png")
    data.wait()
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Car", "bbox")])
    file = tmp_path / "results.json"
    row = {"image_id": 7, "category_id": 1, "bbox": [1, 1, 4, 4], "score": 0.9}
    file.write_text(json.dumps([row]))
    with pytest.warns(UserWarning, match="^The numbers stand for the classes of our own COCO"):
        result = project.import_labels(file, source="yolox")
    assert (result["annotations"], result["format"]) == (1, "coco")


def test_the_name_in_a_file_can_be_a_member(client, name):
    """Given who somebody in the labels is, the member is credited, also by later imports."""
    data = client.datasets.create(name)
    data.add([{"key": "t-1", "text": "Late parcel"}, {"key": "t-2", "text": "Kind driver"}])
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Praise", "span")])
    called = f"{name} 4"
    lena = {called: "lena@example.com"}
    for key, people in (("t-1", lena), ("t-2", None)):
        rows = [{"key": key, "person": called, "labels": [oa.span("Praise", 0, 4)]}]
        found = project.import_labels(rows, source="old", use_as="everybody", people=people)
        assert found["people"][0]["user"]["email"] == "lena@example.com"


def test_tasks_are_found_by_words_and_metadata(client, name):
    """Given comments with their language, a word and a language find tasks as they find items."""
    data = client.datasets.create(name)
    data.add(
        [{"text": "Kyoto in May", "language": "en"}, {"text": "Kyoto im Mai", "language": "de"}]
    )
    project = client.projects.create(name, dataset=data, schema=[oa.Class("Place", "span")])
    german = {"metadata": {"language": "de"}}
    assert len(list(project.tasks(search="kyoto"))) == len(list(data.items("kyoto"))) == 2
    assert [task.text for task in project.tasks(search="kyoto", **german)] == ["Kyoto im Mai"]
    assert project.edit_tasks("prioritize", priority=2, **german) == 1


def test_the_same_number_of_each_tag_and_tasks_by_tag(client, name):
    """Given ten comments with one tag and two with another, four are two of each."""
    data = client.datasets.create(name)
    data.add([{"text": f"Comment {n}", "tags": ["calm" if n < 10 else "angry"]} for n in range(12)])
    project = client.projects.create(name, schema=[oa.Class("Place", "span")], modality="text")
    assert project.add(data, sample=4, evenly="tag").result["added"] == 4
    assert len(list(project.tasks(tags=["calm"]))) == 2
    assert len(list(project.tasks(without_tags=["calm"]))) == 2
    assert project.edit_tasks("prioritize", priority=2, tags=["angry"]) == 2


def test_tasks_are_found_by_the_name_of_a_class_and_by_date(client, lena, name):
    """Given a renamed class, its new name finds its labels, and a typing mistake says so.

    What a model suggested is found apart from what people labeled.
    """
    data = client.datasets.create(name)
    data.add([{"id": "a", "text": "Ada called"}, {"id": "b", "text": "Bo wrote"}])
    schema = [oa.Class("Person", "span")]
    project = client.projects.create(name, dataset=data, schema=schema, review_percent=0)

    def spans(task):
        return oa.span("Person", 0, 2, confidence=0.5 if task.key == "a" else 0.9)

    before = datetime.now(UTC)
    project.suggest(spans, prioritize=True)
    schema = project.schema
    schema.classes[0].name = "Human being"
    project.set_schema(schema)
    assert {task.key for task in project.tasks(suggested="human being")} == {"a", "b"}
    assert not list(project.tasks(label="human being"))
    with pytest.raises(oa.NotFound, match=r"called Humn\. Did you mean Human being"):
        project.edit_tasks("reopen", label="Humn")
    project.add_person("lena@example.com")
    lena(project, oa.span("Human being", 0, 2).model_copy(update={"class_id": "person"}))
    [done] = project.tasks("done", finished_since=before)
    assert done.key == "a"  # what the function doubts more comes first
    assert not list(project.tasks("done", finished_until=before))
    assert [task.key for task in project.tasks(label="human being")] == ["a"]
    assert [task.key for task in project.tasks(suggested="human being")] == ["b"]
