"""doccano: JSON Lines in the shape of its project types, which it imports and exports.

A project in doccano labels spans, or classifies, or links spans, or classifies and labels spans.
The label schema decides which of these an export is for.
"""

import uuid
from collections.abc import Iterator
from itertools import islice
from pathlib import PurePosixPath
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
    register,
)
from openannotate_server.formats.common import drop_attributes, leave_out_others
from openannotate_server.formats.language import (
    json_objects,
    key_of,
    labeled_texts,
    part_of,
    parts_together,
    split_of,
    write_line,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality

_KINDS = frozenset({Kind.SPAN, Kind.RELATION, Kind.ANSWER})
_LOOK_AT = 1000  # texts of each file, to see whether several files are about the same ones


class _Doccano:
    """Writes one object per text."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        schema = info.schema
        self._names = unique_names(schema.classes) | unique_names(schema.relations)
        self._options = {
            q.id: unique_names(q.options) for q in schema.questions if q.scope == "item"
        }
        spans, choices = bool(schema.classes), any(self._options.values())
        self._shape = (
            "relations"
            if schema.relations
            else "both"
            if spans and choices
            else "spans"
            if spans
            else "choices"
        )
        if len(self._options) > 1 and self._shape != "relations":
            archive.warn(
                "doccano has one list of labels per text, so the answers to all questions share it"
            )
        self._count = 0

    def add(self, record: Record) -> None:
        leave_out_others(self._archive, record, _KINDS)
        chosen = self._chosen(record)
        relations = [label for label in record.labels if label.kind is Kind.RELATION]
        placed = 0
        for target, text, spans in labeled_texts(record, self._archive):
            for span in spans:
                drop_attributes(self._archive, span)
            entities = [
                [s.data["start"], s.data["end"], self._names.get(s.class_id, s.class_id)]
                for s in spans
            ]
            self._count += 1
            row: dict[str, Any] = {"id": self._count, "text": text}
            if self._shape == "relations":
                index = {str(s.id): n for n, s in enumerate(spans, 1)}
                links = [
                    (index.get(str(r.data["source"])), index.get(str(r.data["target"])), r.class_id)
                    for r in relations
                ]
                links = [link for link in links if link[0] and link[1]]
                placed += len(links)
                row["entities"] = [
                    {"id": n, "label": name, "start_offset": start, "end_offset": end}
                    for n, (start, end, name) in enumerate(entities, 1)
                ]
                row["relations"] = [
                    {"id": n, "from_id": a, "to_id": b, "type": self._names.get(name, name)}
                    for n, (a, b, name) in enumerate(links, 1)
                ]
            elif self._shape == "both":
                row |= {"entities": entities, "cats": chosen}
            else:
                row["label"] = entities if self._shape == "spans" else chosen
            row["key"] = key_of(record, target)
            write_line(self._archive, f"{split_of(record)}.jsonl", row)
        for _ in range(len(relations) - placed):
            self._archive.leave_out(
                "Left out: a relation between labels that are not in the same text"
            )

    def _chosen(self, record: Record) -> list[str]:
        """Return the names of the options that were chosen for the whole text."""
        found: list[str] = []
        for label in record.labels:
            if label.kind is not Kind.ANSWER:
                continue
            names = self._options.get(label.class_id)
            if not names or self._shape in ("relations", "spans"):
                self._archive.leave_out(
                    f"Left out: an answer to {label.class_id}, which doccano has no place for",
                    is_answer=True,
                )
                continue
            value = label.data["value"]
            found += [names.get(v, v) for v in (value if isinstance(value, list) else [value])]
        # Two questions can have options of the same name, and doccano refuses repeats.
        return list(dict.fromkeys(found))

    def finish(self) -> None:
        """Nothing is left to write."""


_OURS = {"text", "data", "key", "id", "doc_id", "label", "labels", "entities", "relations", "cats"}
_OURS |= {"Comments", "annotations"}
_LABELS = ("label", "labels", "entities", "annotations")
_SAYS = {*_LABELS, "cats", "relations", "Comments"}


def _read(source: Source) -> Iterator[ImportItem]:
    """Read exports of every project type for text, of old and new versions.

    Unless people work together on the same labels, doccano writes one file for each of them,
    called after their user name. Then the same texts are in several files.
    """
    names = source.files(".jsonl", ".json")
    if not _one_file_each(source, names):
        for name in names:
            yield from parts_together(_items(source, name))
        return
    found: dict[str, ImportItem] = {}
    for name in names:
        who = PurePosixPath(name).stem
        for item in parts_together(_items(source, name)):
            said = ImportSet(who, item.labels, is_unread=item.is_unread)
            known = found.setdefault(item.key, item)
            known.everybody.append(said)
            if known.texts and item.texts:
                known.texts |= item.texts
    yield from found.values()


def _one_file_each(source: Source, names: list[str]) -> bool:
    """Return whether the files hold the same texts, and not the parts of one dataset."""
    seen: set[tuple[str, str]] = set()
    for name in names if len(names) > 1 else ():
        texts = islice(_rows(source, name), _LOOK_AT)
        here = {(key, row.get("text", row.get("data"))) for key, row in texts}
        if seen & here:
            return True
        seen |= here
    return False


def _rows(source: Source, name: str) -> Iterator[tuple[str, dict[str, Any]]]:
    for n, row in enumerate(json_objects(source, name), 1):
        if not isinstance(row.get("text", row.get("data")), str):
            raise ValueError(f"{name}: row {n} has no text, so it is not from doccano")
        has_others = bool(row.keys() - _OURS) and not _SAYS & row.keys()
        if has_others or isinstance(row.get("cats"), dict):
            raise ValueError(f"{name}: row {n} has no labels in the shape of doccano")
        yield str(row.get("key") or row.get("id") or row.get("doc_id") or n), row


def _items(source: Source, name: str) -> Iterator[ImportItem]:
    for key, row in _rows(source, name):
        about = {k: v for k, v in row.items() if k not in _OURS and v not in (None, [], {})}
        text, labels = row.get("text", row.get("data")), _labels(row, source)
        is_unread = not labels and any(row.get(k) for k in _LABELS)
        of, part = part_of(source, key)
        if part is None:
            content = {"text": text}
            yield ImportItem(key, labels, content=content, metadata=about, is_unread=is_unread)
            continue
        for label in labels:
            if label.kind is Kind.SPAN:
                label.data["target"] = part
        yield ImportItem(of, labels, texts={part: text}, is_unread=is_unread)


def _labels(row: dict[str, Any], source: Source) -> list[ImportLabel]:
    given = row.get("label") if row.get("label") is not None else row.get("labels")
    given = given if isinstance(given, list) else [given] if given else []
    entities = [*(row.get("entities") or []), *(g for g in given if isinstance(g, list | dict))]
    chosen = [*(row.get("cats") or []), *(g for g in given if not isinstance(g, list | dict))]
    labels: list[ImportLabel] = []
    ids: dict[Any, uuid.UUID] = {}
    for _ in row.get("annotations") or []:
        source.warn(
            "Left out {n labels}, because the file has numbers in place of their names. Export "
            "from doccano as JSONL(Text label)"
        )
    for _ in row.get("Comments") or []:
        source.warn("Left out {n comments}")
    for entity in entities:
        if isinstance(entity, dict):
            start, end = entity["start_offset"], entity["end_offset"]
            name = entity.get("label")
        else:
            start, end, name = entity
        if end <= start:
            source.warn("Left out: an empty text label")
            continue
        label = ImportLabel(str(name), Kind.SPAN, {"start": start, "end": end}, id=uuid.uuid4())
        if isinstance(entity, dict) and label.id:
            ids[entity.get("id")] = label.id
        labels.append(label)
    for relation in row.get("relations") or []:
        ends = ids.get(relation["from_id"]), ids.get(relation["to_id"])
        if None in ends:
            source.warn("Left out: a relation to a label that is not in the file")
            continue
        data = {"source": str(ends[0]), "target": str(ends[1])}
        labels.append(ImportLabel(str(relation["type"]), Kind.RELATION, data))
    if chosen:
        labels.append(ImportLabel("label", Kind.ANSWER, {"value": [str(c) for c in chosen]}))
    return labels


register(
    Format(
        id="doccano",
        name="doccano",
        description="JSON Lines for doccano projects that label sequences, classify text or link "
        "entities. When importing categories, the question that has these options is used. "
        "A ZIP with one file per user keeps apart what each of them said.",
        modalities=frozenset({Modality.TEXT, Modality.CHAT}),
        kinds=_KINDS,
        writer=_Doccano,
        reader=_read,
    )
)
