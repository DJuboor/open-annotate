"""Found objects one by one. See objects.py for how it works, and tiles.py for the pictures."""

import math
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Annotated, Any, Literal, Self

from fastapi import APIRouter, Depends, Query, Response
from pydantic import Field, model_validator
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import object_quality, objects, quality, tiles, work
from openannotate_server.access import Grant, P, allow
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.labels import Kind, Slug
from openannotate_server.models import Project
from openannotate_server.object_quality import Share
from openannotate_server.queue import enqueue
from openannotate_server.reports import latest
from openannotate_server.schemas import In, JobOut, Out

router = APIRouter(tags=["objects"])
Db = Annotated[AsyncSession, Depends(get_db)]
Reviewed = Annotated[Grant[Project], allow(Project, P.TASK_REVIEW)]

_MOST = 5000


class ShareOut(Out):
    """A share, measured on some objects, with the range that holds the true one in 95 % of cases.

    The range counts pictures, because objects in one picture are often right or wrong together.
    """

    right: int
    total: int
    pictures: int = Field(description="Pictures that these objects are in")
    low: float | None = Field(description="null when there are too few to say")
    high: float | None
    reaches: bool = Field(description="The lower end is as high as the goal of the project")
    missing: int | None = Field(
        description="About how many more objects it takes until it likely reaches the goal. null "
        "when it is not that good"
    )
    missing_pictures: int | None = Field(description="The same in pictures, where that is known")

    @classmethod
    def made_from(cls, result: dict[str, Any] | None, goal: float) -> Self:
        """Read what the report kept, and compare it with a goal."""
        share = Share(**result) if result else None
        reaches = share is not None and share.is_known and share.low >= goal
        missing = 0 if reaches else object_quality.missing(share, goal)
        known = share if share and share.is_known else None
        per_picture = share.total / share.pictures if share else None
        return cls(
            right=share.right if share else 0,
            total=share.total if share else 0,
            pictures=share.pictures if share else 0,
            low=known and known.low,
            high=known and known.high,
            reaches=reaches,
            missing=missing,
            missing_pictures=math.ceil(missing / per_picture) if missing and per_picture else None,
        )


class FoundClass(Out):
    """A class, and how far people are with what models found of it."""

    class_id: str
    left: int = Field(description="Objects nobody has decided about, in pictures that are open")
    right: int
    wrong: int
    other: int = Field(description="People gave these another class")
    precision: ShareOut = Field(
        description="Right among the marked: how many of the objects that a model marked are "
        "right, from those that people got by chance"
    )
    precision_left: ShareOut = Field(
        description="The same among objects that are as sure as those nobody has decided about"
    )
    recall: ShareOut = Field(
        description="Found among all: the share of the objects it marked, of those that people "
        "found who labeled pictures without seeing suggestions"
    )


class Finishing(Out):
    """The pictures that can be finished without opening them, once the model is good enough."""

    is_ready: bool = Field(
        description="For every class with objects, enough of those it marked are right, and it "
        "found enough of those that are there. See precision_left and recall"
    )
    never: str | None = Field(description="Why this project always needs people to open pictures")
    pictures: int = Field(description="Pictures that would be finished now")
    checked: int = Field(description="Objects in them that somebody decided about")
    unchecked: int = Field(description="Objects in them that stay as the model marked them")
    blind_percent: int = Field(
        description="Pictures of 100 that go to people without suggestions instead, to go on "
        "measuring"
    )
    finished: int = Field(description="Pictures that were finished in this way before")


class FoundObjects(Out):
    """What models found in a project, class by class."""

    classes: list[FoundClass]
    goal: float = Field(description="object_goal of the project")
    finishing: Finishing
    computed_at: datetime | None = Field(
        description="When these numbers were true. null until they exist: ask again in a moment"
    )
    refreshing: bool = Field(description="Newer numbers are on their way")


class CutOut(Out):
    """A part of a picture as a file of its own."""

    box: tuple[int, int, int, int] = Field(
        description="Left, top, width and height of the part in pixels of the picture"
    )
    url: str = Field(description="Opens without signing in, until it expires")


class FoundObjectOut(Out):
    """An object that a model found, to decide about."""

    id: uuid.UUID
    task_id: uuid.UUID
    name: str = Field(description="The name of its picture")
    kind: Kind
    confidence: float | None
    rings: list[list[tuple[float, float]]] = Field(
        description="Its outline in pixels of the picture, holes included"
    )
    near: CutOut = Field(description="The object with a little of what is around it")
    wide: CutOut = Field(description="The same with more around it, and larger")


class NextObjectsIn(In):
    """Which objects to get next."""

    class_id: Slug
    limit: int = Field(60, ge=1, le=500)
    side: int = Field(320, ge=1, le=2000, description="How large they are shown, in pixels")
    besides: list[uuid.UUID] = Field(
        [], max_length=_MOST, description="Those that are on the screen already"
    )


class DecideIn(In):
    """What somebody says about objects."""

    ids: list[uuid.UUID] = Field(min_length=1, max_length=_MOST)
    verdict: Literal["right", "wrong", "other"] | None = Field(
        description="other when it is an object of another class. null takes back what was said"
    )
    class_id: Slug | None = Field(None, description="The other class")

    @model_validator(mode="after")
    def _names_the_class(self) -> Self:
        if (self.verdict == "other") != (self.class_id is not None):
            raise ValueError("class_id belongs to the verdict other, and only to it")
        return self


class Decided(Out):
    """What came of a decision."""

    gone: list[uuid.UUID] = Field(
        description="Objects that it does not count for, because somebody labels their picture "
        "by now or a model looked at it again"
    )
    at: datetime = Field(description="Numbers computed after this have it")


def _class_out(class_id: str, found: dict[str, Any], goal: float) -> FoundClass:
    return FoundClass(
        class_id=class_id,
        **{name: found.get(name, 0) for name in ("left", "right", "wrong", "other")},
        **{
            name: ShareOut.made_from(found.get(name), goal)
            for name in ("precision", "precision_left", "recall")
        },
    )


def _is_good_enough(classes: Sequence[FoundClass]) -> bool:
    """Return whether every class reaches the goal. A class that nobody ever saw says nothing."""
    seen = [c for c in classes if c.left + c.right + c.wrong + c.other + c.recall.total]
    return bool(seen) and all(
        (c.left == 0 or c.precision_left.reaches) and c.recall.reaches for c in seen
    )


@router.get("/projects/{project_id}/objects")
async def list_found_objects(grant: Reviewed, db: Db) -> FoundObjects:
    """Say how many objects models found of each class, and how many of them are decided."""
    project = grant.row
    found = await latest(
        db,
        "objects",
        org_id=grant.org_id,
        project_id=project.id,
        at_once=await quality.is_small(db, project),
    )
    schema = (await work.checker_for(db, project)).schema
    workflow = work.workflow_of(project)
    known = (found.result or {}).get("classes", {})
    classes = [
        _class_out(c.id, known.get(c.id, {}), workflow.object_goal)
        for c in objects.classes_of(project, schema)
    ]
    counts = (found.result or {}).get("finishing", {})
    return FoundObjects(
        classes=classes,
        goal=workflow.object_goal,
        finishing=Finishing(
            is_ready=_is_good_enough(classes),
            never=objects.needs_people(project, schema),
            blind_percent=max(workflow.blind_percent, objects.LEAST_BLIND),
            **{n: counts.get(n, 0) for n in ("pictures", "checked", "unchecked", "finished")},
        ),
        computed_at=found.computed_at,
        refreshing=found.refreshing,
    )


@router.post("/projects/{project_id}/objects/next")
async def get_next_objects(body: NextObjectsIn, grant: Reviewed, db: Db) -> list[FoundObjectOut]:
    """Return the next objects of a class to decide about, the least sure first.

    Some are there by chance, to measure how good the model is. Nobody else gets the same ones in
    the next minutes.
    """
    found = await objects.next_page(
        db,
        grant.row,
        grant.user.id,
        body.class_id,
        limit=body.limit,
        side=body.side,
        besides=body.besides,
    )
    await db.commit()
    return [FoundObjectOut.model_validate(one) for one in found]


@router.post("/projects/{project_id}/objects/decide")
async def decide_objects(body: DecideIn, grant: Reviewed, db: Db) -> Decided:
    """Say that objects are right, wrong or of another class, or take that back."""
    gone = await objects.decide(db, grant.row, grant.user.id, body.ids, body.verdict, body.class_id)
    await db.commit()
    return Decided(gone=gone, at=datetime.now(UTC))


@router.post("/projects/{project_id}/objects/finish", status_code=202)
async def finish_pictures(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], db: Db
) -> JobOut:
    """Finish the open pictures without opening them, with what was checked and what a model said.

    It has to be good enough at every class, see GET objects. Pictures that somebody works on, and
    a share for people who do not see suggestions, stay open. To undo it, reopen the tasks with
    finished_by_model and the origin “Checked object by object”.
    """
    project = grant.row
    now = (await list_found_objects(grant, db)).finishing
    if now.never:
        raise Problem(422, "needs_people", f"{now.never}. So people open every picture")
    if not now.is_ready:
        raise Problem(
            409,
            "not_good_enough",
            "The model does not surely reach the goal for every class yet. Check more objects, or "
            "let people label more pictures without suggestions",
        )
    if not now.pictures:
        raise Problem(422, "no_tasks", "No open picture is left to finish")
    project.workflow = project.workflow | {"blind_percent": now.blind_percent}
    job = enqueue(
        db,
        objects.FINISH,
        org_id=grant.org_id,
        project_id=project.id,
        created_by=grant.user.id,
    )
    await db.flush()
    record(
        db,
        grant.org_id,
        grant.caller,
        objects.FINISHED,
        project,
        **now.model_dump(include={"pictures", "checked", "unchecked", "blind_percent"}),
        goal=work.workflow_of(project).object_goal,
    )
    await db.commit()
    return JobOut.model_validate(job)


@router.get("/tiles", include_in_schema=False)
async def read_tile(
    place: str,
    key: str,
    size: Annotated[str, Query(pattern=r"^\d+,\d+$")],
    box: Annotated[str, Query(pattern=r"^\d+,\d+,\d+,\d+$")],
    side: int,
    e: int,
    s: str,
) -> Response:
    """Return a part of a picture. The signature in the address is the permission."""
    width, height = map(int, size.split(","))
    left, top, across, down = map(int, box.split(","))
    tile = tiles.Tile(place, key, (width, height), (left, top, across, down), side)
    if not tile.is_signed(e, s):
        raise Problem(403, "link_expired", "This link has expired. Reload the page")
    try:
        picture = await tiles.cut(tile)
    except FileNotFoundError as exc:
        raise Problem(404, "not_found", "This file no longer exists in storage") from exc
    headers = {"Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff"}
    return Response(picture, media_type="image/jpeg", headers=headers)
