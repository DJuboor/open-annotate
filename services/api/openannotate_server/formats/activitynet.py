"""ActivityNet: what happens when in videos, in the JSON that action detectors are trained on."""

import json
from collections.abc import Iterator
from typing import Any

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
from openannotate_server.formats.common import drop_attributes, leave_out_others, stem
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality

_SUBSETS = {"train": "training", "val": "validation", "test": "testing"}


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._classes = [c.id for c in info.schema.classes if Kind.SEGMENT in c.kinds]
        self._about = f"{info.project}, {info.name}"
        self._videos: dict[str, dict[str, Any]] = {}

    def add(self, record: Record) -> None:
        item = record.item
        leave_out_others(self._archive, record, frozenset({Kind.SEGMENT}))
        moments = [label for label in record.labels if label.kind is Kind.SEGMENT]
        moments.sort(key=lambda m: (m.data["start_ms"], m.data["end_ms"]))
        for moment in moments:
            drop_attributes(self._archive, moment)
            if moment.data.get("text"):
                self._archive.warn("Left out: a text of a moment, which ActivityNet cannot hold")
        self._videos[stem(record.name)] = {
            "duration": (item.duration_ms or 0) / 1000,
            "subset": _SUBSETS.get(record.split or "train", record.split),
            "resolution": f"{item.width or 0}x{item.height or 0}",
            "annotations": [
                {
                    "segment": [m.data["start_ms"] / 1000, m.data["end_ms"] / 1000],
                    "label": self._names.get(m.class_id, m.class_id),
                }
                for m in moments
            ],
        }

    def finish(self) -> None:
        root = {"parentName": None, "nodeName": "Root", "nodeId": 0, "parentId": None}
        classes = [
            {"parentName": "Root", "nodeName": self._names[id_], "nodeId": n, "parentId": 0}
            for n, id_ in enumerate(self._classes, 1)
        ]
        found = {
            "version": self._about,
            "taxonomy": [root, *classes],
            "database": self._videos,
        }
        self._archive.write("activitynet.json", found)


def _read(source: Source) -> Iterator[ImportItem]:
    """Read a ground truth, with its "database", or what a detector found, with its "results"."""
    is_found = False
    for name in source.files(".json"):
        content = json.loads(source.text(name))
        for part in ("database", "results"):
            videos = content.get(part) if isinstance(content, dict) else None
            if not isinstance(videos, dict):
                continue
            is_found = True
            for key, video in videos.items():
                moments = video["annotations"] if part == "database" else video
                labels = [m for moment in moments if (m := _moment(source, moment))]
                yield ImportItem(key, labels, is_suggested=part == "results")
    if not is_found:
        raise ValueError('there is no "database" or "results" with videos in it')


def _moment(source: Source, moment: dict[str, Any]) -> ImportLabel | None:
    start, end = (float(seconds) * 1000 for seconds in moment["segment"])
    is_exact = source.modality is Modality.SERIES
    start, end = (round(ms, 3) if is_exact else round(ms) for ms in (start, end))
    if end < start or (end == start and not is_exact):
        source.warn("Left out {n moments} that end before they start")
        return None
    score = moment.get("score")
    return ImportLabel(
        str(moment["label"]),
        Kind.SEGMENT,
        {"start_ms": max(start, 0), "end_ms": end},
        # Some detectors write scores that are no probabilities.
        confidence=score if score is not None and 0 <= score <= 1 else None,
    )


register(
    Format(
        id="activitynet",
        name="ActivityNet",
        description="For finding what happens in videos and measurements, and when.",
        modalities=frozenset({Modality.VIDEO, Modality.SERIES}),
        kinds=frozenset({Kind.SEGMENT}),
        writer=_Writer,
        reader=_read,
        how_to_load=(
            "activitynet.json is the ground truth that ActivityNet's own scorer and OpenTAD read.\n"
            '"database" has every video by its name, with its length in seconds, its subset\n'
            "(training, validation or testing) and its moments:\n\n"
            "    import json\n\n"
            '    videos = json.load(open("activitynet.json"))["database"]\n'
            "    for name, video in videos.items():\n"
            '        for moment in video["annotations"]:\n'
            '            print(name, moment["label"], *moment["segment"])'
        ),
    )
)
