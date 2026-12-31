"""Making a model from the labels of a project, and using it elsewhere. See training.py."""

import re
import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, net, quality, suggestions, training, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.quality import tasks_in_order
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import (
    Job,
    JobState,
    ModelConnection,
    OntologyVersion,
    Project,
    TrainedModel,
)
from openannotate_server.parts import FIELD, FOLDER, Alike, Choice, Remedy
from openannotate_server.protocol import Findings, Training
from openannotate_server.reports import latest
from openannotate_server.schemas import In, JobOut, Out
from openannotate_server.tasklist import TaskRow

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]
_MOST_BYTES = 100 * 1024**2
_WORST = 6


class ToLearn(Out):
    """A class, and how much there is to learn it from."""

    id: str
    name: str
    objects: int
    note: str | None = Field(description="Why it is left out, or will be learned badly")


class Lesson(Out):
    """What a project could teach a model now."""

    pictures: int = Field(description="Finished pictures to learn from")
    checking: int = Field(description="Finished pictures kept aside, to see how good it is")
    objects: int
    outlines: bool = Field(description="It would draw outlines, and not only boxes")
    from_export: bool = Field(description="The last export with splits says which are for what")
    keep_together: str | None = Field(
        description="What pictures share that are either all learned or all for checking"
    )
    choices: list[Choice] = Field(description="What they can be kept together by")
    alike: Alike | None = Field(description="null where that cannot be told")
    remedy: Remedy | None = Field(description="Only when many are alike, and something helps")
    classes: list[ToLearn]


class TrainedClass(Out):
    """How good a model is at one class. null where there was nothing to find, or found."""

    id: str
    name: str
    objects: int = Field(description="In the pictures for checking")
    found: float | None
    right: float | None
    ap50: float | None


class TrainedScore(Out):
    """How good a model is on finished pictures that it did not learn from."""

    pictures: int
    objects: int
    found: float = Field(description="Share of the objects that it finds")
    right: float | None = Field(description="Share of what it finds that is right")
    min_confidence: float = Field(description="Where both are best together")
    ap50: float
    ap: float | None = Field(
        description="By the rules of COCO. Not known when it was checked again on other pictures"
    )
    alike: Alike | None = Field(
        description="With many pictures that are almost the same as one it learned from, the score "
        "says little about new ones. null where that cannot be told"
    )
    classes: list[TrainedClass]


class TrainedOut(Out):
    """A model that was made from the labels of a project."""

    id: uuid.UUID
    name: str
    connection_id: uuid.UUID = Field(description="The model among the connected ones")
    created_at: datetime
    pictures: int = Field(description="That it learned from")
    skipped: int = Field(description="Pictures that could not be read")
    schema_version: int
    seconds: float = Field(description="How long it learned")
    device: str | None
    base: str | None = Field(description="The model it started from")
    origin: str | None = Field(description="Of what it said about the pictures for checking")
    score: TrainedScore | None = Field(description="null while it is being checked")
    comparable: bool = Field(description="Its score is about the same pictures as the newest one's")


class TrainingNow(Out):
    """A training that goes on."""

    name: str
    pictures: int
    job: JobOut
    training: Training | None = Field(description="What the model server says; null before that")


class TrainingFailed(Out):
    """Why the last training gave no model."""

    at: datetime
    problem: str


class TrainingServer(Out):
    """A model server that can train."""

    id: uuid.UUID
    name: str


class ProjectTraining(Out):
    """The models that were made from the labels of a project, and what the next would learn."""

    possible: bool = Field(description="The project marks objects in images")
    needed: int = Field(description="Finished pictures it takes to begin")
    servers: list[TrainingServer]
    lesson: Lesson | None = Field(description="null while it is counted")
    now: TrainingNow | None
    failed: TrainingFailed | None = Field(description="Set when the last training failed")
    models: list[TrainedOut] = Field(description="The newest first")
    best: TaskRow | None = Field(description="The picture in which the newest model found the most")
    worst: list[TaskRow] = Field(description="Pictures the newest model got wrong the most")
    labeling: JobOut | None = Field(description="The last time the newest model labeled the rest")


Kept = Annotated[
    str | None,
    Field(
        pattern=rf"^({training.NOTHING}|{FOLDER}|{FIELD}.+)$",
        description="Pictures with the same folder, or the same value of a field, are either all "
        "learned or all for checking: folder, or for example metadata:video. With nothing, each "
        "counts by itself. As in the last export or training when omitted",
    ),
]


class TrainIn(In):
    """Where to train, and how to check the result."""

    server_id: uuid.UUID | None = Field(None, description="The first that can, when omitted")
    keep_together: Kept = None


@router.get("/projects/{project_id}/training")
async def get_training(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
    keep_together: Annotated[Kept, Query()] = None,
) -> ProjectTraining:
    """Say what there is to learn from, how a training is going, and what came out of others."""
    project = grant.row
    schema = (await work.checker_for(db, project)).schema
    possible = project.modality == Modality.IMAGE and bool(training.classes_of(schema))
    lesson = None
    if possible:
        small = await quality.is_small(db, project)
        report = await latest(
            db,
            "training",
            org_id=project.org_id,
            project_id=project.id,
            params={"keep_together": keep_together},
            at_once=small,
        )
        lesson = _lesson(report.result, schema) if report.result else None
    query = (
        select(TrainedModel, Job, OntologyVersion.version)
        .join(OntologyVersion, OntologyVersion.id == TrainedModel.ontology_version_id)
        .outerjoin(Job, Job.id == TrainedModel.job_id)
        .where(TrainedModel.project_id == project.id)
        .order_by(TrainedModel.id.desc())
        .limit(50)
    )
    rows = (await db.execute(query)).all()
    ready = [(t, v) for t, _, v in rows if t.connection_id]
    newest = ready[0][0] if ready else None
    first, job = rows[0][:2] if rows else (None, None)
    goes_on = job is not None and job.state in (JobState.QUEUED, JobState.RUNNING)
    problem = job.error if job and job.state == JobState.FAILED else None
    best, worst = [], []
    if newest and newest.score:
        best = await tasks_in_order(db, newest.score["best"])
        worst = await tasks_in_order(db, newest.score["worst"][:_WORST])
    return ProjectTraining(
        possible=possible,
        needed=training.NEEDED,
        servers=[TrainingServer.model_validate(s) for s in await _servers(db, project.org_id)],
        lesson=lesson,
        now=TrainingNow(
            name=first.name,
            pictures=first.lesson.get("pictures", 0),
            job=JobOut.model_validate(job),
            training=Training.model_validate(first.training) if first.training else None,
        )
        if first and goes_on
        else None,
        failed=TrainingFailed(at=job.finished_at or job.created_at, problem=problem)
        if job and problem
        else None,
        models=[_trained(t, v, newest, schema) for t, v in ready],
        best=best[0] if best else None,
        worst=worst,
        labeling=await _labeling(db, project.id, newest),
    )


async def _servers(db: AsyncSession, org_id: uuid.UUID) -> list[ModelConnection]:
    query = select(ModelConnection).where(
        ModelConnection.org_id == org_id,
        ModelConnection.config["trains"].as_boolean(),
    )
    return list(await db.scalars(query.order_by(ModelConnection.id)))


async def _labeling(
    db: AsyncSession, project_id: uuid.UUID, newest: TrainedModel | None
) -> JobOut | None:
    if newest is None:
        return None
    query = select(Job).where(
        Job.project_id == project_id,
        Job.kind == suggestions.SUGGEST,
        Job.payload["model_connection_id"].as_string() == str(newest.connection_id),
    )
    job = await db.scalar(query.order_by(Job.id.desc()).limit(1))
    return JobOut.model_validate(job) if job else None


def _lesson(found: dict[str, Any], schema: LabelSchema) -> Lesson:
    classes = []
    for c in training.classes_of(schema):
        objects = found["objects"].get(c.id, 0)
        note = None
        if objects < training.LEAST_OBJECTS:
            note = "Left out until there are a few"
        elif objects < training.FEW_OBJECTS:
            note = "Few to learn from"
        classes.append(ToLearn(id=c.id, name=c.name, objects=objects, note=note))
    return Lesson(
        pictures=found["pictures"],
        checking=found["checking"],
        objects=sum(found["objects"].values()),
        outlines=found["outlines"],
        from_export=found["from_export"],
        keep_together=found["rule"].get("keep_together"),
        choices=found["choices"],
        alike=found["alike"],
        remedy=found["remedy"],
        classes=sorted(classes, key=lambda c: -c.objects),
    )


def _trained(
    row: TrainedModel, version: int, newest: TrainedModel | None, schema: LabelSchema
) -> TrainedOut:
    said = Training.model_validate(row.training)
    names = {c.id: c.name for c in schema.classes}
    score = None
    if row.score:
        classes = [
            TrainedClass(
                id=c["class_id"], name=names.get(c["class_id"], "A class that is gone"), **c
            )
            for c in row.score["classes"]
        ]
        # The model server measured it once, on the pictures that were kept aside then.
        same = said.score and row.score["pictures"] == row.lesson["checking"]
        score = TrainedScore(
            **{"alike": None} | row.score | {"classes": classes}, ap=said.score.ap if same else None
        )
    return TrainedOut(
        id=row.id,
        name=row.name,
        connection_id=row.connection_id,
        created_at=row.created_at,
        pictures=row.lesson["pictures"] - said.skipped,
        skipped=said.skipped,
        schema_version=version,
        seconds=said.seconds,
        device=said.device,
        base=said.base,
        origin=row.origin,
        score=score,
        comparable=bool(
            newest
            and newest.score
            and row.score
            and row.score["checked"] == newest.score["checked"]
        ),
    )


@router.post("/projects/{project_id}/training", status_code=202)
async def start_training(
    body: TrainIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Make a model from the final labels of a project. It is connected when it is ready.

    The result of the job says how good it is. While it runs, GET shows how far it is.
    """
    project = grant.row
    checker = await work.checker_for(db, project)
    if project.modality != Modality.IMAGE or not training.classes_of(checker.schema):
        raise Problem(
            422, "nothing_to_learn", "Only projects with boxes, polygons or masks in images train"
        )
    servers = await _servers(db, project.org_id)
    server = next((s for s in servers if body.server_id in (None, s.id)), None)
    if server is None:
        raise Problem(
            422,
            "no_server",
            "No connected model server can train. Connect one of this version, or check it again",
        )
    row = await training.start(
        db, project, checker.schema, server, grant.user.id, body.keep_together
    )
    version = await db.get_one(OntologyVersion, project.ontology_version_id)
    record(
        db,
        grant.org_id,
        grant.caller,
        "training.started",
        project,
        model=row.name,
        pictures=row.lesson["pictures"] + row.lesson["checking"],
        checking=row.lesson["checking"],
        objects=sum(row.lesson["objects"].values()),
        schema_version=version.version,
        keep_together=row.lesson["rule"].get("keep_together"),
    )
    await db.commit()
    return JobOut.model_validate(await db.get_one(Job, row.job_id))


@router.post("/projects/{project_id}/training/stop", status_code=204)
async def stop_training(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> None:
    """End the training that goes on. The best model so far is kept, if there is one."""
    row = await training.running(db, grant.row.id)
    server = await db.get(ModelConnection, row.server_id) if row and row.server_id else None
    if row is None or server is None:
        raise Problem(409, "not_running", "No training goes on in this project")
    record(db, grant.org_id, grant.caller, "training.stopped", grant.row, model=row.name)
    await db.commit()
    try:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            await assist.call(http, server, f"/train/{row.id}/stop", method="POST")
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{server.name}: {exc}") from exc


@router.get("/projects/{project_id}/training/{trained_model_id}/file")
async def download_trained_model(
    trained_model_id: uuid.UUID,
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)],
    db: Db,
) -> StreamingResponse:
    """Download a model to run it elsewhere: ONNX, its classes, and a short Python program."""
    row = await db.get(TrainedModel, trained_model_id)
    model = await db.get(ModelConnection, row.connection_id) if row and row.connection_id else None
    if row is None or model is None or row.project_id != grant.row.id:
        raise Problem(404, "not_found", "This project has no such model")
    record(db, grant.org_id, grant.caller, "training.downloaded", grant.row, model=row.name)
    await db.commit()

    async def parts() -> AsyncIterator[bytes]:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            async for part in assist.download(http, model, f"/models/{row.id}/file"):
                yield part

    content = parts()
    try:
        await anext(content)
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    name = re.sub(r"[^A-Za-z0-9_-]+", "-", row.name).strip("-") or "model"
    headers = {"Content-Disposition": f'attachment; filename="{name}.zip"'}
    return StreamingResponse(content, media_type="application/zip", headers=headers)


_PICTURE = {
    "requestBody": {
        "required": True,
        "content": {"image/*": {"schema": {"type": "string", "format": "binary"}}},
    }
}


@router.post("/models/{model_connection_id}/find", openapi_extra=_PICTURE)
async def find_objects(
    grant: Annotated[Grant[ModelConnection], allow(ModelConnection, P.MEMBER)],
    request: Request,
    db: Db,
    min_confidence: Annotated[
        float | None, Query(ge=0, le=1, description="Where the model is best, when omitted")
    ] = None,
) -> Findings:
    """Ask a trained model what is in a picture. The body is the file as it is.

    Nothing about the picture is kept. Boxes are x, y, width and height in pixels.
    """
    model = grant.row
    trained = model.config.get("trained")
    if not trained:
        raise Problem(422, "not_trained_here", f"{model.name} was not trained in a project here")
    await db.close()  # neither a slow upload nor a slow model must hold a database connection
    picture = bytearray()
    async for part in request.stream():
        picture += part
        if len(picture) > _MOST_BYTES:
            raise Problem(413, "too_large", "Send a picture of at most 100 MB")
    if not picture:
        raise Problem(422, "no_picture", "Send the picture as the body of the request")
    path = f"/models/{trained}/find"
    if min_confidence is not None:
        path += f"?min_confidence={min_confidence}"
    try:
        async with net.client(seconds=assist.WAIT_FOR_PERSON) as http:
            return Findings.model_validate(await assist.call(http, model, path, bytes(picture)))
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
