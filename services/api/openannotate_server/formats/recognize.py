"""Telling which format a file is in, so that nobody has to know."""

import json
from collections.abc import Collection

from openannotate_server.formats.base import FORMATS, Format, Source
from openannotate_server.formats.class_folders import has_only_files
from openannotate_server.formats.language import json_objects
from openannotate_server.labels import Modality

# From the ones that are easy to tell to those whose readers accept almost anything.
_ORDER = (
    "nifti",
    "dicom_seg",
    "lerobot",
    "nuscenes",
    "openannotate",
    "geojson",
    "label_studio",
    "labelbox",
    "ground_truth",
    "argilla",
    "nemo",
    "activitynet",
    "pubtables",  # which is COCO as well, or Pascal VOC
    "html_tables",
    "coco_panoptic",
    "masks",
    "trl_preference",
    "trl_process",
    "trl_kto",
    "healthbench",
    "coco",
    "cvat",
    "voc",
    "labelme",
    "brat",
    "whisper",
    "ner_jsonl",
    "prodigy",
    "doccano",
    "via",
    "csv",
    "imagefolder",
    "rttm",
    "ctm",
    "textgrid",
    "elan",
    "webvtt",
    "srt",
    "mot",
    "davis",
    "kitti",
    "sound_events",
    "transcripts",
    "yolo",
    "conll",
    # Of time series, which none of those before are for.
    "events",
    "classification",  # and tables that others made, which are read by what is in their columns
    "rows",
    "edf",
    "wfdb",
    # When nothing in a file is about what else is in it.
    "class_folders",
)
_ONLY_PRODIGY = {"_input_hash", "_task_hash", "_view_id", "spans", "accept", "audio_spans"}
_ONLY_PRODIGY |= {"answer", "options"}


def recognize(source: Source, modalities: Collection[Modality] = tuple(Modality)) -> Format:
    """Return the format of a file that holds labels for one of these kinds of data.

    Raises:
        ValueError: If it is in none of them, with what may be wrong.
    """
    first = _first_row(source)
    if {"annotation_id", "annotator"} <= first.keys():
        raise ValueError(
            "This is JSON-MIN from Label Studio, which leaves out how labels belong together. "
            "Export the project as JSON instead"
        )
    names = []
    for format_id in _ORDER:
        chosen = FORMATS[format_id]
        if not chosen.modalities.intersection(modalities):
            continue
        names.append(chosen.name)
        if format_id == "prodigy" and not _ONLY_PRODIGY & first.keys():
            continue
        assert chosen.reader is not None
        try:
            found = next(chosen.reader(source), None)
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            found = None
        source.warnings.clear()
        source.classes.clear()
        if found is not None:
            return chosen
    if source.files() == source.files(".csv", ".tsv", ".xlsx", ".xls", ".ods", ".parquet"):
        raise ValueError(
            "No labels were found in this table. One column has to say what a row is about, by its "
            "file name, id or text, and another what the label is: a class, an answer, or the "
            "corners of a box"
        )
    if has_only_files(source):
        raise ValueError(
            "These are only pictures or the like. Add the file with the labels as well. If they "
            "are masks, add the photos that they belong to. If each folder is a class, it takes "
            "two folders with two files or more each"
        )
    raise ValueError(
        f"This file is in none of the formats that can be read here: {', '.join(names)}"
    )


def _first_row(source: Source) -> dict[str, object]:
    """Return the first object of the first JSON file, or nothing."""
    for name in source.files(".json", ".jsonl")[:1]:
        try:
            return next(json_objects(source, name), {})
        except (ValueError, json.JSONDecodeError):
            return {}
    return {}
