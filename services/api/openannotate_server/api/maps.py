"""Maps of datasets, and what is asked about their points."""

import base64
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Response
from pydantic import Field, model_validator
from sqlalchemy import exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import doubts, items, layers, maps, search, tasklist
from openannotate_server.access import Grant, P, allow
from openannotate_server.alike import Way, ways_of
from openannotate_server.cards import MapItem
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.items import ItemFilter
from openannotate_server.layers import LayerChoice, MapLayer, View
from openannotate_server.maps import DatasetMapStatus, Found, MapStatus
from openannotate_server.models import Dataset, DatasetMap, Item, Project, ProjectMember, Task
from openannotate_server.schemas import In, JobOut, Out
from openannotate_server.tasklist import TaskFilter

router = APIRouter(tags=["maps"])
Db = Annotated[AsyncSession, Depends(get_db)]
MapId = Annotated[uuid.UUID, Query(description="The map whose points the answer is about")]
By = Annotated[str, Query(max_length=300, description="One of the layers that the map offers")]
AlikeBy = Annotated[
    Way | None,
    Query(description="How items are compared. Without it, this is about the map that opens first"),
]


class MapPoints(Out):
    """The numbers of every point as base64, one after another and little-endian."""

    count: int
    places: str = Field(
        description="Two uint16 each: x and y, from 0 to 65535 over the whole width and height"
    )
    region_of: str = Field(description="A uint16 each: a position in regions, or 65535 for none")
    oddness: str = Field(description="A uint8 each: 255 for the item most unlike all others")


class MapFind(In):
    """What to look for: a filter, and words or an item that the others are compared with."""

    map_id: uuid.UUID
    q: str | None = Field(None, min_length=1, max_length=1000, description="What to look for")
    like: uuid.UUID | None = Field(None, description="An item that others should resemble")

    @model_validator(mode="after")
    def _has_one_example(self) -> "MapFind":
        if self.q is not None and self.like is not None:
            raise ValueError("Look for words or for what is like an item, and not for both")
        return self


class ItemsFind(MapFind):
    """What to look for among the items of a dataset."""

    filter: ItemFilter | None = None


class TasksFind(MapFind):
    """What to look for among the tasks of a project."""

    filter: TaskFilter | None = None


class MapFound(Out):
    """Which points match, and how well each fits."""

    count: int = Field(description="Points that match the filter, or all that were compared")
    bits: str | None = Field(description="The points that match the filter, as in a filter")
    closeness: str | None = Field(
        description="A uint8 for each point as base64: how well it fits, 255 best"
    )
    best: list[int] = Field(description="Up to 100 points that match and fit best, best first")
    named: int = Field(
        description="Points that match and have the words in the name of their item, when these "
        "are few. They fit best"
    )


class PointsIn(In):
    """Some points of a map."""

    map_id: uuid.UUID
    points: list[Annotated[int, Field(ge=0, lt=2**31)]] = Field(max_length=200)


def _found_out(found: Found) -> MapFound:
    bits = found.matches
    return MapFound(
        count=found.count,
        bits=None if bits is None else maps.as_base64(maps.as_bits(bits)),
        closeness=None if found.closeness is None else maps.as_base64(found.closeness),
        best=found.best,
        named=found.named,
    )


async def _wanted(
    db: AsyncSession, made: DatasetMap, owner: Dataset | Project, body: MapFind
) -> search.Wanted | None:
    if body.like is not None:
        return await maps.vector_like(db, made, owner, body.like)
    return await maps.vector_of(db, made, body.q) if body.q else None


# --- Maps --------------------------------------------------------------------------------


@router.get("/datasets/{dataset_id}/map")
async def get_dataset_map(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db, way: AlikeBy = None
) -> DatasetMapStatus:
    """Return a map of a dataset, how much is on it, and what is being done about it.

    There is one for each way to compare the items: recordings can be alike by who speaks, by what
    is said, or by what they sound like.
    """
    return await maps.status_of(db, grant.row, way)


@router.post("/datasets/{dataset_id}/map", status_code=202)
async def renew_dataset_map(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_WRITE)],
    db: Db,
    way: Annotated[
        Way | None,
        Query(
            description="How items are compared. Without it, every map is made for which one "
            "processor needs less than an hour"
        ),
    ] = None,
) -> JobOut:
    """Make a map of a dataset, or a new one that starts from the last.

    Small datasets get theirs without being asked, a minute after items were added.
    """
    dataset = grant.row
    ways = [way] if way else ways_of(dataset.modalities)
    made_by = await search.embedders(db, dataset.org_id)
    if ways and not made_by.keys() & set(ways):
        await search.find_embedder(db, dataset.org_id, ways[0])
    status = await maps.status_of(db, dataset, way)
    if not status.possible or way not in (None, status.way):
        raise Problem(
            409,
            "nothing_for_a_map",
            status.reason
            or "None of these items can be on such a map. Files can only be once they were read",
        )
    job = await maps.renew(db, dataset, grant.user.id, way)
    await db.commit()
    await db.refresh(job)
    return JobOut.model_validate(job)


@router.get("/projects/{project_id}/maps")
async def list_project_maps(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db, way: AlikeBy = None
) -> list[MapStatus]:
    """Return the maps of the datasets that a project has items of, most tasks first.

    The numbers of items are about this project. Regions are called by what people said here: the
    answer that most gave, or a class that most items have, where it is rare elsewhere.
    """
    found = await maps.statuses_in(db, grant.row, way)
    await layers.name_regions(db, grant.row, found)
    return found


@router.get("/dataset-maps/{dataset_map_id}/points")
async def get_map_points(
    grant: Annotated[Grant[DatasetMap], allow(DatasetMap, P.MEMBER)], db: Db, response: Response
) -> MapPoints:
    """Return where every point of a map is. This never changes, so it is kept by the browser."""
    numbers = select(DatasetMap.places, DatasetMap.region_of, DatasetMap.oddness)
    row = (await db.execute(numbers.where(DatasetMap.id == grant.row.id))).one()
    response.headers["Cache-Control"] = "private, max-age=31536000, immutable"
    packed = {name: base64.b64encode(value).decode() for name, value in row._mapping.items()}
    return MapPoints(count=grant.row.count, **packed)


# --- In a dataset ------------------------------------------------------------------------


async def _dataset_view(db: AsyncSession, grant: Grant[Dataset], map_id: uuid.UUID) -> View:
    """Return a map with the projects that the caller can open and that have items of it."""
    made = await maps.map_for(db, map_id, grant.row)
    uses = exists().where(
        Task.project_id == Project.id, Task.item_id == Item.id, Item.dataset_id == grant.row.id
    )
    query = select(Project.id, Project.name).where(
        Project.org_id == grant.org_id, Project.deleted_at.is_(None), uses
    )
    if not grant.can(P.PROJECTS_ALL):
        is_member = exists().where(
            ProjectMember.project_id == Project.id, ProjectMember.user_id == grant.user.id
        )
        query = query.where(is_member)
    projects = await db.execute(query.order_by(Project.id.desc()))
    return View(made, projects=dict(projects.all()))


@router.get("/datasets/{dataset_id}/map/layers")
async def list_map_layers(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db, map_id: MapId
) -> list[LayerChoice]:
    """Return what the points can be colored by: everything known about many of the items."""
    return await layers.choices(db, grant.row, await _dataset_view(db, grant, map_id))


@router.get("/datasets/{dataset_id}/map/layer")
async def get_map_layer(
    grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db, map_id: MapId, by: By
) -> MapLayer:
    """Return a color for every point."""
    return await layers.layer(db, await _dataset_view(db, grant, map_id), by)


@router.post("/datasets/{dataset_id}/map/find")
async def find_on_map(
    body: ItemsFind, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> MapFound:
    """Find the points that match a filter, and say how well each fits words or an example."""
    dataset = grant.row
    made = await maps.map_for(db, body.map_id, dataset)
    wanted = await _wanted(db, made, dataset, body)
    where = items.conditions(dataset.id, body.filter) if body.filter else None
    return _found_out(await maps.find(db, made, dataset, where, wanted, body.q))


@router.post("/datasets/{dataset_id}/map/items")
async def get_items_on_map(
    body: PointsIn, grant: Annotated[Grant[Dataset], allow(Dataset, P.DATA_READ)], db: Db
) -> list[MapItem]:
    """Return the items at some points, in their order. Those that were deleted are left out."""
    return await maps.items_at(db, await maps.map_for(db, body.map_id, grant.row), body.points)


# --- In a project ------------------------------------------------------------------------


async def _project_view(db: AsyncSession, grant: Grant[Project], map_id: uuid.UUID) -> View:
    project = grant.row
    made = await maps.map_for(db, map_id, project)
    return await View.of_project(
        db, made, project, is_blind=grant.hides_names(project), knows_models=grant.knows_models
    )


@router.get("/projects/{project_id}/map/layers")
async def list_project_map_layers(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db, map_id: MapId
) -> list[LayerChoice]:
    """Return what the points can be colored by: the work, the answers, objects and the items."""
    view = await _project_view(db, grant, map_id)
    dataset = await db.get_one(Dataset, view.made.dataset_id)
    return await layers.choices(db, dataset, view)


@router.get("/projects/{project_id}/map/layer")
async def get_project_map_layer(
    grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db, map_id: MapId, by: By
) -> MapLayer:
    """Return a color for every point that has a task in the project."""
    return await layers.layer(db, await _project_view(db, grant, map_id), by)


@router.post("/projects/{project_id}/map/find")
async def find_on_project_map(
    body: TasksFind, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> MapFound:
    """Find the points whose task matches, and say how well each fits words or an example."""
    project = grant.row
    made = await maps.map_for(db, body.map_id, project)
    wanted = await _wanted(db, made, project, body)
    where = tasklist.conditions(project.id, body.filter) if body.filter else None
    return _found_out(await maps.find(db, made, project, where, wanted, body.q))


@router.post("/projects/{project_id}/map/items")
async def get_tasks_on_map(
    body: PointsIn, grant: Annotated[Grant[Project], allow(Project, P.PROJECT_READ)], db: Db
) -> list[MapItem]:
    """Return the items at some points with what people said. Those without a task are left out."""
    project = grant.row
    made = await maps.map_for(db, body.map_id, project)
    blind = grant.hides_names(project)
    found = await maps.tasks_at(
        db, made, project, body.points, blind=blind, knows_models=grant.knows_models
    )
    await doubts.mark_open(db, project, found)
    return found
