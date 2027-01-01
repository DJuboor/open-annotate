"""Episodes of robots come from datasets of LeRobot, and go back into them with their subtasks."""

import io
import json
import uuid
import zipfile
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from sqlalchemy import select

from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.labels import LabelSchema
from openannotate_server.lerobot import subtask_classes
from openannotate_server.models import Dataset, Item, Project, new_id
from tests import formats_help as formats
from tests.sample_files import zipped
from tests.servers import Answer, Call, serve
from tests.test_exports import download, make
from tests.test_imports import bucket, jsonl, parquet, preview, run
from tests.world import Person, World

FPS, FRAMES = 10, 20
JOINTS = ["shoulder.pos", "gripper.pos"]
NUMBER = {"dtype": "int64", "shape": [1], "names": None}
CAMERA = "observation.images.wrist"
V3 = {
    "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
    "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
}
V21 = {
    "data_path": "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
    "video_path": "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4",
}
TASKS = ["pick up the brick", "open the lid"]
SCHEMA = {
    "classes": [
        {"id": "step", "name": "Subtask", "color": "#0072B2", "kinds": ["segment"]},
        {"id": "slip", "name": "Mistake", "color": "#D55E00", "kinds": ["segment"]},
    ],
    "questions": [
        {"id": "success", "title": "Did it work?", "type": "boolean"},
        {"id": "keep", "title": "Learn from it?", "type": "boolean"},
    ],
}


def robots(
    version: str = "v3.0",
    episodes: int = 4,
    more: dict[str, list[Any]] | None = None,
    cameras: tuple[str, ...] = (),
) -> dict[str, bytes]:
    """Return the files of a dataset. more holds the values of other columns for each episode."""
    more = more or {}
    vector = {"dtype": "float32", "shape": [2]}
    features: dict[str, Any] = {
        "action": vector | {"names": {"motors": JOINTS}},
        "observation.state": vector | {"names": JOINTS},
        **{c: {"dtype": "video", "shape": [4, 4, 3], "names": None} for c in cameras},
        "timestamp": {"dtype": "float32", "shape": [1], "names": None},
        **dict.fromkeys(("frame_index", "episode_index", "index", "task_index"), NUMBER),
        **dict.fromkeys(more, NUMBER),
    }
    is_old = version == "v2.1"
    info = {
        "codebase_version": version,
        "robot_type": "so101",
        "fps": FPS,
        "features": features,
        "total_episodes": episodes,
        "total_frames": episodes * FRAMES,
        "total_tasks": 2,
        "chunks_size": 1000,
        "splits": {"train": f"0:{episodes - 1}", "val": f"{episodes - 1}:{episodes}"},
        **(V21 if is_old else V3),
    }
    files = {"meta/info.json": json.dumps(info).encode()}
    tables, about = [], []
    for n in range(episodes):
        first = n * FRAMES
        columns = {
            "action": pa.array(
                [[n + f / 10, f / 10] for f in range(FRAMES)], pa.list_(pa.float32())
            ),
            "observation.state": pa.array([[n, f] for f in range(FRAMES)], pa.list_(pa.float32())),
            "timestamp": pa.array([f / FPS for f in range(FRAMES)], pa.float32()),
            "frame_index": range(FRAMES),
            "episode_index": [n] * FRAMES,
            "index": range(first, first + FRAMES),
            "task_index": [n % 2] * FRAMES,
            **{name: values[n] for name, values in more.items()},
        }
        tables.append(pa.table({k: pa.array(v) for k, v in columns.items()}))
        stats = {"min": [n, 0], "max": [n, 19], "mean": [n, 9.5], "std": [0, 2], "count": [FRAMES]}
        index = {"min": [first], "max": [first + 19], "mean": [first + 9.5], "count": [FRAMES]}
        row = {"episode_index": n, "tasks": [TASKS[n % 2]], "length": FRAMES}
        about.append(row | {"stats": {"observation.state": stats, "index": index | {"std": [5.8]}}})
    if is_old:
        for n, table in enumerate(tables):
            files[info["data_path"].format(episode_chunk=0, episode_index=n)] = written(table)
        stats = [{"episode_index": n, "stats": row.pop("stats")} for n, row in enumerate(about)]
        files["meta/episodes.jsonl"] = jsonl(*about)
        files["meta/episodes_stats.jsonl"] = jsonl(*stats)
        files["meta/tasks.jsonl"] = jsonl(
            *({"task_index": i, "task": t} for i, t in enumerate(TASKS))
        )
    else:
        for row in about:
            n = row["episode_index"]
            row |= {"data/chunk_index": 0, "data/file_index": n // 3}
            row |= {"dataset_from_index": n * FRAMES, "dataset_to_index": (n + 1) * FRAMES}
            for key, each in row.pop("stats").items():
                row |= {f"stats/{key}/{what}": values for what, values in each.items()}
            for camera in cameras:
                video = {"chunk_index": 0, "file_index": 0, "from_timestamp": n * 2.0}
                row |= {f"videos/{camera}/{k}": v for k, v in video.items()}
        # Episodes do not begin with the groups of rows, as datasets that were converted have them.
        for number in range((episodes + 2) // 3):
            together = pa.concat_tables(tables[number * 3 : number * 3 + 3])
            files[info["data_path"].format(chunk_index=0, file_index=number)] = written(
                together, 15
            )
        files["meta/episodes/chunk-000/file-000.parquet"] = parquet(about)
        files["meta/tasks.parquet"] = parquet(
            [{"task_index": n, "__index_level_0__": task} for n, task in enumerate(TASKS)]
        )
        files["meta/stats.json"] = json.dumps({"observation.state": {"mean": [1.5, 9.5]}}).encode()
    return files


def written(table: pa.Table, rows: int | None = None) -> bytes:
    out = io.BytesIO()
    pq.write_table(table, out, row_group_size=rows)
    return out.getvalue()


def said(*subtasks: tuple[float, str], style: str = "subtask") -> list[list[dict[str, Any]]]:
    """Return the language column of an episode, which is the same on every frame."""
    rest = {"role": "assistant", "style": style, "camera": None, "tool_calls": None}
    return [[rest | {"timestamp": at, "content": text} for at, text in subtasks]] * FRAMES


# --- Into a dataset ----------------------------------------------------------------------


async def test_a_zip_of_episodes_with_their_cameras(world: World):
    """Given version 3 in a ZIP, each episode is an item, and its video is kept once."""
    dataset = await world.dataset()
    files = robots(
        cameras=(CAMERA,), more={"next.success": [[False] * 19 + [n < 2] for n in range(4)]}
    )
    files[f"videos/{CAMERA}/chunk-000/file-000.mp4"] = b"a video"
    body = {
        "source": "file",
        "uri": await world.upload(
            "bricks.zip", zipped({"bricks/" + k: v for k, v in files.items()})
        ),
    }
    look = await preview(world, dataset, **body)
    assert (look["episodes"], look["count"], look["kinds"]) == (4, 4, {"series": 4})
    result = await run(world, dataset, **body, limit=3)
    assert (result["created"], result["failed"]) == (3, 0)
    found = await world.items_of(dataset)
    assert sorted(found) == [f"bricks/episode_00000{n}" for n in range(3)]
    third = found["bricks/episode_000002"]
    assert third.meta == {
        "task": "pick up the brick",
        "robot": "so101",
        "episode": 2,
        "success": False,
    }
    (camera,) = third.beside
    assert (camera["name"], camera["start_ms"]) == ("wrist", 4000)
    assert len({item.beside[0]["uri"] for item in found.values()}) == 1


async def test_an_episode_shows_every_joint_by_its_name(world: World):
    """Given joints that are measured and commanded, the channels are named, grippers first."""
    dataset = await world.dataset()
    await run(world, dataset, source="file", uri=await world.upload("a.zip", zipped(robots())))
    await world.run_jobs()
    async with session() as db:
        query = select(Item.series, Item.duration_ms).where(Item.key == "a/episode_000001")
        series, duration_ms = (await db.execute(query.where(Item.dataset_id == dataset.id))).one()
    names = [c["name"] for c in series["channels"]]
    assert names == ["gripper", "gripper commanded", "shoulder", "shoulder commanded"]
    assert duration_ms == FRAMES * 1000 / FPS
    assert series["axis"]["kind"] == "time"


async def test_a_dataset_of_the_hub_needs_only_its_name(world: World, monkeypatch):
    """Given a name, what is needed is read, and videos stay on the Hub as they are at this time."""
    files = robots(cameras=(CAMERA,))
    asked: list[str] = []

    async def hub(call: Call) -> Answer:
        path = call.path.partition("?")[0]
        if path.startswith("/api/datasets/lab/bricks/tree/c0ffee/"):
            folder = path.removeprefix("/api/datasets/lab/bricks/tree/c0ffee/")
            return 200, [{"type": "file", "path": p} for p in files if p.startswith(folder)]
        name = path.partition("/resolve/")[2].partition("/")[2]
        if not path.startswith("/datasets/lab/bricks/resolve/") or name not in files:
            return 404, None
        asked.append(name)
        size = len(files[name])
        return (
            206,
            files[name],
            {"content-range": f"bytes 0-{size}/{size}", "x-repo-commit": "c0ffee"},
        )

    async with serve(hub) as url:
        monkeypatch.setenv("HF_ENDPOINT", url)
        reload()
        dataset = await world.dataset()
        body = {"source": "huggingface", "repo": "lab/bricks"}
        assert (await preview(world, dataset, **body))["episodes"] == 4
        asked.clear()
        assert (await run(world, dataset, **body, limit=2))["created"] == 2
    monkeypatch.undo()
    reload()
    item = (await world.items_of(dataset))["lab/bricks/episode_000001"]
    video = f"{url}/datasets/lab/bricks/resolve/c0ffee/videos/{CAMERA}/chunk-000/file-000.mp4"
    assert item.beside == [{"name": "wrist", "uri": video, "start_ms": 2000}]
    assert "data/chunk-000/file-001.parquet" not in asked


async def test_version_2_in_a_bucket_and_from_a_folder(world: World):
    """Given a file for each episode in a bucket, or uploaded one by one, they are items too."""
    files = robots("v2.1", cameras=(CAMERA,))
    dataset = await bucket(world, {f"lab/bricks/{k}": v for k, v in files.items()}, prefix="lab")
    assert (await run(world, dataset, source="bucket", path="bricks"))["created"] == 4
    item = (await world.items_of(dataset))["bricks/episode_000003"]
    there = f"s3://photos/lab/bricks/videos/chunk-000/{CAMERA}/episode_000003.mp4"
    assert item.beside == [{"name": "wrist", "uri": there, "start_ms": 0}]

    sent = files | {f"videos/chunk-000/{CAMERA}/episode_000000.mp4": b"v"}
    uris = {name: await world.upload(name.rpartition("/")[2], data) for name, data in sent.items()}
    other = await world.dataset()
    body = {"source": "lerobot", "name": "mine", "files": uris, "limit": 1}
    assert (await run(world, other, **body))["created"] == 1
    assert list(await world.items_of(other)) == ["mine/episode_000000"]
    del uris["meta/info.json"]
    assert "no dataset of LeRobot" in (await run(world, other, "failed", **body))["error"]


async def test_what_cannot_be_read_says_what_to_do(world: World):
    """Given pictures inside of the tables, or an old version, the message says what helps."""
    dataset = await world.dataset()
    for change, message in (
        (b'"dtype": "video"', "convert_image_to_video"),
        (b'"v3.0"', "version 1.6"),
    ):
        files = robots(cameras=(CAMERA,))
        other = b'"dtype": "image"' if b"video" in change else b'"v1.6"'
        files["meta/info.json"] = files["meta/info.json"].replace(change, other)
        body = {"source": "file", "uri": await world.upload("x.zip", zipped(files))}
        assert message in (await run(world, dataset, "failed", **body))["error"]


async def test_a_file_that_did_not_come_along_is_named(world: World):
    """Given a dataset without the file of its episodes, the message names it."""
    files = robots(cameras=(CAMERA,))
    missing = next(name for name in files if name.startswith("data/"))
    del files[missing]
    body = {"source": "file", "uri": await world.upload("x.zip", zipped(files))}
    assert (
        f"{missing} is missing"
        in (await run(world, await world.dataset(), "failed", **body))["error"]
    )


# --- Into a project and back -------------------------------------------------------------


async def project_of(world: World, owner: Person, files: dict[str, bytes]) -> Project:
    """Import a dataset and make a project of it."""
    dataset: Dataset = await world.dataset()
    await run(world, dataset, source="file", uri=await world.upload("bricks.zip", zipped(files)))
    body = {"name": "Bricks", "modality": "series", "label_schema": SCHEMA}
    body |= {"dataset_id": str(dataset.id), "workflow": {"review_percent": 0}}
    made = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    async with session() as db:
        return await db.get_one(Project, uuid.UUID(made["id"]))


@pytest.mark.parametrize("how", ["language", "numbers", "words"])
async def test_subtasks_that_are_there_already_come_in_as_labels(world: World, how: str):
    """Given subtasks in any of the three ways datasets have them, people start from them."""
    numbers = [[1] * 8 + [0] * 12] * 4
    words = {0: "lift", 1: "reach"}
    more: dict[str, list[Any]] = {
        "language": {"language_persistent": [said((0, "reach"), (0.8, "lift"))] * 4},
        "numbers": {"subtask_index": numbers},
        "words": {"subtask": [[words[n] for n in row] for row in numbers]},
    }[how]
    files = robots(more=more)
    if how == "numbers":
        names = [{"subtask": "lift", "subtask_index": 0}, {"subtask": "reach", "subtask_index": 1}]
        files["meta/subtasks.parquet"] = parquet(names)
    owner = await world.person("owner")
    project = await project_of(world, owner, files)
    space = await owner.post(f"/projects/{project.id}/next")
    found = [(a["class_id"], a["source"], a["data"]) for a in space["annotations"]]
    assert found == [
        ("step", "model", {"start_ms": 0, "end_ms": 800, "text": "reach"}),
        ("step", "model", {"start_ms": 800, "end_ms": 2000, "text": "lift"}),
    ]
    offered = await owner.get(f"/tasks/{space['task']['id']}/names")
    assert offered == [{"class_id": "step", "text": t, "count": 4} for t in ("lift", "reach")]


def stretch(start: float, end: float, text: str | None = None, class_id: str = "step") -> dict:
    data = {"start_ms": start, "end_ms": end} | ({"text": text} if text else {})
    return {"id": str(new_id()), "class_id": class_id, "kind": "segment", "data": data}


def answered(question: str, value: bool) -> dict:
    return {"id": str(new_id()), "class_id": question, "kind": "answer", "data": {"value": value}}


async def exported(world: World, files: dict[str, bytes]) -> tuple[dict[str, bytes], dict]:
    """Label every episode, sort out the second one, and return the files of the export."""
    owner = await world.person("owner")
    project = await project_of(world, owner, files)
    for _ in range(4):
        space = await owner.post(f"/projects/{project.id}/next")
        number = space["item"]["metadata"]["episode"]
        labels = [stretch(0, 800, "reach"), stretch(800, 2000, f"lift {number}")]
        labels += [stretch(500, 700, class_id="slip"), answered("success", number != 3)]
        labels += [answered("keep", number != 1)]
        body = {"base_version": space["work"]["version"], "upserts": labels}
        await owner.post(f"/tasks/{space['task']['id']}/submit", body)
    made = await make(world, owner, project, "lerobot", keep_if="keep")
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, made)))
    return {n: archive.read(n) for n in archive.namelist()}, made


def rows(data: bytes) -> list[dict[str, Any]]:
    return pq.read_table(io.BytesIO(data)).to_pylist()


async def test_version_3_goes_back_without_an_episode(world: World):
    """Given four labeled episodes of which one is no example, the three others are a dataset."""
    plan = said((0, "go"), style="plan")
    before = robots(more={"language_persistent": [plan] * 4, "subtask_index": [[-1] * 20] * 4})
    files, _ = await exported(world, before)
    info = json.loads(files["meta/info.json"])
    assert (info["total_episodes"], info["total_frames"]) == (3, 60)
    assert info["splits"] == {"train": "0:2", "val": "2:3"}
    assert "subtask_index" not in info["features"]
    assert info["features"]["language_persistent"]["dtype"] == "language"
    assert info["features"]["language_events"]["dtype"] == "language"

    about = rows(files["meta/episodes/chunk-000/file-000.parquet"])
    places = ("episode_index", "dataset_from_index", "dataset_to_index", "data/file_index")
    assert [tuple(row[p] for p in places) for row in about] == [
        (0, 0, 20, 0),
        (1, 20, 40, 0),
        (2, 40, 60, 1),
    ]
    assert [(r["success"], r["keep"], r["tasks"]) for r in about] == [
        (True, True, TASKS[:1]),
        (True, True, TASKS[:1]),
        (False, True, TASKS[1:]),
    ]
    assert [r["stats/index/min"] for r in about] == [[0], [20], [40]]
    stats = json.loads(files["meta/stats.json"])["observation.state"]
    assert (stats["min"], stats["max"], stats["count"]) == ([0, 0], [3, 19], [60])
    assert stats["mean"] == pytest.approx([5 / 3, 9.5])

    frames = [r for n in (0, 1) for r in rows(files[f"data/chunk-000/file-00{n}.parquet"])]
    assert [f["index"] for f in frames] == list(range(60))
    last = frames[-1]
    assert (last["episode_index"], last["observation.state"], last["task_index"]) == (2, [3, 19], 1)
    messages = [
        (m["style"], m["content"], round(m["timestamp"], 3)) for m in last["language_persistent"]
    ]
    assert messages == [("plan", "go", 0), ("subtask", "reach", 0), ("subtask", "lift 3", 0.8)]
    assert last["language_events"] == [] and "subtask_index" not in last
    marks = [json.loads(line) for line in files["marks.jsonl"].splitlines()]
    assert marks[2] == {"episode_index": 2, "class": "Mistake", "start": 0.5, "end": 0.7}
    assert b"Delete the folders data and meta" in files["README.txt"]


async def test_version_2_goes_back_as_version_2(world: World):
    """Given files of their own for episodes, frames get the number of their subtask."""
    files, _ = await exported(world, robots("v2.1", cameras=()))
    info = json.loads(files["meta/info.json"])
    assert (info["codebase_version"], info["total_episodes"]) == ("v2.1", 3)
    assert info["features"]["subtask_index"] == NUMBER
    names = [json.loads(line)["subtask"] for line in files["meta/subtasks.jsonl"].splitlines()]
    assert names == ["reach", "lift 0", "lift 2", "lift 3"]
    frames = rows(files["data/chunk-000/episode_000002.parquet"])
    assert [f["subtask_index"] for f in frames] == [0] * 8 + [3] * 12
    assert (frames[0]["index"], frames[0]["observation.state"]) == (40, [3, 0])
    about = [json.loads(line) for line in files["meta/episodes.jsonl"].splitlines()]
    assert [(r["episode_index"], r["success"]) for r in about] == [(0, True), (1, True), (2, False)]
    assert "data/chunk-000/episode_000003.parquet" not in files


def test_an_untouched_dataset_comes_back_as_it_was():
    """Given every episode with subtasks, nothing else in the dataset changes."""
    from openannotate_server import lerobot
    from openannotate_server.formats.lerobot import _InSource
    from openannotate_server.rows import Report

    files = robots()
    path = formats._folder() / "bricks.zip"
    path.write_bytes(zipped(files))
    dataset = lerobot.Dataset(_InSource(formats.Source(path, "bricks.zip"), ""))
    made = [
        formats.record(
            "series",
            formats.label("segment", "step", start_ms=0, end_ms=2000, text="lift"),
            file=candidate.file.read(),
        )
        for candidate in lerobot.candidates(dataset, Report(), None)
    ]
    back = formats.write("lerobot", SCHEMA, *made[::-1])  # finished in another order
    assert back.warnings == {}
    for name, data in files.items():
        new = (back.folder / name).read_bytes()
        if name.startswith("data/"):
            found = [{k: v for k, v in r.items() if "language" not in k} for r in rows(new)]
            assert found == rows(data)
        elif name.startswith("meta/episodes/"):
            extra = {"meta/episodes/chunk_index", "meta/episodes/file_index"}
            assert [{k: v for k, v in r.items() if k not in extra} for r in rows(new)] == rows(data)
        elif name.endswith("stats.json"):
            assert json.loads(new) == json.loads(data)
    again, _ = formats.read("lerobot", back.zipped, "back.zip")
    assert [i.key for i in again] == [f"episode_00000{n}" for n in range(4)]
    assert again[0].labels[0].data == {"start_ms": 0, "end_ms": 2000, "text": "lift"}


def test_which_classes_are_subtasks():
    """Given a class of that name it is that one, and else every class that marks stretches."""
    assert subtask_classes(LabelSchema.model_validate(SCHEMA)) == {"step"}
    names = [
        {"id": n, "name": n, "color": "#000000", "kinds": ["segment"]} for n in ("reach", "lift")
    ]
    beat = names[0] | {"id": "touch", "name": "touch", "moments": True}
    schema = LabelSchema.model_validate({"classes": [*names, beat]})
    assert subtask_classes(schema) == {"reach", "lift"}
