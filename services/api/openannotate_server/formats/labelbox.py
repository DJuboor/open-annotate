"""Labelbox: the export of a project, with one data row and the labels of everybody in each line.

Differences this module bridges:
    - The end of a text label is its last character; ours is the one after it.
    - Frames of a video start at 1, and an object says in which ranges of frames it can be seen.
    - Answers can have questions of their own. Here each question stands by itself.
"""

import re
import uuid
from collections import Counter
from collections.abc import Iterator
from itertools import islice
from pathlib import PurePosixPath
from typing import Any

from openannotate_server.formats.base import (
    Format,
    ImportItem,
    ImportLabel,
    ImportSet,
    Source,
    moment,
    register,
)
from openannotate_server.formats.language import from_utf16, json_objects
from openannotate_server.labels import Kind, Modality

Data = dict[str, Any]

_LOOK_AT = 1000  # rows, to find out which project has labels
_START = 1 << 16  # bytes
_MOST_FILES = 200  # of an archive that are looked into, as pictures can have a JSON file each
_CHAT = "application/vnd.labelbox.conversational"
_ANSWERS = (
    ("radio_answer", "checklist_answers", "text_answer"),
    (
        "conversational_radio_answer",
        "conversational_checklist_answers",
        "conversational_text_answer",
    ),
)


def _read(source: Source) -> Iterator[ImportItem]:
    """Read data rows with the newest label of each, and with what each person labeled."""
    # The lines may be called .json as well, and so are the conversations beside them.
    names = [n for n in source.files(".jsonl") if _is_export(source, n)]
    names += [n for n in source.files(".json")[:_MOST_FILES] if _is_export(source, n)]
    if not names:
        raise ValueError("there is no export of Labelbox in it, whose rows have data_row")
    beside = {PurePosixPath(n).name: n for n in source.files(".txt", ".json")}
    for name in names:
        chosen = _project_with_labels(source, name)
        for n, row in enumerate(json_objects(source, name), 1):
            try:
                yield _Row(row, source, beside).read(chosen)
            except (KeyError, TypeError, AttributeError, ValueError) as exc:
                what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
                raise ValueError(f"{name}, line {n}: {what}") from exc


def _is_export(source: Source, name: str) -> bool:
    with source.open(name) as f:  # other files can be one object of a gigabyte
        if b'"data_row"' not in f.read(_START):
            return False
    try:
        first: Data = next(json_objects(source, name), {})
    except ValueError:
        return False
    row = first.get("data_row")
    return isinstance(row, dict) and "row_data" in row


def _project_with_labels(source: Source, name: str) -> str | None:
    """Return the id of the project with the most labels. A data row can be in several."""
    count: Counter[str] = Counter()
    for row in islice(json_objects(source, name), _LOOK_AT):
        projects = row.get("projects")
        for project_id, project in projects.items() if isinstance(projects, dict) else ():
            count[project_id] += len(project.get("labels") or [])
    return count.most_common(1)[0][0] if count else None


class _Row:
    """Turns one data row into an item with labels."""

    def __init__(self, row: Data, source: Source, beside: dict[str, str]) -> None:
        self._row, self._source = row, source
        self._about: Data = row["data_row"]
        self._media: Data = row.get("media_attributes") or {}
        self._address = str(self._about["row_data"])
        self._is_address = re.match(r"\w+://\S+$", self._address) is not None
        self._messages: dict[str, int] = {}  # their places in the conversation by id
        self._key = self._called()
        kind = str(self._media.get("mime_type") or "")
        self._is_chat = kind == _CHAT
        self._content = self._content_in(beside, is_text=kind.startswith("text/"))

    def _called(self) -> str:
        """Return the name of the file: the external id, or what else says it."""
        unique = str(self._about.get("global_key") or "")
        name = self._about.get("external_id") or (unique if PurePosixPath(unique).suffix else "")
        address = self._address.partition("?")[0] if self._is_address else ""
        return str(name or address or unique or self._about["id"])

    def _content_in(self, beside: dict[str, str], *, is_text: bool) -> Data | None:
        """Return a text or conversation that is in the export, or in a file beside it."""
        if not self._is_address and not self._is_chat:
            return {"text": self._address}
        if not is_text and not self._is_chat:
            return None
        names = [PurePosixPath(n.partition("?")[0]).name for n in (self._key, self._address)]
        file = next((beside[n] for n in names if n in beside), None)
        if file is None:
            return None
        if is_text:
            return {"text": self._source.text(file)}
        said = self._source.json(file)["messages"]
        self._messages = {str(m.get("messageId", n)): n for n, m in enumerate(said)}
        return {"messages": [_message(m) for m in said]}

    def read(self, project_id: str | None) -> ImportItem:
        """Return the item with the labels that it has in a project."""
        projects = self._row.get("projects") or {}
        project = projects.get(project_id) or {}
        for other, about in projects.items():
            for _ in about.get("labels") or [] if other != project_id else ():
                self._source.warn(
                    f"Read only the project {project.get('name') or project_id!r} of this file, "
                    f"and left out {{n labels}} of {about.get('name') or other!r}. To bring them "
                    "in too, export each project by itself"
                )
        if self._row.get("experiments"):
            self._source.warn(
                "Left out what a model run says about {n items}. Export the project instead"
            )
        made = sorted(project.get("labels") or [], key=_time_of)
        width, height = self._media.get("width"), self._media.get("height")
        # Without the file there is nothing to show, and people can add it.
        uri = self._address if self._is_address and not self._is_chat else None
        kind = str(self._media.get("mime_type") or "").partition("/")[0]
        item = ImportItem(
            PurePosixPath(self._key).name if self._is_chat and "://" in self._key else self._key,
            [],
            size=(int(width), int(height)) if width and height else None,
            content=self._content,
            uri=None if self._content else uri,
            metadata=_metadata(self._row.get("metadata_fields") or []),
            modality=Modality(kind) if kind in ("image", "video", "audio", "text") else None,
        )
        # Whoever labeled it again counts once.
        newest = {_person(m) or n: m for n, m in enumerate(made)}
        for label in sorted(newest.values(), key=_time_of):
            took = label.get("performance_details") or {}
            is_skipped = bool(took.get("skipped"))
            labels, is_unread = ([], False) if is_skipped else self._labels(label["annotations"])
            if not is_skipped:
                item.labels, item.is_unread = labels, is_unread
                item.is_checked = not labels and not is_unread
            item.everybody.append(
                ImportSet(
                    _person(label) or "",
                    labels,
                    submitted_at=moment((label.get("label_details") or {}).get("created_at")),
                    active_ms=int(1000 * (took.get("seconds_to_create") or 0)),
                    is_unread=is_unread,
                    is_skipped=is_skipped,
                )
            )
        return item

    # Labels

    def _labels(self, found: Data) -> tuple[list[ImportLabel], bool]:
        """Return what somebody labeled, and whether there was more and none could be read."""
        labels: list[ImportLabel] = []
        ids: dict[str, uuid.UUID] = {}
        left = 0
        frames = {int(n): f for n, f in (found.get("frames") or {}).items()}
        tracks = _by_id({n: f.get("objects") or {} for n, f in frames.items()})
        for one in found.get("objects") or []:
            tracks[one["feature_id"]] = {0: one}
        for feature_id, seen in tracks.items():
            first = next(iter(seen.values()))
            try:
                shapes = {n: self._shape(one) for n, one in seen.items()}
            except (KeyError, TypeError, ValueError):
                self._source.warn("Left out {n labels} of a kind that is not read from Labelbox")
                left += 1
                continue
            if None in shapes.values():
                left += 1
                continue
            attributes = {n: self._attributes(one) for n, one in seen.items()}
            kind, data = next(s for s in shapes.values() if s)
            values = attributes[next(iter(seen))]
            if frames:
                places = {n: (s[1], attributes[n]) for n, s in shapes.items() if s}
                spans = (found.get("segments") or {}).get(feature_id)
                keys = (found.get("key_frame_feature_map") or {}).get(feature_id)
                data, values = _track(places, spans, keys), {}
            ids[feature_id] = uuid.uuid4()
            labels.append(ImportLabel(_name(first), kind, data, values, id=ids[feature_id]))
        labels += self._answers(found.get("classifications") or [])
        times = {n: f.get("classifications") for n, f in frames.items()}
        times |= {
            int(n): f.get("classifications") for n, f in (found.get("timestamp") or {}).items()
        }
        labels += self._segments(times, found.get("segments") or {}, is_video=bool(frames))
        for link in found.get("relationships") or []:
            ends = link.get("unidirectional_relationship") or {}
            source, target = ids.get(ends.get("source")), ids.get(ends.get("target"))
            if source is None or target is None:
                self._source.warn("Left out {n relations} to labels that could not be read")
                left += 1
                continue
            data = {"source": str(source), "target": str(target)}
            labels.append(ImportLabel(_name(link), Kind.RELATION, data))
        return labels, bool(left) and not labels

    def _shape(self, one: Data) -> tuple[Kind, Data] | None:
        """Return the shape of an object, or None after saying why it has none."""
        if "mask" in one or "composite_mask" in one:
            self._source.warn(
                "Left out {n masks}, because the file has only their addresses, which need an API "
                "key of Labelbox. Get the pictures with it, and import them as masks"
            )
            return None
        if place := one.get("conversational_location"):
            message = self._messages.get(str(place["message_id"]))
            if self._content is None or message is None:
                self._tell_absent()
                return None
            text = self._content["messages"][message]["content"]
            return Kind.SPAN, _span(place["location"], text) | {"target": f"messages/{message}"}
        if place := one.get("location"):
            return Kind.SPAN, _span(place, (self._content or {}).get("text"))
        if "page_number" in one:
            raise ValueError("pages are not read")
        if box := one.get("bounding_box"):
            x, y, w, h = (float(box[k]) for k in ("left", "top", "width", "height"))
            return Kind.BBOX, {"x": x, "y": y, "w": w, "h": h}
        if ring := one.get("polygon"):
            return Kind.POLYGON, {"rings": [_points(ring)]}
        if line := one.get("line"):
            return Kind.POLYLINE, {"points": _points(line)}
        [at] = _points([one["point"]])
        return Kind.KEYPOINTS, {"points": {"point": [*at, 2]}}

    def _tell_absent(self) -> None:
        self._source.warn(
            "Left out {n labels} in conversations, because the file has only their addresses. Add "
            "the JSON files of the conversations to the export"
        )

    def _attributes(self, one: Data) -> Data:
        asked = self._said(one.get("classifications") or [])
        return {name: value for (name, _), (value, _) in asked.items()}

    def _answers(self, classifications: list[Data]) -> Iterator[ImportLabel]:
        for (name, message_id), (value, is_typed) in self._said(classifications).items():
            data = {"value": value}
            if message_id:
                if message_id not in self._messages:
                    self._tell_absent()
                    continue
                data["target"] = f"messages/{self._messages[message_id]}"
            yield ImportLabel(name, Kind.ANSWER, data, is_typed=is_typed)

    def _said(
        self, classifications: list[Data], about: str = ""
    ) -> dict[tuple[str, str], tuple[Any, bool]]:
        """Return the answers by question and message, also to what was asked about answers."""
        found: dict[tuple[str, str], tuple[Any, bool]] = {}

        def add(at: tuple[str, str], value: Any, *, is_typed: bool = False) -> None:
            if at in found:
                self._source.warn(
                    "Put {n answers} together with others to the same question, which was asked "
                    "about several answers"
                )
                before = found[at][0]
                many = [*(before if isinstance(before, list) else [before])]
                many += value if isinstance(value, list) else [value]
                value = list(dict.fromkeys(many))
            found[at] = value, is_typed

        for one in classifications:
            message = str(one.get("message_id") or about)
            at = _name(one), message
            for radio, checklist, text in _ANSWERS:
                chosen = [one[radio]] if one.get(radio) else one.get(checklist) or []
                names = [_name(c) for c in chosen]
                if names:
                    add(at, names[0] if one.get(radio) else names)
                if one.get(text) and one[text].get("content"):
                    add(at, str(one[text]["content"]), is_typed=True)
                inner = [c for one in chosen for c in one.get("classifications") or []]
                for each, (value, is_typed) in self._said(inner, message).items():
                    add(each, value, is_typed=is_typed)
        return found

    def _segments(
        self, times: dict[int, Any], spans: Data, *, is_video: bool
    ) -> Iterator[ImportLabel]:
        """Yield what was said about parts of a recording, in frames or in milliseconds."""
        by_id = _by_id({n: {c["feature_id"]: c for c in some or []} for n, some in times.items()})
        rate = float(self._media.get("frame_rate") or 0)
        for feature_id, seen in by_id.items():
            if is_video and not rate:
                self._source.warn(
                    "Left out {n segments}, because the file does not say the frame rate of the "
                    "video"
                )
                continue
            for start, end in spans.get(feature_id) or [[min(seen), max(seen)]]:
                one = next((c for n, c in seen.items() if start <= n <= end), None)
                if one is None:
                    continue
                if is_video:
                    start, end = (round(1000 * n / rate) for n in (start - 1, end))
                said = self._said([one])
                text = next((v for v, is_typed in said.values() if is_typed), None)
                data = {"start_ms": start, "end_ms": end} | ({"text": text} if text else {})
                values = {name: v for (name, _), (v, is_typed) in said.items() if v != text}
                yield ImportLabel(_name(one), Kind.SEGMENT, data, values)


def _by_id(frames: dict[int, Data]) -> dict[str, dict[int, Data]]:
    """Return what is in each frame by the id of what it is, in the order of the frames."""
    found: dict[str, dict[int, Data]] = {}
    for n in sorted(frames):
        for feature_id, one in frames[n].items():
            found.setdefault(feature_id, {})[n] = one
    return found


def _track(
    seen: dict[int, tuple[Data, Data]], spans: list[list[int]] | None, keys: list[int] | None
) -> Data:
    """Return a track. Between its keyframes, a file can have every frame or none."""
    keyframes: list[Data] = []
    end = max(seen)
    for start, last in sorted(spans or [[min(seen), end]]):
        here = [n for n in seen if start <= n <= last]
        if not here:
            continue
        if keyframes:
            keyframes.append(keyframes[-1] | {"frame": end, "hidden": True})
        before: Data | None = None
        for n in here:
            shape, attributes = seen[n]
            if not keys or n in keys or attributes != before:
                keyframes.append({"frame": n - 1, "shape": shape, "attributes": attributes})
            before = attributes
        end = last
    return {"keyframes": keyframes, "end_frame": end - 1}


def _span(place: Data, text: str | None) -> Data:
    """Return a range of text. The words in the file, if any, tell how its places are counted."""
    start, last, said = int(place["start"]), int(place["end"]), place.get("token")
    if text is None:
        return {"start": start, "end": start + len(said) if said else last + 1}
    if said and text[start : last + 1] != said:
        first, after = from_utf16(text, start), from_utf16(text, last + 1)
        if text[first:after] == said:
            return {"start": first, "end": after}
    return {"start": start, "end": last + 1}


def _points(given: list[Data]) -> list[list[float]]:
    return [[float(p["x"]), float(p["y"])] for p in given]


def _name(one: Data) -> str:
    return str(one.get("name") or one["value"])


def _person(label: Data) -> str | None:
    return (label.get("label_details") or {}).get("created_by")


def _time_of(label: Data) -> str:
    return str((label.get("label_details") or {}).get("created_at") or "")


def _message(message: Data) -> Data:
    who = (message.get("user") or {}).get("name")
    said = {"role": "user", "content": str(message.get("content") or "")}
    return said | ({"name": str(who)} if who else {})


def _metadata(fields: list[Data]) -> Data:
    return {
        str(f["schema_name"]): f["value"]
        for f in fields
        if f.get("schema_name") and isinstance(f.get("value"), str | int | float)
    }


register(
    Format(
        id="labelbox",
        name="Labelbox",
        description="The export of a project as JSON, with the labels of everybody: boxes, "
        "outlines, lines, points, tracks, entities and classifications. Masks are left out, "
        "because the file has only their addresses.",
        modalities=frozenset(
            {Modality.IMAGE, Modality.VIDEO, Modality.AUDIO, Modality.TEXT, Modality.CHAT}
        ),
        kinds=frozenset(set(Kind) - {Kind.MASK, Kind.CUBOID, Kind.TABLE}),
        reader=_read,
    )
)
