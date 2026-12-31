"""Amazon SageMaker Ground Truth: the output manifest of a labeling job.

Each line is that of the input with one more attribute, called as somebody chose, and what is said
about it in "<attribute>-metadata". A job that takes the output of another adds its own beside it.
"""

import re
from collections.abc import Iterator
from itertools import islice
from typing import Any, NamedTuple

from openannotate_server.formats.base import Format, ImportItem, ImportLabel, Source, register
from openannotate_server.formats.language import json_objects
from openannotate_server.labels import Kind, Modality

Data = dict[str, Any]

_LOOK_AT = 1000  # rows, as the first ones may have no label
_START = 1 << 16  # bytes
_ABOUT = "-metadata"
_BOXES, _ENTITIES = "object-detection", "text-span"
_CHOICES = ("image-classification", "text-classification")
_SEVERAL = tuple(f"{c}-multilabel" for c in _CHOICES)
_CHECKED = "label-verification"
_MASKS = "semantic-segmentation"


class _Job(NamedTuple):
    """What a labeling job says about an item."""

    name: str  # of its attribute
    kind: str
    value: Any
    about: Data


def _read(source: Source) -> Iterator[ImportItem]:
    """Read items with the labels of all jobs. An adjustment takes the place of what it changed."""
    names = source.files(".jsonl", ".json")
    # The folder of a job also has the manifests of its parts, and the answers of each worker.
    names = [n for n in names if re.search(r"(^|/)manifests/output/[^/]+$", n)] or names
    for name in names:
        with source.open(name) as f:  # other files can be one object of a gigabyte
            if b'"source' not in f.read(_START):
                raise ValueError(f"{name} is not a manifest, whose lines have source-ref or source")
        rows = islice(json_objects(source, name), _LOOK_AT)
        if not any(_has_job(row, f"{name}, line {n}") for n, row in enumerate(rows, 1)):
            raise ValueError(f"{name} has no labels of Ground Truth")
    for name in names:
        for n, row in enumerate(json_objects(source, name), 1):
            try:
                yield _item(row, source)
            except (KeyError, TypeError, AttributeError, ValueError) as exc:
                what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
                raise ValueError(f"{name}, line {n}: {what}") from exc


def _has_job(row: Data, where: str) -> bool:
    if not isinstance(row.get("source-ref", row.get("source")), str):
        raise ValueError(f"{where} has neither source-ref nor source, so it is not a manifest")
    return any(
        k.endswith(_ABOUT) and isinstance(v, dict) and "human-annotated" in v
        for k, v in row.items()
    )


def _item(row: Data, source: Source) -> ImportItem:
    jobs, others = _jobs_in(row)
    counted = _that_count(jobs, source)
    labels: list[ImportLabel] = []
    size = None
    is_unread = False
    for job in counted:
        by_model = job.about.get("human-annotated") == "no"
        found = _labels(job, source)
        is_unread |= found is None
        for label in found or []:
            label.source = "model" if by_model else None
            # That of people is 0 when there was only one of them.
            label.confidence = label.confidence if by_model else None
            labels.append(label)
        if job.kind == _BOXES and (sizes := job.value.get("image_size")):
            size = int(sizes[0]["width"]), int(sizes[0]["height"])
    address = row.get("source-ref")
    text = row.get("source")
    is_text = any(j.kind.startswith("text-") for j in counted)
    return ImportItem(
        address or _first_words(str(text)),
        labels,
        size=size,
        content=None if address else {"text": str(text)},
        uri=address,
        metadata=others,
        is_suggested=bool(labels) and all(label.source == "model" for label in labels),
        is_unread=is_unread and not labels,
        is_checked=bool(counted) and not is_unread,
        modality=Modality.TEXT if is_text else None,
    )


def _jobs_in(row: Data) -> tuple[list[_Job], Data]:
    """Return the jobs of a row, the oldest first, and what else is in it."""
    jobs = []
    others = {k: v for k, v in row.items() if k not in ("source", "source-ref")}
    for key, about in row.items():
        if (
            not key.endswith(_ABOUT)
            or not isinstance(about, dict)
            or "human-annotated" not in about
        ):
            continue
        name = key.removesuffix(_ABOUT)
        value = others.pop(name, None)
        del others[key]
        if value is not None:  # nobody labeled it in time
            kind = str(about.get("type") or "").removeprefix("groundtruth/")
            jobs.append(_Job(name, kind, value, about))
    jobs.sort(key=lambda j: str(j.about.get("creation-date") or ""))
    return jobs, {k: v for k, v in others.items() if isinstance(v, str | int | float)}


def _that_count(jobs: list[_Job], source: Source) -> list[_Job]:
    """Return the jobs without those whose labels a later one adjusted or verified again."""
    kept: list[_Job] = []
    for job in jobs:
        # What somebody said about labels is over when these are adjusted.
        is_adjusted = "adjustment-status" in job.about
        replaced = {job.kind, _CHECKED} if is_adjusted else {job.kind} & {_CHECKED}
        before, kept = kept, [k for k in kept if k.kind not in replaced]
        if len(kept) < len(before):
            source.warn("Took the last result for {n items} that several jobs worked on")
        kept.append(job)
    return kept


def _labels(job: _Job, source: Source) -> list[ImportLabel] | None:
    """Return the labels of a job, or None after saying why they cannot be read."""
    value, about = job.value, job.about
    names = about.get("class-map") or {}
    if job.kind == _BOXES:
        sure = [o.get("confidence") for o in about.get("objects") or []]
        boxes = value["annotations"]
        sure += [None] * (len(boxes) - len(sure))
        return [
            ImportLabel(
                str(names.get(str(b["class_id"]), b["class_id"])),
                Kind.BBOX,
                {"x": b["left"], "y": b["top"], "w": b["width"], "h": b["height"]},
                confidence=confidence,
            )
            for b, confidence in zip(boxes, sure, strict=False)
        ]
    if job.kind == _ENTITIES:
        found = value["annotations"]
        for label in found.get("labels") or []:
            source.classes.setdefault(str(label["label"]), None)
        entities = found["entities"]
        sure = [o.get("confidence") for o in about.get("entities") or []]
        sure += [None] * (len(entities) - len(sure))
        return [
            ImportLabel(
                str(e["label"]),
                Kind.SPAN,
                {"start": e["startOffset"], "end": e["endOffset"]},
                confidence=confidence,
            )
            for e, confidence in zip(entities, sure, strict=False)
        ]
    if job.kind in _SEVERAL:
        chosen = [str(names.get(str(i), i)) for i in value]
        return [ImportLabel(job.name, Kind.ANSWER, {"value": chosen})] if chosen else []
    if job.kind in (*_CHOICES, _CHECKED) and "class-name" in about:
        for _ in about.get("worker-feedback") or []:
            source.warn("Left out {n comments} of workers")
        chosen = str(about["class-name"])
        answer = ImportLabel(job.name, Kind.ANSWER, {"value": chosen})
        answer.confidence = about.get("confidence")
        return [answer]
    if job.kind == _MASKS:
        source.warn(
            "Left out the masks of {n images}, because the file has only their addresses in S3. "
            "Download these pictures, and import them as masks"
        )
    else:
        source.warn(f"Left out the labels of {{n items}} from a job of the kind {job.kind!r}")
    return None


def _first_words(text: str) -> str:
    """Return what to call a text, without what would make a folder or an ending of it."""
    return " ".join(re.sub(r"[./\\\x00-\x1f]", " ", text[:200]).split())[:60].strip() or "text"


register(
    Format(
        id="ground_truth",
        name="SageMaker Ground Truth",
        description="The output manifest of a labeling job: boxes, classes of images and texts, "
        "entities, and results of verification and adjustment jobs. Masks are left out, because "
        "the file has only their addresses.",
        modalities=frozenset({Modality.IMAGE, Modality.TEXT}),
        kinds=frozenset({Kind.BBOX, Kind.SPAN, Kind.ANSWER}),
        reader=_read,
    )
)
