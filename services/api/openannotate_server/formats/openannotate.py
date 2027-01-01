"""Our own format: one JSON object per item and line, with everything there is to know."""

import json
import uuid
from collections.abc import Iterator, Sequence
from typing import Any

from pydantic import TypeAdapter

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    ImportSet,
    Record,
    Source,
    moment,
    register,
)
from openannotate_server.labels import Kind, Modality, Turn
from openannotate_server.response_order import letters_of


def _label(label: ExportLabel) -> dict[str, Any]:
    return {
        "id": str(label.id),
        "class_id": label.class_id,
        "kind": label.kind,
        "data": label.data,
        "attributes": label.attributes,
        "source": label.source,
        "confidence": label.confidence,
        "edited": label.edited,
    }


def _labels(labels: Sequence[ExportLabel]) -> list[dict[str, Any]]:
    return [_label(x) for x in labels]


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._lines = archive.open("labels.jsonl")
        archive.write("schema.json", info.schema.model_dump(mode="json", exclude_none=True))
        about = {
            "format": "openannotate/1",
            "project": info.project,
            "name": info.name,
            "created_at": info.created_at,
            "schema_version": info.schema_version,
            "splits": list(info.splits),
            "keep_together": info.keep_together,
            "canary": info.canary,
        }
        if info.talk:
            about["talk"] = info.talk
        archive.write("export.json", about)

    def add(self, record: Record) -> None:
        item = record.item
        line: dict[str, Any] = {
            "key": item.key,
            "split": record.split,
            "item": {
                "id": str(item.id),
                "modality": item.modality,
                "media_type": item.media_type,
                "uri": item.uri,
                "content": item.content,
                "width": item.width,
                "height": item.height,
                "duration_ms": item.duration_ms,
                "fps": item.fps,
                "frame_count": item.frame_count,
                "page_count": item.page_count,
                "metadata": item.metadata,
                "tags": item.tags,
            },
            "task_id": str(record.task_id) if record.task_id else None,
            "agreement": record.agreement,
            "completed_at": record.completed_at,
            "finished_by": record.finished_by,
            "labels": _labels(record.labels),
        }
        if record.turns is not None:
            line["turns"] = record.turns
        if item.poses is not None:
            line["item"]["poses"] = item.poses[:, :3].round(6).tolist()
        if record.task_id and (letters := letters_of(record.task_id, item.content)):
            line["letters"] = letters
        if record.media_path:
            line["file"] = record.media_path
        if record.canary:
            line["canary"] = record.canary
        if record.everybody:
            line["label_sets"] = [
                {
                    "stage": s.stage,
                    "user": s.user,
                    "origin": s.origin,
                    "is_final": s.is_final,
                    "active_ms": s.active_ms,
                    "submitted_at": s.submitted_at,
                    "labels": _labels(s.labels),
                }
                | ({"turns": s.turns} if s.turns is not None else {})
                | ({"is_skipped": True} if s.is_skipped else {})
                for s in record.everybody
            ]
        self._lines.write(json.dumps(line, ensure_ascii=False).encode() + b"\n")

    def finish(self) -> None:
        """Everything is written already."""


def _read_labels(labels: list[dict[str, Any]]) -> list[ImportLabel]:
    return [
        ImportLabel(
            class_name=x["class_id"],
            kind=Kind(x["kind"]),
            data=x["data"],
            attributes=x.get("attributes") or {},
            confidence=x.get("confidence"),
            id=uuid.UUID(x["id"]) if x.get("id") else None,
            source=x.get("source"),
            edited=bool(x.get("edited")),
        )
        for x in labels
    ]


_TURNS = TypeAdapter(list[Turn] | None)


def _read_turns(turns: Any) -> list[dict[str, Any]] | None:
    return _TURNS.dump_python(_TURNS.validate_python(turns), mode="json")


def _read_sets(sets: list[dict[str, Any]]) -> list[ImportSet]:
    """Return what everybody said. Work of nobody is called after where it came from."""
    was_reviewed = any(s.get("stage") == "review" for s in sets)
    return [
        ImportSet(
            who=str(s.get("user") or s.get("origin") or ""),
            labels=_read_labels(s["labels"]),
            stage=str(s.get("stage") or "annotate"),
            submitted_at=moment(s.get("submitted_at")),
            active_ms=int(s.get("active_ms") or 0),
            is_final=was_reviewed and bool(s.get("is_final")),
            turns=_read_turns(s.get("turns")),
            is_skipped=bool(s.get("is_skipped")),
            by_person=bool(s.get("user")),
        )
        for s in sets
    ]


def _read(source: Source) -> Iterator[ImportItem]:
    names = source.files(".jsonl", ".ndjson")
    if not names:
        raise ValueError("there is no .jsonl file in it")
    for name in names:
        for n, text in enumerate(source.lines(name), 1):
            try:
                line = json.loads(text)
                item = line.get("item") or {}
                yield ImportItem(
                    line["key"],
                    _read_labels(line["labels"]),
                    content=item.get("content"),
                    uri=item.get("uri"),
                    file=line.get("file"),
                    metadata=item.get("metadata") or {},
                    tags=item.get("tags") or [],
                    everybody=_read_sets(line.get("label_sets") or []),
                    turns=_read_turns(line.get("turns")),
                )
            except (KeyError, TypeError, AttributeError, ValueError) as exc:
                what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
                raise ValueError(f"{name}, line {n}: {what}") from exc


register(
    Format(
        id="openannotate",
        name="OpenAnnotate JSON Lines",
        description="Everything, for every kind of data. Importing it gives back the same labels.",
        modalities=frozenset(Modality),
        kinds=frozenset(Kind),
        writer=_Writer,
        reader=_read,
        lossless=True,
        holds_everybody=True,
        holds_turns=True,
        how_to_load=(
            "labels.jsonl has one JSON object per item: its key, the item itself and its final\n"
            "labels. With everybody's labels, label_sets holds what each person or model made.\n"
            "One with is_skipped is of somebody who opened the item and did not label it.\n"
            "schema.json is the label schema and says what class ids mean.\n\n"
            "The keyframes of a cuboid in a drive are in the coordinates of their own scan. poses\n"
            "has 3 rows of 4 numbers for each scan, which lead from there into the first scan.\n"
            "Between two keyframes a cuboid moves evenly in the first scan. The KITTI format has\n"
            "the cuboid of every scan ready to use.\n\n"
            "Where people talked with models, turns has what they wrote, what every model\n"
            "answered and which answer they went on with. A label with the target turns/0 is\n"
            "about the first turn, and one with turns/0/responses/a about the answer a in it.\n\n"
            "    import json\n"
            '    with open("labels.jsonl", encoding="utf-8") as lines:\n'
            "        records = [json.loads(line) for line in lines]\n\n"
            "    import pandas\n"
            '    table = pandas.read_json("labels.jsonl", lines=True)'
        ),
    )
)
