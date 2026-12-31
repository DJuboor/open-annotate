"""Time segments in audio and video: speakers, sounds, transcripts and subtitles.

RTTM, CTM, tables of sounds and the NeMo manifest are one file for each split. Praat, subtitles and
what speech recognition writes are one file for each recording, named after it.
"""

import csv
import html
import re
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import replace
from itertools import chain
from pathlib import PurePosixPath
from typing import Any, NamedTuple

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
from openannotate_server.formats.common import drop_attributes, leave_out_others, stem
from openannotate_server.formats.language import (
    answers_of,
    json_objects,
    split_of,
    write_line,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.rows import separator_of

RECORDINGS = frozenset({Modality.AUDIO, Modality.VIDEO})
_SEGMENTS = frozenset({Kind.SEGMENT})
# What a cue is called that does not say who speaks. Map it to a class when importing.
_UNNAMED = "speech"
_WORD = "word"  # the same for a timed word
_SOUND = "sound"  # and for a sound without a name
_EMPTY = ("<NA>", "NA", "-")


def _in_whole_ms(segment: ExportLabel) -> ExportLabel:
    """Return a segment whose times are whole numbers, which the database may keep as 400.0."""
    times = {k: round(segment.data[k]) for k in ("start_ms", "end_ms")}
    return replace(segment, data=segment.data | times)


class _Segments:
    """What the writers below share: names, file names, and the segments of an item in order."""

    title = ""  # of formats that separate columns with spaces
    kinds = _SEGMENTS

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._classes = [c.id for c in info.schema.classes if Kind.SEGMENT in c.kinds]
        self._schema = info.schema

    def add(self, record: Record) -> None:
        if record.item.modality not in RECORDINGS:
            self._archive.leave_out(
                "Left out: an item that is neither audio nor video", len(record.labels)
            )
            return
        leave_out_others(self._archive, record, self.kinds)
        found = [_in_whole_ms(label) for label in record.labels if label.kind is Kind.SEGMENT]
        found.sort(key=lambda s: (s.data["start_ms"], s.data["end_ms"]))
        for segment in found:
            drop_attributes(self._archive, segment)
        self.write(record, found)

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        """Write the segments of one item."""
        raise NotImplementedError

    def finish(self) -> None:
        """Nothing is left to write."""

    def _name(self, segment: ExportLabel) -> str:
        return self._names.get(segment.class_id, segment.class_id)

    def _path(self, record: Record, suffix: str) -> str:
        folder = f"{record.split}/" if record.split else ""
        return f"{folder}{stem(record.name)}.{suffix}"

    def _in_brackets(self, segment: ExportLabel) -> str:
        """Return the class of a segment as text, "[Applause]", unlike anything that is said."""
        return f"[{self._name(segment)}]"

    def _word(self, text: str) -> str:
        """Return text as one column. These formats separate columns with spaces."""
        joined = "_".join(text.split())
        if joined != text:
            self._archive.warn(f"Spaces in names became underscores, because {self.title} has none")
        return joined


# --- RTTM --------------------------------------------------------------------------------


class _Rttm(_Segments):
    title = "RTTM"

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        file_id = self._word(stem(record.name))
        target = self._archive.open(f"{split_of(record)}.rttm")
        for segment in segments:
            start, end = segment.data["start_ms"], segment.data["end_ms"]
            if segment.data.get("text"):
                self._archive.warn("Left out: a transcript, which RTTM cannot hold")
            speaker = self._word(self._name(segment))
            times = f"{start / 1000:.3f} {(end - start) / 1000:.3f}"
            target.write(f"SPEAKER {file_id} 1 {times} <NA> <NA> {speaker} <NA> <NA>\n".encode())
        # RTTM does not mention a recording in which nobody speaks, so scorers get the list of all.
        if length := record.item.duration_ms:
            listed = self._archive.open(f"{split_of(record)}.uem")
            listed.write(f"{file_id} 1 0.000 {length / 1000:.3f}\n".encode())
        elif not segments:
            self._archive.warn("Left out: a recording without segments whose length is not known")


def _read_rttm(source: Source) -> Iterator[ImportItem]:
    """Read who speaks when, from the SPEAKER lines, and which recordings are silent."""
    items: dict[str, ImportItem] = {}
    for name in source.files(".uem"):
        for line in source.lines(name):
            file_id = line.split()[0]
            if not file_id.startswith(";;"):
                items.setdefault(file_id, ImportItem(file_id, []))
    for name in source.files(".rttm"):
        for n, line in enumerate(source.lines(name), 1):
            columns = line.split()
            if columns[0] != "SPEAKER":
                if columns[0] != "SPKR-INFO" and not columns[0].startswith(";;"):
                    source.warn(
                        "Left out {n lines} of RTTM that do not say who speaks, such as words"
                    )
                continue
            try:
                start, length = float(columns[3]), float(columns[4])
                file_id, speaker = columns[1], columns[7]
            except (IndexError, ValueError) as exc:
                raise ValueError(f"{name}: line {n} is not a line of an RTTM file") from exc
            item = items.setdefault(file_id, ImportItem(file_id, []))
            add_segment(item, source, speaker, start, start + length)
    yield from items.values()


def add_segment(
    item: ImportItem,
    source: Source,
    name: str,
    start: float,
    end: float,
    text: str | None = None,
    confidence: float | None = None,
    attributes: dict[str, Any] | None = None,
) -> None:
    """Add a segment whose times are in seconds."""
    data: dict[str, Any] = {"start_ms": round(start * 1000), "end_ms": round(end * 1000)}
    if data["end_ms"] <= data["start_ms"]:
        source.warn("Left out: a segment without length")
        return
    if text:
        data["text"] = text
    label = ImportLabel(name, Kind.SEGMENT, data, attributes or {}, confidence=confidence)
    item.labels.append(label)


# --- CTM ---------------------------------------------------------------------------------


class _Ctm(_Segments):
    title = "CTM"

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        file_id = self._word(stem(record.name))
        target = self._archive.open(f"{split_of(record)}.ctm")
        if not segments:
            self._archive.warn("Left out {n recordings} without words")
        for segment in segments:
            words = (segment.data.get("text") or "").split()
            if len(words) != 1:
                self._archive.leave_out(
                    "Left out: a segment that is not exactly one word, because CTM times each word"
                )
                continue
            if len(self._classes) > 1:
                self._archive.warn("The class, such as who speaks, was dropped from {n words}")
            start, end = segment.data["start_ms"], segment.data["end_ms"]
            sure = "" if segment.confidence is None else f" {segment.confidence:.2f}"
            times = f"{start / 1000:.3f} {(end - start) / 1000:.3f}"
            target.write(f"{file_id} 1 {times} {words[0]}{sure}\n".encode())


def _read_ctm(source: Source) -> Iterator[ImportItem]:
    """Read timed words. Some tools add a confidence, the type of the word and who speaks."""
    items: dict[str, ImportItem] = {}
    channels: dict[str, str] = {}
    for name in source.files(".ctm"):
        is_other = False
        for n, line in enumerate(source.lines(name), 1):
            columns = line.split()
            if columns[0].startswith(";;"):
                continue
            if columns[4:5] and columns[4].upper() in ("<ALT_BEGIN>", "<ALT>", "<ALT_END>"):
                is_other = columns[4].upper() == "<ALT>"
                if is_other:
                    source.warn("Left out: another way to hear a word. The first one was taken")
                continue
            if is_other:
                continue
            try:
                file_id, start, length = columns[0], float(columns[2]), float(columns[3])
                word = columns[4]
                sure = float(columns[5]) if columns[5:] and columns[5] not in _EMPTY else None
            except (IndexError, ValueError) as exc:
                raise ValueError(f"{name}: line {n} is not a line of a CTM file") from exc
            if channels.setdefault(file_id, columns[1]) != columns[1]:
                source.warn("The channel was dropped from {n words} of recordings with several")
            speaker = columns[7] if columns[7:] and columns[7] not in _EMPTY else _WORD
            item = items.setdefault(file_id, ImportItem(file_id, []))
            add_segment(item, source, speaker, start, start + length, word, sure)
    yield from items.values()


# --- Tables of sounds --------------------------------------------------------------------

_SOUND_COLUMNS = ("filename", "onset", "offset", "event_label")
_ONLY_A_RECORDING = re.compile(r"[^\t]+\.(wav|flac|mp3|ogg|m4a)\s*", re.IGNORECASE)


class _SoundEvents(_Segments):
    """Writes a row for each sound, in the columns of DESED and the DCASE challenge."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        super().__init__(archive, info)
        self._begun: set[str] = set()

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        name = f"{split_of(record)}.tsv"
        if name not in self._begun:
            self._begun.add(name)
            self._row(name, *_SOUND_COLUMNS)
        for segment in segments:
            if segment.data.get("text"):
                self._archive.warn("Left out: a transcript, which this table has no column for")
            start, end = segment.data["start_ms"] / 1000, segment.data["end_ms"] / 1000
            self._row(name, record.name, f"{start:.3f}", f"{end:.3f}", self._name(segment))
        if not segments:  # DESED lists recordings without a sound like this
            self._row(name, record.name, "", "", "")

    def _row(self, name: str, *cells: str) -> None:
        row = "\t".join(" ".join(cell.split()) for cell in cells)
        self._archive.open(name).write(f"{row}\n".encode())


class SoundTable(NamedTuple):
    """A table whose first line names the columns, by what columns() makes of these names."""

    titles: dict[str, str]  # as the file writes them
    rows: Iterator[tuple[int, dict[str, str]]]  # with the number of the line

    def first_of(self, usual: Iterable[str]) -> str | None:
        """Return the first of these columns that the table has."""
        return next((name for name in usual if name in self.titles), None)


# What programs and datasets call the column with the recording, the likeliest first.
FILE_COLUMNS = (
    *("filename", "file_name", "file", "path", "file_path", "filepath", "begin_file"),
    *("begin_path", "in_file", "audio", "audio_file", "audio_path", "audio_filename"),
    *("audio_filepath", "wav", "wav_file", "wav_filename", "clip", "recording", "video"),
    *("video_name", "video_file", "video_path", "video_id", "youtube_id", "ytid"),
)
TEXT_COLUMNS = ("transcript", "transcription", "sentence", "text")
# Tables with one of these are about sound or video, whatever they call the files.
_ONLY_RECORDINGS = re.compile(
    r"audio.*|video.*|wav.*|clip|recording|youtube_id|ytid|in_file|event_label|begin_time_s|start_s"
)
_RECORDING = re.compile(
    r".+\.(wav|flac|mp3|ogg|oga|opus|m4a|aac|wma|aiff?|amr|mp4|m4v|mov|mkv|webm|avi|mpe?g)",
    re.IGNORECASE,
)


def table_of(source: Source, name: str) -> SoundTable:
    """Return a table with commas, tabs or what programs use for them.

    AudioSet writes comments before it, the last of which names the columns. Tables with tabs have
    quotation marks as they are, as in Common Voice, unless a program doubled those inside.
    """
    lines = source.lines(name)
    first = next(lines, "")
    while first.startswith("#"):
        after = next(lines, "")
        if not after.startswith("#"):
            lines = chain([after], lines)
            break
        first = after
    apart = separator_of(first)

    def cells_of(lines: Iterable[str]) -> Iterator[list[str]]:
        if apart != "\t":
            yield from csv.reader(lines, delimiter=apart, skipinitialspace=True)
            return
        for line in lines:
            yield [
                c[1:-1].replace('""', '"') if c[:1] == c[-1:] == '"' and '""' in c[1:-1] else c
                for c in line.rstrip("\r\n").split("\t")
            ]

    def rows() -> Iterator[tuple[int, dict[str, str]]]:
        n = 1
        try:
            for n, cells in enumerate(cells_of(lines), 2):
                yield n, dict(zip(names, map(str.strip, cells), strict=False))
        except csv.Error as exc:
            raise ValueError(f"{name}: line {n + 1} cannot be read: {exc}") from exc

    titles = [title.strip() for title in next(cells_of([first.lstrip("# ")]), [])]
    names = [re.sub(r"[^a-z0-9]+", "_", title.casefold()).strip("_") for title in titles]
    return SoundTable(dict(zip(names, titles, strict=True)), rows())


def is_about_recordings(source: Source, columns: Iterable[str], file: str) -> bool:
    """Return whether a table is about sound or video and not about pictures or measurements."""
    if source.modality:
        return source.modality in RECORDINGS
    return bool(_RECORDING.fullmatch(file)) or any(map(_ONLY_RECORDINGS.fullmatch, columns))


_STARTS = (
    *("onset", "start", "start_time", "start_s", "start_sec", "start_seconds", "start_time_s"),
    *("begin", "begin_time", "begin_time_s", "time_start"),
)
_ENDS = (
    *("offset", "end", "end_time", "end_s", "end_sec", "end_seconds", "end_time_s"),
    *("stop", "stop_time", "time_end"),
)
_LENGTHS = ("duration", "duration_s", "duration_sec", "duration_seconds", "length")
_SOUNDS = (
    *("event_label", "label", "class", "class_name", "category", "event", "common_name"),
    *("species", "annotation", "tag", "positive_labels", "scientific_name", "sound", "activity"),
    *("action", "name", "type"),
)
_SURE = ("confidence", "score", "probability")
_FREQUENCIES = ("low_freq_hz", "high_freq_hz", "low_freq", "high_freq")
# Raven and BirdNET call a table like its recording, and add this.
_OF_PROGRAM = re.compile(r"\.(Table\.\d+\.selections|BirdNET\..+)$", re.IGNORECASE)
_WHISPER_TABLE = ["start", "end", "text"]


class _Moments:
    """Reads tables with a row for each sound into items, each recording once."""

    def __init__(self, source: Source) -> None:
        self.items: dict[str, ImportItem] = {}
        self._source = source
        self._ids = _names_of_audioset(source)
        self._seen: set[tuple[Any, ...]] = set()
        self._ignored: dict[str, None] = {}

    def read(self, name: str) -> bool:
        """Read a table, unless its first line does not name a start and an end."""
        table = table_of(self._source, name)
        length = table.first_of(_LENGTHS)
        start = table.first_of(_STARTS) or ("offset" if length else None)
        end = next((e for e in _ENDS if e in table.titles and e != start), None)
        if start not in table.titles or not (end or length):
            return False
        file, sound = table.first_of(FILE_COLUMNS), table.first_of(_SOUNDS)
        text, sure = table.first_of(TEXT_COLUMNS), table.first_of(_SURE)
        first = next(table.rows, None)
        if first is None:
            return True
        # The only table here with times in milliseconds.
        is_whisper = list(table.titles) == _WHISPER_TABLE and first[1]["start"].isdigit()
        is_whisper = is_whisper and name.lower().endswith(".tsv")
        about = is_about_recordings(self._source, table.titles, first[1].get(file or "", ""))
        if not (about or is_whisper):
            raise ValueError(f"{name} does not say that it is about sound or video")
        if not (sound or text or "speaker" in table.titles or "begin_time_s" in table.titles):
            self._source.warn("Left out {n tables} with times and without a class or a transcript")
            return True
        used = {file, sound, text, sure, start, end, length, "file_offset_s", *_FREQUENCIES}
        used |= {"folder"} if file == "in_file" else {"speaker"} if not sound else set()
        self._ignored.update((title, None) for n, title in table.titles.items() if n not in used)
        # Excel writes 0,5 where it separates columns with a semicolon.
        for n, row in chain([first], table.rows):
            key = row.get(file, "") if file else _OF_PROGRAM.sub("", stem(name))
            if file == "in_file" and row.get("folder"):
                key = f"{row['folder']}/{key}"
            if not key:
                raise ValueError(f"{name}: line {n} does not name a recording")
            item = self.items.setdefault(key, ImportItem(key, []))
            given = {k: row.get(k or "", "") for k in (start, end, length, sound, text, sure)}
            if not any(given.values()) or given[sound].casefold() == "nocall":
                continue  # a recording without a sound, in DESED and in BirdNET
            try:
                begins = _seconds(given[start])
                ends = _seconds(given[end]) if given[end] else begins + _seconds(given[length])
                if row.get("file_offset_s"):  # where Raven has several files one after the other
                    begins, ends = _seconds(row["file_offset_s"]), ends - begins
                    ends += begins
                if is_whisper:
                    begins, ends = begins / 1000, ends / 1000
                confidence = _seconds(given[sure]) if given[sure] else None
            except ValueError as exc:
                raise ValueError(
                    f"{name}: line {n} is not a sound with a start and an end"
                ) from exc
            item.is_suggested |= confidence is not None
            said = given[text] or None
            unnamed = _UNNAMED if text else _SOUND
            called = given[sound] or (not sound and row.get("speaker")) or unnamed
            attributes = {
                table.titles[k]: float(row[k])
                for k in _FREQUENCIES
                if re.fullmatch(r"\d+(\.\d+)?", row.get(k, ""))
            }
            for one in called.split(",") if sound == "positive_labels" else [called]:
                class_name = self._ids.get(one.strip(), one.strip())
                if re.match(r"/[mtg]/", class_name):
                    self._source.warn(
                        "Left {n labels} with an id such as /m/09x0r for a class. Add "
                        "class_labels_indices.csv of AudioSet, which has their names"
                    )
                same = (key, class_name, begins, ends, said)
                if same in self._seen:  # Raven has a row for each view, BirdNET several tables
                    self._source.warn("Took {n sounds} once that the file has several times")
                    continue
                self._seen.add(same)
                add_segment(
                    item, self._source, class_name, begins, ends, said, confidence, attributes
                )
        return True

    def finish(self) -> None:
        """Say which columns were not read, once for all tables."""
        if self._ignored:
            names = ", ".join(list(self._ignored)[:10])
            self._source.warn(f"Ignored columns that are not known here: {names}")


def _seconds(text: str) -> float:
    """Return a number, also as Excel writes it where a comma stands before the decimals.

    Raises:
        ValueError: If it is none.
    """
    if not re.fullmatch(r"[+-]?(\d{1,12}([.,]\d*)?|[.,]\d+)(e-?\d)?", text, re.IGNORECASE):
        raise ValueError(f"{text!r} is not a number of seconds")
    return float(text.replace(",", "."))


def _names_of_audioset(source: Source) -> dict[str, str]:
    """Return the names of the classes that AudioSet calls by id, if their table is there."""
    for name in source.files(".csv"):
        table = table_of(source, name)
        if {"mid", "display_name"} <= table.titles.keys():
            return {row["mid"]: row.get("display_name") or row["mid"] for _, row in table.rows}
    return {}


def _read_sound_events(source: Source) -> Iterator[ImportItem]:
    """Read tables with a row for each sound, or the label files of Audacity.

    The first line names the columns, or a row holds the file, start, end and name of a sound.
    Without the file, as in the labels that Audacity exports, the table is about the recording that
    is called like it.
    """
    moments = _Moments(source)
    others = 0
    for name in source.files(".csv", ".tsv", ".txt"):
        if PurePosixPath(name).name.lower() == "readme.txt" or moments.read(name):
            continue
        if name.lower().endswith(".csv"):
            others += 1
        else:
            _read_plain_sounds(source, name, moments.items)
    if others and not moments.items:
        raise ValueError("there is no table with the columns file, start, end and label in it")
    moments.finish()
    yield from moments.items.values()


def _read_plain_sounds(source: Source, name: str, items: dict[str, ImportItem]) -> None:
    """Read a table with tabs whose columns have no names."""
    order = [0, 1, 2, 3]
    for n, line in enumerate(source.lines(name), 1):
        cells = [cell.strip() for cell in line.rstrip("\r\n").split("\t")]
        if n == 1 and len(cells) > 4 and not re.match(r"[\d.]", cells[1]):
            order = [0, 2, 3, 4]  # DCASE 2016 and 2017 have the scene after the file
        if order == [0, 2, 3, 4]:
            source.warn("Left out: the scene of a sound")
        if _ONLY_A_RECORDING.fullmatch(line):  # one without a sound, in DCASE 2017
            items.setdefault(cells[0], ImportItem(cells[0], []))
            continue
        if cells[0] == "\\":  # the frequencies of the label above, in Audacity
            source.warn("Left out: the frequencies of a sound")
            continue
        if len(cells) <= 3 and order == [0, 1, 2, 3]:
            cells = [name.rpartition(".")[0], *cells]
        cells += [""] * (max(order) + 1 - len(cells))
        file, start, end, sound = (cells[i] for i in order)
        try:
            times = float(start), float(end)
        except ValueError as exc:
            raise ValueError(f"{name}: line {n} is not a sound with a start and an end") from exc
        item = items.setdefault(file, ImportItem(file, []))
        add_segment(item, source, sound or _SOUND, *times)


# --- NeMo --------------------------------------------------------------------------------


class _Nemo(_Segments):
    """Writes a line for each transcribed segment, or for the transcript of a whole recording."""

    kinds = _SEGMENTS | {Kind.ANSWER}

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        super().__init__(archive, info)
        texts = [q for q in info.schema.questions if q.type == "text" and q.scope == "item"]
        named = [q for q in texts if "transcri" in f"{q.id} {q.title}".lower()]
        found = named or texts
        self._question = found[0].id if len(found) == 1 else None

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        name = f"{split_of(record)}.json"
        shared = {"audio_filepath": record.media_path or record.item.key}
        written = False
        for segment in segments:
            text = (segment.data.get("text") or "").strip()
            if not text:
                self._archive.leave_out("Left out: a segment without a transcript")
                continue
            start, end = segment.data["start_ms"], segment.data["end_ms"]
            times = {"offset": start / 1000, "duration": (end - start) / 1000}
            row = shared | {"text": text} | times | {"speaker": self._name(segment)}
            write_line(self._archive, name, row)
            written = True
        for (question, _), answer in answers_of(record).items():
            if question != self._question:
                self._archive.leave_out(
                    "Left out: an answer that is not the transcript", is_answer=True
                )
            elif written:
                self._archive.leave_out(
                    "Left out: a transcript of a recording that has one in segments",
                    is_answer=True,
                )
            elif answer["value"].strip():
                if not record.item.duration_ms:
                    self._archive.leave_out(
                        "Left out: a recording whose length is not known", is_answer=True
                    )
                    continue
                times = {"duration": record.item.duration_ms / 1000}
                write_line(self._archive, name, shared | {"text": answer["value"].strip()} | times)
                written = True
        if not written:
            self._archive.warn("Left out {n recordings} without a transcript")


def _read_nemo(source: Source) -> Iterator[ImportItem]:
    """Read transcripts and classes of parts of recordings, and of whole ones, as answers."""
    items: dict[str, ImportItem] = {}
    for name in source.files(".json", ".jsonl"):
        for row in json_objects(source, name):
            path, text = row.get("audio_filepath"), row.get("text")
            if not isinstance(path, str) or not isinstance(text, str | None):
                raise ValueError(
                    f"{name} is not a manifest of NeMo, whose lines have audio_filepath"
                )
            item = items.setdefault(path, ImportItem(path, []))
            text = None if text == "-" else text or None  # "-" is not transcribed yet
            # A class, a speaker or a command, depending on what the manifest trains.
            named = row.get("label") if row.get("label") != "infer" else None
            named = row.get("speaker") or named or row.get("command")
            if not text and not named:
                source.warn("Left out: a line without a transcript or a class")
            elif row.get("offset") is not None and row.get("duration") is not None:
                start = float(row["offset"])
                who = str(named or _UNNAMED)
                add_segment(item, source, who, start, start + float(row["duration"]), text)
            else:
                for question, value in (("transcript", text), ("label", named)):
                    if value:
                        answer = {"value": str(value)}
                        is_typed = question == "transcript"
                        item.labels.append(
                            ImportLabel(question, Kind.ANSWER, answer, is_typed=is_typed)
                        )
    yield from items.values()


# --- Praat -------------------------------------------------------------------------------


class _TextGrid(_Segments):
    """Writes a tier for each class. Praat does not allow overlap in a tier, so there can be more.

    A segment without a transcript shows the name of its class in brackets, because an empty
    interval means that there is nothing.
    """

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        length = max([record.item.duration_ms or 0, *(s.data["end_ms"] for s in segments)])
        if not length:
            self._archive.warn("Left out: a recording without segments whose length is not known")
            return
        tiers: list[tuple[str, list[tuple[int, int, str]]]] = []
        for class_id in dict.fromkeys([*self._classes, *(s.class_id for s in segments)]):
            name = self._names.get(class_id, class_id)
            rows: list[list[tuple[int, int, str]]] = [[]]
            for s in segments:
                if s.class_id != class_id:
                    continue
                start = s.data["start_ms"]
                row = next((r for r in rows if not r or r[-1][1] <= start), None)
                if row is None:
                    row = []
                    rows.append(row)
                row.append((start, s.data["end_ms"], s.data.get("text") or self._in_brackets(s)))
            tiers += [(name if n == 1 else f"{name} ({n})", row) for n, row in enumerate(rows, 1)]
        self._archive.write(self._path(record, "TextGrid"), _text_grid(length, tiers))


def _text_grid(length: int, tiers: list[tuple[str, list[tuple[int, int, str]]]]) -> str:
    def quoted(text: str) -> str:
        return '"' + text.replace('"', '""') + '"'

    end = length / 1000
    lines = [
        'File type = "ooTextFile"',
        'Object class = "TextGrid"',
        "",
        "xmin = 0",
        f"xmax = {end}",
        "tiers? <exists>",
        f"size = {len(tiers)}",
        "item []:",
    ]
    for n, (name, segments) in enumerate(tiers, 1):
        intervals = []
        at = 0
        for start, stop, text in segments:
            if start > at:
                intervals.append((at, start, ""))
            intervals.append((start, stop, text))
            at = stop
        if at < length:
            intervals.append((at, length, ""))
        lines += [
            f"    item [{n}]:",
            '        class = "IntervalTier"',
            f"        name = {quoted(name)}",
            "        xmin = 0",
            f"        xmax = {end}",
            f"        intervals: size = {len(intervals)}",
        ]
        for i, (start, stop, text) in enumerate(intervals, 1):
            lines += [
                f"        intervals [{i}]:",
                f"            xmin = {start / 1000}",
                f"            xmax = {stop / 1000}",
                f"            text = {quoted(text)}",
            ]
    return "\n".join(lines) + "\n"


# Praat reads only numbers, texts and flags that stand alone, whatever is written between them.
_PRAAT_VALUE = re.compile(r'"((?:[^"]|"")*)"|(?<!\S)(-?\d[\d.eE+-]*)(?!\S)|(<\w+>)|!.*')


def _read_text_grid(source: Source) -> Iterator[ImportItem]:
    """Read the interval tiers of TextGrid files, in the long and the short form."""
    for name in source.files(".textgrid"):
        with source.open(name) as f:
            if f.read(12) == b"ooBinaryFile":
                raise ValueError(f"{name} is a binary file. Save it as a text file in Praat")
        matches = [m for m in _PRAAT_VALUE.finditer(source.text(name)) if not m[0].startswith("!")]
        values = [m[1].replace('""', '"') if m[1] is not None else m[2] or m[3] for m in matches]
        # Praat called the short form "ooTextFile short" once, and other programs still do.
        if values[:2] not in (["ooTextFile", "TextGrid"], ["ooTextFile short", "TextGrid"]):
            raise ValueError(f"{name} is not a TextGrid file")
        item = ImportItem(name.rpartition(".")[0], [])
        try:
            tiers = list(_tiers(iter(values[4:]), source))
        except (StopIteration, RuntimeError, ValueError) as exc:
            raise ValueError(f"{name} ends in the middle, or is not a TextGrid file") from exc
        names = {tier for tier, _ in tiers}
        for tier, intervals in tiers:
            # A second tier of the same class holds what overlaps.
            base = re.sub(r" \(\d+\)$", "", tier)
            class_name = base if base in names else tier
            # Praat fills the time between two intervals with an empty one.
            add_tier(item, source, class_name, [i for i in intervals if i[2].strip()])
        yield item


def add_tier(
    item: ImportItem,
    source: Source,
    class_name: str,
    intervals: Sequence[tuple[float, float, str]],
) -> None:
    """Add what a tier says between two times in seconds, as transcripts of a class."""
    said_here = {said.strip() for *_, said in intervals} - {""}
    # Other tools mark a sound with its name. Next to other texts it is a word that is said.
    no_words = {f"[{class_name}]"} | ({class_name} if said_here == {class_name} else set())
    for start, end, said in intervals:
        transcript = None if said.strip() in no_words | {""} else said
        add_segment(item, source, class_name, start, end, transcript)


def _tiers(
    values: Iterator[str], source: Source
) -> Iterator[tuple[str, list[tuple[float, float, str]]]]:
    """Yield the name and intervals of each tier, from the values after the length."""
    if next(values) != "<exists>":
        return
    for _ in range(int(next(values))):
        kind, name = next(values), next(values)
        next(values), next(values)  # when the tier starts and ends
        count = int(next(values))
        if kind == "IntervalTier":
            rows = [(float(next(values)), float(next(values)), next(values)) for _ in range(count)]
            yield name, rows
        else:
            source.warn("Left out: a tier of points in time, which have no length")
            for _ in range(2 * count):
                next(values)


# --- Subtitles ---------------------------------------------------------------------------


def _clock(ms: int, point: str) -> str:
    seconds, ms = divmod(ms, 1000)
    return f"{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}{point}{ms:03}"


def _cue_text(text: str) -> str:
    """Return a transcript without empty lines, which would end the cue."""
    return "\n".join(line.strip() for line in text.splitlines() if line.strip())


class _WebVtt(_Segments):
    """Writes the class of each segment as the voice that speaks."""

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        cues = ["WEBVTT"]
        for s in segments:
            name = self._name(s)
            said = html.escape(_cue_text(s.data.get("text") or self._in_brackets(s)), quote=False)
            times = f"{_clock(s.data['start_ms'], '.')} --> {_clock(s.data['end_ms'], '.')}"
            cues.append(f"{times}\n<v {html.escape(name, quote=False)}>{said}")
        self._archive.write(self._path(record, "vtt"), "\n\n".join(cues) + "\n")


class _Srt(_Segments):
    """Writes the class in brackets, unless there is only one, as in plain subtitles.

    What somebody says can start with brackets too, "[laughs] No". Then the class goes before it.
    """

    def write(self, record: Record, segments: list[ExportLabel]) -> None:
        cues = []
        for n, s in enumerate(segments, 1):
            said = _cue_text(s.data.get("text") or "")
            if len(self._classes) > 1 or not said or said.startswith("["):
                said = f"{self._in_brackets(s)} {said}".strip()
            times = f"{_clock(s.data['start_ms'], ',')} --> {_clock(s.data['end_ms'], ',')}"
            cues.append(f"{n}\n{times}\n{said}\n")
        self._archive.write(self._path(record, "srt"), "\n".join(cues))


_TIMES = re.compile(
    r"(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})"
)
_VOICE = re.compile(r"<v(?:\.[^\s>]*)?\s+([^>]*)>(.*?)(?=<v[\s.]|\Z)", re.DOTALL)
_IN_BRACKETS = re.compile(r"\[([^\]\n]+)\]:?\s*(.*)", re.DOTALL)
_BEFORE_COLON = re.compile(r"\[([^\]\n]+)\]:\s*(.*)", re.DOTALL)  # how WhisperX names who speaks
_CUE = re.compile(r"\s*\d+:[\d:.,]+\s*-->")


def _voices(cue: str) -> list[tuple[str, str]]:
    """Return who says what in a WebVTT cue."""

    def plain(text: str) -> str:
        return html.unescape(re.sub(r"<[^>]*>", "", text)).strip()

    found = [(html.unescape(m[1]).strip(), plain(m[2])) for m in _VOICE.finditer(cue)]
    if not found and (match := _BEFORE_COLON.fullmatch(plain(cue))):
        return [(match[1], match[2])]
    return found or [(_UNNAMED, plain(cue))]


def _speaker(cue: str) -> list[tuple[str, str]]:
    """Return who says what in an SRT cue: "[Anna] Hello", or a sound such as "[Applause]"."""
    text = re.sub(r"(?i)</?[bius]>|</?font[^>]*>|\{\\an\d\}", "", cue).strip()
    match = _IN_BRACKETS.fullmatch(text)
    return [(match[1], match[2])] if match else [(_UNNAMED, text)]


def _cues(text: str, is_webvtt: bool) -> Iterator[tuple[str, str]]:
    """Yield the line with the times and the text of each cue.

    In WebVTT an empty line ends a cue, but one with a space does not. In SRT only the next cue
    does, because the text of some has empty lines.
    """
    lines = text.split("\n")
    starts = [n for n, line in enumerate(lines) if _CUE.match(line)]
    for at, after in zip(starts, [*starts[1:], None], strict=False):
        body = lines[at + 1 : after]
        if is_webvtt and "" in body:
            body = body[: body.index("")]
        elif not is_webvtt and after and body and body[-1].strip().isdigit():
            body.pop()  # the number of the next cue
        yield lines[at].strip(), "\n".join(body)


def _read_cues(
    suffix: str, start_line: str, parse: Callable[[str], list[tuple[str, str]]]
) -> Callable[[Source], Iterator[ImportItem]]:
    """Return a reader for files that are cues of a time line and text."""

    def read(source: Source) -> Iterator[ImportItem]:
        for name in source.files(suffix):
            text = re.sub(r"\r\n?", "\n", source.text(name))
            item = ImportItem(name.rpartition(".")[0], [])
            if not text.startswith(start_line):
                raise ValueError(f"{name} does not start with {start_line}")
            found = False
            for line, cue in _cues(text, is_webvtt=bool(start_line)):
                times = _TIMES.match(line)
                if not times:
                    source.warn("Left out: a subtitle whose times cannot be read")
                    continue
                found = True
                start, end = (
                    int(h or 0) * 3600 + int(m) * 60 + int(s) + int(ms.ljust(3, "0")) / 1000
                    for h, m, s, ms in (times.groups()[:4], times.groups()[4:])
                )
                for who, said in parse(cue):
                    if said or who != _UNNAMED:
                        transcript = None if said == f"[{who}]" else said
                        add_segment(item, source, who, start, end, transcript)
            if not found and not start_line and text.strip():
                raise ValueError(f"{name} has no times, so it is not a subtitle file")
            yield item

    return read


# --- Speech recognition ------------------------------------------------------------------

_SENTENCE_END = re.compile(r"[.?!\u2026\u3002\uff1f\uff01\u061f\u0964][\"')\]\u201d\u2019\u00bb]*$")
_PAUSE = 1  # seconds without a word, which end a sentence where the file has no punctuation


class _Said(NamedTuple):
    """A segment or a word, with its times in seconds as far as the file has them."""

    who: str
    start: Any
    end: Any
    text: str
    confidence: Any = None


def _dicts(value: Any) -> list[dict[str, Any]]:
    return [v for v in value if isinstance(v, dict)] if isinstance(value, list) else []


def _who(speaker: Any) -> str:
    """Return the class of a speaker. Some services only count them: 0, 1 or A, B."""
    name = "" if speaker is None else str(speaker).strip()
    if re.fullmatch(r"\d+[A-Z]?|[A-Z]", name):
        return f"Speaker {name}"
    return name if name not in ("", "?") else _UNNAMED


def _sentences(words: list[_Said], glue: str = " ") -> list[_Said]:
    """Join words to sentences, by the punctuation in them and by who speaks."""
    has_ends = any(_SENTENCE_END.search(w.text.strip()) for w in words)
    parts: list[list[_Said]] = []
    for word in words:
        last = parts[-1][-1] if parts else None
        if not last or last.who != word.who:
            is_new = True
        elif has_ends:
            is_new = bool(_SENTENCE_END.search(last.text.strip()))
        else:
            is_new = float(word.start) - float(last.end) > _PAUSE
        if is_new:
            parts.append([])
        parts[-1].append(word)
    return [
        _Said(p[0].who, p[0].start, p[-1].end, " ".join(glue.join(w.text for w in p).split()))
        for p in parts
    ]


def _in_seconds(row: dict[str, Any], text: str) -> _Said:
    """Return an utterance or a word of AssemblyAI, which counts milliseconds."""
    start, end = float(row["start"]) / 1000, float(row["end"]) / 1000
    return _Said(_who(row.get("speaker")), start, end, text, row.get("confidence"))


def _of_pipeline(chunks: list[dict[str, Any]], whole: Any) -> list[_Said]:
    """Return what a pipeline of Hugging Face found, which does not say if it timed words."""
    said = [_Said(_UNNAMED, *c["timestamp"], c["text"]) for c in chunks]
    lengths = sorted(float(s.end) - float(s.start) for s in said if s.end is not None)
    has_words = lengths and lengths[len(lengths) // 2] < 1
    if not has_words or any(len(s.text.split()) > 1 for s in said):
        return said
    # Words of Whisper bring their spaces, and Chinese has none. Those of other models lack them.
    together = "".join(s.text for s in said)
    return _sentences(said, "" if together.strip() == str(whole).strip() else " ")


def _of_transcribe(results: dict[str, Any]) -> list[_Said]:
    """Return the segments of Amazon Transcribe. Older files have only words."""

    def who(row: dict[str, Any]) -> str:
        return _who(row.get("speaker_label") or row.get("channel_label"))

    if segments := _dicts(results.get("audio_segments")):
        return [_Said(who(s), s["start_time"], s["end_time"], s["transcript"]) for s in segments]
    speakers = results.get("speaker_labels") or {}
    turns = [w for s in _dicts(speakers.get("segments")) for w in _dicts(s.get("items"))]
    by_start = {w.get("start_time"): w for w in turns}
    words: list[_Said] = []
    # Two channels speak at the same time.
    for row in sorted(_dicts(results["items"]), key=lambda i: str(i.get("channel_label"))):
        text = row["alternatives"][0]["content"]
        if row.get("type") != "punctuation":
            speaker = who(row | by_start.get(row["start_time"], {}))
            words.append(_Said(speaker, row["start_time"], row["end_time"], text))
        elif words:  # it has no times
            words[-1] = words[-1]._replace(text=words[-1].text + text)
    return _sentences(words)


def _of_deepgram(results: dict[str, Any]) -> list[_Said]:
    """Return the utterances of Deepgram, or its words as sentences when nobody asked for them."""
    channels = _dicts(results["channels"])

    def said(row: dict[str, Any], channel: Any, text: str) -> _Said:
        who = _who(row.get("speaker"))
        if len(channels) > 1:  # each counts its own speakers
            who = f"Channel {channel}" + ("" if who == _UNNAMED else f", {who}")
        return _Said(who, row["start"], row["end"], text, row.get("confidence"))

    if utterances := _dicts(results.get("utterances")):
        return [said(u, u.get("channel"), u["transcript"]) for u in utterances]
    return [
        sentence
        for n, channel in enumerate(channels)
        for sentence in _sentences(
            [
                said(w, n, w.get("punctuated_word") or w["word"])
                for w in _dicts(channel["alternatives"][0].get("words"))
            ]
        )
    ]


def _transcript_of(found: dict[str, Any]) -> list[_Said] | None:
    """Return the segments of a transcript by what is in the file, or None if it is none."""
    text, segments = found.get("text"), found.get("segments")
    if isinstance(segments, list) and found.keys() & {"language", "text", "word_segments"}:
        if not all(isinstance(s, dict) and isinstance(s.get("text"), str) for s in segments):
            return None
        return [
            _Said(_who(s.get("speaker")), s.get("start"), s.get("end"), s["text"]) for s in segments
        ]
    if isinstance(found.get("transcription"), list) and "systeminfo" in found:  # whisper.cpp
        return [
            _Said(
                _who(s.get("speaker")),
                s["offsets"]["from"] / 1000,
                s["offsets"]["to"] / 1000,
                s["text"],
            )
            for s in _dicts(found["transcription"])
        ]
    chunks = _dicts(found.get("chunks"))
    if (chunks and all("timestamp" in c for c in chunks)) or (text == "" and "chunks" in found):
        return _of_pipeline(chunks, text)
    if isinstance(results := found.get("results"), dict):
        if "transcripts" in results and "items" in results:
            return _of_transcribe(results)
        if any("alternatives" in c for c in _dicts(results.get("channels"))):
            return _of_deepgram(results)
    # AssemblyAI. Texts with places have words like these too, but not how sure somebody heard them.
    utterances, words = _dicts(found.get("utterances")), _dicts(found.get("words"))
    if all({"text", "start", "end", "confidence"} <= w.keys() for w in utterances or words) and (
        utterances or words or "audio_duration" in found
    ):
        if utterances:
            return [_in_seconds(u, u["text"]) for u in utterances]
        return _sentences([_in_seconds(w, w["text"]) for w in words])
    return None


def _has_words(found: dict[str, Any]) -> bool:
    """Return whether a transcript says when single words were said. Services always do."""
    inside = (("segments", "words"), ("utterances", "words"), ("transcription", "tokens"))
    return bool(found.get("results") or found.get("words")) or any(
        row.get(words) for name, words in inside for row in _dicts(found.get(name))
    )


def _read_transcripts(source: Source) -> Iterator[ImportItem]:
    """Read the JSON that Whisper, its relatives and speech services write for each recording.

    A model made these transcripts, so they are suggestions unless somebody chooses otherwise.
    """
    is_one = False
    for name in source.files(".json"):
        # The tokens of whisper.cpp can be parts of a letter, which are no UTF-8.
        found = next(json_objects(source, name, errors="replace"), {})
        try:
            segments = _transcript_of(found)
        except (KeyError, IndexError, TypeError, ValueError, AttributeError) as exc:
            raise ValueError(
                f"{name} is a transcript, but a part of it has no text, start or end"
            ) from exc
        if segments is None:
            source.warn("Left out {n files} that are not transcripts")
            continue
        is_one = True
        about = [found, found.get("result"), found.get("results")]
        languages = [d.get("language") or d.get("language_code") for d in _dicts(about)]
        language = next((x for x in languages if isinstance(x, str)), None)
        item = ImportItem(
            name.rpartition(".")[0],
            [],
            is_suggested=True,
            metadata={"language": language} if language else {},
        )
        # Fewer segments than chunks are sentences that were joined here.
        if segments and (_has_words(found) or len(segments) < len(_dicts(found.get("chunks")))):
            source.warn("Left out the times of single words in {n recordings}")
        for n, (who, start, end, text, sure) in enumerate(segments, 1):
            if not text.strip():
                source.warn("Left out {n segments} without words")
                continue
            try:
                start = float(start)
                if end is None and "chunks" in found:  # Whisper did not hear where it ends
                    end = segments[n].start if n < len(segments) else start + 1
                    source.warn("Guessed the end of {n segments}, because the file does not say it")
                confidence = float(sure) if sure is not None else None
                add_segment(item, source, who, start, float(end), text.strip(), confidence)
            except (TypeError, ValueError, OverflowError) as exc:
                raise ValueError(f"{name}: segment {n} has no start and end in seconds") from exc
        yield item
    if not is_one:
        raise ValueError("there is no transcript in it, as Whisper or a speech service writes them")


# --- Registration ------------------------------------------------------------------------


def _offer(
    format_id: str,
    name: str,
    description: str,
    writer: type[_Segments],
    reader: Callable[[Source], Iterator[ImportItem]] | None = None,
) -> None:
    register(
        Format(
            id=format_id,
            name=name,
            description=description,
            modalities=RECORDINGS,
            kinds=writer.kinds,
            writer=writer,
            reader=reader,
        )
    )


_offer(
    "rttm",
    "RTTM (speakers)",
    "Who speaks when, for diarization tools such as pyannote and NeMo, and a UEM file with the "
    "recordings. Without transcripts.",
    _Rttm,
    _read_rttm,
)
_offer(
    "textgrid",
    "Praat TextGrid",
    "A file for each recording with a tier for each class. Overlapping segments of a class go to "
    "a second tier.",
    _TextGrid,
    _read_text_grid,
)
_offer(
    "webvtt",
    "WebVTT (captions)",
    "A caption file for each recording, with the class as the voice. Cues without a voice are "
    f"imported as the class {_UNNAMED!r}.",
    _WebVtt,
    _read_cues(".vtt", "WEBVTT", _voices),
)
_offer(
    "srt",
    "SRT (subtitles)",
    "A subtitle file for each recording. With several classes, each line starts with its class in "
    f"brackets. Cues without brackets are imported as the class {_UNNAMED!r}.",
    _Srt,
    _read_cues(".srt", "", _speaker),
)
register(
    Format(
        id="whisper",
        name="Transcripts of Whisper and speech services",
        description="The JSON for each recording of Whisper, WhisperX, whisper.cpp, pipelines of "
        "Hugging Face, Amazon Transcribe, Deepgram and AssemblyAI, with who speaks. Segments "
        f"without a speaker are imported as the class {_UNNAMED!r}.",
        modalities=RECORDINGS,
        kinds=_SEGMENTS,
        reader=_read_transcripts,
    )
)
_offer(
    "ctm",
    "CTM (timed words)",
    "A line for each word with its time, from segments that hold exactly one word. Words without a "
    f"speaker are imported as the class {_WORD!r}.",
    _Ctm,
    _read_ctm,
)
_offer(
    "sound_events",
    "Sound events (table)",
    "A row for each sound with file, onset, offset and event_label, as in DESED and the DCASE "
    "challenge. Tables of Raven, BirdNET, AudioSet and Kinetics and label files of Audacity can be "
    "imported too.",
    _SoundEvents,
    _read_sound_events,
)
_offer(
    "nemo",
    "NeMo manifest (speech recognition)",
    "A line for each transcribed segment, or for each recording with one transcript, with the path "
    "of the audio, offset and duration.",
    _Nemo,
    _read_nemo,
)
