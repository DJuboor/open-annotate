"""LeRobot, for teaching robots: subtasks and answers go back into the dataset they came from.

An item keeps its episode as the dataset had it (see openannotate_server/lerobot.py), so what is
written here is a whole dataset but for the videos, which do not change:

    meta/info.json, meta/stats.json, meta/tasks.parquet, meta/episodes/…
    data/chunk-000/file-000.parquet    the frames, with the language columns of LeRobot
    marks.jsonl                        what LeRobot has no place for: mistakes, moments

Episodes that are not exported are not in it, and the others are numbered again without a gap. In
version 2.1 every episode has files of its own, and frames name their subtask by a number, as
LeRobot knew no language columns then.
"""

import json
import re
import tempfile
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from itertools import pairwise
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from openannotate_server import lerobot
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import leave_out_others, warn_about_canary
from openannotate_server.labels import Kind, Modality, Question

Json = dict[str, Any]

_MESSAGE = pa.struct(
    [
        *(("role", pa.string()), ("content", pa.string()), ("style", pa.string())),
        *(("timestamp", pa.float64()), ("camera", pa.string())),
        ("tool_calls", pa.list_(pa.string())),
    ]
)
_EVENT = pa.struct([field for field in _MESSAGE if field.name != "timestamp"])
_COUNTED = ("episode_index", "index", "task_index")  # which change when episodes are left out


@dataclass
class _Waiting:
    """An episode until all are known, because only then it has its number."""

    kept: lerobot.Kept  # without its frames
    path: Path  # where these are
    answers: Json
    marks: list[Json]
    names: list[str]  # of its subtasks, in version 2.1


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._info = archive, info
        self._classes = {c.id: c.name for c in info.schema.classes}
        self._subtasks = lerobot.subtask_classes(info.schema)
        self._questions = [q for q in info.schema.questions if q.scope == "item"]
        self._folder = tempfile.TemporaryDirectory(prefix="oa-lerobot-")
        self._found: dict[str, list[_Waiting]] = defaultdict(list)
        self._count = 0
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        archive = self._archive
        kept = lerobot.read_episode(record.item.file) if record.item.file else None
        if kept is None:
            message = "Left out {n recordings} that did not come from a dataset of LeRobot"
            archive.leave_out(message, len(record.labels))
            return
        answers = {
            x.class_id: x.data["value"]
            for x in record.labels
            if x.kind is Kind.ANSWER and not x.data.get("target")
        }
        if self._info.keep_if and answers.get(self._info.keep_if) is False:
            archive.leave_out("Left out {n episodes}, as the answers ask for", len(record.labels))
            return
        leave_out_others(archive, record, (Kind.SEGMENT, Kind.ANSWER))
        stretches = [x for x in record.labels if x.kind is Kind.SEGMENT]
        stretches.sort(key=lambda x: (x.data["start_ms"], x.data["end_ms"]))
        subtasks = [
            (x.data["start_ms"], x.data["end_ms"], x.data.get("text") or self._classes[x.class_id])
            for x in stretches
            if x.class_id in self._subtasks
        ]
        marks = [
            {
                "class": self._classes.get(x.class_id, x.class_id),
                "start": x.data["start_ms"] / 1000,
                "end": x.data["end_ms"] / 1000,
                **{k: x.data[k] for k in ("text", "channels") if x.data.get(k)},
                **({"attributes": x.attributes} if x.attributes else {}),
            }
            for x in stretches
            if x.class_id not in self._subtasks
        ]
        if not subtasks:
            archive.warn("{n episodes} have no subtasks")
        elif any(b[0] - a[1] > 1 for a, b in pairwise(subtasks)):
            archive.warn(
                "{n episodes} have time between two subtasks. For LeRobot a subtask lasts until the"
                " next one begins"
            )
        names: list[str] = []
        episode = kept.episode
        if _is_old(kept):
            episode.table = _with_numbers(episode.table, subtasks, names)
        else:
            episode.table = _with_language(episode.table, subtasks)
        path = Path(self._folder.name) / f"{self._count}.parquet"
        self._count += 1
        pq.write_table(episode.table, path)
        episode.table = episode.table.slice(0, 0)
        self._found[kept.dataset].append(_Waiting(kept, path, answers, marks, names))

    def finish(self) -> None:
        for name, episodes in self._found.items():
            episodes.sort(key=lambda w: w.kept.episode.number)
            folder = f"{lerobot.stem_of(name)}/" if len(self._found) > 1 else ""
            self._write(folder, episodes)
        self._folder.cleanup()

    def _write(self, folder: str, episodes: list[_Waiting]) -> None:
        """Write one dataset. Its episodes get numbers in the order they had."""
        archive, first = self._archive, episodes[0].kept
        info, total = json.loads(json.dumps(first.info)), first.info["total_episodes"]
        is_old, is_whole = _is_old(first), len(episodes) == total
        tasks = {n: task for w in episodes for n, task in w.kept.episode.tasks.items()}
        new_task = {old: new for new, old in enumerate(sorted(tasks))}
        names = list(dict.fromkeys(n for w in episodes for n in w.names))
        answers = _answers(self._questions, episodes)

        rows: list[pa.Table | Json] = []
        frame = 0
        writer: pq.ParquetWriter | None = None
        now = ""
        for number, waiting in enumerate(episodes):
            episode = waiting.kept.episode
            table = pq.read_table(waiting.path)
            count = len(table)
            old = {c: table[c][0].as_py() for c in _COUNTED}
            new = {
                "episode_index": pa.array(np.full(count, number)),
                "index": pa.array(np.arange(frame, frame + count)),
                "task_index": pa.array([new_task[n] for n in table["task_index"].to_pylist()]),
            }
            for column, values in new.items():
                at = table.column_names.index(column)
                table = table.set_column(at, column, values.cast(table.schema.field(at).type))
            if is_old:
                own = [names.index(n) for n in waiting.names] + [-1]  # -1 is the last one
                numbers = [own[n] for n in table["subtask_index"].to_pylist()]
                at = table.column_names.index("subtask_index")
                table = table.set_column(at, "subtask_index", pa.array(numbers, pa.int64()))
                size = info["chunks_size"]
                place = {"episode_chunk": number // size, "episode_index": number}
            else:
                place = {
                    f"{part}_index": episode.about[f"data/{part}_index"][0].as_py()
                    for part in ("chunk", "file")
                }
            path = folder + info["data_path"].format(**place)
            if path != now:
                if writer:
                    writer.close()
                writer = pq.ParquetWriter(archive.open(path), table.schema)
                now = path
            assert writer is not None
            writer.write_table(table)  # a row group for each episode, as LeRobot writes them
            shifts = {c: new[c][0].as_py() - old[c] for c in _COUNTED}
            said = {column: values[number] for column, values in answers.items()}
            places = {
                "episode_index": number,
                "dataset_from_index": frame,
                "dataset_to_index": frame + count,
                "meta/episodes/chunk_index": 0,
                "meta/episodes/file_index": 0,
            }
            rows.append(_about(episode.about, places, shifts, said))
            for mark in waiting.marks:
                line = json.dumps({"episode_index": number} | mark, ensure_ascii=False)
                archive.open(f"{folder}marks.jsonl").write(line.encode() + b"\n")
            frame += count
        if writer:
            writer.close()

        info |= {"total_episodes": len(episodes), "total_frames": frame, "total_tasks": len(tasks)}
        info["splits"] = _splits(
            info.get("splits") or {}, [w.kept.episode.number for w in episodes]
        )
        features = info["features"]
        for column in lerobot.OLD_SUBTASKS:
            features.pop(column, None)
        words = [tasks[n] for n in sorted(tasks)]
        if is_old:
            features["subtask_index"] = {"dtype": "int64", "shape": [1], "names": None}
            self._write_old(folder, info, episodes, rows, words, names)
        else:
            features |= dict.fromkeys((lerobot.PERSISTENT, lerobot.EVENTS), lerobot.LANGUAGE)
            about = pa.concat_tables(rows, promote_options="default")
            about = _with_answers(about, self._questions, answers)
            pq.write_table(about, archive.open(f"{folder}meta/episodes/chunk-000/file-000.parquet"))
            pq.write_table(_tasks(words), archive.open(f"{folder}meta/tasks.parquet"))
        archive.write(f"{folder}{lerobot.INFO}", json.dumps(info, indent=4, ensure_ascii=False))
        if stats := first.stats:
            if not is_whole:
                each = [_stats_in(r) for r in rows]
                stats = {
                    k: _together([s[k] for s in each]) for k in stats if all(k in s for s in each)
                }
            stats = {k: v for k, v in stats.items() if k not in lerobot.OLD_SUBTASKS}
            archive.write(f"{folder}meta/stats.json", json.dumps(stats, indent=4))

    def _write_old(
        self,
        folder: str,
        info: Json,
        episodes: list[_Waiting],
        rows: list[Json],
        tasks: list[str],
        names: list[str],
    ) -> None:
        """Write the lists of version 2.1, which has files of its own for each episode."""
        archive, size = self._archive, info["chunks_size"]
        cameras = [k for k, f in info["features"].items() if f["dtype"] == "video"]
        info |= {
            "total_videos": len(rows) * len(cameras),
            "total_chunks": (len(rows) + size - 1) // size,
        }
        stats = [{"episode_index": r["episode_index"], "stats": r.pop("stats")} for r in rows]
        lists = {
            "episodes": rows,
            "episodes_stats": stats,
            "tasks": [{"task_index": n, "task": t} for n, t in enumerate(tasks)],
            "subtasks": [{"subtask_index": n, "subtask": t} for n, t in enumerate(names)],
        }
        for name, lines in lists.items():
            text = "".join(json.dumps(line, ensure_ascii=False) + "\n" for line in lines)
            archive.write(f"{folder}meta/{name}.jsonl", text)
        moved = [(w.kept.episode.number, n) for n, w in enumerate(episodes)]
        if all(old == new for old, new in moved):
            return
        archive.warn(
            "The videos of version 2.1 are called by the number of their episode, and some of these"
            " changed. videos.csv has the old and the new name of each"
        )
        target = archive.open(f"{folder}videos.csv")
        target.write(b"from,to\n")
        for old, new in moved:
            for camera in cameras:
                line = [
                    info["video_path"].format(
                        video_key=camera, episode_chunk=n // size, episode_index=n
                    )
                    for n in (old, new)
                ]
                target.write(",".join(line).encode() + b"\n")


def _is_old(kept: lerobot.Kept) -> bool:
    return isinstance(kept.episode.about, dict)


# --- The frames --------------------------------------------------------------------------


def _frame_at(times: np.ndarray, at_ms: float) -> int:
    """Return the frame that is nearest to a time."""
    return int(np.abs(times - at_ms / 1000).argmin())


def _with_language(table: pa.Table, subtasks: list[tuple[float, float, str]]) -> pa.Table:
    """Put the subtasks into the language columns, as the pipeline of LeRobot writes them.

    Every frame of an episode has the same list, with a message where each subtask begins. What
    else is said there stays, such as plans, and so do the events.
    """
    times = table["timestamp"].to_numpy()
    rows: list[Json] = []
    if lerobot.PERSISTENT in table.column_names:
        rows = [r for r in table[lerobot.PERSISTENT][0].as_py() or [] if r["style"] != "subtask"]
    for start, _, text in subtasks:
        at = float(times[_frame_at(times, start)])
        message = {"role": "assistant", "content": text, "style": "subtask", "timestamp": at}
        rows.append(message | {"camera": None, "tool_calls": None})
    rows.sort(key=lambda r: (r["timestamp"], r["style"] or ""))
    said = pa.array([rows], pa.list_(_MESSAGE))
    persistent = pa.DictionaryArray.from_arrays(
        pa.array(np.zeros(len(table), np.int32)), said
    ).dictionary_decode()
    events = (
        table[lerobot.EVENTS]
        if lerobot.EVENTS in table.column_names
        else pa.array([[]] * len(table), pa.list_(_EVENT))
    )
    gone = {lerobot.PERSISTENT, lerobot.EVENTS, *lerobot.OLD_SUBTASKS}
    table = table.drop_columns([c for c in table.column_names if c in gone])
    table = table.append_column(lerobot.PERSISTENT, persistent)
    return table.append_column(lerobot.EVENTS, events)


def _with_numbers(
    table: pa.Table, subtasks: list[tuple[float, float, str]], names: list[str]
) -> pa.Table:
    """Give each frame the number of its subtask in names, or -1, and fill names."""
    times = table["timestamp"].to_numpy()
    numbers = np.full(len(table), -1)
    for start, end, text in subtasks:
        if text not in names:
            names.append(text)
        last = len(table) if end / 1000 > times[-1] else _frame_at(times, end)
        numbers[_frame_at(times, start) : last] = names.index(text)
    table = table.drop_columns([c for c in lerobot.OLD_SUBTASKS if c in table.column_names])
    return table.append_column("subtask_index", pa.array(numbers, pa.int64()))


# --- What is said about episodes ---------------------------------------------------------

_TYPES = {"boolean": pa.bool_(), "number": pa.float64(), "rating": pa.float64()}


def _answers(questions: list[Question], episodes: list[_Waiting]) -> dict[str, list[Any]]:
    """Return the answers to each question that somebody answered, one for each episode."""
    found = {q.id: [w.answers.get(q.id) for w in episodes] for q in questions}
    return {name: values for name, values in found.items() if any(v is not None for v in values)}


def _column(question: str) -> str:
    """Return what an answer is called in the list of episodes, where some names are taken."""
    return f"{question}_answer" if question in ("length", "tasks", "episode_index") else question


def _about(
    about: pa.Table | Json, places: Json, shifts: dict[str, int], answers: Json
) -> pa.Table | Json:
    """Return the row about an episode with its new place, and its answers in version 2.1."""
    if isinstance(about, dict):
        row = about | {"episode_index": places["episode_index"]}
        row |= {_column(k): v for k, v in answers.items()}
        row["stats"] = {
            key: _moved(stats, shifts.get(key, 0))
            for key, stats in about["stats"].items()
            if key not in lerobot.OLD_SUBTASKS
        }
        return row
    for n, name in enumerate(about.column_names):
        kind = about.schema.field(n).type
        if name in places:
            about = about.set_column(n, name, pa.array([places[name]], kind))
        elif name.startswith("stats/"):
            _, feature, what = name.split("/")
            if shift := shifts.get(feature, 0):
                moved = _moved({what: about[name][0].as_py()}, shift)[what]
                about = about.set_column(n, name, pa.array([moved], kind))
    gone = tuple(f"stats/{name}/" for name in lerobot.OLD_SUBTASKS)
    return about.drop_columns([n for n in about.column_names if n.startswith(gone)])


def _moved(stats: Json, by: int) -> Json:
    """Return the statistics of numbers that all became larger or smaller by the same."""
    return {
        what: values if what in ("std", "count") or not by else [v + by for v in values]
        for what, values in stats.items()
    }


def _with_answers(
    about: pa.Table, questions: list[Question], answers: dict[str, list[Any]]
) -> pa.Table:
    """Add a column for each question to the list of episodes."""
    for question in questions:
        if question.id not in answers:
            continue
        kind = _TYPES.get(question.type, pa.string())
        kind = pa.list_(pa.string()) if question.type == "multiselect" else kind
        name = _column(question.id)
        if name in about.column_names:
            about = about.drop_columns([name])
        about = about.append_column(name, pa.array(answers[question.id], kind))
    return about


def _tasks(words: list[str]) -> pa.Table:
    """Return the list of tasks as pandas writes it, with the words as the index."""
    columns = [
        {
            "name": name,
            "field_name": name,
            "pandas_type": kind,
            "numpy_type": numpy,
            "metadata": None,
        }
        for name, kind, numpy in (("task_index", "int64", "int64"), ("task", "unicode", "object"))
    ]
    about = {"index_columns": ["task"], "column_indexes": [], "columns": columns}
    numbers = pa.array(range(len(words)), pa.int64())
    table = pa.table({"task_index": numbers, "task": pa.array(words, pa.string())})
    return table.replace_schema_metadata({"pandas": json.dumps(about)})


def _splits(before: dict[str, str], numbers: list[int]) -> dict[str, str]:
    """Return which episodes are in which split, "0:40", after some were left out."""
    found, start = {}, 0
    for name, said in before.items():
        ends = re.fullmatch(r"(\d+):(\d+)", said)
        if not ends:
            return {"train": f"0:{len(numbers)}"}
        count = sum(int(ends[1]) <= n < int(ends[2]) for n in numbers)
        found[name], start = f"{start}:{start + count}", start + count
    return found or {"train": f"0:{len(numbers)}"}


def _stats_in(row: pa.Table | Json) -> Json:
    """Return the statistics of an episode: {"action": {"min": [...], …}}."""
    if isinstance(row, dict):
        return row["stats"]
    found: Json = defaultdict(dict)
    for name in row.column_names:
        if name.startswith("stats/"):
            _, feature, what = name.split("/")
            found[feature][what] = row[name][0].as_py()
    return found


def _together(each: list[Json]) -> Json:
    """Return the statistics of several episodes as one, as LeRobot adds them up."""
    counts = np.array([s["count"] for s in each], float).reshape(-1)
    of = {k: np.array([s[k] for s in each], float) for k in each[0] if k != "count"}
    weights = (counts / counts.sum()).reshape(-1, *[1] * (of["mean"].ndim - 1))
    mean = (of["mean"] * weights).sum(0)
    spread = ((of["std"] ** 2 + (of["mean"] - mean) ** 2) * weights).sum(0)
    made = {"min": of["min"].min(0), "max": of["max"].max(0), "mean": mean, "std": spread**0.5}
    for name, values in of.items():
        if found := re.fullmatch(r"q(\d+)", name):  # the widest of them, so nothing is cut off
            made[name] = values.min(0) if int(found[1]) <= 50 else values.max(0)
    return {k: v.tolist() for k, v in made.items()} | {"count": [int(counts.sum())]}


# --- Reading -----------------------------------------------------------------------------


class _InSource:
    """A dataset in a file of labels: a ZIP with at least data and meta."""

    def __init__(self, source: Source, folder: str) -> None:
        self._source, self._folder, self.name = source, folder, ""

    def below(self, folder: str) -> list[str]:
        inside = f"{self._folder}{folder}/"
        names = [n for n in self._source.files() if n.startswith(inside)]
        return [n.removeprefix(self._folder) for n in names]

    def open(self, path: str) -> Any:
        try:
            return self._source.open(self._folder + path)
        except KeyError as exc:
            raise FileNotFoundError(path) from exc

    def video(self, path: str) -> str:
        return path


def _read(source: Source) -> Iterator[ImportItem]:
    """Read the subtasks of a dataset, such as one that lerobot-annotate has been through."""
    folder = lerobot.is_dataset(source.files())
    if folder is None:
        raise ValueError("there is no meta/info.json in it")
    try:
        dataset = lerobot.Dataset(_InSource(source, folder))
    except (lerobot.BadFile, FileNotFoundError) as exc:
        raise ValueError(str(exc)) from exc
    for number, subtasks, success in lerobot.read_labels(dataset):
        labels = [ImportLabel("Subtask", Kind.SEGMENT, one) for one in subtasks]
        if success is not None:
            labels.append(ImportLabel("success", Kind.ANSWER, {"value": success}))
        yield ImportItem(lerobot.key_of("", number).lstrip("/"), labels)


_HOW = """\
These files take the place of data/ and meta/ in your copy of the dataset. The videos did not
change, and are not in here.

1. Get the dataset, if it is not on this computer:
       hf download NAME/OF_DATASET --repo-type dataset --local-dir episodes
2. Delete the folders data and meta in it, and unpack this archive there.
3. Load it:
       from lerobot.datasets.lerobot_dataset import LeRobotDataset
       data = LeRobotDataset("me/episodes", root="episodes")
       data[0]["language_persistent"]   # every subtask with the second it begins at

The subtask at a frame is what lerobot.datasets.language_render.active_at returns for its time and
style="subtask", and training with a recipe uses the same. Answers about an episode are columns in
meta/episodes: data.meta.episodes["success"]. Classes that are no subtasks, such as mistakes, are in
marks.jsonl with their start and end in seconds.

If episodes were left out, the others have new numbers, without a gap. Nothing else has to be done.

Version 2.1
-----------
Frames have the number of their subtask in the column subtask_index, and meta/subtasks.jsonl says
what it means. -1 is none. LeRobot has language columns only since version 3. Answers are in
meta/episodes.jsonl. If there is a videos.csv, the videos need new names:

    import csv, pathlib
    rows = list(csv.DictReader(open("videos.csv")))
    for row in rows:  # to names that nothing has, so that none is written over
        pathlib.Path(row["from"]).rename(row["to"] + ".new")
    for old in pathlib.Path("videos").rglob("*.mp4"):
        old.unlink()  # of the episodes that were left out
    for row in rows:
        pathlib.Path(row["to"] + ".new").rename(row["to"])"""


register(
    Format(
        id="lerobot",
        name="LeRobot",
        description="Subtasks and answers back in the dataset of LeRobot that the episodes came"
        " from, to train robots with. Episodes that are left out are gone from it, and the others"
        " numbered again",
        modalities=frozenset({Modality.SERIES}),
        kinds=frozenset({Kind.SEGMENT, Kind.ANSWER}),
        writer=_Writer,
        reader=_read,
        needs_file=True,
        uses_ids=True,
        media_path=lambda _: "",
        how_to_load=_HOW,
    )
)
