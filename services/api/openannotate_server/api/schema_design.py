"""What helps people to design a label schema: something to try it on, and its contents as code."""

import json
import tempfile
import uuid
from functools import cache
from pathlib import Path
from typing import Annotated, Any, Literal

import yaml
from fastapi import APIRouter, Depends, Query, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, PlainTextResponse
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import cast, func, select
from sqlalchemy.dialects.postgresql import JSONPATH
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from openannotate_server import samples
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.auth import Me_
from openannotate_server.api.ontologies import Unfinished
from openannotate_server.api.tasks import ItemView, item_view
from openannotate_server.db import get_db
from openannotate_server.errors import FieldError, Problem
from openannotate_server.items import ItemFilter, conditions, media_type_of
from openannotate_server.labels import LabelSchema, Modality, problems_in
from openannotate_server.media.volumes import header_of, measure_volume
from openannotate_server.models import (
    Dataset,
    Item,
    ItemState,
    Ontology,
    OntologyVersion,
    Organization,
    Task,
)
from openannotate_server.schemas import In, Out

router = APIRouter(tags=["label schemas"])
Db = Annotated[AsyncSession, Depends(get_db)]


# --- Something to try it on --------------------------------------------------------------


@router.get("/orgs/{org_id}/example-item")
async def get_example_item(
    grant: Annotated[Grant[Organization], allow(Organization, P.DATA_READ)],
    db: Db,
    modality: Modality,
    dataset_id: Annotated[uuid.UUID | None, Query(description="Only from this dataset")] = None,
    project_id: Annotated[uuid.UUID | None, Query(description="Only what it labels")] = None,
    skip: Annotated[int, Query(ge=0, le=10_000, description="How many to leave out")] = 0,
    responses: Annotated[
        int, Query(ge=0, le=2, description="Only a chat with at least this many responses")
    ] = 0,
    context: Annotated[bool, Query(description="Only a chat with context documents")] = False,
    rubric: Annotated[bool, Query(description="Only a chat with criteria of its own")] = False,
) -> ItemView | None:
    """Return an item to try a label schema on: the newest one, or without any that of a sample."""
    needed = [f"$.responses[{responses - 1}]"] * bool(responses)
    needed += ["$.context[0]"] * context + ["$.rubric[0]"] * rubric
    query = (
        select(Item.id)
        .join(Dataset, Dataset.id == Item.dataset_id)
        .where(
            Dataset.org_id == grant.org_id,
            Dataset.deleted_at.is_(None),
            Item.modality == modality,
            Item.state == ItemState.READY,
            *(func.jsonb_path_exists(Item.content, cast(path, JSONPATH)) for path in needed),
        )
        .order_by(Item.id.desc())
        .limit(1)
    )
    if dataset_id:
        query = query.where(Item.dataset_id == dataset_id)
    if project_id:
        query = query.join(Task, Task.item_id == Item.id).where(Task.project_id == project_id)
    if found := await db.scalar(query.offset(skip)) or await db.scalar(query):
        return await item_view(db, found, None)
    if dataset_id or project_id:
        return None
    return await run_in_threadpool(_from_samples, modality, responses, context, rubric)


@router.post("/datasets/{dataset_id}/items/example")
async def get_example_of_choice(
    body: ItemFilter,
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)],
    db: Db,
    skip: Annotated[int, Query(ge=0, le=10_000, description="How many to leave out")] = 0,
) -> ItemView | None:
    """Return one of the items that match a filter, as people see it who label it.

    Among the newest, documents with text come before scans, which may lie upside down.
    """
    query = (
        select(Item.id, Item.file_text.is_(None).label("is_scan"))
        .where(*conditions(grant.row.id, body), Item.state == ItemState.READY)
        .order_by(Item.id.desc())
    )
    newest = sorted(await db.execute(query.limit(20)), key=lambda item: item.is_scan)
    if skip < len(newest):
        found = newest[skip]
    else:
        found = (await db.execute(query.offset(skip).limit(1))).first() or next(iter(newest), None)
    return await item_view(db, found.id, None) if found else None


@cache
def _copy_of(sample_id: str, name: str) -> bytes:
    """Return what browsers open in place of a scan."""
    path = samples.file_of(sample_id, name)
    assert isinstance(path, Path)
    with tempfile.TemporaryDirectory(prefix="oa-sample-") as folder:
        return measure_volume(path, Path(folder)).files["view_key"].read_bytes()


def _from_samples(
    modality: Modality, responses: int, context: bool, rubric: bool
) -> ItemView | None:
    for sample_id in samples.IDS:
        sample = samples.sample(sample_id)
        if sample.modality != modality:
            continue
        item = sample.items[0]
        content = item.content or {}
        if len(content.get("responses") or []) < responses:
            continue
        if (context and not content.get("context")) or (rubric and not content.get("rubric")):
            continue
        header = header_of(_copy_of(sample_id, item.file))[0] if modality == "volume" else {}
        return ItemView(
            id=uuid.uuid5(uuid.NAMESPACE_URL, f"{sample_id}/{item.key}"),
            key=item.key,
            modality=modality,
            media_type=(item.file and media_type_of(item.file)) or "application/json",
            url=f"/api/v1/samples/{sample_id}/files/{item.file}" if item.file else None,
            content=item.content,
            width=header.get("width"),
            height=header.get("height"),
            duration_ms=None,
            fps=None,
            frame_count=header.get("slices"),
            page_count=None,
            metadata=item.metadata,
            state=ItemState.READY,
        )
    return None


@router.get("/samples/{sample_id}/files/{name}", response_class=FileResponse)
def get_sample_file(sample_id: str, name: str, caller: Me_) -> Response:
    """Return a file of an example project, or of a scan what browsers open in place of it."""
    chosen = samples.sample(sample_id) if sample_id in samples.IDS else None
    if chosen is None or name not in {i.file for i in chosen.items}:
        raise Problem(404, "not_found", "This example project has no such file")
    if chosen.modality == Modality.VOLUME:
        return Response(_copy_of(sample_id, name), media_type="application/octet-stream")
    file, media_type = samples.file_of(sample_id, name), media_type_of(name)
    if isinstance(file, bytes):
        return Response(file, media_type=media_type)
    return FileResponse(file, media_type=media_type)


# --- Its contents as code ----------------------------------------------------------------


@router.get("/ontologies/{ontology_id}/code", response_class=PlainTextResponse)
async def get_code(
    grant: Annotated[Grant[Ontology], allow(Ontology, P.DATA_READ)],
    db: Db,
    format: Literal["yaml", "json"] = "yaml",
    version: Annotated[int | None, Query(description="Without it, the draft or latest")] = None,
) -> str:
    """Return a label schema as YAML or JSON without what is left at its default, to keep in git."""
    ontology = grant.row
    contents = ontology.draft if version is None else None
    if contents is None:
        wanted = version or ontology.latest_version
        contents = await db.scalar(
            select(OntologyVersion.label_schema).where(
                OntologyVersion.ontology_id == ontology.id, OntologyVersion.version == wanted
            )
        )
    if contents is None:
        raise Problem(404, "not_found", f"“{ontology.name}” has no version {version}")
    if not problems_in(contents):
        schema = LabelSchema.model_validate(contents)
        contents = schema.model_dump(mode="json", exclude_defaults=True)
    if format == "json":
        return json.dumps(contents, indent=2, ensure_ascii=False) + "\n"
    return yaml.safe_dump(contents, sort_keys=False, allow_unicode=True, width=100)


class SchemaCode(In):
    """A label schema as YAML or JSON, or a file that lists classes."""

    text: str = Field(max_length=2_000_000)


class ListedClass(BaseModel):
    """A class as a COCO or YOLO file names it."""

    name: str
    parent: str | None = None
    points: list[str] = []
    edges: list[tuple[int, int]] = Field([], description="Pairs of positions in points")


class ReadCode(Out):
    """What was found: a label schema with what is wrong in it, or the names of classes."""

    label_schema: Unfinished | None = None
    problems: list[FieldError] = []
    classes: list[ListedClass] = []


@router.post("/schema-code")
def read_code(body: SchemaCode, caller: Me_) -> ReadCode:
    """Read a label schema from YAML or JSON, or the classes of a COCO or YOLO file."""
    try:
        data = yaml.safe_load(body.text)
        _refuse_bomb(data)
    except yaml.YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        where = f" in line {mark.line + 1}" if mark else ""
        what = getattr(exc, "problem", None) or "it is not YAML or JSON"
        raise Problem(422, "unreadable", f"This cannot be read{where}: {what}") from exc
    if isinstance(data, dict) and isinstance(data.get("label_schema"), dict):
        data = data["label_schema"]
    if classes := _listed_classes(data):
        return ReadCode(classes=classes)
    if not isinstance(data, dict):
        raise Problem(422, "unreadable", "Start with classes, questions or relations")
    try:
        problems = problems_in(data)
    except ValidationError as exc:
        raise RequestValidationError(exc.errors()) from exc
    return ReadCode(
        label_schema=data,
        problems=[FieldError(path=".".join(map(str, p)), message=m) for p, m in problems],
    )


def _listed_classes(data: Any) -> list[ListedClass]:
    """Find class names the way COCO (categories) and YOLO (names) write them."""
    if isinstance(data, dict) and isinstance(data.get("categories"), list):
        return [
            ListedClass(
                name=str(c["name"]),
                parent=str(c["supercategory"]) if c.get("supercategory") else None,
                points=[str(p) for p in c.get("keypoints") or []],
                edges=[(a - 1, b - 1) for a, b in c.get("skeleton") or []],
            )
            for c in data["categories"]
            if isinstance(c, dict) and c.get("name")
        ]
    names = data.get("names") if isinstance(data, dict) else data
    if isinstance(names, dict):
        names = list(names.values())
    if isinstance(names, list) and all(isinstance(n, str | int) for n in names):
        return [ListedClass(name=str(n)) for n in names]
    return []


def _refuse_bomb(data: Any, most: int = 500_000) -> None:
    """Refuse YAML that repeats parts of itself until it fills the memory, or contains itself."""
    sizes: dict[int, int] = {}

    def size(node: Any) -> int:
        if not isinstance(node, dict | list):
            return 1
        if id(node) not in sizes:
            sizes[id(node)] = most + 1  # stays when the node is found inside of itself
            inside = node.values() if isinstance(node, dict) else node
            sizes[id(node)] = 1 + sum(map(size, inside))
        return sizes[id(node)]

    if size(data) > most:
        raise Problem(422, "unreadable", "This repeats itself too often to be read")
