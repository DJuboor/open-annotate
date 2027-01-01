"""What looks like a label in the other recordings of a project. See finding/rest.py."""

import base64
import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import work
from openannotate_server.access import Grant, P, allow
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.finding import rest
from openannotate_server.labels import Kind, Modality, Slug
from openannotate_server.models import Item, Job, Project, Report, Task
from openannotate_server.protocol import PredictedLabel
from openannotate_server.queue import enqueue
from openannotate_server.schemas import In, JobOut, Out

router = APIRouter(tags=["models"])
Db = Annotated[AsyncSession, Depends(get_db)]
Managed = Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)]


class RestIn(In):
    """A label in a recording, whose like is wanted in the others."""

    item_id: uuid.UUID
    class_id: Slug
    start_ms: float = Field(ge=0)
    end_ms: float = Field(ge=0, description="The same as start_ms for a moment")
    channels: list[str] = Field(
        min_length=1,
        max_length=2000,
        description="Names of the channels to compare. The first 12 of those with the most samples "
        "a second count. Recordings are left out that lack those on which the label shows",
    )
    about: list[str] | None = Field(
        None, description="Channels that the label names. The labels that are suggested name them"
    )


class RestKept(Out):
    """What is suggested of it now."""

    places: int
    recordings: int
    taken_by_others: int = Field(
        description="Recordings that somebody took or finished in the meantime"
    )
    origin: str = Field(description="Of the suggestions, to find their tasks")
    taken: int = Field(description="How many of the most alike places that was asked for")
    without: list[int] = Field(description="Numbers of those among them that were left out")


class RestOut(Out):
    """The last search of a person, and what it found."""

    job: JobOut | None
    item_id: uuid.UUID
    task_id: uuid.UUID | None = Field(description="Of the recording with the label")
    key: str
    class_id: str
    start_ms: float
    end_ms: float
    recordings: int = Field(description="That were searched")
    busy: int = Field(description="Recordings that are finished or in use, and not searched")
    without: int = Field(description="Recordings that lack the channels of the label")
    unread: int = Field(description="Recordings whose files could not be read")
    found: int = Field(description="Places that can be looked at, the most alike ones")
    count: int = Field(description="Places in all that are somewhat alike")
    likely: int = Field(description="How many are likely the same, from the most alike on")
    picture: list[int] = Field(
        description="The label as it looks on the channel that shows most of it, with half of its "
        "width on both sides: the lowest and the highest value of each column, from 1 to 255. 0 "
        "means that nothing was recorded",
    )
    marks: tuple[float, float] = Field(
        description="Where in a picture the label starts and ends, from 0 to 1"
    )
    kept: RestKept | None


class RestPlace(Out):
    """A place that looks like the label."""

    n: int = Field(description="Its number among all, from 0 for the most alike")
    task_id: uuid.UUID
    key: str
    start_ms: float
    score: float = Field(description="How much alike it is, from 0.3 to 1")
    picture: list[int]


class RestKeepIn(In):
    """Which places to suggest."""

    taken: int = Field(
        ge=0, le=rest.MOST, description="How many of the most alike. 0 takes all suggestions back"
    )
    without: list[int] = Field(
        [], max_length=rest.MOST, description="Numbers of places among them that are something else"
    )


async def _report(db: AsyncSession, grant: Grant[Project]) -> Report:
    report = await rest.report_of(db, grant.row.id, grant.user.id)
    if report is None or not report.result:
        raise Problem(404, "nothing_searched", "Nothing was searched here. Start from a label")
    return report


@router.post("/projects/{project_id}/rest", status_code=202)
async def find_the_rest(body: RestIn, grant: Managed, db: Db) -> JobOut:
    """Look in all open recordings of a project for what looks like a label.

    It takes the place of what the same person searched before. Nothing is suggested yet.
    """
    project = grant.row
    of_item = select(Item).join(Task, Task.item_id == Item.id)
    item = await db.scalar(of_item.where(Task.project_id == project.id, Item.id == body.item_id))
    if item is None:
        raise Problem(404, "not_found", "This recording is not in this project")
    if item.modality != Modality.SERIES:
        raise Problem(422, "no_recording", "This works for measurements over time")
    checker = await work.checker_for(db, project)
    data: dict[str, Any] = {"start_ms": body.start_ms, "end_ms": body.end_ms}
    data |= {"channels": body.about} if body.about else {}
    label = PredictedLabel(class_id=body.class_id, kind=Kind.SEGMENT, data=data)
    try:
        checker.check(label, Modality.SERIES)
    except ValueError as exc:
        raise Problem(422, "bad_label", f"This label does not fit the project: {exc}") from exc
    marked = rest.Marked(
        **body.model_dump(),
        key=item.key,
        class_name=next(c.name for c in checker.schema.classes if c.id == body.class_id),
    )
    job = await rest.start(db, project, marked, grant.user.id)
    await db.commit()
    return JobOut.model_validate(job)


@router.get("/projects/{project_id}/rest")
async def get_the_rest(grant: Managed, db: Db) -> RestOut | None:
    """Return how far the last search of this person is, and what it found. null without any."""
    report = await rest.report_of(db, grant.row.id, grant.user.id)
    job = await db.get(Job, report.job_id) if report and report.job_id else None
    if report is None or not (report.result or job):
        return None
    result = report.result or {}
    label = result.get("label") or (job.payload["label"] if job else {})
    task = select(Task.id).where(
        Task.project_id == grant.row.id, Task.item_id == uuid.UUID(label["item_id"])
    )
    length = label["end_ms"] - label["start_ms"]
    start = result.get("marks", 0.5)
    names = ("recordings", "busy", "without", "unread", "count", "likely")
    return RestOut(
        job=JobOut.model_validate(job) if job else None,
        task_id=await db.scalar(task),
        **{k: label[k] for k in ("item_id", "key", "class_id", "start_ms", "end_ms")},
        **{name: result.get(name, 0) for name in names},
        found=len(result.get("starts", ())),
        picture=list(base64.b64decode(result.get("picture", ""))),
        marks=(start, start + length / result.get("wide_ms", 1)),
        kept=result.get("kept"),
    )


@router.get("/projects/{project_id}/rest/places")
async def list_places(
    grant: Managed,
    db: Db,
    first: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=200)] = 48,
) -> list[RestPlace]:
    """Return some of the places that were found, the most alike first."""
    result = (await _report(db, grant)).result or {}
    pictures = base64.b64decode(result["pictures"])
    size = len(base64.b64decode(result["picture"]))
    return [
        RestPlace(
            n=n,
            task_id=result["tasks"][result["which"][n]],
            key=result["keys"][result["which"][n]],
            start_ms=result["starts"][n],
            score=result["scores"][n],
            picture=list(pictures[n * size : (n + 1) * size]),
        )
        for n in range(first, min(first + limit, len(result["starts"])))
    ]


@router.post("/projects/{project_id}/rest/keep", status_code=202)
async def keep_the_rest(body: RestKeepIn, grant: Managed, db: Db) -> JobOut:
    """Suggest the most alike places in their recordings, for people to check.

    They are added to what is suggested there already, and take the place of what was kept of the
    same search before. Recordings that somebody took in the meantime stay as they are.
    """
    project = grant.row
    report = await _report(db, grant)
    job = enqueue(
        db,
        rest.KEEP,
        body.model_dump() | {"report_id": str(report.id)},
        org_id=grant.org_id,
        project_id=project.id,
        created_by=grant.user.id,
        priority=5,
    )
    await db.flush()
    name = rest.name_for(report.result)
    record(db, grant.org_id, grant.caller, "suggestions.started", project, model=name)
    await db.commit()
    return JobOut.model_validate(job)
