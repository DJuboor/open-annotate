"""What the points of a map can be colored by: anything that is known about the items.

A layer of names has a list of values, and one of amounts goes from low to high. Both come as one
byte for each point. A dataset has layers about its items. A project has these and more about its
tasks, and says nothing about items that are not in it.
"""

import json
import os.path
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np
from numpy.typing import NDArray
from pydantic import Field
from sqlalchemy import (
    ARRAY,
    REAL,
    ColumnElement,
    Integer,
    Select,
    Text,
    and_,
    case,
    cast,
    exists,
    func,
    literal,
    or_,
    select,
    true,
)
from sqlalchemy.dialects.postgresql import JSONPATH, aggregate_order_by
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import maps, tasklist, work
from openannotate_server.arrange import NOWHERE
from openannotate_server.datasets import find_facets
from openannotate_server.differences import in_words
from openannotate_server.errors import Problem
from openannotate_server.items import NUMBER
from openannotate_server.labels import OWN_WORDS, LabelSchema, Modality, Question, class_lists
from openannotate_server.models import (
    Annotation,
    Assignment,
    Batch,
    Dataset,
    DatasetMap,
    Item,
    MapPoint,
    Project,
    Stage,
    Task,
    TaskState,
    Turn,
    User,
)
from openannotate_server.schemas import Out

UNKNOWN = 255  # the code of points that a layer says nothing about
_MOST_VALUES = 40
_LOOKED_AT = 5000  # tasks that say which layers are worth offering
_KNOWN = 0.05  # share of the points that a layer has to say something about

Group = Literal["Work", "Answers", "Objects", "Items"]


class LayerChoice(Out):
    """Something the points can be colored by."""

    by: str
    name: str
    group: Group


class LayerValue(Out):
    """One of the names in a layer."""

    value: str | None = Field(description="null for all the values that are not in the list")
    name: str
    color: str | None = Field(description="Only when the label schema has one")
    count: int
    differ: int | None = Field(description="How many of its tasks are disputed, in a project")
    also: str | None = Field(
        None, description="The points that have it too but the code of another, as in a filter"
    )


class MapLayer(Out):
    """A color for each point. A layer has either values, or low and high."""

    by: str
    name: str
    codes: str = Field(
        description="A byte for each point, as base64. It is a position in values, or goes from "
        "0 (low) to 254 (high). 255 means that there is nothing to say"
    )
    values: list[LayerValue]
    low: float | None = None
    high: float | None = None


@dataclass
class Colors:
    """A layer before it is packed."""

    codes: NDArray[np.uint8]
    values: list[LayerValue] = field(default_factory=list)
    low: float | None = None
    high: float | None = None


_SIGNALS = {
    "saturation": "Color",
    "aspect_ratio": "Width to height",
    "file_mb": "File size in MB",
    "seconds": "Length in seconds",
    "channels": "Channels",
    "samples": "Samples",
}
_STATES = {
    TaskState.TODO: "To label",
    TaskState.REVIEW: "In review",
    TaskState.DONE: "Done",
    TaskState.SKIPPED: "Skipped",
}
_AGREEMENT = {
    "agree": "Everybody agrees",
    "differ": "People differ",
    "settled": "Settled",
    "one": "One answer",
    "none": "Not labeled yet",
}
_KINDS = {
    "image": "Images",
    "video": "Videos",
    "audio": "Recordings",
    "text": "Texts",
    "document": "Documents",
    "chat": "Chats and traces",
    "pointcloud": "Point clouds",
    "series": "Time series",
    "volume": "Medical images",
}
_EQUAL = "Equally good"
_SEVERAL = "several"  # in place of a person
_ENOUGH_ANSWERS = 3  # to name a region after them
_AS_OFTEN = 1.5  # how many times as often as elsewhere an answer has to be given for that
_READ_FOR_NAMES = 300  # items of each region whose objects say what to call it
_MORE_OFTEN = 0.5  # how much larger the share of items with an object has to be than elsewhere
_FEW = 10  # numbers that are as good as names, and answers that may all be different


@dataclass(frozen=True)
class View:
    """A map, and what the caller may know about its points.

    projects are those of the dataset that the caller can open, with their names. They count only
    while no project is given. Who does not know the models sees only which response was better.
    """

    made: DatasetMap
    project: Project | None = None
    schema: LabelSchema | None = None
    projects: Mapping[uuid.UUID, str] = field(default_factory=dict)
    is_blind: bool = False
    knows_models: bool = False

    @classmethod
    async def of_project(
        cls,
        db: AsyncSession,
        made: DatasetMap,
        project: Project,
        *,
        is_blind: bool,
        knows_models: bool = False,
    ) -> "View":
        """Return what somebody sees of a map who opens it in a project."""
        schema = (await work.checker_for(db, project)).schema
        return cls(made, project, schema, is_blind=is_blind, knows_models=knows_models)

    @property
    def dispute_limit(self) -> float:
        """Return work.dispute_limit of the project."""
        return work.dispute_limit(work.workflow_of(self.project))

    def points(self, *columns: Any, items: bool = False) -> Select[Any]:
        """Return a query for the points, joined to their tasks in a project, and to the items."""
        query = select(*columns).select_from(MapPoint).where(MapPoint.map_id == self.made.id)
        if self.project:
            theirs = and_(Task.item_id == MapPoint.item_id, Task.project_id == self.project.id)
            query = query.join(Task, theirs)
        return query.join(Item, Item.id == MapPoint.item_id) if items else query


# --- What to offer -----------------------------------------------------------------------


async def choices(db: AsyncSession, dataset: Dataset, view: View) -> list[LayerChoice]:
    """Return the layers with at least two values that are known for a good part of the points."""
    found = await _of_project(db, view) if view.project else []

    def offer(by: str, name: str, group: Group = "Items") -> None:
        found.append(LayerChoice(by=by, name=name, group=group))

    if len(view.made.regions) > 1:
        offer("region", "Group")
    if view.made.count > 1:
        offer("oddness", "Oddness")
    facets = await find_facets(db, dataset)
    enough = _KNOWN * dataset.item_count
    kinds = select(func.count(Item.modality.distinct())).where(Item.dataset_id == dataset.id)
    if (await db.scalar(kinds) or 0) > 1:
        offer("kind", "Kind")
    if len(facets.tags) > 1 and sum(n for _, n in facets.tags) >= enough:
        offer("tag", "Tag")
    folder = await folder_of(db, dataset.id)
    folders = select(func.count(folder.distinct())).where(Item.dataset_id == dataset.id)
    if (await db.scalar(folders) or 0) > 1:
        offer("folder", "Folder")
    for name, values in facets.metadata.items():
        if len(values) > 1 and sum(n for _, n in values) >= enough:
            offer(f"metadata:{name}", name)
    for name, spread in facets.numbers.items():
        if spread.low < spread.high and sum(spread.histogram) >= enough:
            offer(f"metadata:{name}", name)
    for name, spread in facets.signals.items():
        if spread.low < spread.high and sum(spread.histogram) >= enough:
            offer(f"signal:{name}", _signal_name(name))
    for project_id, name in view.projects.items():
        offer(f"project:{project_id}", name, "Work")
    return found


def _signal_name(name: str) -> str:
    return _SIGNALS.get(name, name.replace("_", " ").capitalize())


async def _of_project(db: AsyncSession, view: View) -> list[LayerChoice]:
    """Return the layers that say something about the tasks of a project, going by some of them."""
    every = view.made.count // _LOOKED_AT + 1
    some = view.points(Task.id, Task.state, Task.batch_id, Task.annotation_count)
    some = some.where(MapPoint.n % every == 0).cte("some")
    about = (
        await db.execute(
            select(
                func.count().label("tasks"),
                func.count(some.c.state.distinct()).label("states"),
                func.count(some.c.batch_id.distinct()).label("batches"),
                func.count(some.c.batch_id).label("in_batches"),
                func.count().filter(some.c.annotation_count > 0).label("labeled"),
                func.min(some.c.annotation_count).label("fewest"),
                func.max(some.c.annotation_count).label("most"),
            )
        )
    ).one()
    found = []

    def offer(by: str, name: str, group: Group) -> None:
        found.append(LayerChoice(by=by, name=name, group=group))

    enough = _KNOWN * about.tasks
    named = await db.execute(
        _labels(view)
        .with_only_columns(
            Annotation.class_id,
            func.count(Annotation.task_id.distinct()).label("tasks"),
            func.count(Annotation.data["value"].distinct()).label("different"),
        )
        .where(MapPoint.n % every == 0)
        .group_by(Annotation.class_id)
    )
    known = {row.class_id: row for row in named}
    submitters = select(Assignment.user_id, func.count(Assignment.task_id.distinct())).where(
        Assignment.task_id.in_(select(some.c.id)), maps.was_submitted()
    )
    people = dict((await db.execute(submitters.group_by(Assignment.user_id))).all())
    if about.states > 1:
        offer("state", "State", "Work")
    if about.labeled or people:
        offer("agreement", "Agreement", "Work")
    if len(people) > 1 and sum(people.values()) >= enough and not view.is_blind:
        offer("person", "Labeled by", "Work")
    if about.batches > 1 and about.in_batches >= enough:
        offer("batch", "Batch", "Work")
    surest = await db.execute(
        select(Assignment.origin, func.count(Assignment.task_id.distinct()))
        .where(Assignment.task_id.in_(select(some.c.id)), Assignment.stage == Stage.SUGGEST)
        .where(Assignment.origin != work.CHECKED)
        .where(
            exists().where(
                Annotation.assignment_id == Assignment.id, Annotation.confidence.is_not(None)
            )
        )
        .group_by(Assignment.origin)
        .order_by(func.count().desc(), Assignment.origin)
    )
    for origin, count in surest:
        if origin and count >= enough:
            offer(f"sure:{origin}", f"How sure {origin} is", "Work")
    about_classes, titles = class_lists(view.schema), view.schema.titles
    for q in view.schema.questions:
        row = known.get(q.id)
        if q.id in about_classes or not _can_color(q):
            continue
        if row is None or row.different < 2 or row.tasks < enough:
            continue
        # Colors say nothing when hardly any two items have the same answer. Numbers have an order.
        if q.type == "number" or row.different <= max(_FEW, row.tasks / 2):
            offer(f"answer:{q.id}", titles[q.id], "Answers")
    if view.schema.classes and about.labeled >= max(enough, 1) and about.fewest < about.most:
        offer("objects", "Number of labels", "Objects")
    for c in view.schema.classes:
        if c.id in known and known[c.id].tasks >= enough:
            offer(f"class:{c.id}", c.name, "Objects")
    return found


def _can_color(q: Question) -> bool:
    """Return whether an item has one answer to a question, and others may have the same."""
    return q.scope == "item" and q.type not in OWN_WORDS


# --- One layer ---------------------------------------------------------------------------


async def layer(db: AsyncSession, view: View, by: str) -> MapLayer:
    """Compute a layer.

    Raises:
        Problem: If there is no such layer, or the caller is not to see it.
    """
    kind, _, name = by.partition(":")
    make = (_OF_ITEMS | (_OF_PROJECTS if view.project else _OF_DATASETS)).get(kind)
    if make is None:
        raise _missing()
    title, colors = await make(db, view, name)
    return MapLayer(
        by=by,
        name=title,
        codes=maps.as_base64(colors.codes),
        values=colors.values,
        low=colors.low,
        high=colors.high,
    )


def _missing() -> Problem:
    return Problem(404, "no_such_layer", "The map cannot be colored by this. Choose something else")


async def _named(
    db: AsyncSession,
    view: View,
    value: ColumnElement[str],
    query: Select[Any],
    say: Callable[[str], str] = str,
    order: Callable[[str], Any] | None = None,
    colors: Mapping[str, str | None] | None = None,
) -> Colors:
    """Color the points of a query by a text. Those without one stay unknown.

    A query may have a point several times, with what several people said. The point gets what most
    of them did.

    Args:
        db: The session of the request.
        view: The map.
        value: What the points are colored by.
        query: From view.points, with whatever the value needs joined to it.
        say: Returns what people call a value.
        order: What to sort the values by. Without it, the most frequent one is the first.
        colors: The colors that values have in the label schema.
    """
    grouped = query.with_only_columns(value, maps.packed(MapPoint.n)).group_by(value)
    found = sorted((one, n) for one, n in await db.execute(grouped) if one is not None)
    chosen = np.full(view.made.count, -1)
    if found:
        said = [maps.numbers_in(n) for _, n in found]
        which = np.repeat(np.arange(len(found)), [len(n) for n in said])
        pairs, times = np.unique(np.concatenate(said) * len(found) + which, return_counts=True)
        last = np.lexsort((-pairs, times))  # the most frequent one is written over the others
        chosen[pairs[last] // len(found)] = pairs[last] % len(found)
    disputed = await _disputed(db, view)
    return _names([one for one, _ in found], chosen, disputed, say, order, colors)


async def _disputed(db: AsyncSession, view: View) -> NDArray[np.bool_] | None:
    """Return at which points people differ, or None outside of a project."""
    if view.project is None:
        return None
    differs = tasklist.is_disputed(view.dispute_limit)
    return _mask(view.made, await db.scalar(view.points(maps.packed(MapPoint.n)).where(differs)))


def _mask(made: DatasetMap, found: bytes | None) -> NDArray[np.bool_]:
    mask = np.zeros(made.count, bool)
    mask[maps.numbers_in(found)] = True
    return mask


def _names(
    values: Sequence[str],
    chosen: NDArray[np.int64],
    disputed: NDArray[np.bool_] | None,
    say: Callable[[str], str] = str,
    order: Callable[[str], Any] | None = None,
    colors: Mapping[str, str | None] | None = None,
) -> Colors:
    """Make a layer of names. chosen is the position of each point's value, or -1. See _named."""
    known = chosen >= 0
    counts = np.bincount(chosen[known], minlength=len(values))
    differ = None
    if disputed is not None:
        differ = np.bincount(chosen[known & disputed], minlength=len(values))
    frequent = [i for i in np.argsort(-counts, kind="stable").tolist() if counts[i]]
    common, rare = frequent[:_MOST_VALUES], frequent[_MOST_VALUES:]
    if order:
        common.sort(key=lambda i: order(values[i]))
    place = np.full(len(values) + 1, UNKNOWN, np.uint8)  # the last one is for those without any
    place[common], place[rare] = np.arange(len(common)), len(common)

    def about(which: list[int]) -> dict[str, int | None]:
        differing = None if differ is None else int(differ[which].sum())
        return {"count": int(counts[which].sum()), "differ": differing}

    shown = [
        LayerValue(
            value=values[i],
            name=say(values[i]),
            color=(colors or {}).get(values[i]),
            **about([i]),
        )
        for i in common
    ]
    if rare:
        shown.append(LayerValue(value=None, name="Other", color=None, **about(rare)))
    return Colors(place[chosen], shown)


async def _numbers(
    db: AsyncSession, query: Select[Any], value: ColumnElement[Any]
) -> tuple[NDArray[np.int64], NDArray[np.float64]]:
    """Return the points of a query, and a number for each. Those without one are left out."""
    both = func.int4send(MapPoint.n).op("||")(func.float4send(cast(value, REAL)))
    found = await db.scalar(query.with_only_columns(func.string_agg(both, literal(b""))))
    rows = np.frombuffer(found or b"", [("n", ">i4"), ("value", ">f4")])
    return rows["n"].astype(np.int64), rows["value"].astype(np.float64)


def _amounts(view: View, n: NDArray[np.int64], values: NDArray[np.float64]) -> Colors:
    """Make a layer of amounts from the numbers of some points."""
    codes = np.full(view.made.count, UNKNOWN, np.uint8)
    if not len(n):
        return Colors(codes)
    # A few extreme numbers would leave one color for all the others.
    low, high = np.quantile(values, [0.01, 0.99])
    if low == high:
        low, high = values.min(), values.max()
    codes[n] = np.round(254 * np.clip((values - low) / ((high - low) or 1), 0, 1))
    return Colors(codes, low=float(low), high=float(high))


# --- Layers of items ---------------------------------------------------------------------


async def _region(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    region_of = await _region_of(db, view.made)
    chosen = np.where(region_of == NOWHERE, -1, region_of.astype(int))
    names = [region["name"] or f"Group {i + 1}" for i, region in enumerate(view.made.regions)]
    if view.project:
        ours = await db.scalar(view.points(maps.packed(MapPoint.n)))
        chosen[~_mask(view.made, ours)] = -1
        for i, name in (await _names_by_people(db, view, region_of)).items():
            names[i] = name
    numbers = [str(i) for i in range(len(names))]
    disputed = await _disputed(db, view)
    return "Group", _names(numbers, chosen, disputed, lambda i: names[int(i)])


async def _region_of(db: AsyncSession, made: DatasetMap) -> NDArray[np.uint16]:
    found = await db.scalar(select(DatasetMap.region_of).where(DatasetMap.id == made.id))
    return np.frombuffer(found, "<u2")


async def name_regions(db: AsyncSession, project: Project, shown: Sequence[maps.MapStatus]) -> None:
    """Call the regions of maps by what people said in a project, where they agree on it."""
    for one in shown:
        if one.map is None:
            continue
        made = await db.get_one(DatasetMap, one.map.id)
        view = await View.of_project(db, made, project, is_blind=False)
        region_of = await _region_of(db, made)
        for i, name in (await _names_by_people(db, view, region_of)).items():
            one.map.regions[i].name = name


async def _names_by_people(
    db: AsyncSession, view: View, region_of: NDArray[np.uint16]
) -> dict[int, str]:
    """Return what people call the regions of a map, where it sets them apart."""
    found = await _names_by_answers(db, view, region_of)
    # What texts are about is said better by their own words than by what was marked in them.
    if found or view.project.modality in (Modality.TEXT, Modality.CHAT):
        return found
    return await _names_by_classes(db, view, region_of)


async def _names_by_classes(
    db: AsyncSession, view: View, region_of: NDArray[np.uint16]
) -> dict[int, str]:
    """Return the class that most items of a region have, and few of the others."""
    classes = view.schema.classes
    position = {c.id: i for i, c in enumerate(classes)}
    members = [np.flatnonzero(region_of == i) for i in range(len(view.made.regions))]
    some = [m[:: len(m) // _READ_FOR_NAMES + 1] for m in members]
    if not classes or not some:
        return {}
    regions = np.repeat(np.arange(len(some)), [len(m) for m in some])
    chosen = (literal(a.tolist(), ARRAY(Integer)) for a in (np.concatenate(some), regions))
    place = func.unnest(*chosen).table_valued("n", "region").render_derived()
    items = func.count(MapPoint.n.distinct())

    async def counted(query: Select[Any], *by: Any) -> Sequence[Any]:
        """Return how many items there are for each region, or for each class in it."""
        chosen = query.join(place, place.c.n == MapPoint.n).with_only_columns(*by, items)
        return (await db.execute(chosen.group_by(*by))).all()

    labeled = np.zeros((len(some), 1), int)
    for region, count in await counted(_attempts(view), place.c.region):
        labeled[region] = count
    having = np.zeros((len(some), len(classes)), int)
    for region, class_id, count in await counted(
        _labels(view), place.c.region, Annotation.class_id
    ):
        if class_id in position:
            having[region, position[class_id]] = count
    # With two more that say the opposite, a few items have to agree more than many.
    here = having / (labeled + 2)
    elsewhere = (having.sum(0) - having + 2) / (labeled.sum(0) - labeled + 2)
    more = here - elsewhere
    best = enumerate(more.argmax(1).tolist())
    return {i: classes[c].name for i, c in best if more[i, c] >= _MORE_OFTEN}


async def _names_by_answers(
    db: AsyncSession, view: View, region_of: NDArray[np.uint16]
) -> dict[int, str]:
    """Return what people call the regions of a map: an answer that is usual there, and only there.

    The answers are those to the first question that is a choice between names.
    """
    asked = [q for q in view.schema.questions if _can_color(q) and q.type == "select"]
    if not asked:
        return {}
    _, said = await _answer(db, view, asked[0].id)
    known = said.codes != UNKNOWN
    wide = _MOST_VALUES + 1
    in_all = np.bincount(said.codes[known], minlength=wide)
    known &= region_of != NOWHERE
    both = np.bincount(
        region_of[known].astype(np.int64) * wide + said.codes[known],
        minlength=len(view.made.regions) * wide,
    ).reshape(-1, wide)
    found = {}
    for i, counts in enumerate(both):
        most, total = int(counts.argmax()), int(counts.sum())
        if total < _ENOUGH_ANSWERS or said.values[most].value is None:
            continue
        here = counts[most] / total
        elsewhere = (in_all[most] - counts[most]) / max(1, in_all.sum() - total)
        if here > 0.5 and here >= elsewhere * _AS_OFTEN:
            found[i] = said.values[most].name
    return found


async def _oddness(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    packed = await db.scalar(select(DatasetMap.oddness).where(DatasetMap.id == view.made.id))
    codes = np.minimum(np.frombuffer(packed, np.uint8), 254)
    if view.project:
        ours = await db.scalar(view.points(maps.packed(MapPoint.n)))
        codes = np.where(_mask(view.made, ours), codes, UNKNOWN).astype(np.uint8)
    return "Oddness", Colors(codes, low=0, high=1)


async def _kind(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    return "Kind", await _named(
        db, view, Item.modality, view.points(items=True), _KINDS.__getitem__
    )


async def _tag(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    """An item can have several tags. It counts for each, and the rarest gives it its color."""
    each = func.unnest(Item.tags).table_valued("tag").render_derived()
    tagged = view.points(each.c.tag, maps.packed(MapPoint.n), items=True).join(each, true())
    frequent = tagged.group_by(each.c.tag).order_by(func.count().desc(), each.c.tag)
    rows = (await db.execute(frequent.limit(_MOST_VALUES))).all()
    found = [(tag, maps.numbers_in(n)) for tag, n in rows]
    codes = np.full(view.made.count, UNKNOWN, np.uint8)
    for code, (_, n) in enumerate(found):
        codes[n] = code  # the rarest is written last
    disputed = await _disputed(db, view)

    def value(code: int, tag: str, n: NDArray[np.int64]) -> LayerValue:
        others = np.zeros(view.made.count, bool)
        others[n] = codes[n] != code
        return LayerValue(
            value=tag,
            name=tag,
            color=None,
            count=len(n),
            differ=None if disputed is None else int(disputed[n].sum()),
            also=maps.as_base64(maps.as_bits(others)) if others.any() else None,
        )

    return "Tag", Colors(codes, [value(i, tag, n) for i, (tag, n) in enumerate(found)])


async def folder_of(db: AsyncSession, dataset_id: uuid.UUID) -> ColumnElement[str]:
    """Return the first folder in the name of an item that not all items of the dataset share."""
    key = Item.key.collate("C")
    row = await db.execute(
        select(func.min(key), func.max(key)).where(Item.dataset_id == dataset_id)
    )
    shared = os.path.commonprefix([name or "" for name in row.one()])  # noqa: RUF071  # cut below
    shared = shared[: shared.rfind("/") + 1]
    rest = func.substr(Item.key, len(shared) + 1)
    return case((func.strpos(rest, "/") > 0, func.split_part(rest, "/", 1)))


async def _folder(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    folder = await folder_of(db, view.made.dataset_id)
    return "Folder", await _named(db, view, folder, view.points(items=True))


async def _signal(db: AsyncSession, view: View, name: str) -> tuple[str, Colors]:
    value = case((func.jsonb_typeof(Item.signals[name]) == "number", Item.signals[name].astext))
    return _signal_name(name), _amounts(view, *await _numbers(db, view.points(items=True), value))


async def _metadata(db: AsyncSession, view: View, name: str) -> tuple[str, Colors]:
    """Metadata is a number where find_facets says so too: all of it is, and there are many."""
    value = Item.meta[name].astext
    is_number = value.op("~")(NUMBER)
    of_dataset = Item.dataset_id == view.made.dataset_id
    about = select(func.bool_and(is_number), func.count(value.distinct())).where(of_dataset)
    all_numbers, different = (await db.execute(about)).one()
    if all_numbers and different > _FEW:
        number = case((is_number, value))
        return name, _amounts(view, *await _numbers(db, view.points(items=True), number))
    words = {"true": "Yes", "false": "No"}
    query = view.points(items=True)
    return name, await _named(db, view, value, query, lambda v: words.get(v, v))


async def _project(db: AsyncSession, view: View, project_id: str) -> tuple[str, Colors]:
    """The state of the tasks in one project, for people who look at the dataset."""
    names = {str(i): name for i, name in view.projects.items()}
    if project_id not in names:
        raise _missing()
    theirs = and_(Task.item_id == MapPoint.item_id, Task.project_id == uuid.UUID(project_id))
    return names[project_id], await _states(db, view, view.points().join(Task, theirs))


async def _states(db: AsyncSession, view: View, query: Select[Any]) -> Colors:
    order = list(_STATES)
    return await _named(db, view, Task.state, query, _STATES.__getitem__, order.index)


# --- Layers of tasks ---------------------------------------------------------------------


async def _state(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    return "State", await _states(db, view, view.points())


async def _agreement(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    """Whether people agree. Tasks with a known answer are not disputed, however people did."""
    limit = view.dispute_limit
    submitted = exists().where(Assignment.task_id == Task.id, maps.was_submitted())
    has_one = Task.state.in_([TaskState.REVIEW, TaskState.DONE]) | submitted
    value = case(
        (Task.state == TaskState.SKIPPED, None),
        (Task.least_agreement >= limit, "agree"),
        (Task.agreement.is_(None) & has_one, "one"),
        (Task.agreement.is_(None), "none"),
        (tasklist.is_disputed(limit), "differ"),
        (Task.gold.is_(None), "settled"),
    )
    say, order = _AGREEMENT.__getitem__, list(_AGREEMENT).index
    return "Agreement", await _named(db, view, value, view.points(), say, order)


async def _person(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    if view.is_blind:
        raise _missing()
    query = view.points(User.id, User.name, maps.packed(MapPoint.n))
    query = query.join(Assignment, Assignment.task_id == Task.id).where(maps.was_submitted())
    query = query.join(User, User.id == Assignment.user_id).group_by(User.id).order_by(User.id)
    names, chosen = {_SEVERAL: "Several people"}, np.full(view.made.count, -1)
    for i, name, n in await db.execute(query):
        points = maps.numbers_in(n)
        chosen[points] = np.where(chosen[points] < 0, len(names), 0)
        names[str(i)] = name
    disputed = await _disputed(db, view)
    return "Labeled by", _names(list(names), chosen, disputed, names.__getitem__)


async def _batch(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    found = await db.execute(
        select(Batch.id, Batch.name).where(Batch.project_id == view.project.id)
    )
    names = {str(i): name for i, name in found}
    batch = cast(Task.batch_id, Text)
    return "Batch", await _named(db, view, batch, view.points(), names.__getitem__)


async def _sure(db: AsyncSession, view: View, origin: str) -> tuple[str, Colors]:
    """A model is as sure of a task as of the label that it is least sure of. See firstpass.py."""
    query = (
        view.points()
        .join(Assignment, Assignment.task_id == Task.id)
        .join(Annotation, Annotation.assignment_id == Assignment.id)
        .where(Assignment.stage == Stage.SUGGEST, Assignment.origin == origin)
    )
    n, sure = await _numbers(db, query, Annotation.confidence)
    least = np.full(view.made.count, np.inf)
    np.minimum.at(least, n, sure)
    known = np.flatnonzero(np.isfinite(least))
    return f"How sure {origin} is", _amounts(view, known, least[known])


def _attempts(view: View) -> Select[Any]:
    """Return a query for the work that counts: the final labels, else what people submitted.

    What only a model suggested is not in it, until it is final.
    """
    is_final = Assignment.id == Task.final_assignment_id
    counts = case((maps.is_finished(), is_final), else_=maps.was_submitted())
    ours = and_(Assignment.task_id == Task.id, Assignment.project_id == view.project.id)
    return view.points().join(Assignment, ours).where(counts)


def _labels(view: View) -> Select[Any]:
    """Return a query for the labels in the work that counts."""
    return _attempts(view).join(Annotation, Annotation.assignment_id == maps.holder())


async def _answer(db: AsyncSession, view: View, question_id: str) -> tuple[str, Colors]:
    """The final answer, or else the one that most people gave."""
    q = next((q for q in view.schema.questions if q.id == question_id), None)
    if q is None or not _can_color(q):
        raise _missing()
    title = view.schema.titles[q.id]
    if view.knows_models and q.type in ("preference", "ranking"):
        named = await _named(db, view, *_preferred(view, q), lambda model: model or _EQUAL)
        if any(v.value for v in named.values):
            return title, named
    value: ColumnElement[Any] = Annotation.data["value"]
    if q.type == "multiselect":  # the order in which somebody chose says nothing
        each = func.jsonb_array_elements(value).column_valued("each")
        value = select(func.jsonb_agg(aggregate_order_by(each, each))).scalar_subquery()
    value = value.op("#>>")(literal([], ARRAY(Text)))
    query = _labels(view).where(Annotation.class_id == q.id)
    if q.type == "number":
        return title, _means(view, *await _numbers(db, query, value))

    def read(value: str) -> Any:
        return value if q.type == "select" else json.loads(value)

    def say(value: str) -> str:
        return in_words(q, read(value)) or "None of them"

    in_order = {"rating": read, "preference": read, "boolean": lambda v: v != "true"}
    colors = {o.id: o.color for o in q.options}
    return title, await _named(db, view, value, query, say, in_order.get(q.type), colors)


def _preferred(view: View, q: Question) -> tuple[ColumnElement[str], Select[Any]]:
    """Return which model gave the better response, and a query that has it.

    It is an empty text between equals, and null where the response does not name its model. The
    place of a response says nothing: it is another one for every item.
    """
    query, said = _labels(view).where(Annotation.class_id == q.id), Annotation.data["value"]
    if view.project.workflow.get("talk"):  # a review goes back to where the conversation is
        here = Turn.assignment_id.in_([Assignment.id, Assignment.based_on])
        about = Annotation.data["target"].astext == func.concat("turns/", Turn.number)
        query, responses = query.join(Turn, and_(here, about)), Turn.responses
    else:
        query = query.join(Item, Item.id == MapPoint.item_id)
        responses = Item.content["responses"]
    if q.type == "preference":
        better = case((said.as_float() < 0, 0), (said.as_float() > 0, 1))
        return case((better.is_(None), ""), else_=responses[better]["model"].astext), query
    best = said[0]
    path = cast("$[*] ? (@.id == $id).model", JSONPATH)
    model = func.jsonb_path_query_first(responses, path, func.jsonb_build_object("id", best[0]))
    return case(
        (func.jsonb_array_length(best) > 1, ""), else_=model.op("#>>")(literal([], ARRAY(Text)))
    ), query


def _means(view: View, n: NDArray[np.int64], values: NDArray[np.float64]) -> Colors:
    """Make a layer of the mean of all the numbers that a point has."""
    count = view.made.count
    times, total = np.bincount(n, minlength=count), np.bincount(n, values, count)
    known = np.flatnonzero(times)
    return _amounts(view, known, total[known] / times[known])


async def _class(db: AsyncSession, view: View, class_id: str) -> tuple[str, Colors]:
    """How many objects of a class there are, or how many people marked on average."""
    found = next((c for c in view.schema.classes if c.id == class_id), None)
    if found is None:
        raise _missing()
    points, count = maps.packed(MapPoint.n), view.made.count
    attempts = await db.scalar(_attempts(view).with_only_columns(points))
    marks = _labels(view).where(Annotation.class_id == class_id).with_only_columns(points)
    times = np.bincount(maps.numbers_in(attempts), minlength=count)
    marked = np.bincount(maps.numbers_in(await db.scalar(marks)), minlength=count)
    known = np.flatnonzero(times)
    return found.name, _amounts(view, known, marked[known] / times[known])


async def _objects(db: AsyncSession, view: View, _: str) -> tuple[str, Colors]:
    is_known = or_(Task.annotation_count > 0, Task.state == TaskState.DONE)
    query = view.points().where(is_known)
    return "Number of labels", _amounts(view, *await _numbers(db, query, Task.annotation_count))


_OF_ITEMS = {
    "region": _region,
    "oddness": _oddness,
    "kind": _kind,
    "tag": _tag,
    "folder": _folder,
    "signal": _signal,
    "metadata": _metadata,
}
_OF_DATASETS = {"project": _project}
_OF_PROJECTS = {
    "state": _state,
    "agreement": _agreement,
    "person": _person,
    "batch": _batch,
    "sure": _sure,
    "answer": _answer,
    "class": _class,
    "objects": _objects,
}
