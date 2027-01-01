"""Dividing items into parts, such as train and val, and whether a score on them would be fair.

Where an item goes comes from a hash of its key, so it stays there whatever is added later. Items
can be kept together, such as the frames of a video: then the hash is of what they share, which is
their folder or a field of their metadata.

A model that is checked on frames of a video it learned from mostly shows that it remembers. The
vectors of search.py say whether that is so: Look counts the items for checking that are almost
the same as one to learn from. Of recordings, it counts those with a voice that is in both parts.
"""

import asyncio
import hashlib
import uuid
from collections import Counter
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from itertools import accumulate
from typing import Annotated, Any

import numpy as np
from numpy.typing import NDArray
from pydantic import Field
from sqlalchemy import (
    BigInteger,
    ColumnElement,
    Float,
    Integer,
    Select,
    Text,
    and_,
    case,
    cast,
    column,
    func,
    literal,
    select,
    true,
    union_all,
)
from sqlalchemy.dialects.postgresql import BIT, JSONB
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.alike import Way, embedder, voice
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import Export, Item, ItemEmbedding, TrainedModel
from openannotate_server.schemas import In, Out
from openannotate_server.vectors import vectors_of

FOLDER, FIELD = "folder", "metadata:"
_LONGEST = 200  # characters in the name of a field
Together = Annotated[str, Field(pattern=rf"^({FOLDER}|{FIELD}.{{1,{_LONGEST}}})$")]
CHECKING = {"val", "valid", "validation", "test", "testing"}  # what people call such parts

_PLAIN = ["string", "number", "boolean"]
_TRIED = 100_000  # hashes made to find a good seed
_OFFERED = 12
_LOOKED_AT = 10_000  # items that are compared; reading their vectors takes a quarter of a second
_CHECKED = 200  # items for checking among them
_FEW = 5  # items that are alike by chance

# When two items are almost the same, by the model that made their vectors: how far apart they are
# at most, and how far compared with items that have nothing to do with each other (the distance
# that nine of ten items to learn from keep). The first alone would take any two galaxies for the
# same, and the second any two satellite pictures of fields. Both were measured. Of 100 items, a
# fifth of them for checking, the built-in model finds almost the same among
#     frames of videos: 79 (cameras), 65 (a drone over the sea), 56 (short clips)
#     different things: 0 (photos of COCO), 1 (leaves), 3 (receipts), 3 (galaxies), 4 (pages)
# SigLIP 2, of the model server: 90, 27 and 77; 0, not measured, 4, 0 and 2. Only plain satellite
# tiles of water and forest are over a tenth with both (24 and 13), and those do look the same.
#
# Of 100 recordings of two seconds and more whose speaker is also in one to learn from, the model
# for voices finds 67 to 100, in noise 37 to 94. Of 100 whose speaker is in none, it takes one.
_BORDERS = {
    embedder.MODEL: (0.03, 0.15),
    "siglip2-base-patch16-224": (0.03, 0.08),
    voice.MODEL: (0.3, 1.0),
}
# Scans, point clouds and series were not measured, and neither were texts read by SigLIP.
_SEEN = [Modality.IMAGE, Modality.VIDEO, Modality.DOCUMENT]
_READ = [Modality.TEXT, Modality.CHAT]
_COMPARABLE = {
    embedder.MODEL: _SEEN + _READ,
    "siglip2-base-patch16-224": _SEEN,
    voice.MODEL: [Modality.AUDIO],
}
_MANY = 0.1  # share of the items for checking from which on it is worth a warning


class Split(In):
    """One part of a dataset, and how much of it."""

    name: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,32}$")
    share: float = Field(gt=0, le=1)


# --- Where an item goes ------------------------------------------------------------------


def place_of(seed: int, name: str) -> float:
    """Return a number from 0 to 1 for the key of an item, or for what it is kept together by.

    It never changes, so neither does the part.
    """
    digest = hashlib.sha256(f"{seed}\n{name}".encode()).digest()
    return int.from_bytes(digest[:8]) / 2**64


def part_at(splits: Sequence[Split], place: float) -> str:
    """Return the part that a place belongs to."""
    for split in splits:
        place -= split.share
        if place < 0:
            return split.name
    return splits[-1].name


def group_of(keep_together: str | None) -> ColumnElement[Any]:
    """Return what an item shares with those it is kept together with, null when it is alone."""
    if keep_together is None:
        return cast(literal(None), Text)
    if keep_together == FOLDER:
        name = func.split_part(Item.key, "/", -1)
        return func.nullif(
            func.left(Item.key, func.greatest(func.length(Item.key) - func.length(name) - 1, 0)), ""
        )
    value = Item.meta[keep_together.removeprefix(FIELD)]
    is_plain = func.jsonb_typeof(value).in_(_PLAIN)
    return case((is_plain, func.nullif(value.astext, "")))


def _part_in_sql(
    splits: Sequence[Split], seed: int, group: ColumnElement[Any]
) -> ColumnElement[Any]:
    """Return part_at(place_of()) as SQL, for many items at once."""
    name = func.convert_to(func.concat(f"{seed}\n", func.coalesce(group, Item.key)), "UTF8")
    start = func.concat("x", func.left(func.encode(func.sha256(name), "hex"), 13))
    place = cast(cast(cast(start, BIT(52)), BigInteger), Float) / literal(2.0**52, Float)
    ends = accumulate(s.share for s in splits[:-1])
    whens = [(place < end, literal(s.name)) for s, end in zip(splits, ends, strict=False)]
    return case(*whens, else_=literal(splits[-1].name)) if whens else literal(splits[-1].name)


async def sizes_of(
    db: AsyncSession, items: Select[uuid.UUID], keep_together: str
) -> dict[str | None, int]:
    """Return how many items share each folder or value. Under None are those without one."""
    group = group_of(keep_together).label("name")
    query = select(group, func.count()).where(Item.id.in_(items)).group_by(group)
    return {name: n for name, n in await db.execute(query)}


async def seed_for(
    db: AsyncSession,
    project_id: uuid.UUID,
    splits: Sequence[Split],
    keep_together: str | None,
    sizes: Mapping[str | None, int],
) -> int:
    """Return the seed for a rule: the one that the project used with it before, or the best.

    Without anything to keep together that is 0, as shares of single items come out right anyway.
    """
    if keep_together is None or not splits:
        return 0
    wanted = [s.model_dump(mode="json") for s in splits]
    for column_, id_, project in (
        (Export.options, Export.id, Export.project_id),
        (TrainedModel.lesson["rule"], TrainedModel.id, TrainedModel.project_id),
    ):
        same = and_(
            column_["splits"] == cast(wanted, JSONB),
            column_["keep_together"].astext == keep_together,
        )
        used = select(column_["seed"]).where(project == project_id, same)
        if (seed := await db.scalar(used.order_by(id_.desc()).limit(1))) is not None:
            return seed
    return await asyncio.to_thread(_best_seed, splits, sizes)


def _best_seed(splits: Sequence[Split], sizes: Mapping[str | None, int]) -> int:
    """Find the seed that brings the parts closest to their shares, counted in items.

    With the first one that comes along, eight videos at 80 to 20 can end up as eight and none.
    """
    alone, sizes = sizes.get(None, 0), {name: n for name, n in sizes.items() if name}
    total = sum(sizes.values())

    def error(seed: int) -> tuple[int, float]:
        got = dict.fromkeys((s.name for s in splits), 0)
        for name, n in sizes.items():
            got[part_at(splits, place_of(seed, name))] += n
        empty = 0 if alone else sum(not n for n in got.values())
        return empty, sum(abs(got[s.name] - s.share * total) for s in splits)

    return min(range(min(max(_TRIED // max(len(sizes), 1), 1), 2000)), key=error)


# --- What there is to say about it -------------------------------------------------------


class Part(Out):
    """What one part holds."""

    name: str
    items: int
    groups: int = Field(description="How many videos, folders and so on are in it as a whole")


class Largest(Out):
    """The items that are kept together and are the most."""

    name: str
    items: int


class Choice(Out):
    """Something that items share, so that they can be kept together by it."""

    by: str = Field(description="folder, or metadata: and the name of a field")
    groups: int
    items: int = Field(description="Those that have it. The others count by themselves")
    is_label: bool = Field(
        description="Its values are classes or options of the label schema, so a part would have "
        "nothing of some of them"
    )


async def counts(
    db: AsyncSession,
    items: Select[uuid.UUID],
    splits: Sequence[Split],
    seed: int,
    keep_together: str | None,
) -> list[Part]:
    """Return what is in each part."""
    group = group_of(keep_together)
    part = _part_in_sql(splits, seed, group).label("part")
    query = select(part, func.count().label("items"), func.count(group.distinct()).label("groups"))
    found = {r.part: r for r in await db.execute(query.where(Item.id.in_(items)).group_by(part))}
    return [
        Part(name=s.name, items=r.items, groups=r.groups)
        if (r := found.get(s.name))
        else Part(name=s.name, items=0, groups=0)
        for s in splits
    ]


def largest(sizes: Mapping[str | None, int]) -> Largest | None:
    """Return the items kept together that are the most."""
    found = max(((n, name) for name, n in sizes.items() if name), default=None)
    return Largest(name=found[1], items=found[0]) if found else None


async def choices(db: AsyncSession, items: Select[uuid.UUID], schema: LabelSchema) -> list[Choice]:
    """Return what items can be kept together by, those with the most groups first.

    That is what has two values or more, and is shared by most of the items that have it.
    """
    known = {x.lower() for c in schema.classes for x in (c.id, c.name)}
    known |= {x.lower() for q in schema.questions for o in q.options for x in (o.id, o.name)}
    field = func.jsonb_each(Item.meta).table_valued("key", column("value", JSONB)).render_derived()
    is_plain = func.jsonb_typeof(field.c.value).in_(_PLAIN)
    named = union_all(
        select(literal(FOLDER).label("by"), group_of(FOLDER).label("value")).correlate(Item),
        select(literal(FIELD).concat(field.c.key), field.c.value[()].astext)
        .where(is_plain, func.length(field.c.key) <= _LONGEST)
        .correlate(Item),
    ).lateral("named")
    groups = (
        select(named.c.by, named.c.value, func.count().label("n"))
        .select_from(Item)
        .join(named, true())
        .where(Item.id.in_(items), named.c.value != "")
        .group_by(named.c.by, named.c.value)
        .subquery()
    )
    n = groups.c.n
    last = func.lower(func.split_part(groups.c.value, "/", -1))
    labels = func.count().filter(last.in_(known))
    found = await db.execute(
        select(
            groups.c.by,
            func.count().label("groups"),
            cast(func.sum(n), Integer).label("items"),
            (2 * labels >= func.count()).label("is_label"),
        )
        .group_by(groups.c.by)
        .having(func.count() > 1, 2 * func.sum(n).filter(n > 1) >= func.sum(n))
        .order_by(func.count().desc(), groups.c.by)
        .limit(_OFFERED)
    )
    return [Choice.model_validate(row) for row in found]


# --- Whether a score would be fair -------------------------------------------------------


class Alike(Out):
    """How many items for checking are almost the same as one to learn from.

    Of recordings, how many are of somebody who also speaks in one to learn from.
    """

    checked: int = Field(description="Items for checking that were looked at")
    alike: int
    is_much: bool = Field(description="So many that a score says little about new items")


class Remedy(Out):
    """What to keep together, so that clearly fewer items are almost the same."""

    by: str
    checked: int
    alike: int


@dataclass
class Look:
    """Items of a project with their vectors, or many of them when there are more.

    They are in the order of a hash, so the first ones are a fair sample, and the same each time.
    """

    ids: list[uuid.UUID]
    keys: list[str]
    vectors: NDArray[np.float32]
    has_vector: NDArray[np.bool_]
    border: tuple[float, float]

    def alike(self, is_checking: NDArray[np.bool_]) -> Alike:
        """Compare items for checking with all others."""
        checked = np.flatnonzero(is_checking & self.has_vector)[:_CHECKED]
        learned = np.flatnonzero(~is_checking & self.has_vector)
        if not len(checked) or not len(learned):
            return Alike(checked=len(checked), alike=0, is_much=False)
        apart = 1 - self.vectors[checked] @ self.vectors[learned].T
        nearest = apart.min(axis=1)
        usual = np.percentile(apart[:, :_CHECKED], 90, axis=1)
        near, much_nearer = self.border
        same = int(np.sum((nearest < near) & (nearest <= much_nearer * usual)))
        much = same >= _FEW and same > _MANY * len(checked)
        return Alike(checked=len(checked), alike=same, is_much=much)

    def checking(
        self, splits: Sequence[Split], seed: int, groups: Sequence[str | None]
    ) -> NDArray[np.bool_]:
        """Return which items a rule puts into parts for checking."""
        names = (g or key for g, key in zip(groups, self.keys, strict=True))
        parts = (part_at(splits, place_of(seed, name)) for name in names)
        return np.fromiter((p.lower() in CHECKING for p in parts), bool, len(self.keys))

    async def groups(self, db: AsyncSession, by: Sequence[str]) -> list[Sequence[str | None]]:
        """Return what the items share, for each thing that they can be kept together by."""
        columns = [group_of(b).label(f"by_{n}") for n, b in enumerate(by)]
        rows = await db.execute(select(Item.id, *columns).where(Item.id.in_(self.ids)))
        shared = {row[0]: row[1:] for row in rows}
        return list(zip(*(shared[i] for i in self.ids), strict=True))


async def look_at(db: AsyncSession, items: Select[uuid.UUID]) -> Look | None:
    """Read items with their vectors.

    Nothing is returned where vectors say nothing about this: there are none, or they are of a
    model or a kind of data for which the border was not measured.
    """
    query = (
        select(Item.id, Item.key)
        .where(Item.id.in_(items), Item.modality.in_([*_SEEN, *_READ, Modality.AUDIO]))
        .order_by(func.uuid_hash_extended(Item.id, 0))
        .limit(_LOOKED_AT)
    )
    rows = (await db.execute(query)).all()
    ids = [r.id for r in rows]
    way = case(
        (Item.modality.in_(_READ), Way.WORDS),
        (Item.modality == Modality.AUDIO, Way.VOICE),
        else_=Way.LOOK,
    )
    kinds = (
        select(ItemEmbedding.model, Item.modality, ItemEmbedding.way)
        .join(Item, Item.id == ItemEmbedding.item_id)
        .where(ItemEmbedding.item_id.in_(ids[:_CHECKED]), ItemEmbedding.way == way)
        .where(ItemEmbedding.embedding.is_not(None))
    )
    found = Counter(await db.execute(kinds)).most_common(1)
    if not found:
        return None
    model, modality, way = found[0][0]
    if modality not in _COMPARABLE.get(model, []):
        return None
    vectors, _ = await vectors_of(db, ids, {way: model})
    return Look(ids, [r.key for r in rows], vectors, vectors.any(axis=1), _BORDERS[model])


async def remedy(
    db: AsyncSession,
    look: Look,
    before: Alike,
    splits: Sequence[Split],
    offered: Sequence[Choice],
) -> Remedy | None:
    """Try what can be kept together, and return the first with which few are alike.

    What people label is not kept together: nothing would be learned about some of it.
    """
    offered = [c for c in offered if not c.is_label and c.groups >= len(splits)]
    if not offered:
        return None

    def attempt() -> Remedy | None:
        for choice, groups in zip(offered, shared, strict=True):
            seed = _best_seed(splits, Counter(groups))
            now = look.alike(look.checking(splits, seed, groups))
            # A part that got next to nothing has nothing alike in it either.
            is_whole = 2 * now.checked >= before.checked
            if is_whole and 2 * now.alike <= before.alike and not now.is_much:
                return Remedy(by=choice.by, checked=now.checked, alike=now.alike)
        return None

    shared = await look.groups(db, [c.by for c in offered])
    return await asyncio.to_thread(attempt)
