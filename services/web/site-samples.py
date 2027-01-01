"""Prepares what the public site needs in .site: the samples, the model, and what things cost.

    cd services/api && uv run python ../web/site-samples.py

Samples go through the functions of the server that measure files and check labels, and come out
in the shapes of its API, so the demo opens exactly what an installation would send.
"""

import asyncio
import json
import runpy
import shutil
import sys
import tempfile
import uuid
from pathlib import Path
from typing import Any

from openannotate_server import media, model_files
from openannotate_server.api.projects import ProjectDetail
from openannotate_server.api.tasks import AnnotationOut, ItemView, ProjectInfo, TaskInfo, WorkInfo
from openannotate_server.api.tasks import Workspace as TaskWorkspace
from openannotate_server.items import media_type_of
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.models import AssignmentState, ItemState, Stage, TaskState
from openannotate_server.response_order import order_of
from openannotate_server.samples import FOLDER, IDS, Sample, SampleItem, sample

HERE = Path(__file__).resolve().parent
OUT = HERE / ".site"
COST = HERE.parents[1] / "infrastructure" / "cost" / "cost.py"
NAMESPACE = uuid.UUID("6f1c1a52-3f0e-4c19-9a0b-0d9f6c1f2f10")
# The items of each sample, the one people see first in front.
SHOWN = {
    "street": ["fishing-boats-sopot.jpg", "bus-mainz.jpg", "motorway-groningen.jpg"],
    "assistant-pairs": ["train-speed", "fridge-chicken", "late-invoice-email", "tenant-repairs"],
    "rubric": ["chlorine-toilet", "statistics-p-value", "child-fever"],
    "agent-traces": ["disk-full-cleanup", "damaged-lamp-refund"],
    "news": ["chip-lawsuit", "battery-plant", "youth-orchestra"],
    "invoices": ["atelier-roussin.pdf", "brindle-event-hire.pdf"],
    "crossing": ["ships-on-the-rhine.mp4", "crosswalk.mp4"],
    "voices": ["fire-at-the-haystack.mp3", "barber-in-a-hurry.mp3"],
    "heartbeats": ["ecg-119.hea", "ecg-223.hea"],
    "organs": ["abdomen-2.nii.gz", "abdomen-1.nii.gz"],
    "lidar": ["street-1.laz", "street-2.laz"],
}
# The class of what is to see in it comes first.
FIRST = {
    "fishing-boats-sopot.jpg": "boat",
    "bus-mainz.jpg": "bus",
    "motorway-groningen.jpg": "car",
    "ships-on-the-rhine.mp4": "ship",
    "ecg-119.hea": "ventricular_premature",
    "ecg-223.hea": "ventricular_premature",
}


def _id(*name: str) -> uuid.UUID:
    return uuid.uuid5(NAMESPACE, "/".join(name))


async def _measured(modality: Modality, path: Path, folder: Path) -> tuple[dict[str, Any], dict]:
    media_type = media_type_of(path.name) or "application/octet-stream"
    if modality == Modality.VIDEO:
        found = await media.measure_video(f"file:{path}", media_type, folder)
    elif modality == Modality.AUDIO:
        found = await media.measure_audio(f"file:{path}", media_type, folder)
    elif modality == Modality.VOLUME:
        found = media.measure_volume(path, folder)
    else:
        found = media._MEASURE[modality](path, media_type, folder)
    return found.values, found.files


async def _item(sample_id: str, chosen: Sample, item: SampleItem) -> ItemView:
    """Return the item as the server sends it, and copy its files."""
    url = peaks = None
    values: dict[str, Any] = {}
    if item.file:
        path = FOLDER / sample_id / item.file
        name = f"samples/{sample_id}-{path.stem}"
        with tempfile.TemporaryDirectory() as folder:
            values, files = await _measured(chosen.modality, path, Path(folder))
            shown = files.get("view_key", path)
            url = f"{name}{shown.suffix}"
            shutil.copy(shown, OUT / url)
            if "peaks_key" in files:
                peaks = f"{name}-peaks.bin"
                shutil.copy(files["peaks_key"], OUT / peaks)
    metadata = (item.source.model_dump() if item.source else {}) | values.pop("metadata", {})
    keep = ItemView.model_fields.keys() & values.keys()
    empty = dict.fromkeys(("width", "height", "duration_ms", "fps", "frame_count", "page_count"))
    return ItemView(
        id=_id(sample_id, item.key),
        key=item.key,
        modality=chosen.modality,
        media_type=media_type_of(item.file or "") or "application/json",
        url=url,
        peaks_url=peaks,
        metadata=metadata,
        state=ItemState.READY,
        **(empty | {"content": item.content} | {k: values[k] for k in keep}),
    )


def _schema(chosen: Sample, item: SampleItem) -> LabelSchema:
    schema = chosen.label_schema.model_copy(deep=True)
    if first := FIRST.get(item.key):
        schema.classes.sort(key=lambda c: c.id != first)
        if chosen.modality == Modality.IMAGE:  # an outline, whose numbers can be read in COCO
            schema.classes[0].kinds = [Kind.POLYGON]
    for question in schema.questions:
        if question.type == "preference":  # who tries it is done with a click
            question.explain = False
    return schema


async def _workspace(sample_id: str, chosen: Sample, item: SampleItem) -> TaskWorkspace:
    task_id = _id(sample_id, item.key, "task")
    labels = item.on(task_id).suggestions
    return TaskWorkspace(
        task=TaskInfo(id=task_id, state=TaskState.TODO, round=1, batch_name=None, due_at=None),
        project=ProjectInfo(
            id=_id(sample_id), name=chosen.name, instructions="", workflow=chosen.workflow
        ),
        item=await _item(sample_id, chosen, item),
        response_order=order_of(task_id, item.content),
        label_schema=_schema(chosen, item),
        former_parts=[],
        work=WorkInfo(
            id=_id(sample_id, item.key, "work"),
            stage=Stage.ANNOTATE,
            state=AssignmentState.ACTIVE,
            version=0,
            active_ms=0,
            seen=None,
            based_on=None,
        ),
        annotations=[
            AnnotationOut(
                **{**label.model_dump(), "source": "model", "edited": False},
            )
            for label in labels
        ],
        others=[],
        shown=None,
        returned_because=None,
        comments=[],
    )


def _project(sample_id: str, chosen: Sample, count: int) -> ProjectDetail:
    when = "2026-12-26T00:00:00Z"
    return ProjectDetail(
        id=_id(sample_id),
        org_id=_id("org"),
        name=chosen.name,
        description=chosen.summary,
        modality=chosen.modality,
        format_modalities=[chosen.modality],
        ontology={
            "ontology_id": _id(sample_id, "schema"),
            "name": chosen.name,
            "version": 1,
            "version_id": _id(sample_id, "version"),
            "latest_version": 1,
        },
        progress={"total": count, "done": 0, "review": 0, "skipped": 0},
        covers=[],
        role="annotator",
        archived_at=None,
        created_at=when,
        updated_at=when,
        instructions="",
        workflow=chosen.workflow,
        label_schema=chosen.label_schema,
        permissions=["data.read", "task.annotate"],
        member_count=1,
        people=[],
        people_count=1,
        due_at=None,
        all_due_at=None,
        done_on=None,
        priority=0,
        last_activity_at=None,
        is_sample=False,
        has_suggestions=True,
    )


async def _samples() -> None:
    sources = [
        "Where the samples come from",
        "",
        "The galaxies on the first screen",
        "  https://zenodo.org/records/4573248",
        "  Galaxy Zoo DECaLS, Walmsley et al. 2021",
        "  CC BY 4.0",
        "  1,868 pictures, cut to their middle, on black, with more light and color",
        "The parking lot from above",
        "  https://source.coop/open-cities/ai-challenge",
        "  GFDRR Labs, Open Cities AI Challenge Dataset, 2020, picture d41d81 of Accra",
        "  CC BY 4.0 by its own record. The dataset as a whole is under ODbL 1.0",
        "  One corner of it, and the whole made small",
        "The page that models were tried on",
        "  https://doi.org/10.3133/fs20153081",
        "  Landsat, Earth Observation Satellites, page 2, U.S. Geological Survey, 2022",
        "  Public domain. The models learned from pages of DocLayNet, CDLA-Permissive-1.0",
        *_sources(),
    ]
    for sample_id in IDS:
        if (keys := SHOWN.get(sample_id)) is None:
            continue
        chosen = sample(sample_id)
        by_key = {item.key: item for item in chosen.items}
        items = [by_key[k] for k in keys] or chosen.items[:2]
        tasks = [await _workspace(sample_id, chosen, item) for item in items]
        project = _project(sample_id, chosen, len(tasks))
        target = OUT / "samples" / f"{sample_id}.json"
        rows = ",".join(t.model_dump_json() for t in tasks)
        target.write_text(f'{{"project":{project.model_dump_json()},"tasks":[{rows}]}}')
        print(f"{target.name}: {len(tasks)} tasks")
    (OUT / "samples" / "sources.txt").write_text("\n".join(sources) + "\n", encoding="utf-8")


def _sources() -> list[str]:
    """Say where the files of all samples come from, as the demo shows all of them."""
    files: dict[tuple[str, ...], list[str]] = {}
    for item in (item for sample_id in IDS for item in sample(sample_id).items if item.source):
        place = tuple(f"  {v}" for v in item.source.model_dump().values() if v)
        files.setdefault(place, []).append(item.key)
    lines = []
    for place, keys in files.items():
        lines += [", ".join(keys) if len(keys) < 10 else f"{keys[0]} to {keys[-1]}", *place]
    return lines


def _models() -> None:
    """Get the models that outline what people click and follow what they draw in a video.

    Checked copies are used again.
    """
    model_files.fetch(OUT / "models", only=["edgetam", "uetrack"])
    found = []
    for path in sorted((OUT / "models").glob("*/manifest.json")):
        manifest = json.loads(path.read_text())
        files = {
            name: f"models/{manifest['id']}/{name}?v={file['sha256'][:12]}"
            for name, file in manifest["files"].items()
        }
        found.append({k: manifest[k] for k in ("id", "license", "config")} | {"files": files})
    (OUT / "models" / "models.json").write_text(json.dumps(found))


def _cost() -> None:
    """Write the numbers of the cost model, which the page calculates with."""
    model = runpy.run_path(str(COST))
    prices = model["PRICE_LIST"]
    server = model["PRICE"]["model_server_hour"] * model["HOURS"]
    disk = model["MODEL_SERVER_DISK_GB"] * model["PRICE"]["disk_gb_month"]
    sizes = {
        name: {
            "parts": model["costs"](size, model["USAGE"][name]),
            "usage": model["USAGE"][name],
            "people": model["people"](name),
        }
        for name, size in model["SIZES"].items()
    }
    about = {
        "read_on": prices["read_on"],
        "region": prices["region"],
        "one_server": model["PRICE"]["one_server_hour"] * model["HOURS"],
        "one_server_people": model["people"]("one server"),
        "model_server": server + disk,
        "file_gb_month": model["PRICE"]["file_gb_month"],
        "download_gb": model["PRICE"]["download_gb"],
        "free_downloads_gb": model["FREE_DOWNLOADS_GB"],
        "sizes": sizes,
    }
    (HERE / "src" / "site" / "cost.json").write_text(json.dumps(about, indent=2) + "\n")


if __name__ == "__main__":
    shutil.copytree(HERE / "public", OUT, dirs_exist_ok=True)
    shutil.rmtree(OUT / "galaxies", ignore_errors=True)
    shutil.copytree(HERE / "src" / "site" / "galaxies", OUT / "galaxies")
    shutil.rmtree(OUT / "samples", ignore_errors=True)
    (OUT / "samples").mkdir(parents=True)
    asyncio.run(_samples())
    if "--no-model" not in sys.argv:
        _models()
    _cost()
