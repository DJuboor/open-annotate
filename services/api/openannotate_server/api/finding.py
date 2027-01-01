"""FinderOut everything in an open task with the model that is always there.

It answers about a picture at once, like any other model: POST /tasks/{task_id}/predict. A video
takes longer, so a job looks through it while people go on labeling.
"""

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import Field
from sqlalchemy import func, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import work
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.assist import open_item
from openannotate_server.api.tasks import AnnotationIn
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.finding import finder
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.models import Item, Job, JobState, Source, Task, new_id
from openannotate_server.schemas import Out

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]
Opened = Annotated[Grant[Task], allow(Task, P.TASK_ANNOTATE)]


class FinderOut(Out):
    """What the built-in finder looks for in a picture or a video, and how far it is."""

    model_connection_id: uuid.UUID = Field(description="What to call it in other requests")
    finds: list[str] = Field(
        description="Ids of the classes that it looks for. Empty when it cannot help here"
    )
    unknown: list[str] = Field(description="Ids of the classes with boxes that it does not know")
    seconds: float | None = Field(description="About how long it takes for this video")
    state: Literal["none", "waiting", "looking", "done", "failed"] = Field(
        description="Of looking through this video for these classes, whoever asked for it"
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


async def _finding(
    db: AsyncSession, task: Task, item: Item, schema: LabelSchema, job: Job | None
) -> FinderOut:
    classes = finder.classes_for(schema)
    boxed = [c.id for c in schema.classes if Kind.BBOX in c.kinds]
    is_video = item.modality == Modality.VIDEO
    found = FinderOut(
        model_connection_id=finder.ID,
        finds=list(classes),
        unknown=[i for i in boxed if i not in classes],
        seconds=await finder.seconds_for(db, task.project_id, item) if is_video else None,
        state=_STATES[job.state] if job else "none",
    )
    if job and job.state in (JobState.QUEUED, JobState.RUNNING):
        found.progress = job.progress
    elif job and job.state == JobState.FAILED:
        found.problem = job.error
    elif job and job.state == JobState.SUCCEEDED and job.result:
        found.progress = 1
        found.annotations = [
            AnnotationIn(id=new_id(), source=Source.MODEL, **label)
            for label in job.result["labels"]
        ]
    return found


@router.get("/tasks/{task_id}/find")
async def read_finding(grant: Opened, db: Db) -> FinderOut:
    """Say what the built-in finder can look for in the open task.

    For a video also whether somebody had it looked through, how far that is, and what was found.
    """
    assert grant.project is not None
    nothing = FinderOut(
        model_connection_id=finder.ID, finds=[], unknown=[], seconds=None, state="none"
    )
    if grant.project.modality not in finder.MODALITIES or finder.model() is None:
        return nothing
    try:
        item, _ = await open_item(grant, db)
    except Problem as exc:
        if exc.code == "not_ready":  # the editor says why, and this is no mistake of anybody
            return nothing
        raise
    schema = (await work.checker_for(db, grant.project)).schema
    classes = finder.classes_for(schema)
    job = await finder.job_of(db, grant.row.project_id, item, classes)
    return await _finding(db, grant.row, item, schema, job)


@router.post("/tasks/{task_id}/find", status_code=202)
async def start_finding(grant: Opened, db: Db) -> FinderOut:
    """Look for everything in the video of the open task, and follow it, in the background.

    When somebody asked for the same before, this returns what that found, or how far it is.
    """
    item, _ = await open_item(grant, db)
    assert grant.project is not None
    schema = (await work.checker_for(db, grant.project)).schema
    if item.modality != Modality.VIDEO:
        raise Problem(
            422, "not_a_video", "This is for videos. Ask about a picture with /tasks/{id}/predict"
        )
    if finder.model() is None:
        raise Problem(
            422,
            "not_installed",
            "The built-in finder is not installed. Run openannotate-server fetch-models",
        )
    classes = finder.classes_for(schema)
    if not classes:
        raise Problem(
            422,
            "model_cannot_help",
            "It knows 365 everyday things, and none of the classes marked with boxes is one of "
            "them",
        )
    job = await finder.start(db, grant.row, item, classes)
    await db.commit()
    return await _finding(db, grant.row, item, schema, job)


@router.delete("/tasks/{task_id}/find", status_code=204)
async def stop_finding(grant: Opened, db: Db) -> None:
    """Stop looking through the video of the open task, for everybody who waits for it."""
    item, _ = await open_item(grant, db)
    assert grant.project is not None
    schema = (await work.checker_for(db, grant.project)).schema
    job = await finder.job_of(db, grant.row.project_id, item, finder.classes_for(schema))
    if job:
        await db.execute(
            update(Job)
            .where(Job.id == job.id, Job.state.in_([JobState.QUEUED, JobState.RUNNING]))
            .values(state=JobState.CANCELLED, locked_until=None, finished_at=func.now())
        )
        await db.commit()
