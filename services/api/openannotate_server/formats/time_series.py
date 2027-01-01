"""Labels of measurements over time: a table of events, a label for each row, beats and notes.

Times in these files are those of the recording itself, whatever it counts: seconds, dates,
nanoseconds since 1970, or rows. So a table of events joins with the data it came from.
"""

import csv
import io
import json
import re
from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from pathlib import PurePosixPath
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.csv
import pyarrow.parquet as pq
from numpy.typing import NDArray

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    csv_row,
    drop_attributes,
    leave_out_others,
    stem,
    warn_about_canary,
)
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.media.files import Unreadable
from openannotate_server.media.signals import (
    CODES,
    NAMES,
    Beat,
    edf_notes,
    read_beats,
    write_beats,
)
from openannotate_server.series import covered, main_clock, own_time, time_of_day

_SERIES = frozenset({Modality.SERIES})
_SEGMENTS = frozenset({Kind.SEGMENT})
_NOT_READ = "Left out the labels of {n recordings} that were not read yet"
_BESIDE = re.compile(r"[-_. ](events?|labels?|annotations?|markers?)$", re.IGNORECASE)


def _segments(archive: Archive, record: Record) -> list[ExportLabel]:
    """Return the segments of a recording in the order of time, and report all other labels."""
    leave_out_others(archive, record, _SEGMENTS)
    segments = [label for label in record.labels if label.kind is Kind.SEGMENT]
    if segments and not record.item.series:
        archive.leave_out(_NOT_READ, len(segments))
        return []
    return sorted(segments, key=lambda s: (s.data["start_ms"], s.data["end_ms"]))


# --- A table of events -------------------------------------------------------------------

_EVENTS = ["item", "channels", "class", "start", "end", "text", "time_of_day"]
_NAMED = {
    "item": ("item", "file", "file_name", "filename", "recording", "record", "path"),
    "channels": ("channels", "channel", "signal"),
    "class": ("class", "label", "trial_type", "event", "annotation", "activity", "type", "name"),
    "start": ("start", "onset", "begin", "start_time", "from", "time", "timestamp", "start_s"),
    "end": ("end", "offset", "stop", "end_time", "to", "finish", "end_s"),
    "duration": ("duration", "length", "duration_s"),
    "text": ("text", "comment", "note"),
}


class _EventWriter:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        attributes = {a.id: a.name for c in info.schema.classes for a in c.attributes}
        self._attributes = {
            id_: name if name.casefold() not in _EVENTS else f"{name} (attribute)"
            for id_, name in attributes.items()
        }
        self._columns = [*_EVENTS, *self._attributes.values()]
        self._columns += ["split"] if info.splits else []
        self._values = AttributeNames(info.schema)
        self._target = archive.open("events.csv")
        self._target.write(csv_row(self._columns))
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        for label in _segments(self._archive, record):
            axis = (record.item.series or {})["axis"]
            start, end = (own_time(axis, label.data[k]) for k in ("start_ms", "end_ms"))
            row = {
                "item": record.item.key,
                "channels": ";".join(label.data.get("channels") or ()),
                "class": self._names.get(label.class_id, label.class_id),
                "start": start,
                "end": end,
                "text": label.data.get("text"),
                "time_of_day": time_of_day(axis, label.data["start_ms"]),
                "split": record.split,
            }
            for id_, value in label.attributes.items():
                if name := self._attributes.get(id_):
                    value = self._values.value(label.class_id, id_, value)
                    row[name] = json.dumps(value) if isinstance(value, bool | list) else value
            self._target.write(csv_row([row.get(c) for c in self._columns]))

    def finish(self) -> None:
        """Everything is written already."""


def _read_events(source: Source) -> Iterator[ImportItem]:
    """Read tables with a row for each event. BIDS calls the times onset and duration."""
    found: dict[str, ImportItem] = {}
    is_one = False
    for name in source.files(".csv", ".tsv", ".txt"):
        rows = _rows_of(source, name)
        first = next(rows, None)
        columns = {} if first is None else _columns_of(list(first))
        if first is None or not {"class", "start"} <= columns.keys():
            continue
        if not {"end", "duration"} & columns.keys():
            continue
        is_one = True
        used = set(columns.values()) | {"split", "time_of_day"}
        beside = _BESIDE.sub("", stem(name))
        for row in (first, *rows):
            key = row[columns["item"]] if "item" in columns else beside
            item = found.setdefault(key, ImportItem(key, [], times="file"))
            if not (class_name := (row[columns["class"]] or "").strip()):
                continue
            start = (row[columns["start"]] or "").strip()
            data: dict[str, Any] = {"start_ms": start}
            if long := "duration" in columns and _given(row[columns["duration"]]):
                data["duration"] = float(long)
            else:
                data["end_ms"] = _given(row[columns["end"]] if "end" in columns else "") or start
            if "channels" in columns and (channels := _given(row[columns["channels"]])):
                data["channels"] = [c.strip() for c in channels.split(";")]
            if "text" in columns and (text := _given(row[columns["text"]])):
                data["text"] = text
            attributes = {k: _value(v) for k, v in row.items() if k not in used and _given(v)}
            item.labels.append(ImportLabel(class_name, Kind.SEGMENT, data, attributes))
    if not is_one:
        raise ValueError("there is no table with the columns class, start and end in it")
    yield from found.values()


def _rows_of(source: Source, name: str) -> Iterator[dict[str, str]]:
    lines = source.lines(name)
    first = next(lines, "")
    tab, comma, semicolon = (first.count(c) for c in "\t,;")
    apart = "\t" if tab else ";" if semicolon > comma else ","
    names = next(csv.reader([first], delimiter=apart), [])
    for cells in csv.reader(lines, delimiter=apart):
        yield dict(zip(names, cells, strict=False))


def _columns_of(names: Sequence[str]) -> dict[str, str]:
    """Return which column holds what, by the usual names."""
    by_name = {re.sub(r"[ -]", "_", n.strip().casefold()): n for n in names}
    return {
        what: by_name[known[0]]
        for what, usual in _NAMED.items()
        if (known := [n for n in usual if n in by_name])
    }


def _given(text: str | None) -> str:
    """Return what a cell says, or nothing for the ways to say that."""
    text = (text or "").strip()
    return "" if text.casefold() in ("n/a", "nan", "null", "none") else text


def _value(text: str) -> Any:
    if text[:1] == "[" or text in ("true", "false"):
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text
    try:
        return float(text) if "." in text else int(text)
    except ValueError:
        return text


# --- A label for each row ----------------------------------------------------------------

_ROW_LABELS = ("label", "labels", "class", "activity", "annotation", "target", "state", "stage")
_ON_CHANNEL = re.compile(r"^label \((.+)\)$")


class _RowWriter:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        segments = _segments(self._archive, record)
        if not (series := record.item.series):
            return
        clock = series["clocks"][main_clock(series)]
        times = record.item.times
        if times is None:
            times = np.arange(clock["count"]) * (clock["step"] or 1)
        by_channel: dict[str | None, list[ExportLabel]] = defaultdict(list)
        by_channel[None] = []
        for segment in segments:
            drop_attributes(self._archive, segment)
            for channel in segment.data.get("channels") or (None,):
                by_channel[channel].append(segment)
        way = -1 if series["reversed"] else 1
        axis = series["axis"]
        columns = {axis["name"] or "time": _own_times(axis, times[::way])}
        for channel, some in by_channel.items():
            name = f"label ({channel})" if channel else "label"
            columns[name] = self._filled(some, times)[::way]
        target = io.BytesIO()
        pq.write_table(pa.table(columns), target, compression="zstd")
        folder = f"{record.split}/" if record.split else ""
        self._archive.write(f"labels/{folder}{stem(record.name)}.parquet", target.getvalue())

    def _filled(self, segments: list[ExportLabel], times: NDArray[np.float64]) -> pa.Array:
        """Return the name of the label at each time. Where several are, all of their names."""
        names = [""]
        numbers = {"": 0}
        codes = np.zeros(len(times), np.int32)
        for segment in segments:
            where = covered(times, segment.data["start_ms"], segment.data["end_ms"])
            name = self._names.get(segment.class_id, segment.class_id)
            for before in np.unique(codes[where]):
                there = names[before]
                both = f"{there};{name}" if there else name
                if both not in numbers:
                    numbers[both] = len(names)
                    names.append(both)
                part = codes[where]
                part[part == before] = -numbers[both]
            codes[where] = np.abs(codes[where])
        found = pa.DictionaryArray.from_arrays(pa.array(codes), pa.array(names))
        return pc.if_else(pa.array(codes == 0), None, found.cast(pa.string()))

    def finish(self) -> None:
        """Everything is written already."""


def _own_times(axis: dict[str, Any], times: NDArray[np.float64]) -> pa.Array:
    """Return the times of all rows the way the recording counts them."""
    if axis["unit"] is None and axis.get("epoch_ms") is not None:
        micros = np.round((axis["epoch_ms"] + times) * 1000).astype(np.int64)
        return pa.array(micros, pa.timestamp("us", tz="UTC" if axis["utc"] else None))
    if axis["unit"] is None and axis["kind"] == "time":
        nanos = np.round((axis["start"] * 1000 + times) * 1e6).astype(np.int64)
        return pa.array(nanos, pa.duration("ns"))
    passed = times / axis["ms"]
    if isinstance(axis["start"], int | str) and np.all(np.abs(passed - np.round(passed)) < 1e-6):
        return pa.array(int(axis["start"]) + np.round(passed).astype(np.int64))
    return pa.array(np.round(float(axis["start"]) + passed, 9))


def _read_rows(source: Source) -> Iterator[ImportItem]:
    """Read tables with a row for each moment, one column of which says what happens then."""
    is_one = False
    for name in source.files(".parquet", ".csv", ".tsv"):
        with source.open(name) as file:
            columns = _label_columns(file, PurePosixPath(name).suffix.lower())
        if not columns:
            continue
        is_one = True
        item = ImportItem(_BESIDE.sub("", stem(name)), [], times="row")
        for title, values in columns.items():
            channel = _ON_CHANNEL.match(title)
            for text, start, end in _runs(values):
                for class_name in text.split(";"):
                    data: dict[str, Any] = {"start_ms": start, "end_ms": end, "rows": len(values)}
                    data |= {"channels": [channel[1]]} if channel else {}
                    item.labels.append(ImportLabel(class_name, Kind.SEGMENT, data))
        yield item
    if not is_one:
        raise ValueError("there is no table with a column called label in it")


def _label_columns(file: Any, suffix: str) -> dict[str, pa.ChunkedArray]:
    """Read only the columns with labels, because the others can be very long."""

    def chosen(names: Sequence[str]) -> list[str]:
        first = next((n for n in names if n.strip().casefold() in _ROW_LABELS), None)
        return [n for n in names if n == first or _ON_CHANNEL.match(n)]

    if suffix == ".parquet":
        with io.BytesIO(file.read()) as content:
            parquet = pq.ParquetFile(content)
            if names := chosen(parquet.schema_arrow.names):
                table = parquet.read(columns=names)
                return {n: table.column(n).cast(pa.string()) for n in names}
        return {}
    first = file.readline().decode("utf-8-sig", "replace").strip()
    apart = max("\t,;", key=first.count)
    cells = [n.strip().strip('"') for n in first.split(apart)]
    if not (names := chosen(cells)):
        return {}
    table = pyarrow.csv.read_csv(
        file,
        read_options=pyarrow.csv.ReadOptions(column_names=cells),
        parse_options=pyarrow.csv.ParseOptions(delimiter=apart),
        convert_options=pyarrow.csv.ConvertOptions(
            include_columns=names, column_types=dict.fromkeys(names, pa.string())
        ),
    )
    return {n: table.column(n) for n in names}


def _runs(values: pa.ChunkedArray) -> Iterator[tuple[str, int, int]]:
    """Yield what follows on each other with the same text, and its first and last row."""
    column = pc.fill_null(values, "").combine_chunks().dictionary_encode()
    names = [_given(n) for n in column.dictionary.to_pylist()]
    codes = column.indices.to_numpy()
    if not len(codes):
        return
    cuts = np.flatnonzero(np.diff(codes)) + 1
    for start, end in zip([0, *cuts.tolist()], [*cuts.tolist(), len(codes)], strict=True):
        if name := names[codes[start]]:
            yield name, start, end


# --- WFDB annotations --------------------------------------------------------------------

_RHYTHM, _COMMENT = 28, 22
# What the files of PhysioNet call a rhythm, and the name that people know.
_RHYTHMS = {
    **{"AFIB": "Atrial fibrillation", "AFL": "Atrial flutter", "P": "Paced rhythm"},
    **{"SVTA": "Supraventricular tachycardia", "VT": "Ventricular tachycardia"},
}
_RHYTHM_CODES = {name: code for code, name in _RHYTHMS.items()}
# A wave has a mark where it begins, one at its peak, which says what it is, and one where it ends.
_ONSET, _PEAK, _END = 39, "R peak", 40
_WAVES = {"p": "P wave", "N": "QRS complex", "t": "T wave"}


def _code_of(name: str) -> int | None:
    """Return the code of WFDB for a class, by its symbol, its name or how that begins."""
    if len(name) == 1:
        return next((code for code, symbol in CODES.items() if symbol == name), None)
    wanted = name.casefold()
    names = {code: NAMES.get(symbol, "").casefold() for code, symbol in CODES.items()}
    exact = [code for code, known in names.items() if known == wanted]
    begun = [code for code, known in names.items() if known.startswith(wanted)]
    return exact[0] if exact else begun[0] if len(begun) == 1 else None


class _WfdbWriter:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._codes = {
            id_: _code_of("N" if name == _PEAK else name) for id_, name in self._names.items()
        }
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        segments = _segments(self._archive, record)
        if not (series := record.item.series):
            return
        frame = series.get("frame")
        tick = frame or series["clocks"][main_clock(series)]["step"]
        if tick is None:
            message = "Left out the labels of {n recordings} whose samples are not evenly spaced"
            return self._archive.leave_out(message, len(segments))
        channels = {c["name"]: i for i, c in enumerate(series["channels"])}
        beats = []
        for n, segment in enumerate(segments):
            drop_attributes(self._archive, segment)
            start, end = (round(segment.data[k] / tick) for k in ("start_ms", "end_ms"))
            own = segment.data.get("channels") or []
            channel = channels.get(own[0], 0) if len(own) == 1 else 0
            name = self._names.get(segment.class_id, segment.class_id)
            if end > start and name in _WAVES.values():
                beats += [Beat(start, _ONSET, channel=channel), Beat(end, _END, channel=channel)]
            elif end > start:
                # Like a rhythm, which lasts until the next one. An empty one ends it.
                beats.append(
                    Beat(start, _RHYTHM, channel=channel, text=f"({_RHYTHM_CODES.get(name, name)}")
                )
                later = (s.data["start_ms"] for s in segments[n + 1 :])
                if not any(round(ms / tick) == end for ms in later):
                    beats.append(Beat(end, _RHYTHM, channel=channel, text="("))
            elif code := self._codes.get(segment.class_id):
                beats.append(Beat(start, code, channel=channel))
            else:
                beats.append(Beat(start, _COMMENT, channel=channel, text=name))
        beats.sort(key=lambda b: b.sample)
        # No header beside it says what the numbers count when the recording was no WFDB record.
        data = write_beats(beats, None if frame else 1000 / tick)
        self._archive.write(f"{stem(record.name)}.atr", data)

    def finish(self) -> None:
        """Everything is written already."""


def _read_wfdb(source: Source) -> Iterator[ImportItem]:
    names = [
        n
        for n in source.files()
        if not n.lower().endswith((".hea", ".dat", ".csv", ".txt", ".json", ".edf", ".parquet"))
    ]
    if not names:
        raise ValueError("there is no annotation file such as 100.atr in it")
    for name in names:
        with source.open(name) as file:
            try:
                beats, rate = read_beats(file.read())
            except Unreadable as exc:
                raise ValueError(f"{name}: {exc}") from exc
        if not beats:
            raise ValueError(f"{name} has no annotations")
        item = ImportItem(stem(name), [], times="ms" if rate else "frame")
        open_: ImportLabel | None = None
        before = ""
        for beat in beats:
            at: float = round(beat.sample / rate * 1000, 3) if rate else beat.sample
            if beat.code == _RHYTHM:
                if open_:
                    open_.data["end_ms"] = at
                said = beat.text.strip().removeprefix("(")
                said = _RHYTHMS.get(said, said)
                open_ = ImportLabel(said, Kind.SEGMENT, {"start_ms": at, "end_ms": None})
                if said:
                    item.labels.append(open_)
                continue
            symbol = CODES.get(beat.code, str(beat.code))
            class_name = NAMES.get(symbol, symbol)
            if beat.code == _COMMENT and beat.text.strip():
                class_name = beat.text.strip()
            last = item.labels[-2:]
            if beat.code == _END and before in _WAVES and last[0].class_name == NAMES["("]:
                last[0].class_name, last[0].data["end_ms"] = _WAVES[before], at
                last[1].class_name = _PEAK if before == "N" else last[1].class_name
                continue
            before = symbol
            item.labels.append(
                ImportLabel(class_name, Kind.SEGMENT, {"start_ms": at, "end_ms": at})
            )
        if open_ and rate:
            open_.data["end_ms"] = round(beats[-1].sample / rate * 1000, 3)
        yield item


# --- Parts and events, as sleep software reads them --------------------------------------

# The names of the American Academy of Sleep Medicine, for the ways in which people write them.
_STAGES = {
    **dict.fromkeys(("w", "wake", "awake", "wakefulness", "sleep stage w"), "W"),
    **dict.fromkeys(("n1", "sleep stage n1"), "N1"),
    **dict.fromkeys(("n2", "sleep stage n2"), "N2"),
    **dict.fromkeys(("n3", "sleep stage n3"), "N3"),
    **dict.fromkeys(("r", "rem", "rem sleep", "sleep stage r"), "R"),
    **dict.fromkeys(("not scored", "unscored", "unknown", "?", "sleep stage ?"), "UNS"),
}


def _seconds(ms: float) -> float | int:
    value = round(ms / 1000, 6)
    return int(value) if value == int(value) else value


class _PartWriter:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        names = unique_names(info.schema.classes)
        self._names = {id_: _STAGES.get(name.casefold(), name) for id_, name in names.items()}
        self._parts = info.schema.parts
        is_sleep = {_STAGES.get(names[c].casefold()) for c in self._parts} - {None}
        self._nothing = "UNS" if is_sleep else ""
        self._values = AttributeNames(info.schema)
        self._attributes = {a.id: a.name for c in info.schema.classes for a in c.attributes}
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        segments = _segments(self._archive, record)
        if not (series := record.item.series):
            return
        where = f"{record.split}/" if record.split else ""
        name, axis = stem(record.name), series["axis"]
        if self._parts:
            rows = self._stages(segments, series["length"], axis)
            self._write(f"stages/{where}{name}.csv", ["epoch", "onset", "time", "stage"], rows)
        events = [s for s in segments if s.class_id not in self._parts]
        columns = ["onset", "duration", "time", "event", "channels", "text"]
        rows = (self._event(e, axis) for e in events)
        self._write(f"events/{where}{name}.csv", [*columns, *self._attributes.values()], rows)

    def _stages(
        self, segments: list[ExportLabel], length: float, axis: dict[str, Any]
    ) -> Iterator[list[Any]]:
        """Yield a row for each part, with what takes up most of it."""
        each = next(iter(self._parts.values()))
        starts = np.arange(0, length, each)
        most, stages = np.zeros(len(starts)), np.full(len(starts), self._nothing, object)
        for segment in segments:
            if segment.class_id in self._parts:
                drop_attributes(self._archive, segment)
                start, end = segment.data["start_ms"], segment.data["end_ms"]
                shared = np.minimum(starts + each, end) - np.maximum(starts, start)
                stages[shared > most] = self._names.get(segment.class_id, segment.class_id)
                most = np.maximum(most, shared)
        for n, (start, stage) in enumerate(zip(starts.tolist(), stages, strict=True), 1):
            yield [n, _seconds(start), time_of_day(axis, start), stage]

    def _event(self, event: ExportLabel, axis: dict[str, Any]) -> list[Any]:
        start, end = event.data["start_ms"], event.data["end_ms"]
        name = self._names.get(event.class_id, event.class_id)
        row = [_seconds(start), _seconds(end - start), time_of_day(axis, start), name]
        row += [";".join(event.data.get("channels") or ()), event.data.get("text")]
        for id_ in self._attributes:
            value = self._values.value(event.class_id, id_, event.attributes.get(id_))
            row.append(json.dumps(value) if isinstance(value, bool | list) else value)
        return row

    def _write(self, name: str, columns: list[str], rows: Iterable[list[Any]]) -> None:
        self._archive.write(name, csv_row(columns) + b"".join(map(csv_row, rows)))

    def finish(self) -> None:
        """Everything is written already."""


# --- EDF+ --------------------------------------------------------------------------------

_NOTES_IN_RECORD = 2048  # bytes, more when a single note needs it


class _EdfWriter:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        for id_ in info.schema.parts:
            if stage := _STAGES.get(self._names[id_].casefold()):
                self._names[id_] = f"Sleep stage {'?' if stage == 'UNS' else stage}"
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        segments = _segments(self._archive, record)
        if not (series := record.item.series):
            return
        notes = []
        for segment in segments:
            drop_attributes(self._archive, segment)
            text = self._names.get(segment.class_id, segment.class_id)
            if said := segment.data.get("text"):
                text = f"{text}: {said}"
            # EDF+ has a place for one channel, by the name it has in the recording.
            if len(own := segment.data.get("channels") or ()) == 1:
                text = f"{text}@@{own[0]}"
            start, end = (_seconds(segment.data[k]) for k in ("start_ms", "end_ms"))
            long = f"\x15{_seconds(segment.data['end_ms'] - segment.data['start_ms'])}"
            text = re.sub(r"[\x00-\x1f]+", " ", text)
            notes.append(f"+{start}{long if end > start else ''}\x14{text}\x14\0".encode())
        name = f"{stem(record.name)}_labels.edf"
        self._archive.write(name, _edf_of(notes, time_of_day(series["axis"], 0)))

    def finish(self) -> None:
        """Everything is written already."""


def _edf_of(notes: list[bytes], began: str | None) -> bytes:
    """Return an EDF+ file with annotations and nothing else. Its day is the one for no day."""
    begin = b"+0\x14\x14\0"
    size = max([_NOTES_IN_RECORD, *(len(begin) + len(n) + 1 for n in notes)])
    size += size % 2
    records = [begin]
    for note in notes:
        if len(records[-1]) + len(note) > size:
            records.append(begin)
        records[-1] += note
    time = (began or "00:00:00")[:8].replace(":", ".")
    fields = [
        *(f"{'0':8}{'X X X X':80}{'Startdate X X X X':80}01.01.85{time}{512:<8}"),
        *(f"{'EDF+C':44}{len(records):<8}{0:<8}{1:<4}{'EDF Annotations':16}{'':80}{'':8}"),
        *(f"{-1:<8}{1:<8}{-32768:<8}{32767:<8}{'':80}{size // 2:<8}{'':32}"),
    ]
    return "".join(fields).encode("ascii") + b"".join(r.ljust(size, b"\0") for r in records)


def _read_edf(source: Source) -> Iterator[ImportItem]:
    """Read the notes in recordings, or in files that lie beside them and hold nothing else."""
    is_one = False
    for name in source.files(".edf", ".bdf"):
        with source.open(name) as file:
            try:
                notes = edf_notes(file)
            except Unreadable as exc:
                raise ValueError(f"{name}: {exc}") from exc
        if not notes:
            source.warn("Left out {n files} without annotations")
            continue
        is_one = True
        times = [(start * 1000, (start + (seconds or 0)) * 1000) for start, seconds, _ in notes]
        yield ImportItem(
            name,
            [
                ImportLabel(
                    name_, Kind.SEGMENT, {"start_ms": round(a, 3), "end_ms": round(b, 3)} | about
                )
                for (a, b), (*_, text) in zip(times, notes, strict=True)
                for name_, about in [_on_channel(text)]
            ],
        )
    if not is_one:
        raise ValueError("there is no EDF file with annotations in it")


def _on_channel(text: str) -> tuple[str, dict[str, Any]]:
    """Return what a note says, and the channel it is about, if it names one."""
    name, _, channel = text.partition("@@")
    return name, {"channels": [channel]} if channel else {}


register(
    Format(
        id="events",
        name="Table of events",
        description="A CSV with a row for each label, in the times that the recording itself has.",
        modalities=_SERIES,
        kinds=_SEGMENTS,
        writer=_EventWriter,
        reader=_read_events,
        how_to_load=(
            "events.csv has a row for each label: the name of the recording, the channels it is\n"
            "about (empty for all, several with ; between them), its class, when it starts and\n"
            "when it ends. The times are in the numbers or dates of the recording, so they fit\n"
            "its own column of times. A moment ends where it starts.\n\n"
            "    import pandas\n\n"
            '    events = pandas.read_csv("events.csv")\n'
            '    data = pandas.read_csv("walk.csv")\n'
            '    for e in events[events["item"] == "walk.csv"].itertuples():\n'
            '        part = data[data["time"].between(e.start, e.end)]'
        ),
    )
)
register(
    Format(
        id="parts",
        name="Stages and events",
        description="For a night of sleep: a table with the stage of every part, and one with the "
        "events, in seconds and with the time of day.",
        modalities=_SERIES,
        kinds=_SEGMENTS,
        writer=_PartWriter,
        how_to_load=(
            "stages/ has a table for each recording, with a row for each part. Classes that are\n"
            "called like a stage of sleep have the names W, N1, N2, N3 and R. Parts without a\n"
            "label are UNS. events/ has a row for everything else. Times are seconds from the\n"
            "first sample, and the time of day where the recording says when it began.\n\n"
            "    import pandas\n"
            "    import yasa\n\n"
            '    stages = pandas.read_csv("stages/night.csv")\n'
            '    print(yasa.Hypnogram(stages.stage, freq="30s").sleep_statistics())'
        ),
    )
)
register(
    Format(
        id="rows",
        name="A label for each row",
        description="A Parquet file for each recording, with as many rows as it has, for training.",
        modalities=_SERIES,
        kinds=_SEGMENTS,
        writer=_RowWriter,
        reader=_read_rows,
        needs_times=True,
        how_to_load=(
            "labels/ has a table for each recording, with one row for each of its rows and in the\n"
            "same order: the time, and label with the name of the class, or nothing. Labels of\n"
            "single channels have columns of their own, such as label (ECG). Where labels\n"
            "overlap, there is a ; between the names. When channels were sampled at different\n"
            "rates, the rows are those of the fastest.\n\n"
            "    import pandas\n\n"
            '    data = pandas.read_csv("walk.csv")\n'
            '    data["label"] = pandas.read_parquet("labels/walk.parquet")["label"]'
        ),
    )
)
register(
    Format(
        id="wfdb",
        name="WFDB annotations",
        description="The .atr files of PhysioNet, for ECGs. Classes get the codes of their beats.",
        modalities=_SERIES,
        kinds=_SEGMENTS,
        media_path=lambda r: r.name,  # programs look for both in one folder
        writer=_WfdbWriter,
        reader=_read_wfdb,
        how_to_load=(
            "There is a file such as 100.atr for each record. Classes that are called like a beat\n"
            "of WFDB, such as N or Normal beat, have its code. The others are comments with the\n"
            "name of the class. A label with a length is written like a rhythm: + with (and its\n"
            "name where it starts, and + with ( where it ends.\n\n"
            "    import wfdb\n\n"
            '    beats = wfdb.rdann("100", "atr")\n'
            "    print(beats.sample, beats.symbol, beats.aux_note)"
        ),
    )
)
register(
    Format(
        id="edf",
        name="EDF+ annotations",
        description="The notes in EDF+ and BDF+ files, such as the stages of a night of sleep.",
        modalities=_SERIES,
        kinds=_SEGMENTS,
        writer=_EdfWriter,
        how_to_load=(
            "There is a file such as night_labels.edf for each recording. It holds notes and no\n"
            "signals, and begins at the same time of day. Classes called like a stage of sleep\n"
            "have the texts of EDF+, such as Sleep stage N2. EDFbrowser adds them to an open\n"
            "recording with Tools, Import annotations. In Python:\n\n"
            "    import mne\n\n"
            '    night = mne.io.read_raw_edf("night.edf")\n'
            '    night.set_annotations(mne.read_annotations("night_labels.edf"))'
        ),
        reader=_read_edf,
    )
)
