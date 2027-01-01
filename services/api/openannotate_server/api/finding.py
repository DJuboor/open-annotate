"""Find everything in an open task with a model that is always there.

It answers about a picture at once, like any other model: POST /tasks/{task_id}/predict. A video or
a recording takes longer, so a job looks through it while people go on labeling. A connected model
that finds things by name can look through a video in the same way.
"""

import uuid
from dataclasses import dataclass
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import func, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, suggestions, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.assist import open_item
from openannotate_server.api.tasks import AnnotationIn
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.finding import finder, heart, tracks
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.models import Item, Job, JobState, ModelConnection, Source, Task, new_id
from openannotate_server.schemas import Out

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]
Opened = Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)]
Model = Annotated[
    uuid.UUID | None,
    Query(
        alias="model_connection_id",
        description="A connected model that finds objects by name in videos. Leave it out for the "
        "built-in one: the finder for pictures and videos, or the heartbeat finder for time series",
    ),
]


class FinderOut(Out):
    """What a model looks for in an item, and how far it is."""

    model_connection_id: uuid.UUID = Field(description="What to call it in other requests")
    finds: list[str] = Field(
        description="Ids of the classes that it looks for. Empty when it cannot help here"
    )
    unknown: list[str] = Field(description="Ids of the classes with boxes that it does not know")
    seconds: float | None = Field(
        description="About how long it takes for this video. null when that is not known"
    )
    looks_a_second: int = Field(
        description="How many frames of each second it looks at, when this is a video"
    )
    state: Literal["none", "waiting", "looking", "done", "failed"] = Field(
        description="Of looking through this item for these classes, whoever asked for it"
    )
    progress: float = Field(0, ge=0, le=1)
    problem: str | None = Field(None, description="Why it failed")
    annotations: list[AnnotationIn] = Field(
        [], description="What it found, once it is done. Nothing is saved until somebody keeps it"
    )


_STATES: dict[str, Literal["none", "waiting", "looking", "done", "failed"]] = {
    JobState.QUEUED: "waiting",
    JobState.RUNNING: "looking",
    JobState.SUCCEEDED: "done",
    JobState.FAILED: "failed",
    JobState.CANCELLED: "none",
}


@dataclass
class _Search:
    """What is looked for, by the built-in finder or a connected model."""

    model_id: uuid.UUID
    kind: str  # of the job
    asked: dict[str, Any]
    finds: list[str]


def _built_in(grant: Grant[Task]) -> uuid.UUID:
    """Return the id of the model that is always there for what a project is made of."""
    assert grant.project is not None
    return heart.ID if grant.project.modality == Modality.SERIES else finder.ID


async def _search(
    db: AsyncSession, grant: Grant[Task], item: Item, schema: LabelSchema, model_id: uuid.UUID
) -> _Search:
    if model_id == heart.ID:
        found = heart.class_for(schema)
        finds = [found] if found else []
        return _Search(model_id, heart.FIND, heart.asked(item, found), finds)
    if model_id == finder.ID:
        classes = finder.classes_for(schema)
        return _Search(model_id, finder.FIND, finder.asked(item, classes), list(classes))
    model = await db.get(ModelConnection, model_id)
    if model is None or model.org_id != grant.org_id:
        raise Problem(404, "not_found", "Model not found")
    try:
        await assist.know(db, model)
    except assist.ModelError as exc:
        raise Problem(502, "model_failed", f"{model.name}: {exc}") from exc
    assert grant.project is not None
    checker = await work.checker_for(db, grant.project)
    _, asked = suggestions.plan_following(model, grant.project, checker)
    asked["item_id"] = str(item.id)
    finds = list(dict.fromkeys(id_ for id_, *_ in asked["classes"]))  # one may have several names
    return _Search(model_id, suggestions.FOLLOW, asked, finds)


async def _finding(
    db: AsyncSession, task: Task, item: Item, schema: LabelSchema, search: _Search, job: Job | None
) -> FinderOut:
    boxed = [c.id for c in schema.classes if Kind.BBOX in c.kinds]
    is_known = item.modality == Modality.VIDEO and search.model_id == finder.ID
    found = FinderOut(
        model_connection_id=search.model_id,
        finds=search.finds,
        unknown=[i for i in boxed if i not in search.finds],
        seconds=await finder.seconds_for(db, task.project_id, item) if is_known else None,
        looks_a_second=tracks.LOOKS,
        state=_STATES[job.state] if job else "none",
    )
    if job and job.state in (JobState.QUEUED, JobState.RUNNING):
        found.progress = job.progress
    elif job and job.state == JobState.FAILED:
        found.problem = job.error
    elif job and job.state == JobState.SUCCEEDED and job.result:
        found.progress = 1
        found.annotations = [
            AnnotationIn(id=new_id(), source=Source.MODEL, edited=False, **label)
            for label in job.result["labels"]
        ]
    return found


@router.get("/tasks/{task_id}/find")
async def read_finding(grant: Opened, db: Db, model_id: Model = None) -> FinderOut:
    """Say what a model can look for in the open task, by itself the built-in one.

    For a video or a recording also whether somebody had it looked through, how far that is, and
    what was found. Heartbeats that are least like the others of their recording come first.
    """
    assert grant.project is not None
    model_id = model_id or _built_in(grant)
    nothing = FinderOut(
        model_connection_id=model_id,
        finds=[],
        unknown=[],
        seconds=None,
        looks_a_second=tracks.LOOKS,
        state="none",
    )
    is_missing = model_id == finder.ID and finder.model() is None
    if grant.project.modality not in (*finder.MODALITIES, Modality.SERIES) or is_missing:
        return nothing
    try:
        item, _ = await open_item(grant, db)
    except Problem as exc:
        if exc.code == "not_ready":  # the editor says why, and this is no mistake of anybody
            return nothing
        raise
    schema = (await work.checker_for(db, grant.project)).schema
    search = await _search(db, grant, item, schema, model_id)
    job = await finder.job_of(db, grant.row.project_id, search.kind, search.asked)
    return await _finding(db, grant.row, item, schema, search, job)


@router.post("/tasks/{task_id}/find", status_code=202)
async def start_finding(grant: Opened, db: Db, model_id: Model = None) -> FinderOut:
    """Look for everything in the video or the recording of the open task, in the background.

    When somebody asked for the same before, this returns what that found, or how far it is.
    """
    item, _ = await open_item(grant, db)
    assert grant.project is not None
    schema = (await work.checker_for(db, grant.project)).schema
    model_id = model_id or _built_in(grant)
    if item.modality not in (Modality.VIDEO, Modality.SERIES):
        why = "This is for videos and time series. Ask about a picture with /tasks/{id}/predict"
        raise Problem(422, "not_a_video", why)
    if model_id == finder.ID and finder.model() is None:
        raise Problem(
            422,
            "not_installed",
            "The built-in finder is not installed. Run openannotate-server fetch-models",
        )
    search = await _search(db, grant, item, schema, model_id)
    if not search.finds:
        why = "It knows 365 everyday things, and no class that is marked with boxes is one of them"
        if model_id == heart.ID:
            why = "It finds heartbeats, and no class for moments is called Normal beat or Heartbeat"
        raise Problem(422, "model_cannot_help", why)
    job = await finder.start(db, grant.row, item.org_id, search.kind, search.asked)
    await db.commit()
    return await _finding(db, grant.row, item, schema, search, job)


@router.delete("/tasks/{task_id}/find", status_code=204)
async def stop_finding(grant: Opened, db: Db, model_id: Model = None) -> None:
    """Stop looking through the item of the open task, for everybody who waits for it."""
    item, _ = await open_item(grant, db)
    assert grant.project is not None
    schema = (await work.checker_for(db, grant.project)).schema
    search = await _search(db, grant, item, schema, model_id or _built_in(grant))
    job = await finder.job_of(db, grant.row.project_id, search.kind, search.asked)
    if job:
        await db.execute(
            update(Job)
            .where(Job.id == job.id, Job.state.in_([JobState.QUEUED, JobState.RUNNING]))
            .values(state=JobState.CANCELLED, locked_until=None, finished_at=func.now())
        )
        await db.commit()
