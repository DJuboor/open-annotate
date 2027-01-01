"""Getting labels out, and bringing existing labels in."""

import uuid
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends
from fastapi.responses import RedirectResponse
from pydantic import Field
from sqlalchemy import Select, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.access import Grant, P, allow
from openannotate_server.answers import say_who
from openannotate_server.api.auth import Me_, Name
from openannotate_server.conversations import refuse_in_talk
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.exports import (
    ExportOptions,
    ExportPreview,
    Fairness,
    ReadersReport,
    fairness,
    readers_report,
    settled,
    what_to_keep_together,
)
from openannotate_server.exports import preview as preview_of
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import Format
from openannotate_server.items import format_modalities
from openannotate_server.label_imports import (
    AUTO,
    ImportPreview,
    LabelImport,
    need_uploads,
    outdated,
    preview,
)
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.models import (
    Batch,
    Export,
    Job,
    JobState,
    OntologyVersion,
    Project,
    User,
    new_id,
)
from openannotate_server.parts import Choice
from openannotate_server.queue import enqueue
from openannotate_server.schemas import In, JobOut, Out, UserRef
from openannotate_server.storage import delete_files, link, own

router = APIRouter(tags=["exports"])
Db = Annotated[AsyncSession, Depends(get_db)]


class FormatOut(Out):
    """A file format, and what it can hold."""

    id: str
    name: str
    description: str
    modalities: list[Modality]
    kinds: list[Kind]
    can_export: bool
    can_import: bool
    lossless: bool = Field(description="Importing an export gives back exactly the same labels")
    holds_everybody: bool = Field(description="It has a place for what each person said")
    counts_votes: bool = Field(description="It says how many people gave each answer")
    holds_turns: bool = Field(description="It has a place for conversations with models")


class ExportIn(In):
    """A new export."""

    name: Name
    format: str
    options: ExportOptions = ExportOptions()


class ExportTry(In):
    """An export to look at before it is made."""

    format: str
    options: ExportOptions = ExportOptions()


class ExportOut(Out):
    """A frozen copy of a project's labels, with the job that makes it."""

    id: uuid.UUID
    project_id: uuid.UUID
    name: str
    format: str
    options: ExportOptions
    schema_version: int
    size_bytes: int | None
    checksum: str | None
    task_count: int | None
    annotation_count: int | None = Field(description="Its labels, answers to questions too")
    answer_count: int | None = Field(description="How many of the labels are answers")
    warnings: list[str] = Field(description="What the format could not hold")
    canary: str | None = Field(description="A string in every record that is nowhere else")
    url: str | None = Field(description="Download link, once the export is ready")
    job: JobOut | None
    created_by: UserRef | None
    created_at: datetime


def _export_out(export: Export, job: Job | None, version: int, creator: User | None) -> ExportOut:
    url = f"/api/v1/exports/{export.id}/download" if export.file_key else None
    return ExportOut(
        id=export.id,
        project_id=export.project_id,
        name=export.name,
        format=export.format,
        options=ExportOptions.model_validate(export.options),
        schema_version=version,
        size_bytes=export.size_bytes,
        checksum=export.checksum,
        task_count=export.task_count,
        annotation_count=export.annotation_count,
        answer_count=(job.result or {}).get("answers") if job else None,
        warnings=export.warnings,
        canary=export.canary,
        url=url,
        job=JobOut.model_validate(job) if job else None,
        created_by=UserRef.model_validate(creator) if creator else None,
        created_at=export.created_at,
    )


def _exports() -> Select[tuple[Export, Job | None, int, User | None]]:
    return (
        select(Export, Job, OntologyVersion.version, User)
        .join(OntologyVersion, OntologyVersion.id == Export.ontology_version_id)
        .outerjoin(Job, Job.id == Export.job_id)
        .outerjoin(User, User.id == Export.created_by)
    )


# What people call a kind of file, and what the formats that write it say.
_FILES = {"csv": "CSV", "excel": "Excel", "xlsx": "Excel"}


async def _usable(db: AsyncSession, format_id: str, project: Project, *, to_export: bool) -> Format:
    """Return a format that exists, works in this direction and holds this kind of data.

    To export, the name of a kind of file is enough when only one format writes such a file.
    """
    modalities = await format_modalities(db, project)
    can = {
        f.id: f
        for f in FORMATS.values()
        if (f.writer if to_export else f.reader)
        and f.modalities.intersection(modalities)
        and (f.holds_turns or not project.workflow.get("talk"))
    }
    if format_id in can:
        return can[format_id]
    kind_of_file = _FILES.get(format_id.lower())
    if to_export and kind_of_file:
        writers = [f for f in can.values() if kind_of_file in f"{f.name} {f.description}"]
        if len(writers) == 1:
            return writers[0]
    what = "export" if to_export else "import"
    # classification (Table of answers: Excel, CSV and JSON Lines)
    names = {i: can[i].name.replace(" (", ": ").rstrip(")") for i in sorted(can)}
    named = [i if i == name.lower() else f"{i} ({name})" for i, name in names.items()]
    raise Problem(
        422,
        "bad_format",
        f"{format_id} cannot {what} {project.modality} data. Use one of {', '.join(named)}",
    )


@router.get("/formats")
async def list_formats(caller: Me_) -> list[FormatOut]:
    """List file formats and what each can hold."""
    return [
        FormatOut(
            id=f.id,
            name=f.name,
            description=f.description,
            modalities=sorted(f.modalities),
            kinds=sorted(f.kinds),
            can_export=f.writer is not None,
            can_import=f.reader is not None,
            lossless=f.lossless,
            holds_everybody=f.holds_everybody,
            counts_votes=f.counts_votes,
            holds_turns=f.holds_turns,
        )
        for f in sorted(FORMATS.values(), key=lambda f: (not f.lossless, f.name.lower()))
    ]


@router.get("/projects/{project_id}/exports")
async def list_exports(
    grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> list[ExportOut]:
    """List exports, newest first."""
    query = _exports().where(Export.project_id == grant.row.id).order_by(Export.id.desc())
    return [_export_out(*row) for row in await db.execute(query)]


async def _check(db: AsyncSession, project: Project, body: ExportIn | ExportTry) -> Format:
    """Return the format of an export that can be made as it was asked for."""
    chosen, options = await _usable(db, body.format, project, to_export=True), body.options
    if options.all_labels and not chosen.holds_everybody:
        raise Problem(
            422, "bad_format", f"{chosen.name} has one set of labels per item, not everybody's"
        )
    if options.batch_ids:
        query = select(func.count()).where(
            Batch.project_id == project.id, Batch.id.in_(options.batch_ids)
        )
        if await db.scalar(query) != len(set(options.batch_ids)):
            raise Problem(422, "invalid", "One of these batches is not in this project")
    if options.classes:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        known = [c.id for c in LabelSchema.model_validate(version.label_schema).markable]
        if unknown := [c for c in options.classes if c not in known]:
            message = f"This project has no class {unknown[0]}. Choose from {', '.join(known)}"
            raise Problem(422, "invalid", message)
    if about := [q for q in (options.leave_out_if, options.keep_if) if q]:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        asked = LabelSchema.model_validate(version.label_schema).questions
        fitting = [q.id for q in asked if q.type == "boolean" and q.scope == "item"]
        if unknown := [q for q in about if q not in fitting]:
            message = f"{unknown[0]} is no yes or no question about the whole item. "
            message += f"Choose from {', '.join(fitting)}" if fitting else "This project has none"
            raise Problem(422, "invalid", message)
    return chosen


@router.post("/projects/{project_id}/exports/preview")
async def preview_export(
    body: ExportTry, grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> ExportPreview:
    """Say what an export would hold and lose, with the beginning of its files.

    The first thousand tasks are exported for this, and thrown away.
    """
    chosen = await _check(db, grant.row, body)
    return await preview_of(db, grant.row, chosen, await settled(db, grant.row, body.options))


@router.post("/projects/{project_id}/exports/keep-together")
async def list_what_to_keep_together(
    body: ExportTry, grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> list[Choice]:
    """List what the items of an export share, such as a folder or the video they come from.

    Each is a value for keep_together, which puts items that share it into the same split.
    """
    await _check(db, grant.row, body)
    return await what_to_keep_together(db, grant.row, body.options)


@router.post("/projects/{project_id}/exports/splits")
async def check_splits(
    body: ExportTry, grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> Fairness:
    """Say what each split of an export would hold, and whether val and test check anything.

    They do not when most of their items are almost the same as one in train, such as frames of
    one video. Then it also says what to keep together, if that helps.
    """
    await _check(db, grant.row, body)
    if not body.options.splits:
        raise Problem(422, "invalid", "Say which splits there are, and the share of each")
    return await fairness(db, grant.row, body.options)


@router.post("/projects/{project_id}/exports/readers")
async def compare_readers(
    body: ExportTry, grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> ReadersReport:
    """Say how far readers agree on the sizes of what they marked in medical images.

    For every class that at least two people measured in three or more places: the intraclass
    correlation, and for each two readers the limits of agreement after Bland and Altman. It looks
    at the first thousand tasks; the file agreement.csv of the export is about all of them.
    """
    await _check(db, grant.row, body)
    return await readers_report(db, grant.row, body.options)


@router.post("/projects/{project_id}/exports", status_code=202)
async def create_export(
    body: ExportIn, grant: Annotated[Grant[Project], allow(Project, P.LABELS_EXPORT)], db: Db
) -> ExportOut:
    """Export labels in the background. The result never changes, so models can refer to it."""
    project = grant.row
    chosen = await _check(db, project, body)
    options = await settled(db, project, body.options)
    export = Export(
        id=new_id(),
        project_id=project.id,
        name=body.name,
        format=chosen.id,
        options=options.model_dump(mode="json"),
        ontology_version_id=project.ontology_version_id,
        canary=f"openannotate-canary-{uuid.uuid4()}" if options.canary else None,
        created_by=grant.user.id,
    )
    job = enqueue(
        db,
        "labels.export",
        {"export_id": str(export.id)},
        org_id=grant.org_id,
        project_id=project.id,
        created_by=grant.user.id,
    )
    await db.flush()
    export.job_id = job.id
    db.add(export)
    _record(db, grant, "export.created", export, project)
    await db.commit()
    version = await db.get_one(OntologyVersion, export.ontology_version_id)
    return _export_out(export, job, version.version, grant.user)


def _record(
    db: AsyncSession, grant: Grant[Any], action: str, export: Export, project: Project
) -> None:
    """Note who had labels of which project. How many tasks is known once the file is there."""
    record(
        db,
        grant.org_id,
        grant.caller,
        action,
        export,
        name=export.name,
        format=export.format,
        project=project.name,
        project_id=str(project.id),
        tasks=export.task_count if export.file_key else None,
    )


@router.get("/exports/{export_id}")
async def get_export(
    grant: Annotated[Grant[Export], allow(Export, P.LABELS_EXPORT)], db: Db
) -> ExportOut:
    """Return an export, with a download link once it is ready."""
    return _export_out(*(await db.execute(_exports().where(Export.id == grant.row.id))).one())


@router.get("/exports/{export_id}/download", status_code=302, response_class=RedirectResponse)
async def download_export(
    grant: Annotated[Grant[Export], allow(Export, P.LABELS_EXPORT)], db: Db
) -> RedirectResponse:
    """Go to the file of an export. This is where url points, so every download is on record."""
    export = grant.row
    if export.file_key is None:
        raise Problem(409, "not_ready", "This export is not ready yet")
    project = await db.get_one(Project, export.project_id)
    _record(db, grant, "export.downloaded", export, project)
    await db.commit()
    return RedirectResponse(await link(own(), export.file_key), 302)


@router.delete("/exports/{export_id}", status_code=204)
async def delete_export(
    grant: Annotated[Grant[Export], allow(Export, P.LABELS_EXPORT)], db: Db
) -> None:
    """Delete an export and its file. One that is still being made stops."""
    export = grant.row
    if export.job_id:
        await db.execute(
            update(Job)
            .where(Job.id == export.job_id, Job.state.in_([JobState.QUEUED, JobState.RUNNING]))
            .values(state=JobState.CANCELLED, finished_at=func.now())
        )
    # The file goes first: when that fails the row is still there, so this can be tried again.
    if export.file_key:
        await delete_files([export.file_key])
    project = await db.get_one(Project, export.project_id)
    _record(db, grant, "export.deleted", export, project)
    await db.delete(export)
    await db.commit()


@router.post("/projects/{project_id}/label-imports/preview")
async def preview_label_import(
    body: LabelImport, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> ImportPreview:
    """Check what an import of labels would match, from the first rows of the file."""
    if body.use_as in ("suggestions", "gold"):
        refuse_in_talk(grant.row)
    if body.format != AUTO:
        await _usable(db, body.format, grant.row, to_export=False)
    return await preview(db, grant.row, body, grant.user.id)


@router.post("/projects/{project_id}/label-imports", status_code=202)
async def import_labels(
    body: LabelImport, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Import labels in the background. The result of the job is what a preview returns."""
    project = grant.row
    if body.use_as in ("suggestions", "gold"):
        refuse_in_talk(project)
    if body.format != AUTO:
        await _usable(db, body.format, project, to_export=False)
    await need_uploads(grant.org_id, [body.uri])
    if body.add_classes:
        if not grant.can(P.ONTOLOGY_WRITE):
            raise Problem(403, "forbidden", "Adding classes needs the ontology.write permission")
        if problem := await outdated(db, project):
            raise Problem(409, "old_schema", problem)
    await say_who(db, grant.org_id, body.people)
    job = enqueue(
        db,
        "labels.import",
        body.model_dump(mode="json"),
        org_id=grant.org_id,
        project_id=project.id,
        created_by=grant.user.id,
    )
    record(
        db,
        grant.org_id,
        grant.caller,
        "labels.imported",
        project,
        format=body.format,
        use_as=body.use_as,
        origin=body.origin,
    )
    await db.commit()
    return JobOut.model_validate(job)
