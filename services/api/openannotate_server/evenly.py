"""The same number of each kind: a sample in which what is frequent does not drown what is rare.

Kinds are the tags, the folders, the groups of the map, or the values of a field of the metadata.
The kind with the fewest items so far gets the next one, until there are enough. So a kind that
runs out leaves its share to the others, and an item with two tags counts for both. Items without
any kind are left out, and so are tags that all items have, which tell nothing apart.
"""

import asyncio
import heapq
import uuid
from collections.abc import Collection, Iterator, Sequence
from dataclasses import dataclass
from itertools import pairwise

import numpy as np
from numpy.typing import NDArray
from pydantic import Field
from sqlalchemy import (
    ARRAY,
    ColumnElement,
    Integer,
    LargeBinary,
    Select,
    Text,
    and_,
    cast,
    func,
    literal,
    or_,
    select,
    true,
)
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import maps, search
from openannotate_server.alike import NAMES, Way, ways_of
from openannotate_server.arrange import NOWHERE
from openannotate_server.datasets import find_facets
from openannotate_server.errors import Problem
from openannotate_server.items import ToLabel, selected
from openannotate_server.layers import folder_of
from openannotate_server.models import Dataset, DatasetMap, Item, ItemState, MapPoint, Task
from openannotate_server.schemas import Out

_FEW = 50  # values of a field that are kinds. With more, each has hardly any items
_SHOWN = 1000


class KindsBy(Out):
    """What the kinds of a dataset can be."""

    evenly: str = Field(description="As a selection of items takes it: tag, or metadata:weather")
    name: str
    kinds: int = Field(description="How many there are")


class KindTaken(Out):
    """How many items there are of a kind, and how many of them would be taken."""

    name: str | None = Field(description="null for a group of the map without a name")
    items: int
    taken: int


class Spread(Out):
    """What a sample with the same number of each kind would have. The items are chosen later."""

    taken: int
    without: int = Field(description="Items that match and are of no kind. They are left out")
    kinds: list[KindTaken] = Field(description="The most frequent first, at most 1,000")


@dataclass
class _Kinds:
    """Which kinds some items are of, as pairs of positions."""

    ids: NDArray[np.bytes_]  # of the items, 16 bytes each
    item: NDArray[np.int64]
    kind: NDArray[np.int64]
    names: Sequence[str | None]  # the most frequent kind first
    total: int  # items, also those of no kind


async def choices(db: AsyncSession, dataset: Dataset) -> list[KindsBy]:
    """Return what the kinds of this dataset can be: whatever has at least two and not too many."""
    facets = await find_facets(db, dataset)
    tags = [tag for tag, n in facets.tags if n < dataset.item_count]
    folder = await folder_of(db, dataset.id)
    folders = select(func.count(folder.distinct())).where(Item.dataset_id == dataset.id)
    there = (await maps.newest_in(db, [dataset.id]))[dataset.id]
    found = [
        KindsBy(evenly="tag", name="Tag", kinds=len(tags)),
        KindsBy(evenly="folder", name="Folder", kinds=await db.scalar(folders) or 0),
        *(
            KindsBy(
                evenly=f"region:{way}" if len(there) > 1 else "region",
                name=f"Group by {NAMES[way]}" if len(there) > 1 else "Group of the map",
                kinds=len(there[way].regions),
            )
            for way in ways_of(dataset.modalities)
            if way in there
        ),
        *(
            KindsBy(evenly=f"metadata:{name}", name=name, kinds=len(values))
            for name, values in facets.metadata.items()
            if len(values) < _FEW
        ),
    ]
    return [kinds for kinds in found if kinds.kinds > 1]


async def map_for(db: AsyncSession, dataset: Dataset, selection: ToLabel) -> DatasetMap | None:
    """Return the map whose groups are the kinds, or None when they are something else.

    Raises:
        Problem: If there is no map yet.
    """
    by, _, way = (selection.evenly or "").partition(":")
    if by != "region":
        return None
    if made := await maps.newest(db, dataset.id, Way(way) if way else None):
        return made
    raise Problem(422, "no_map", "This dataset has no map with groups yet. Choose something else")


async def spread_of(db: AsyncSession, dataset: Dataset, selection: ToLabel) -> Spread:
    """Say how many of each kind a sample would have. Items that cannot be opened do not count."""
    kinds = await _kinds_in(db, dataset, selection, Item.state != ItemState.FAILED)
    chosen = await asyncio.to_thread(_pick, kinds, selection.sample or 0, seed=0)
    taken = np.zeros(len(kinds.ids), bool)
    taken[chosen] = True
    of_each = np.bincount(kinds.kind[taken[kinds.item]], minlength=len(kinds.names)).tolist()
    in_all = np.bincount(kinds.kind, minlength=len(kinds.names)).tolist()
    return Spread(
        taken=len(chosen),
        without=kinds.total - len(kinds.ids),
        kinds=[
            KindTaken(name=name, items=n, taken=some)
            for name, n, some in zip(kinds.names, in_all, of_each, strict=True)
        ][:_SHOWN],
    )


async def choose(
    db: AsyncSession,
    dataset: Dataset,
    selection: ToLabel,
    size: int,
    fits: ColumnElement[bool],
    batch_id: uuid.UUID,
    in_project: ColumnElement[bool],
) -> bytes:
    """Return the ids of a sample, 16 bytes each, with those that the batch has already.

    Args:
        db: A session.
        dataset: Where the items are.
        selection: Which of them, and what the kinds are.
        size: How many to take in all.
        fits: What an item needs to be labeled in the project.
        batch_id: Where they go. What it has already counts, so a job can start over.
        in_project: Matches the items that the project has.
    """
    ours = select(Task.item_id).where(Task.batch_id == batch_id)
    kinds = await _kinds_in(db, dataset, selection, fits, or_(~in_project, Item.id.in_(ours)))
    place = {i: n for n, i in enumerate(maps.uuids(kinds.ids))}
    alike = list(range(len(place)))  # only itself
    number: dict[uuid.UUID, int] = {}
    for item_id, first in (await search.same_looking(db, dataset.id)).items():
        if (n := place.get(item_id)) is not None:
            alike[n] = number.setdefault(first, len(place) + len(number))
    before = [place[i] for i in await db.scalars(ours) if i in place]
    chosen = await asyncio.to_thread(_pick, kinds, size, before, alike)
    return kinds.ids[chosen].tobytes()


async def _kinds_in(
    db: AsyncSession, dataset: Dataset, selection: ToLabel, *where: ColumnElement[bool]
) -> _Kinds:
    """Read which kinds the selected items are of, in one statement."""
    items = selected(dataset.id, selection.model_copy(update={"sample": None})).where(*where)
    total = await db.scalar(select(func.count()).select_from(items.subquery())) or 0
    made = await map_for(db, dataset, selection)
    pairs = (await _pairs(db, dataset, items, selection.evenly or "", made)).cte("pairs")
    size = func.count().label("size")
    known = select(pairs.c.kind, size).where(pairs.c.kind.is_not(None)).group_by(pairs.c.kind)
    listed = (await db.execute(known.order_by(size.desc(), pairs.c.kind))).all()
    if selection.evenly == "tag":
        listed = [one for one in listed if one.size < total] or listed
    names = [one.kind for one in listed]
    known_as = (
        func.unnest(cast(names, ARRAY(Text)))
        .table_valued("kind", with_ordinality="n")
        .render_derived()
    )
    packed = await db.execute(
        select(
            func.string_agg(func.uuid_send(pairs.c.id), literal(b"")),
            func.string_agg(func.int4send(cast(known_as.c.n - 1, Integer)), literal(b"")),
        ).join_from(pairs, known_as, known_as.c.kind == pairs.c.kind)
    )
    each, kinds = packed.one()
    ids, item = np.unique(np.frombuffer(each or b"", "S16"), return_inverse=True)
    return _Kinds(
        ids=ids,
        item=item,
        kind=np.frombuffer(kinds or b"", ">i4").astype(np.int64),
        names=[made.regions[int(n)]["name"] for n in names] if made else names,
        total=total,
    )


async def _pairs(
    db: AsyncSession,
    dataset: Dataset,
    items: Select[tuple[uuid.UUID]],
    evenly: str,
    made: DatasetMap | None,
) -> Select[tuple[uuid.UUID, str | None]]:
    """Return a query for each item with its kind, once for each when it has several."""
    if evenly == "tag":
        each = func.unnest(Item.tags).table_valued("kind").render_derived()
        return items.with_only_columns(Item.id, each.c.kind).join(each, true())
    if evenly == "folder":
        folder = await folder_of(db, dataset.id)
        return items.with_only_columns(Item.id, folder.label("kind"))
    if made is None:
        value = Item.meta[evenly.removeprefix("metadata:")].astext
        return items.with_only_columns(Item.id, value.label("kind"))
    regions = await db.scalar(select(DatasetMap.region_of).where(DatasetMap.id == made.id))
    numbers = literal(regions, LargeBinary)  # two bytes for each point, the lower one first
    low, high = (func.get_byte(numbers, 2 * MapPoint.n + i) for i in (0, 1))
    region = func.nullif(low + 256 * high, NOWHERE)
    at = and_(MapPoint.item_id == Item.id, MapPoint.map_id == made.id)
    return items.with_only_columns(Item.id, cast(region, Text).label("kind")).join(MapPoint, at)


def _pick(
    kinds: _Kinds,
    size: int,
    before: Collection[int] = (),
    alike: Sequence[int] | None = None,
    seed: int | None = None,
) -> list[int]:
    """Return which items to take, by position.

    Args:
        kinds: The items and what they are.
        size: How many to take in all.
        before: Those that were taken already. They count.
        alike: A number for each item, which it shares with those that look almost the same.
        seed: Makes the choice the same every time.
    """
    alike = range(len(kinds.ids)) if alike is None else alike
    by_item = np.argsort(kinds.item, kind="stable")
    ends = np.searchsorted(kinds.item[by_item], np.arange(len(kinds.ids) + 1)).tolist()
    kinds_of = kinds.kind[by_item].tolist()
    shuffled = np.random.default_rng(seed).permutation(len(kinds.ids))[kinds.item]
    by_kind = np.lexsort((shuffled, kinds.kind))
    starts = np.searchsorted(kinds.kind[by_kind], np.arange(len(kinds.names) + 1)).tolist()
    items_of = kinds.item[by_kind].tolist()

    chosen: dict[int, None] = {}
    seen: set[int] = set()
    counts = [0] * len(kinds.names)

    def take(item: int) -> None:
        chosen[item] = None
        seen.add(alike[item])
        for kind in kinds_of[ends[item] : ends[item + 1]]:
            counts[kind] += 1

    def in_line(start: int, end: int) -> Iterator[int]:
        """Yield the items of a kind that are free, those that look like a chosen one last."""
        put_off = []
        for item in items_of[start:end]:
            if alike[item] in seen:
                put_off.append(item)
            else:
                yield item
        yield from (item for item in put_off if item not in chosen)

    for item in before:
        take(item)
    lines = [in_line(*ends) for ends in pairwise(starts)]
    # Of kinds with as many items, the more frequent one comes first.
    next_ones = [(n, kind) for kind, n in enumerate(counts)]
    heapq.heapify(next_ones)
    while next_ones and len(chosen) < size:
        n, kind = next_ones[0]
        if n == counts[kind] and (item := next(lines[kind], None)) is not None:
            take(item)
        elif n == counts[kind]:
            heapq.heappop(next_ones)
            continue
        heapq.heapreplace(next_ones, (counts[kind], kind))
    return list(chosen)
