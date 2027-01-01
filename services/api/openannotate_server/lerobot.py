"""Datasets of LeRobot, in which robots are recorded: every episode becomes one item.

Versions 2.1 and 3 are read from wherever their files are. An item is a small Parquet file with a
column for each joint, called as the dataset calls it, and the videos of its cameras lie beside it.
The same file holds the rows of the episode as they were, and what the dataset says about it, so
that formats/lerobot.py can write a dataset again without asking for the original.

    timestamp | gripper | gripper commanded | … | lerobot: a struct with the original columns

What people said about an episode before, its subtasks and whether it was a success, goes into the
metadata of the item, from where batches.py offers it in projects.
"""

import base64
import hashlib
import io
import json
import re
import zlib
from collections.abc import Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from itertools import batched, pairwise
from typing import Any, BinaryIO, Protocol

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from numpy.typing import NDArray

from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.rows import BadFile, Candidate, NewFile, Report

Json = dict[str, Any]

INFO = "meta/info.json"
PERSISTENT, EVENTS = "language_persistent", "language_events"
LANGUAGE = {"dtype": "language", "shape": [1], "names": None}  # as meta/info.json describes them
OLD_SUBTASKS = ("subtask_index", "subtask")

_KEPT = "lerobot"  # the column with the original ones, and what the file says about itself
_TOGETHER = 16  # files read at the same time
_MOST_VALUES = 64  # of one feature that are shown. More are what a network computed
_MEASURED = "observation.state"
_COMMANDED = "action"
_OWN = {"timestamp", "frame_index", "episode_index", "index", "task_index"}
_SUCCESS = re.compile(r"(is_|episode_|next\.)?success", re.IGNORECASE)
# What the list of episodes says about files, and not about what happened.
_PLACES = re.compile(r"(stats|data|videos|meta)/|dataset_(from|to)_index$|episode_index$|tasks$")


class Files(Protocol):
    """Where the files of a dataset are. Paths are as in the dataset, like meta/info.json."""

    name: str  # of the dataset, which its items begin with

    def below(self, folder: str) -> list[str]:
        """Return the paths of all files in a folder and those below it, in order."""

    def open(self, path: str) -> BinaryIO:
        """Open a file to read parts of it. Raises FileNotFoundError."""

    def video(self, path: str) -> str | NewFile:
        """Return the address of a video, or the file when it has to be stored first."""


@dataclass
class Episode:
    """One episode, as the files of its dataset have it."""

    number: int
    table: pa.Table  # its frames, with the columns of the dataset
    about: pa.Table | Json  # its row in meta/episodes: in version 2.1 with its statistics
    tasks: dict[int, str]


# --- Reading a dataset -------------------------------------------------------------------


class Dataset:
    """A dataset that is there already, read one episode after the other."""

    def __init__(self, files: Files) -> None:
        """Read what the dataset says about itself.

        Raises:
            FileNotFoundError: If it is no dataset of LeRobot.
            BadFile: If it is one that cannot be read, with what to do about it.
        """
        self.files = files
        with files.open(INFO) as file:
            try:
                self.info: Json = json.load(file)
            except ValueError as exc:
                raise BadFile(f"{INFO} is not valid JSON") from exc
        version = str(self.info.get("codebase_version", "")).lstrip("v")
        if not version:
            raise FileNotFoundError(INFO)
        if not version.startswith(("2.1", "3.")):
            raise BadFile(
                f"This dataset is in version {version} of LeRobot, and 2.1 and 3 can be read. "
                "Convert it with LeRobot first"
            )
        self.is_old = version.startswith("2.")
        self.features: Json = self.info["features"]
        if pictures := [k for k, f in self.features.items() if f["dtype"] == "image"]:
            raise BadFile(
                f"The pictures of this dataset ({', '.join(pictures[:3])}) are inside of its tables"
                " and not in videos. Let LeRobot make videos of them, and add the new dataset:"
                " lerobot-edit-dataset --repo_id NAME --new_repo_id NAME_videos"
                " --operation.type convert_image_to_video"
            )
        self.cameras = [k for k, f in self.features.items() if f["dtype"] == "video"]

    def _rows(self, path: str) -> list[Json]:
        with self.files.open(path) as file:
            return [json.loads(line) for line in file.read().splitlines() if line.strip()]

    def names(self, what: str) -> dict[int, str]:
        """Return the words that numbers stand for: those of "task" or "subtask"."""
        try:
            if self.is_old:
                return {r[f"{what}_index"]: r[what] for r in self._rows(f"meta/{what}s.jsonl")}
            with self.files.open(f"meta/{what}s.parquet") as file:
                rows = pq.read_table(file).to_pylist()
        except FileNotFoundError:
            return {}
        column = f"{what}_index"
        # pandas wrote the words as its index, which has a name or not.
        return {r[column]: next(str(v) for k, v in r.items() if k != column) for r in rows}

    def _data(self, path: str) -> BinaryIO:
        """Open a file of episodes, which the dataset says it has."""
        try:
            return self.files.open(path)
        except FileNotFoundError as exc:
            raise BadFile(
                f"{path} is missing, and the dataset says that it is there. Add all of its files, "
                "or choose fewer episodes"
            ) from exc

    def episodes(self, most: int | None = None) -> Iterator[Episode]:
        """Yield the episodes in order, and read no more files than are needed for them."""
        tasks = self.names("task")
        if self.is_old:
            yield from self._old_episodes(tasks, most)
            return
        left = most if most is not None else 1 << 62
        for path in self.files.below("meta/episodes"):
            with self.files.open(path) as file:
                about = pq.read_table(file).slice(0, left)
            left -= len(about)
            places = zip(about["data/chunk_index"], about["data/file_index"], strict=True)
            wanted: dict[tuple[int, int], dict[int, int]] = {}
            for row, ((chunk, number), episode) in enumerate(
                zip(places, about["episode_index"], strict=True)
            ):
                there = wanted.setdefault((chunk.as_py(), number.as_py()), {})
                there[episode.as_py()] = row
            for (chunk, number), rows in wanted.items():
                name = self.info["data_path"].format(chunk_index=chunk, file_index=number)
                with self._data(name) as file:
                    for episode, table in _parts(pq.ParquetFile(file)):
                        if episode not in rows:
                            continue
                        row = about.slice(rows.pop(episode), 1)
                        yield Episode(episode, table, row, _used(tasks, table))
                        if not rows:
                            break
            if left <= 0:
                return

    def _old_episodes(self, tasks: dict[int, str], most: int | None) -> Iterator[Episode]:
        try:
            stats = {r["episode_index"]: r for r in self._rows("meta/episodes_stats.jsonl")}
        except FileNotFoundError:
            stats = {}
        size = self.info["chunks_size"]

        def read(about: Json) -> Episode:
            number = about["episode_index"]
            place = {"episode_chunk": number // size, "episode_index": number}
            with self._data(self.info["data_path"].format(**place)) as file:
                table = pq.read_table(file)
            said = about | {"stats": stats.get(number, {}).get("stats", {})}
            return Episode(number, table, said, _used(tasks, table))

        with ThreadPoolExecutor(_TOGETHER) as pool:
            for some in batched(self._rows("meta/episodes.jsonl")[:most], _TOGETHER):
                yield from pool.map(read, some)

    def videos(self, episode: Episode) -> Iterator[tuple[str, str, float]]:
        """Yield the cameras of an episode: a name, a path and when in the video it begins."""
        for camera in self.cameras:
            if (self.features[camera].get("info") or {}).get("video.is_depth_map"):
                continue
            if isinstance(episode.about, pa.Table):
                row = {
                    part: episode.about[f"videos/{camera}/{part}"][0].as_py()
                    for part in ("chunk_index", "file_index", "from_timestamp")
                }
                path = self.info["video_path"].format(video_key=camera, **row)
                yield camera, path, row["from_timestamp"]
            else:
                place = {
                    "episode_chunk": episode.number // self.info["chunks_size"],
                    "episode_index": episode.number,
                }
                yield camera, self.info["video_path"].format(video_key=camera, **place), 0.0


def _parts(file: pq.ParquetFile) -> Iterator[tuple[int, pa.Table]]:
    """Yield each episode of a file with its rows, which are together."""
    waiting: pa.Table | None = None
    for n in range(file.num_row_groups):
        table = file.read_row_group(n)
        if waiting is not None:
            table = pa.concat_tables([waiting, table])
        numbers = table["episode_index"].to_numpy()
        if not len(numbers):
            continue
        cuts = [0, *(np.flatnonzero(np.diff(numbers)) + 1).tolist()]
        for start, end in pairwise(cuts):
            yield int(numbers[start]), table.slice(start, end - start)
        waiting = table.slice(cuts[-1])
    if waiting is not None:
        yield int(waiting["episode_index"][0].as_py()), waiting


def _used(tasks: dict[int, str], table: pa.Table) -> dict[int, str]:
    numbers = pc.unique(table["task_index"]).to_pylist()
    return {n: tasks.get(n, "") for n in numbers}


# --- Channels ----------------------------------------------------------------------------


def _names_of(feature: Json) -> list[str]:
    """Return what the numbers of a feature are called. Names come as a list or in an object."""
    names, size = feature.get("names"), feature["shape"][0]
    if isinstance(names, dict):
        inside = list(names.values())
        names = inside[0] if inside and isinstance(inside[0], list) else list(names)
    if not isinstance(names, list) or len(names) != size:
        return [f"{n + 1}" for n in range(size)] if size > 1 else [""]
    # Everything ends in ".pos" or begins with "main_" in some of them, which tells nothing.
    found = [str(name) for name in names]
    if all(name.endswith(".pos") for name in found):
        found = [name.removesuffix(".pos") for name in found]
    return found


def _channels(table: pa.Table, features: Json) -> dict[str, pa.Array]:
    """Return every number that was recorded under its own name.

    What was measured comes first, and beside each joint what was commanded and everything else that
    has its name. Grippers lead, because they say when something is taken and put down.
    """
    found: list[tuple[str, str, pa.Array]] = []  # the joint, what of it, and its values
    others = [k for k in features if k not in (_MEASURED, _COMMANDED)]
    for key in (_MEASURED, _COMMANDED, *others):
        feature = features.get(key)
        if feature is None or key in _OWN or key in OLD_SUBTASKS or key not in table.column_names:
            continue
        column = table[key].combine_chunks()
        nested = pa.types.is_list(column.type) or pa.types.is_fixed_size_list(column.type)
        kind = column.type.value_type if nested else column.type
        is_number = pa.types.is_floating(kind) or pa.types.is_integer(kind)
        if not is_number or len(feature["shape"]) != 1 or feature["shape"][0] > _MOST_VALUES:
            continue
        names = _names_of(feature)
        short = key.rpartition(".")[2].replace("_", " ")
        what = {_MEASURED: "", _COMMANDED: "commanded"}.get(key, short)
        for n, name in enumerate(names):
            values = pc.list_element(column, n) if nested else column
            found.append((name, what, values.cast(pa.float32(), safe=False)))
    measured = [joint for joint, what, _ in found if not what]
    order = {joint: n for n, joint in enumerate(dict.fromkeys(measured))}
    found.sort(key=lambda f: ("gripper" not in f[0].casefold(), order.get(f[0], len(order))))
    channels: dict[str, pa.Array] = {}
    for joint, what, values in found:
        is_shared = bool(measured) and what
        name = f"{joint} {what}".strip() if is_shared or not joint.strip("0123456789") else joint
        channels.setdefault(name or "state", values)
    return channels


def camera_name(key: str) -> str:
    """Return the name people read: observation.images.wrist_left is wrist_left."""
    return re.sub(r"^observation\.(images?\.)?", "", key)


# --- What was said already ---------------------------------------------------------------


def _ends_at(table: pa.Table, fps: float) -> float:
    return float(table["timestamp"][-1].as_py()) + 1 / fps


def subtasks_in(episode: Episode, fps: float, names: dict[int, str]) -> list[Json]:
    """Return the subtasks that an episode is divided into, each from its start to the next one."""
    table, end = episode.table, _ends_at(episode.table, fps)
    begins: list[tuple[float, str | None]] = []
    if PERSISTENT in table.column_names:
        rows = [r for r in table[PERSISTENT][0].as_py() or [] if r.get("style") == "subtask"]
        begins = sorted((float(r["timestamp"]), r.get("content")) for r in rows)
    column = next((c for c in OLD_SUBTASKS if c in table.column_names), None)
    if not begins and column:
        times, values = table["timestamp"].to_pylist(), table[column].to_pylist()
        for n, value in enumerate(values):
            if n == 0 or value != values[n - 1]:
                is_number = isinstance(value, int)
                said = names.get(value, f"Subtask {value}") if is_number else value
                begins.append((times[n], None if value in (None, -1) else str(said)))
    found = []
    for n, (start, text) in enumerate(begins):
        until = begins[n + 1][0] if n + 1 < len(begins) else end
        if text and until > start:
            found.append({"start_ms": ms(start), "end_ms": ms(until), "text": text})
    return found


def ms(seconds: float) -> float:
    """Return milliseconds with as much as recordings keep of them."""
    return round(seconds * 1000, 3)


def _success(episode: Episode) -> bool | None:
    """Return what the dataset says about success, in its list of episodes or in the last frames."""
    about = _row(episode.about)
    for name, value in about.items():
        if _SUCCESS.fullmatch(name) and value is not None:
            return bool(value)
    for name in episode.table.column_names:
        if _SUCCESS.fullmatch(name) and pa.types.is_boolean(episode.table[name].type):
            return bool(pc.any(episode.table[name]).as_py())
    return None


def _row(about: pa.Table | Json) -> Json:
    """Return what the list of episodes says about one, without its places and statistics."""
    if isinstance(about, dict):
        return {k: v for k, v in about.items() if k != "stats" and not _PLACES.match(k)}
    return about.select([n for n in about.column_names if not _PLACES.match(n)]).to_pylist()[0]


# --- One file for each episode -----------------------------------------------------------


def _pack(about: Json) -> bytes:
    return base64.b64encode(zlib.compress(json.dumps(about).encode(), 9))


def _in_base64(table: pa.Table) -> str:
    sink = io.BytesIO()
    with pa.ipc.new_stream(sink, table.schema) as writer:
        writer.write_table(table)
    return base64.b64encode(sink.getvalue()).decode()


def write_episode(dataset: Dataset, episode: Episode, stats: Json) -> bytes:
    """Return the file that an episode becomes."""
    about = episode.about
    facts = {
        "dataset": dataset.files.name,
        "info": dataset.info,
        "stats": stats,
        "episode": episode.number,
        "tasks": episode.tasks,
        "about": about if isinstance(about, dict) else _in_base64(about),
    }
    table = episode.table.combine_chunks()
    channels = _channels(table, dataset.features)
    original = pa.StructArray.from_arrays(
        [c.chunk(0) for c in table.columns], fields=list(table.schema.remove_metadata())
    )
    columns = {"timestamp": _times(table, dataset.info["fps"]), **channels, _KEPT: original}
    target = io.BytesIO()
    kept = pa.table(columns).replace_schema_metadata({_KEPT: _pack(facts)})
    pq.write_table(kept, target, compression="zstd")
    return target.getvalue()


def _times(table: pa.Table, fps: float) -> NDArray[np.float64]:
    """Return when each frame was, without what rounding to 32 bits did to it."""
    times = table["timestamp"].to_numpy().astype(np.float64)
    exact = np.round(times * fps) / fps
    return exact if np.abs(exact - times).max() < 1e-3 else times


@dataclass
class Kept:
    """An episode as the file of an item holds it."""

    dataset: str
    info: Json
    stats: Json  # of the whole dataset
    episode: Episode


def read_episode(data: bytes) -> Kept | None:
    """Return the episode in the file of an item, or None if that is another recording."""
    try:
        file = pq.ParquetFile(io.BytesIO(data))
    except pa.ArrowException:
        return None
    packed = (file.schema_arrow.metadata or {}).get(_KEPT.encode())
    if packed is None:
        return None
    facts = json.loads(zlib.decompress(base64.b64decode(packed)))
    struct = file.read([_KEPT])[_KEPT].combine_chunks()
    table = pa.Table.from_arrays(struct.flatten(), schema=pa.schema(list(struct.type)))
    about = facts["about"]
    if isinstance(about, str):
        about = pa.ipc.open_stream(base64.b64decode(about)).read_all()
    tasks = {int(n): task for n, task in facts["tasks"].items()}
    episode = Episode(facts["episode"], table, about, tasks)
    return Kept(facts["dataset"], facts["info"], facts["stats"], episode)


# --- What labels mean --------------------------------------------------------------------


def subtask_classes(schema: LabelSchema) -> set[str]:
    """Return the classes whose stretches are subtasks: the one called so, or else all of them."""
    stretches = [c for c in schema.classes if Kind.SEGMENT in c.kinds and not c.moments]
    called = [c.id for c in stretches if re.fullmatch(r"subtasks?", c.name.strip(), re.IGNORECASE)]
    return set(called or [c.id for c in stretches])


# --- Items -------------------------------------------------------------------------------


def stem_of(dataset: str) -> str:
    """Return the last part of the name of a dataset: lerobot/pusht is pusht."""
    return dataset.rpartition("/")[2]


def key_of(dataset: str, number: int) -> str:
    """Return the key of the item for an episode."""
    return f"{dataset}/episode_{number:06}"


def candidates(dataset: Dataset, report: Report, most: int | None) -> Iterator[Candidate]:
    """Yield an item for each episode, with its cameras beside it."""
    info, files = dataset.info, dataset.files
    try:
        with files.open("meta/stats.json") as file:
            stats = json.load(file)
    except FileNotFoundError:
        stats = {}
    names = dataset.names("subtask") if "subtask_index" in dataset.features else {}
    if "subtask_index" in dataset.features and not names:
        report.note(
            "The subtasks in this dataset have numbers and no names, because meta/subtasks.parquet"
            " is missing. Their places come in, and people can name them"
        )
    if any(
        (dataset.features[c].get("info") or {}).get("video.is_depth_map") for c in dataset.cameras
    ):
        report.note("Videos of depth are left out of what people see, and stay in the dataset")
    for row, episode in enumerate(dataset.episodes(most), 1):
        number = episode.number
        key = key_of(files.name, number)
        if len(episode.table) < 2:
            report.error(row, key, "this episode has fewer than two frames")
            continue
        metadata = {
            "task": "; ".join(t for t in episode.tasks.values() if t),
            "robot": None if info.get("robot_type") == "unknown" else info.get("robot_type"),
            "episode": number,
            "success": _success(episode),
            "subtasks": subtasks_in(episode, info["fps"], names),
        }
        more = {k: v for k, v in _row(episode.about).items() if not isinstance(v, dict | list)}
        content = write_episode(dataset, episode, stats)
        beside: list[Json] = []
        pieces: list[tuple[Json, NewFile]] = []
        for camera, path, start in dataset.videos(episode):
            video = files.video(path)
            one: Json = {"name": camera_name(camera), "uri": "", "start_ms": ms(start)}
            if isinstance(video, str):
                one["uri"] = video
            else:
                pieces.append((one, video))
            beside.append(one)
        item = {
            "key": key,
            "modality": Modality.SERIES,
            "media_type": "application/vnd.apache.parquet",
            "metadata": {
                k: v
                for k, v in (more | metadata).items()
                if v not in (None, "", []) and k != "length"
            },
            "beside": beside,
        }
        name = f"episode_{number:06}.parquet"
        digest = hashlib.sha256(content).hexdigest()
        file = NewFile(name, digest, len(content), lambda content=content: content)
        yield Candidate(row, item, file, pieces)


def read_labels(dataset: Dataset) -> Iterator[tuple[int, list[Json], bool | None]]:
    """Yield the number of each episode, its subtasks and whether it was a success."""
    names = dataset.names("subtask") if "subtask_index" in dataset.features else {}
    for episode in dataset.episodes():
        yield episode.number, subtasks_in(episode, dataset.info["fps"], names), _success(episode)


def is_dataset(paths: Iterable[str]) -> str | None:
    """Return the folder of a dataset among the paths of files, or None if there is none."""
    found = [p.removesuffix(INFO) for p in paths if p == INFO or p.endswith("/" + INFO)]
    return min(found, key=len) if found else None
