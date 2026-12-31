"""Prodigy: the tasks that "prodigy db-out" writes and "prodigy db-in" reads, as JSON Lines."""

import re
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterator
from itertools import islice
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    ImportItem,
    ImportLabel,
    ImportSet,
    Record,
    Source,
    moment,
    register,
)
from openannotate_server.formats.common import leave_out_others
from openannotate_server.formats.language import (
    answers_of,
    json_objects,
    key_of,
    labeled_texts,
    new_in,
    part_of,
    split_of,
    write_line,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.formats.spans import words_of
from openannotate_server.labels import Kind, Modality

_TIMED = {Modality.AUDIO: "audio", Modality.VIDEO: "video"}
_UNNAMED = re.compile(r"\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d$")
_PREVIEW_ROWS = 1000  # how far a preview looks for other answers to the same item
_KINDS = frozenset({Kind.SPAN, Kind.RELATION, Kind.SEGMENT, Kind.ANSWER})


class _Prodigy:
    """Writes one task per text, or per audio or video file."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        schema = info.schema
        self._names = unique_names(schema.classes) | unique_names(schema.relations)
        asked = [
            q for q in schema.questions if q.scope == "item" and q.type in ("select", "multiselect")
        ]
        self._question = asked[0] if asked else None
        self._options = unique_names(self._question.options) if self._question else {}

    def add(self, record: Record) -> None:
        leave_out_others(self._archive, record, _KINDS)
        choice = self._choice(record)
        file = f"{split_of(record)}.jsonl"
        if record.item.modality in _TIMED:
            address = record.media_path or record.item.uri
            row = {_TIMED[record.item.modality]: address, "audio_spans": self._segments(record)}
            write_line(self._archive, file, row | choice | _meta(record.item.key))
            return
        relations = [label for label in record.labels if label.kind is Kind.RELATION]
        placed = 0
        for target, text, labels in labeled_texts(record, self._archive):
            tokens, found = words_of(record, target, text, labels, self._archive)
            spans = {}
            for first, last, label in found:
                spans[str(label.id)] = {
                    "start": label.data["start"],
                    "end": label.data["end"],
                    "token_start": first,
                    "token_end": last,
                    "label": self._names.get(label.class_id, label.class_id),
                }
            row = {
                "text": text,
                "tokens": [
                    {
                        "text": text[a:b],
                        "start": a,
                        "end": b,
                        "id": n,
                        "ws": text[b : b + 1].isspace(),
                    }
                    for n, (a, b) in enumerate(tokens)
                ],
                "spans": list(spans.values()),
            }
            links = [
                _link(spans[r.data["source"]], spans[r.data["target"]], self._names[r.class_id])
                for r in relations
                if r.data["source"] in spans and r.data["target"] in spans
            ]
            if links:
                row["relations"] = links
            placed += len(links)
            write_line(self._archive, file, row | choice | _meta(key_of(record, target)))
        for _ in range(len(relations) - placed):
            self._archive.leave_out(
                "Left out: a relation between labels that are not in the same text"
            )

    def _segments(self, record: Record) -> list[dict[str, Any]]:
        found = []
        for label in record.labels:
            if label.kind is not Kind.SEGMENT:
                continue
            start, end = label.data["start_ms"] / 1000, label.data["end_ms"] / 1000
            span = {"start": start, "end": end, "label": self._names.get(label.class_id)}
            if label.data.get("text"):
                span["text"] = label.data["text"]
            found.append(span)
        return sorted(found, key=lambda s: (s["start"], s["end"]))

    def _choice(self, record: Record) -> dict[str, Any]:
        """Return the answer to the first question with options, as the choice interface has it."""
        for label in record.labels:
            if label.kind is Kind.ANSWER and (
                self._question is None or label.class_id != self._question.id
            ):
                self._archive.leave_out(
                    f"Left out: an answer to {label.class_id}. Prodigy has one question",
                    is_answer=True,
                )
        if self._question is None:
            return {}
        value = answers_of(record).get((self._question.id, None), {}).get("value")
        chosen = value if isinstance(value, list) else [value] if value is not None else []
        options = [{"id": i, "text": name} for i, name in self._options.items()]
        return {"options": options, "accept": chosen}

    def finish(self) -> None:
        """Nothing is left to write."""


def _meta(key: str) -> dict[str, Any]:
    return {"answer": "accept", "meta": {"key": key}}


def _link(head: dict[str, Any], child: dict[str, Any], name: str) -> dict[str, Any]:
    """Return a relation. Prodigy attaches it to the last word of each span."""
    return {
        "head": head["token_end"],
        "child": child["token_end"],
        "head_span": head,
        "child_span": child,
        "label": name,
    }


def _read(source: Source) -> Iterator[ImportItem]:
    """Read the tasks that were accepted. The labels of an item are those of the newest person.

    One person can have several tasks for an item, such as one for each suggested label. These
    belong together, but the answers of different people do not. The tasks of an item can be far
    apart in the file, so they are counted first and kept until the last one is there.
    """
    ahead = islice(_accepted(source), _PREVIEW_ROWS if source.is_preview else None)
    missing = Counter(key for key, _ in ahead)
    source.warnings.clear()  # they come again below
    waiting: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for key, row in _accepted(source):
        waiting[key].append(row)
        missing[key] -= 1
        if missing[key] <= 0:
            yield _item(key, waiting.pop(key), source)


def _item(key: str, rows: list[dict[str, Any]], source: Source) -> ImportItem:
    """Return an item with all tasks about it."""
    by_person: dict[str, ImportSet] = {}
    newest, at = None, 0.0
    unnamed: list[ImportLabel] = []
    texts: dict[str | None, str] = {}  # of the parts of a chat
    for row in rows:
        labels, person, time = _labels(row, source), _person(row), row.get("_timestamp") or 0
        if part := row.get("part"):
            texts[part] = row["text"]
            for label in labels:
                if label.kind is Kind.SPAN:
                    label.data["target"] = part
        if person is None:
            unnamed += new_in(labels, unnamed)
            continue
        made = by_person.setdefault(person, ImportSet(person, []))
        made.labels += new_in(labels, made.labels)
        made.submitted_at = moment(row.get("_timestamp")) or made.submitted_at
        if newest is None or (time, person) >= (at, newest):
            newest, at = person, time
    row = rows[0]
    file, meta = _file(row), row.get("meta") or {}
    size = (row["width"], row["height"]) if row.get("width") and row.get("height") else None
    return ImportItem(
        key,
        [*unnamed, *(by_person[newest].labels if newest else [])],
        size=size,
        content=None if file or texts else {"text": row["text"]},
        texts=texts or None,
        uri=file if isinstance(file, str) and "://" in file else None,
        metadata={k: v for k, v in meta.items() if k != "key"},
        everybody=list(by_person.values()),
    )


def _file(row: dict[str, Any]) -> Any:
    return row.get("audio") or row.get("video") or row.get("image")


def _person(row: dict[str, Any]) -> str | None:
    """Return who answered. Sessions without a name are called after the time they began."""
    name = str(row.get("_annotator_id") or row.get("_session_id") or "")
    return None if not name or _UNNAMED.search(name) else name


def _accepted(source: Source) -> Iterator[tuple[str, dict[str, Any]]]:
    """Yield the tasks that were accepted, with the keys of their items."""
    for name in source.files(".jsonl", ".json"):
        for n, row in enumerate(json_objects(source, name), 1):
            file = _file(row)
            if not isinstance(row.get("text"), str) and not isinstance(file, str):
                raise ValueError(f"{name}: row {n} has no text or file, so it is not from Prodigy")
            if row.get("answer", "accept") != "accept":
                source.warn("Left out: a task that was rejected or ignored")
                continue
            key = (row.get("meta") or {}).get("key") or (row.get("path") or file if file else None)
            if not key or str(key).startswith("data:"):
                key = str(row.get("id") or row.get("_input_hash") or n)
            of, part = part_of(source, str(key))
            yield of, row | {"part": part}


def _labels(row: dict[str, Any], source: Source) -> list[ImportLabel]:
    labels: list[ImportLabel] = []
    ids: dict[tuple[int, int], uuid.UUID] = {}
    for span in row.get("spans") or []:
        if "points" in span or "x" in span:
            labels.append(_shape(span))
            continue
        at = (span["start"], span["end"])
        ids[at] = uuid.uuid4()
        data = {"start": at[0], "end": at[1]}
        labels.append(ImportLabel(str(span["label"]), Kind.SPAN, data, id=ids[at]))
    for relation in row.get("relations") or []:
        ends = []
        for side in ("head_span", "child_span"):
            span = relation.get(side) or {}
            ends.append(ids.get((span.get("start"), span.get("end"))))
        if None in ends:
            source.warn("Left out: a relation between words that have no label")
            continue
        data = {"source": str(ends[0]), "target": str(ends[1])}
        labels.append(ImportLabel(str(relation["label"]), Kind.RELATION, data))
    for span in row.get("audio_spans") or []:
        data = {"start_ms": round(span["start"] * 1000), "end_ms": round(span["end"] * 1000)}
        if span.get("text"):
            data["text"] = span["text"]
        labels.append(ImportLabel(str(span.get("label")), Kind.SEGMENT, data))
    chosen = row.get("accept")
    if isinstance(chosen, list) and chosen:
        # Options may be numbered, and only their text says what they mean then.
        texts = {o["id"]: o["text"] for o in row.get("options") or [] if o.get("text")}
        value = [texts.get(c, c) if isinstance(c, int) else c for c in chosen]
        labels.append(ImportLabel("accept", Kind.ANSWER, {"value": value}))
    elif isinstance(row.get("label"), str):
        labels.append(ImportLabel("label", Kind.ANSWER, {"value": row["label"]}))
    for typed in ("transcript", "user_input"):
        if isinstance(row.get(typed), str) and row[typed].strip():
            labels.append(ImportLabel(typed, Kind.ANSWER, {"value": row[typed]}, is_typed=True))
    return labels


def _shape(span: dict[str, Any]) -> ImportLabel:
    """Return a box or outline that was drawn on an image."""
    name = str(span.get("label"))
    if span.get("type") == "rect" or "points" not in span:
        data = {"x": span["x"], "y": span["y"], "w": span["width"], "h": span["height"]}
        return ImportLabel(name, Kind.BBOX, data)
    return ImportLabel(name, Kind.POLYGON, {"rings": [span["points"]]})


register(
    Format(
        id="prodigy",
        name="Prodigy",
        description="Tasks as JSON Lines, with spans, relations, audio spans and the answer to the "
        "first question with options. Importing also reads boxes and outlines on images.",
        modalities=frozenset({Modality.TEXT, Modality.CHAT, Modality.AUDIO, Modality.VIDEO}),
        kinds=_KINDS,
        writer=_Prodigy,
        reader=_read,
        how_to_load="    prodigy db-in name_of_your_dataset train.jsonl",
    )
)
