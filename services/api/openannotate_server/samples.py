"""Example projects that come with OpenAnnotate, one of every kind, to try it with real data.

Each folder in samples/ is one of them: its files and sample.yaml, which says what the project is,
where every file comes from, and which labels are right. The labels have the shapes of labels.py.
A sample of very many small files, which are slow to copy, keeps them in one files.zip.
"""

import re
import uuid
from collections.abc import Sequence
from dataclasses import replace
from functools import cache
from pathlib import Path
from typing import Any, Self
from zipfile import ZipFile

import yaml
from pydantic import Field, model_validator
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.access import Grant, permissions_in
from openannotate_server.api.datasets import DatasetIn, create_dataset
from openannotate_server.api.pictures import keep
from openannotate_server.api.projects import ProjectIn, create_project
from openannotate_server.api.tasks import AnnotationIn
from openannotate_server.auth import Caller
from openannotate_server.batches import FILL, fill_batch
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import engine, session
from openannotate_server.items import BesideIn, ItemIn, add_items, media_type_of
from openannotate_server.label_imports import Importer, NewLabel, Problems
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import (
    Dataset,
    Item,
    Job,
    Organization,
    Project,
    Source,
    Task,
    User,
)
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.response_order import in_letters
from openannotate_server.schemas import In, Workflow
from openannotate_server.storage import store_file, upload_key

FOLDER = Path(__file__).with_name("samples")
ADD = "samples.add"
# The files of samples are measured after what people do with data of their own, and before maps.
_FILES_LATER = -15
# In the order in which people see them. The start page shows the first eight.
IDS = (
    "street",
    "wildlife",
    "animals",
    "assistant-pairs",
    "rubric",
    "agent-traces",
    "news",
    "invoices",
    "papers",
    "criteria",
    "write-rubrics",
    "crossing",
    "voices",
    "words",
    "forest",
    "heartbeats",
    "lidar",
    "robot",
    "organs",
    "questions",
    "rhythms",
    # These have the most files and take longest to add, and the others need not wait for them.
    "sentences",
    "sounds",
    "aerial",
)


class FileSource(In):
    """Where a file comes from and why everybody may use it."""

    page: str = Field(description="Address of the page that states the license")
    author: str
    license: str
    changes: str


class Camera(In):
    """A video of a sample that is shown beside a recording."""

    name: str
    file: str


class SampleItem(In):
    """Something to label, with the right labels and what a model suggested."""

    key: str
    file: str | None = None
    beside: list[Camera] = []
    content: dict[str, Any] | None = None
    metadata: dict[str, Any] = {}
    said: str | None = Field(None, description="What our model writes down for it. Saves minutes")
    source: FileSource | None = None
    gold: bool = Field(False, description="Used to measure people against the right labels")
    labels: list[AnnotationIn] = Field([], description="Empty when it is left to be labeled")
    suggestions: list[AnnotationIn] = []

    def on(self, task_id: uuid.UUID) -> Self:
        """Return the item for a task: notes call the responses by the letters people see there."""
        copy = self.model_copy(deep=True)
        for label in (*copy.labels, *copy.suggestions):
            if note := label.data.get("note"):
                label.data["note"] = in_letters(note, task_id, self.content)
        return copy


class Sample(In):
    """An example project."""

    name: str
    summary: str
    modality: Modality
    instructions: str
    label_schema: LabelSchema
    workflow: Workflow
    suggested_by: str = Field(description="What people see as the origin of the suggestions")
    items: list[SampleItem]

    @model_validator(mode="after")
    def _labels_fit(self) -> Self:
        checker = SchemaChecker(self.label_schema)
        for item in self.items:
            for label in (*item.labels, *item.suggestions):
                label.data = checker.check(label, self.modality)
        return self

    def pictures(self) -> list[str]:
        """Return the files that the instructions show. They lie beside sample.yaml."""
        return re.findall(r"!\[[^\]]*\]\(([\w-]+\.webp)\)", self.instructions)


@cache
def sample(sample_id: str) -> Sample:
    """Return a sample. Labels take a moment to check, so call this first in a thread."""
    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    source = (FOLDER / sample_id / "sample.yaml").read_bytes()
    return Sample.model_validate(yaml.load(source, loader))  # noqa: S506  # both are safe loaders


@cache
def _archive(sample_id: str) -> ZipFile | None:
    path = FOLDER / sample_id / "files.zip"
    return ZipFile(path) if path.exists() else None


def file_of(sample_id: str, name: str) -> Path | bytes:
    """Return where a file of a sample is, or what is in it when the sample keeps it in a zip."""
    archive = _archive(sample_id)
    return archive.read(name) if archive else FOLDER / sample_id / name


# --- Adding them to an organization ------------------------------------------------------


async def grant_for[T: Organization | Project | Task](
    db: AsyncSession, user: User, row: T
) -> Grant[T]:
    """Return what a person may do with a row, for calling the routes of the API from here.

    Raises:
        Permanent: When they can no longer see it.
    """
    project = row if isinstance(row, Project) else None
    if isinstance(row, Task):
        project = await db.get_one(Project, row.project_id)
    org_id = project.org_id if project else row.id
    caller = Caller(user)
    found = await permissions_in(db, caller, org_id, project.id if project else None)
    if found is None:
        raise Permanent(f"{user.name} is no longer in this organization")
    return Grant(row, caller, org_id, *found, project)


class Part(Running):
    """A job that runs inside another one, which reports the progress."""

    async def progress(self, fraction: float, message: str | None = None) -> None:
        """Say nothing."""


@handler(ADD)
async def add_samples(job: Running) -> dict[str, Any]:
    """Add samples to an organization, except those it has. The result names their projects."""
    ids = job.payload["sample_ids"]
    projects = {}
    async with session() as guard:
        # Two jobs of an organization wait for each other here, so neither adds what both see
        # missing. The lock ends with this session.
        await guard.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
            {"key": f"samples {job.org_id}"},
        )
        for n, sample_id in enumerate(ids):
            await job.progress(n / len(ids), sample(sample_id).name)
            projects[sample_id] = str(await _add(job, sample_id, job.payload.get("copies", 1)))
    return {"projects": projects}


async def _add(job: Running, sample_id: str, copies: int) -> uuid.UUID:
    chosen = sample(sample_id)
    async with engine().begin() as connection:
        # The routes commit. Here that ends only a savepoint, so a project is never half there.
        db = AsyncSession(
            connection, expire_on_commit=False, join_transaction_mode="create_savepoint"
        )
        org = await db.get_one(Organization, job.org_id, with_for_update={"key_share": True})
        known = org.settings.get("samples", {})
        before = known.get(sample_id, {})
        project = await db.get(Project, uuid.UUID(before["project_id"])) if before else None
        if project and not project.deleted_at and before["complete"]:
            return project.id
        user = await db.get(User, job.created_by)
        if user is None:
            raise Permanent("The person who asked for the samples has no account any more")
        if project is None or project.deleted_at:
            project_id = await _create(db, chosen, sample_id, copies, org, user)
            entry = {"project_id": str(project_id), "complete": False}
            org.settings = org.settings | {"samples": known | {sample_id: entry}}
        else:
            project_id = project.id  # an earlier try of this job stopped halfway
        await db.commit()
    await _add_labels(job, chosen, project_id)
    async with session() as db:
        org = await db.get_one(Organization, job.org_id, with_for_update={"key_share": True})
        (await db.get_one(Project, project_id)).stats_at = None  # without the known answers
        entry = {"project_id": str(project_id), "complete": True}
        org.settings = org.settings | {"samples": org.settings["samples"] | {sample_id: entry}}
        await db.commit()
    return project_id


async def _create(
    db: AsyncSession, chosen: Sample, sample_id: str, copies: int, org: Organization, user: User
) -> uuid.UUID:
    """Create the dataset with its items, the label schema and the project."""
    grant = await grant_for(db, user, org)
    made = await create_dataset(DatasetIn(name=chosen.name, description=chosen.summary), grant, db)
    dataset = await db.get_one(Dataset, made.id)
    rows = await _rows(chosen, sample_id, dataset)
    for copy in range(copies):
        again = [r.model_copy(update={"key": _key(r.key, copy)}) for r in rows]
        added = await add_items(db, dataset, again, priority=_FILES_LATER)
        if added.errors:
            raise Permanent(f"{added.errors[0].key}: {added.errors[0].message}")
    said = [(r.uri, item.said) for r, item in zip(rows, chosen.items, strict=True) if item.said]
    await db.execute(
        text("""
            UPDATE items SET file_text = new.words
            FROM unnest(CAST(:files AS text[]), CAST(:words AS text[])) AS new (uri, words)
            WHERE items.dataset_id = :dataset_id AND items.uri = new.uri
        """),
        {
            "dataset_id": dataset.id,
            "files": [uri for uri, _ in said],
            "words": [words for _, words in said],
        },
    )
    body = ProjectIn(
        name=chosen.name,
        description=chosen.summary,
        modality=chosen.modality,
        label_schema=chosen.label_schema,
        instructions=chosen.instructions,
        workflow=chosen.workflow,
        dataset_id=dataset.id,
    )
    project = await db.get_one(Project, (await create_project(body, grant, db)).id)
    for name in chosen.pictures():
        address = await keep(project, (FOLDER / sample_id / name).read_bytes())
        project.instructions = project.instructions.replace(f"({name})", f"({address})")
    return project.id


def _key(key: str, copy: int) -> str:
    return f"{key} ({copy + 1})" if copy else key


async def _rows(chosen: Sample, sample_id: str, dataset: Dataset) -> list[ItemIn]:
    """Store the files of a sample with those of its dataset, and return its items."""

    async def stored(name: str) -> str:
        key = upload_key(dataset.org_id, dataset.id, filename=name)
        media_type = media_type_of(name) or "application/octet-stream"
        await store_file(key, file_of(sample_id, name), media_type)
        return f"upload://{key}"

    rows = []
    for item in chosen.items:
        metadata = dict(item.metadata)
        uri = await stored(item.file) if item.file else None
        beside = [BesideIn(name=b.name, uri=await stored(b.file)) for b in item.beside]
        if item.source:
            metadata |= item.source.model_dump(exclude={"changes"})
        about = {"content": item.content, "metadata": metadata, "beside": beside}
        rows.append(ItemIn(key=item.key, uri=uri, modality=chosen.modality, **about))
    return rows


async def _add_labels(job: Running, chosen: Sample, project_id: uuid.UUID) -> None:
    """Add the tasks, the known answers and the suggestions. Running again changes nothing."""
    async with session() as db:
        query = select(Job.payload).where(Job.project_id == project_id, Job.kind == FILL)
        payload = (await db.scalars(query)).one()
    # Creating the project asked for this in a job of its own. The labels below need the tasks.
    await fill_batch(Part(**vars(replace(job, project_id=project_id, payload=payload))))
    by_key = {item.key: item for item in chosen.items}
    async with session() as db:
        query = select(Task.id, Item.key).join(Item).where(Task.project_id == project_id)
        items = {t: by_key[key.partition(" (")[0]].on(t) for t, key in await db.execute(query)}
        keys = {task_id: item.key for task_id, item in items.items()}
        gold = {t: _new(i.labels) for t, i in items.items() if i.gold}
        suggested = {t: _new(i.suggestions) for t, i in items.items() if i.suggestions}
        importer = Importer(project_id, chosen.suggested_by, job.created_by, Problems())
        await importer.set_gold(db, gold, keys)
        await importer.suggest(db, suggested, keys)
        await db.commit()


def _new(labels: Sequence[AnnotationIn]) -> list[NewLabel]:
    fields = ("id", "class_id", "kind", "data", "attributes", "confidence")
    return [
        NewLabel(**{f: getattr(x, f) for f in fields}, source=Source.MODEL, edited=False)
        for x in labels
    ]
