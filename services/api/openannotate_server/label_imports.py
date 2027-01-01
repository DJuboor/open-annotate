"""Bringing in labels made elsewhere: finding the items, fitting the labels, writing them.

The file is read twice. The first pass finds mistakes and classes that are missing, so a file
that is broken near its end changes nothing. The second writes a few hundred items at a time. A
job that runs again replaces what it wrote before.
"""

import asyncio
import io
import json
import re
import tempfile
import time
import uuid
import zipfile
import zlib
from collections import Counter, defaultdict
from collections.abc import AsyncIterator, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field, replace
from itertools import batched, islice
from math import floor
from pathlib import Path
from typing import IO, Any, Literal

import numpy as np
import obstore
from numpy.typing import NDArray
from pydantic import Field
from shapely.errors import ShapelyError
from sqlalchemy import null, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import conversations, geometry
from openannotate_server.answers import Answer, Answers, ImportPerson, Said, WhoIsWho, say_who
from openannotate_server.auth import Caller
from openannotate_server.checks import SchemaChecker, criterion_in, targets_of, value_problem
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import emit, record
from openannotate_server.file_names import FileNames
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import (
    ImportItem,
    ImportLabel,
    ImportSet,
    KeepOpen,
    Source,
    describe,
)
from openannotate_server.formats.common import (
    NOUNS,
    box_from_corners,
    thinned,
    track_of,
)
from openannotate_server.formats.language import Moved, plain_text, texts_in
from openannotate_server.formats.names import NameIndex, unique_slug
from openannotate_server.formats.recognize import recognize
from openannotate_server.ground import DEGREES, Ground, converted, ground_of
from openannotate_server.items import datasets_of, format_modalities
from openannotate_server.labels import CROWD, Kind, LabelSchema, Modality, ObjectClass, reason
from openannotate_server.models import (
    Item,
    Job,
    Ontology,
    OntologyVersion,
    Project,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.progress import count_again
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.rows import BadFile, plain_file
from openannotate_server.schemas import AnnotationOut, In, Out
from openannotate_server.series import Times, main_clock, ms_of, ms_of_row, times_in
from openannotate_server.storage import UPLOADS, is_upload_of, own
from openannotate_server.suggestions import uncertainty
from openannotate_server.voxels import Origin, Placer, origin_in
from openannotate_server.work import add_labels, checker_for, lock_tasks

_ITEMS = 200  # written in one transaction
_LABELS = 5000
_PREVIEW_ITEMS = 1000
_PREVIEW_LABELS = 10_000
_PREVIEW_SECONDS = 5  # of reading, which takes long for scans
_MOST_NAMES = 500
_MOST_VALUES = 100  # of one question
AUTO = "auto"  # in place of a format: look which one it is
_EXAMPLES = 3
_SHOWN_ITEMS = 6
_MOST_PLACES = 10_000  # pictures of a project that are compared with the places in a file


# --- What to import ----------------------------------------------------------------------


class LabelImport(In):
    """Labels made elsewhere, for items this project has.

    Rows are matched to items by key, file name or uri. class_map renames classes, as in
    {"car": "vehicle"}. It works for questions and relations too, and an empty name leaves labels
    out. value_map does the same for the answers to a question of the file, as in
    {"sentiment": {"POS": "positive"}}.
    """

    uri: str = Field(description="An uploaded file or archive")
    format: str = Field(AUTO, description="auto finds out")
    use_as: Literal["suggestions", "final", "gold", "everybody"] = Field(
        "suggestions",
        description="everybody keeps the labels of each person apart, as if they had labeled "
        "here. The others use one set of labels per item",
    )
    origin: str = Field("import", max_length=200, description="Name of the model or source")
    class_map: dict[str, str] = {}
    value_map: dict[str, dict[str, str]] = {}
    add_classes: bool = Field(False, description="Add unknown classes to the label schema")
    skip_empty: bool = Field(
        False,
        description="Leave items without labels as they are. Otherwise final and gold say that "
        "there is nothing to label in them",
    )
    prioritize: bool = Field(
        False,
        description="Suggestions only: what the model doubts most is labeled first, judged by its "
        "confidences",
    )
    pixels_off: float = Field(
        0,
        ge=0,
        le=100,
        description="How far a box of a track may be from where the file has it. Trackers write a "
        "box for every frame; with a pixel or two, far fewer keyframes say nearly the same",
    )
    people: WhoIsWho = {}
    pictures: list[uuid.UUID] | None = Field(
        None,
        max_length=_MOST_PLACES,
        description="The tasks that get the labels of a layer of a map when several pictures show "
        "their places, see the preview. null takes the one that the file names, or else those "
        "that are not finished",
    )


class ValueMatch(Out):
    """An answer in a file, and which option it stands for."""

    value: str
    count: int
    id: str | None = Field(description="The option, or null when there is none like it")


class NameMatch(Out):
    """A class, question or relation in a file, and which one of the label schema it is."""

    name: str
    called: str | None = Field(None, description="The class that a number in the file stands for")
    what: Literal["class", "question", "relation"]
    count: int = Field(description="Labels with this name in the part that was read")
    kinds: list[Kind]
    id: str | None = Field(description="Null when the label schema has none like it")
    left_out: bool = Field(description="The import was asked to leave these out")
    is_guess: bool = Field(description="The file does not name it, but it is the one that fits")
    values: list[ValueMatch] = Field(description="Answers, of questions with options")


class ImportExample(Out):
    """An item of the project with the labels that a file has for it."""

    task_id: uuid.UUID
    labels: list[AnnotationOut]


class ImportPicture(Out):
    """A picture that shows the places of the labels in a file."""

    task_id: uuid.UUID
    key: str
    state: TaskState
    labels: int
    is_chosen: bool = Field(description="It gets these labels")


class ImportPreview(Out):
    """What an import would do, without doing it."""

    format: str
    rows: int = Field(description="Items in the part of the file that was read")
    matched_items: int
    labels: int = Field(description="Labels in the part of the file that was read")
    empty_items: int = Field(description="Matched items for which the file has no labels")
    annotations: int = Field(description="Labels that fit")
    names: list[NameMatch]
    unknown_classes: list[str]
    problems: list[str]
    complete: bool = Field(description="The whole file was read, so these numbers are final")
    shared_items: int = Field(
        0, description="Items that several people labeled. Only everybody keeps all their labels"
    )
    people_count: int = Field(
        0, description="People that the file names. With everybody, those whose labels are kept"
    )
    people: list[ImportPerson] = Field([], description="Those of them who labeled most")
    answers: int = Field(0, description="What everybody said: one for each person and item")
    changed_answers: int = Field(0, description="Those that are not here yet, or not the same")
    finished: int = Field(
        0,
        description="Tasks that are finished then, with everybody. With final and gold, those that "
        "get these labels",
    )
    to_review: int = Field(0, description="Tasks that wait for review then, with everybody")
    left_open: int = Field(0, description="Tasks that still need more people, with everybody")
    skipped: int = Field(
        0, description="Tasks that everybody who opened them skipped, with everybody"
    )
    positions: int = Field(0, description="Keyframes of the tracks that fit, as in the file")
    kept_positions: int = Field(0, description="Those that are left with pixels_off")
    suggested_items: int = Field(
        0,
        description="Items with results of a model, in a file that also has labels of people. "
        "Final and gold offer them as suggestions. Suggestions brings in only these",
    )
    numbers_from: str | None = Field(
        None,
        description="The file has numbers in place of classes. This says where their names are "
        "from, and class_map can change them",
    )
    changes: int | None = Field(
        None,
        description="Tasks that would change. Finished labels leave tasks alone that people "
        "finished. Only a preview says this",
    )
    examples: list[ImportExample] = Field([], description="A few items. Only in a preview")
    first_keys: list[str] = Field([], description="The first tasks that would change, by name")
    pictures: list[ImportPicture] = Field(
        [], description="Those that show the same places, when people can choose between them"
    )


# --- Reporting ---------------------------------------------------------------------------


class Problems:
    """What did not fit: how often, and the first few places it happened."""

    def __init__(self) -> None:
        self._found: dict[str, tuple[int, list[str]]] = {}

    def note(self, message: str, example: str, n: int = 1) -> None:
        """Count a problem. {n labels} in the message is where the count goes, see describe."""
        count, examples = self._found.get(message, (0, []))
        if len(examples) < _EXAMPLES and example not in examples:
            examples.append(example)
        self._found[message] = (count + n, examples)

    def has(self, message: str) -> bool:
        """Return whether a problem was noted."""
        return message in self._found

    def sentences(self) -> list[str]:
        """Return the problems, those that happened most first."""
        ordered = sorted(self._found.items(), key=lambda entry: -entry[1][0])
        return [
            f"{describe({message: count})[0]}, for example {', '.join(map(_end_of, examples))}"
            for message, (count, examples) in ordered[:100]
        ]


def _end_of(key: str) -> str:
    """Return the name in a long path. Items from an archive begin with its name."""
    return key if len(key) <= 40 or "/" not in key else f"…/{key.rpartition('/')[2]}"


# --- What the numbers of classes mean ----------------------------------------------------


def numbers_in(source: Source) -> dict[str, Any]:
    """Return what a job keeps in its result of the numbers for classes that a COCO file has."""
    if not source.categories:
        return {}
    return {"categories": {"file": source.categories_from, "names": source.categories}}


async def _numbered(
    db: AsyncSession, project: Project, body: LabelImport, source: Source
) -> tuple[LabelImport, str | None, dict[str, str]]:
    """Complete class_map for results of a model, in which COCO and YOLO call classes by number.

    They are those of the COCO file that came into this project last, or else of our own export.

    Returns:
        What to import, a sentence that says where the names are from, and the names by number.
    """
    made_it = (Job.project_id == project.id) | (Job.result["project_id"].astext == str(project.id))
    query = select(Job.result["categories"]).where(
        Job.org_id == project.org_id, made_it, Job.result.has_key("categories")
    )
    is_yolo = source.first_number == 0
    last = None if is_yolo else await db.scalar(query.order_by(Job.id.desc()).limit(1))
    if last:
        names = called = last["names"]
        whose = f"{last['file']}, the last COCO file brought in here"
    else:
        classes = (await checker_for(db, project)).schema.markable
        names = {str(n): c.id for n, c in enumerate(classes, source.first_number)}
        called = {str(n): c.name for n, c in enumerate(classes, source.first_number)}
        whose = f"our own {'YOLO' if is_yolo else 'COCO'} export"
    known = {n: names[n] for n in source.unnamed if n in names}
    # Some programs count from 0. Each of their classes would be the next one here.
    if known and ("0" in names or "0" not in source.unnamed):
        body = body.model_copy(update={"class_map": known | body.class_map})
        return body, f"The numbers stand for the classes of {whose}", called
    return body, None, {}


# --- Finding items -----------------------------------------------------------------------


@dataclass(frozen=True)
class Target:
    """The task an item of the file belongs to."""

    task_id: uuid.UUID
    key: str
    width: int | None
    height: int | None
    modality: str | None = None
    frame_count: int | None = None
    duration_ms: int | None = None
    content: dict[str, Any] | None = None  # when the file has texts, or labels about parts
    series: dict[str, Any] | None = None
    times: Times | None = None  # of each row, when they are not evenly spaced
    origin: Origin | None = None  # when the file has voxels to compare it with
    ground: Ground | None = None  # where the picture is on the earth, when the file has such places


def _has_places(slices: list[list[float]], places: NDArray[np.float64]) -> bool:
    """Return whether a scan has a slice at each of some places, to a tenth of a millimeter."""
    apart = np.abs(places[:, None] - np.array(slices)[None]).max(axis=2)
    return bool((apart.min(axis=1) < 0.1).all())


class _Ambiguous(Exception):
    """Several items could be meant."""


def _content_key(content: dict[str, Any]) -> int:
    """Return a number for the text or conversation of an item, whatever else is with it."""
    parts = [content.get(k) for k in ("text", "topic", "messages", "responses", "context")]
    return hash(json.dumps(parts, sort_keys=True))


def _letters_key(content: dict[str, Any]) -> int | None:
    """Return a number for a text whatever its spaces are, which files made of words do not know."""
    text = content.get("text")
    return hash("".join(text.split())) if text else None


def _response_keys(content: dict[str, Any]) -> list[int]:
    """Return a number for each response with its prompt, for files with a row for every one."""
    asked = [(m["role"], plain_text(m.get("content"))) for m in content.get("messages") or []]
    answers = [plain_text(r.get("content")) for r in content.get("responses") or []]
    return [hash((*asked, answer)) for answer in answers if answer]


_PARTS = {
    "message": "an answer of the model",
    "response": "a response",
    "context": "a document",
    "criterion": "a criterion or a response",
}
_NOT_FOUND = "Found no item of this project for {n rows}"
_ONLY_A_NUMBER = (
    "Found no item of this project for {n rows} with only a number. If the file is COCO, bring in "
    "the one that lists the images together with it"
)
_SEVERAL = "Found several items for {n rows}"
_NOWHERE = "Left out {n labels}: no picture is called like their file, and none shows their place"
_SEVERAL_SCANS = (
    "The pictures that are named in {n rows} belong to several scans of one series. Import the "
    "masks into a project that has only one of these scans"
)


# Places on the earth


def _points_in(labels: Sequence[ImportLabel]) -> NDArray[np.float64]:
    """Return the points of flat shapes in their order, as [n, 2]."""
    return np.array([p for x in labels for p in _corners_of(x)], np.float64).reshape(-1, 2)


def _corners_of(label: ImportLabel) -> list[Sequence[float]]:
    points = label.data.get("points", ())
    if isinstance(points, dict):
        return [p[:2] for p in points.values()]
    return [*points, *(p for ring in label.data.get("rings", ()) for p in ring)]


def _with_points(label: ImportLabel, points: Iterator[list[float]]) -> ImportLabel:
    """Return a label with other points in the same order."""
    data = label.data
    if isinstance(data.get("points"), dict):
        moved = {k: (*next(points), p[2]) for k, p in data["points"].items()}
        return replace(label, data=data | {"points": moved})
    if "points" in data:
        return replace(label, data=data | {"points": [next(points) for _ in data["points"]]})
    rings = [[next(points) for _ in ring] for ring in data["rings"]]
    return replace(label, data=data | {"rings": rings})


def _seen_on(
    points: NDArray[np.float64], crs: str, ground: Ground, width: int, height: int
) -> tuple[str | None, NDArray[np.float64]]:
    """Return the system in which places are on a picture, or None, and where they are on it.

    Raises:
        ValueError: If the coordinate system is not known.
    """
    systems = [crs] if crs else [DEGREES, ground.crs]
    for system in systems:
        pixels = ground.to_pixels(points, system)
        known = pixels[np.isfinite(pixels).all(axis=1)]
        if len(known) and (known.max(0) > 0).all() and (known.min(0) < (width, height)).all():
            return system, pixels
    return None, points


def is_layer(item: ImportItem) -> bool:
    """Return whether labels are at places on the earth, for the pictures that show these."""
    if item.crs is None:
        return False
    points = np.abs(_points_in(item.labels))
    return len(points) > 0 and (bool(item.crs) or bool((points.max(0) <= (180, 90)).all()))


@dataclass(frozen=True)
class _Picture:
    """A task whose picture is at a place on the earth."""

    task_id: uuid.UUID
    key: str
    state: TaskState
    width: int
    height: int
    ground: Ground


def _shared_out(
    item: ImportItem, pictures: Sequence[_Picture]
) -> tuple[list[tuple[ImportItem, uuid.UUID]], int]:
    """Give each picture the labels that lie on it, a label on two of them to both.

    Returns:
        The labels of each picture with its task, and how many labels lie on none.
    """
    labels = [x for x in item.labels if _corners_of(x)]
    if not labels:
        return [], len(item.labels)
    points = _points_in(labels)
    starts = np.cumsum([0] + [len(_corners_of(x)) for x in labels])[:-1]
    places: dict[tuple[str, str], NDArray[np.float64]] = {}  # in the system of a picture
    found, is_left = [], np.ones(len(labels), bool)
    for picture in pictures:
        ground, size = picture.ground, (picture.width, picture.height)
        for system in [item.crs] if item.crs else [DEGREES, ground.crs]:
            if (system, ground.crs) not in places:
                places[system, ground.crs] = converted(points, system, ground.crs)
            pixels = ground.to_pixels(places[system, ground.crs], ground.crs)
            lowest, highest = (f.reduceat(pixels, starts) for f in (np.minimum, np.maximum))
            is_shown = ((highest > 0) & (lowest < size)).all(axis=1)
            if is_shown.any():
                shown = [labels[i] for i in np.flatnonzero(is_shown)]
                found.append((replace(item, labels=shown, crs=system), picture.task_id))
                is_left &= ~is_shown
                break
    return found, len(item.labels) - len(labels) + int(is_left.sum())


class Matcher:
    """Finds the tasks of a project by what a file calls their items.

    Keys are looked up in an index of the database. File names have none, so the first time a key
    is not found, the names of all items are read into memory.
    """

    def __init__(self, project_id: uuid.UUID, wanted: Collection[uuid.UUID] | None = None) -> None:
        self._project_id = project_id
        self._wanted = wanted  # of the pictures that show the same places
        self._pictures: dict[uuid.UUID, _Picture] | None = None
        self._named: set[uuid.UUID] = set()  # tasks whose items the file calls by name
        self.choices: dict[uuid.UUID, ImportPicture] = {}
        self._datasets: list[uuid.UUID] | None = None
        self._names: FileNames | None = None
        self._by_uri: dict[str, uuid.UUID] = {}
        self._by_series: dict[str, list[tuple[uuid.UUID, str]]] = defaultdict(list)  # origin_key
        self._by_content: dict[int | None, list[uuid.UUID]] | None = None

    async def find(
        self, db: AsyncSession, items: Sequence[ImportItem], problems: Problems
    ) -> list[tuple[ImportItem, Target | None]]:
        """Return each item with its target. Those without one are reported.

        A layer of a map comes once for every picture that shows a part of it, with that part.
        """
        by_key = await self._by_key(db, {i.key for i in items})
        named: list[tuple[ImportItem, uuid.UUID | None]] = []
        for item in items:
            is_on_map = item.crs is not None and bool(item.labels)
            found = by_key.get(item.key, [])
            try:
                if not found:
                    found = await self._otherwise(db, item)
                if len(found) > 1:
                    raise _Ambiguous
            except _Ambiguous:
                of_series = item.key in self._by_series
                if not is_on_map:
                    problems.note(_SEVERAL_SCANS if of_series else _SEVERAL, item.key)
                named.append((item, None))
                continue
            if not found and not is_on_map:
                is_number = item.key.isdecimal()
                problems.note(_ONLY_A_NUMBER if is_number else _NOT_FOUND, item.key)
            named.append((item, found[0] if found else None))
        self._named |= {task_id for _, task_id in named if task_id}
        chosen: list[tuple[ImportItem, uuid.UUID | None]] = []
        for item, task_id in named:
            if item.crs is not None and item.labels:
                chosen += await self._at_places(db, item, task_id, problems) or [(item, None)]
            else:
                chosen.append((item, task_id))
        targets = await self._load(
            db,
            [c for _, c in chosen if c],
            with_content=any(
                texts_of(item) or any(label.data.get("target") for label in item.labels)
                for item in items
            ),
            with_origin=any(label.region for item in items for label in item.labels),
            with_ground=any(item.crs is not None for item in items),
        )
        for item, task_id in chosen:
            if item.times != "ms" and task_id in targets:
                targets[task_id] = await _timed(db, targets[task_id], by_row=item.times != "file")
        return [(item, targets.get(c) if c else None) for item, c in chosen]

    async def _by_key(self, db: AsyncSession, keys: set[str]) -> dict[str, list[uuid.UUID]]:
        if self._datasets is None:
            self._datasets = list(await db.scalars(datasets_of(self._project_id)))
        by_key = text("""
            SELECT i.key, t.id FROM items i
            JOIN tasks t ON t.item_id = i.id AND t.project_id = :project_id
            WHERE i.dataset_id = ANY(:datasets) AND i.key = ANY(:keys)
        """)
        values = {"project_id": self._project_id, "datasets": self._datasets, "keys": list(keys)}
        found: dict[str, list[uuid.UUID]] = defaultdict(list)
        for key, task_id in await db.execute(by_key, values):
            found[key].append(task_id)
        return found

    async def _otherwise(self, db: AsyncSession, item: ImportItem) -> list[uuid.UUID]:
        """Find an item by its uri, its file name or what it says."""
        if self._names is None:
            self._names = await self._read_names(db)
        if "://" in item.key and item.key in self._by_uri:
            return [self._by_uri[item.key]]
        if item.key in self._by_series:
            return await self._of_series(item)
        ids = self._names.find(item.key)
        if not ids and item.uri in self._by_uri:
            return [self._by_uri[item.uri]]
        if item.content is None:
            return ids
        if self._by_content is None:
            await self._read_contents(db)
            assert self._by_content is not None
        # Texts are often only numbered, and another item can have the same number.
        by_response = _response_keys(item.content)
        same = (
            self._by_content.get(_content_key(item.content))
            or self._by_content.get(_letters_key(item.content))
            or (self._by_content.get(by_response[0], []) if len(by_response) == 1 else [])
        )
        return [task_id for task_id in ids if task_id in same] or same or ids

    async def _at_places(
        self, db: AsyncSession, item: ImportItem, named: uuid.UUID | None, problems: Problems
    ) -> list[tuple[ImportItem, uuid.UUID]]:
        """Find the pictures that show the places in a file, whatever it is called.

        The picture with its name comes first, and others of the same places can be chosen.
        """
        if self._pictures is None:
            self._pictures = await self._read_pictures(db)
        pictures = [
            x for t, x in self._pictures.items() if t == named or not named or t not in self._named
        ]
        found, left = await asyncio.to_thread(_shared_out, item, pictures)
        shown = {task_id: part for part, task_id in found}
        if named:
            if named not in shown:
                return [(item, named)]
            # One that only touches the same places is a neighbor.
            shown = {t: x for t, x in shown.items() if 2 * len(x.labels) >= len(item.labels)}
            shown[named] = item
        taken = self._chosen_of(shown, named) if len(shown) > 1 else set(shown)
        if left and named not in taken:
            problems.note(_NOWHERE, item.key, left)
        return [(part, task_id) for task_id, part in shown.items() if task_id in taken]

    def _chosen_of(
        self, shown: Mapping[uuid.UUID, ImportItem], named: uuid.UUID | None
    ) -> set[uuid.UUID]:
        """Return which of several pictures get their labels, and remember all as choices."""
        assert self._pictures is not None
        open_ = {t for t in shown if self._pictures[t].state != TaskState.DONE}
        if self._wanted is not None:
            taken = shown.keys() & set(self._wanted)
        elif named and (named in open_ or not open_):
            taken = {named}
        else:
            taken = open_ or set(shown)
        for task_id, part in shown.items():
            picture, before = self._pictures[task_id], self.choices.get(task_id)
            self.choices[task_id] = ImportPicture(
                task_id=task_id,
                key=picture.key,
                state=picture.state,
                labels=len(part.labels) + (before.labels if before else 0),
                is_chosen=task_id in taken or bool(before and before.is_chosen),
            )
        return taken

    async def _read_pictures(self, db: AsyncSession) -> dict[uuid.UUID, _Picture]:
        query = select(Task.id, Item.key, Task.state, Item.width, Item.height, Item.meta)
        query = query.join(Item, Item.id == Task.item_id).order_by(Task.id)
        query = query.where(Task.project_id == self._project_id, Item.meta.has_key("transform"))
        return {
            task_id: _Picture(task_id, key, state, width, height, ground)
            for task_id, key, state, width, height, meta in await db.execute(
                query.limit(_MOST_PLACES)
            )
            if width and height and (ground := ground_of(meta))
        }

    async def _of_series(self, item: ImportItem) -> list[uuid.UUID]:
        """Find the item that shows pictures of a series, as each phase of one is an item."""
        found, there = [], []
        places = np.array(sorted(item.places))
        for task_id, origin_key in self._by_series[item.key]:
            came = (await origin_in(origin_key)).dicom
            if came and (not item.instances or any(i in item.instances for _, i in came.files)):
                found.append(task_id)
                if len(places) and came.positions and _has_places(came.positions, places):
                    there.append(task_id)
        return there if len(found) > 1 and there else found

    async def _read_names(self, db: AsyncSession) -> FileNames:
        names = FileNames()
        series = Item.meta["series_uid"].astext
        query = select(Task.id, Item.key, Item.uri, Item.origin_key, series)
        query = query.join(Item, Item.id == Task.item_id)
        query = query.where(Task.project_id == self._project_id)
        rows = await db.stream(query.execution_options(yield_per=5000))
        async for task_id, key, uri, origin_key, series_uid in rows:
            names.add(key, task_id)
            if uri:
                self._by_uri[uri] = task_id
            if origin_key and series_uid:
                self._by_series[series_uid].append((task_id, origin_key))
        return names

    async def _read_contents(self, db: AsyncSession) -> None:
        self._by_content = {}
        query = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
        query = query.where(Task.project_id == self._project_id, Item.content.is_not(None))
        async for task_id, content in await db.stream(query.execution_options(yield_per=500)):
            keys = {_content_key(content), _letters_key(content), *_response_keys(content)}
            for key in keys - {None}:
                self._by_content.setdefault(key, []).append(task_id)

    @staticmethod
    async def _load(
        db: AsyncSession,
        ids: list[uuid.UUID],
        *,
        with_content: bool,
        with_origin: bool,
        with_ground: bool,
    ) -> dict[uuid.UUID, Target]:
        query = select(
            Task.id,
            Item.key,
            Item.width,
            Item.height,
            Item.modality,
            Item.frame_count,
            Item.duration_ms,
            Item.content if with_content else null(),
            Item.origin_key,
            Item.meta if with_ground else null(),
        )
        query = query.join(Item, Item.id == Task.item_id).where(Task.id.in_(ids))
        found = {}
        for *values, origin_key, meta in await db.execute(query):
            origin = await origin_in(origin_key) if with_origin and origin_key else None
            ground = ground_of(meta) if meta else None
            found[values[0]] = Target(*values, origin=origin, ground=ground)
        return found


# --- Fitting labels to the schema --------------------------------------------------------


_FLAT = (Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.KEYPOINTS, Kind.TABLE)
_ROUNDED = 0.01  # pixels


@dataclass
class NewLabel:
    """A label that fits the schema of the project."""

    id: uuid.UUID
    class_id: str
    kind: Kind
    data: dict[str, Any]
    attributes: dict[str, Any]
    source: str
    confidence: float | None
    edited: bool


@dataclass
class NewClass:
    """A class the schema does not have, and what the file says about it."""

    name: str
    kinds: list[Kind] = field(default_factory=list)
    points: list[str] = field(default_factory=list)
    values: dict[str, list[Any]] = field(default_factory=lambda: defaultdict(list))
    uses: Counter[str] = field(default_factory=Counter)  # how many labels have each attribute
    per_frame: set[str] = field(default_factory=set)
    moments: bool = True  # every segment so far ends where it starts
    bands: bool = True  # every segment so far has a lowest and a highest frequency

    def learn(self, label: ImportLabel) -> None:
        """Remember what a label of this class has."""
        # COCO has a box around each shape, and models that find boxes are trained with those.
        for kind in (label.kind, *(k for k, _ in label.also if k is Kind.BBOX)):
            if kind not in self.kinds:
                self.kinds.append(kind)
        if label.kind != Kind.SEGMENT or label.data.get("end_ms") != label.data["start_ms"]:
            self.moments = False
        if "low_hz" not in label.data:
            self.bands = False
        keyframes = label.data.get("keyframes") or []
        shapes = [k["shape"] for k in keyframes] or [label.data]
        for shape in shapes if label.kind == Kind.KEYPOINTS else ():
            self.points += [p for p in shape["points"] if p not in self.points]
        for keyframe in keyframes:
            self.per_frame |= set(keyframe.get("attributes") or ())
        for values in (label.attributes, *(k.get("attributes") or {} for k in keyframes)):
            self.uses.update(values.keys())
            for name, value in values.items():
                if len(self.values[name]) < 1000 and value not in self.values[name]:
                    self.values[name].append(value)


def _as_list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else [value]


def texts_of(item: ImportItem) -> dict[str | None, str]:
    """Return the texts that the offsets of the labels of an item refer to, by target."""
    return item.texts or texts_in(item.content)


def _is_said(value: Any) -> bool:
    """Return whether leaving an attribute out loses something."""
    return value not in (None, "", [], False, "false")


class _Places:
    """Moves text labels to where they are in the item, whose spaces may differ from the file."""

    def __init__(self, item: ImportItem, target: Target) -> None:
        self._theirs, self._ours = texts_of(item), texts_in(target.content)
        self._found: dict[str | None, Moved | ValueError] = {}
        self._contents = item.content, target.content

    def part(self, target: str | None) -> str | None:
        """Return what the item calls a part that an answer is about.

        A file with a row for each response calls every one of them the first. Their words, and
        those of a criterion, say which one is meant.
        """
        file, item = self._contents
        if not target or not file or not item:
            return target
        name, is_about_one, which = target.rpartition("criteria/")
        part = name.rstrip("/") if is_about_one else target
        if part.startswith("responses/") and self._theirs.get(part) != self._ours.get(part):
            same = [p for p, words in self._ours.items() if words == self._theirs.get(part)]
            part = same[0] if len(same) == 1 and (same[0] or "").startswith("responses/") else part
        if not is_about_one:
            return part
        meant = criterion_in(file, target)
        rubric = item.get("rubric") or []
        same_id = next((c for c in rubric if c["id"] == which), None)
        if meant and (same_id is None or same_id["criterion"] != meant["criterion"]):
            which = next(
                (c["id"] for c in rubric if c["criterion"] == meant["criterion"]), f"not-{which}"
            )
        return f"{part}/criteria/{which}" if name else f"criteria/{which}"

    def moved(self, label: ImportLabel) -> ImportLabel:
        """Return a label with the offsets of the item.

        Raises:
            ValueError: If the text of the item is another one.
        """
        part = label.data.get("target")
        if label.kind is Kind.ANSWER and (ours := self.part(part)) != part:
            return replace(label, data=label.data | {"target": ours})
        if label.kind is not Kind.SPAN or part not in self._theirs or part not in self._ours:
            return label
        theirs, ours = self._theirs[part], self._ours[part]
        if theirs == ours:
            return label
        if part not in self._found:
            try:
                self._found[part] = Moved(theirs, ours)
            except ValueError as exc:
                self._found[part] = exc
        found = self._found[part]
        if isinstance(found, ValueError):
            raise found
        start, end = found.place(label.data["start"], label.data["end"])
        return replace(label, data=label.data | {"start": start, "end": end})


class Fitter:
    """Turns labels of a file into labels of a schema, and reports those that do not fit."""

    def __init__(
        self,
        checker: SchemaChecker,
        class_map: dict[str, str],
        problems: Problems,
        *,
        is_suggestion: bool,
        value_map: dict[str, dict[str, str]] | None = None,
        names: NameIndex | None = None,
        pixels_off: float = 0,
        cuts: bool = True,
    ) -> None:
        self._pixels_off = pixels_off
        self._cuts = cuts
        self.beyond: set[str] = set()  # classes with shapes that leave the picture, if not cut
        self.positions = self.kept_positions = 0
        self._boxes = self._tiny = 0  # how many boxes there are, and how many below a pixel
        self._checker, self._problems = checker, problems
        self._map = {k.casefold(): v for k, v in class_map.items()}
        self._values = {k.casefold(): v for k, v in (value_map or {}).items()}
        self._is_suggestion = is_suggestion
        self._names = names or NameIndex(checker.schema)
        self._seen: dict[tuple[str, Kind | None], NameMatch] = {}
        self._given: dict[tuple[str, Kind | None], Counter[str]] = {}  # answers by question
        self.new_classes: dict[str, NewClass] = {}

    @property
    def doubts(self) -> list[str]:
        """What looks like a mistake in the whole file, as sentences."""
        if not self._tiny or self._tiny < self._boxes:
            return []
        are = "is" if self._tiny == 1 else "are"
        message = f"{{n boxes}} {are} smaller than a pixel. Are they shares from 0 to 1?"
        return describe({message: self._tiny})

    @property
    def guessed(self) -> dict[str, str]:
        """The questions of answers whose names say none, as far as they are known."""
        return self._names.guessed

    def is_empty(self, item: ImportItem) -> bool:
        """Return whether an item says that there is nothing to label in it.

        It may have shapes of classes that people chose to leave out.
        """
        return not item.is_unread and all(
            x.kind is not Kind.ANSWER and self._map.get(x.class_name.casefold()) == ""
            for x in item.labels
        )

    def _mapped(self, item: ImportItem) -> Iterator[ImportLabel]:
        """Yield the labels of an item, with the names that class_map and value_map give them."""
        for label in item.labels:
            values = self._values.get(label.class_name.casefold())
            if values and label.kind is Kind.ANSWER:
                given = label.data.get("value")
                chosen = [values.get(str(v), v) for v in _as_list(given)]
                value = chosen if isinstance(given, list) else chosen[0]
                label = replace(label, data=label.data | {"value": value})
            name = self._map.get(label.class_name.casefold())
            if name != "":
                yield replace(label, class_name=name) if name else label

    def tell(self, item: ImportItem) -> None:
        """Count what an item of the file has, for names()."""
        for label in item.labels:
            own = label.kind if label.kind in (Kind.ANSWER, Kind.RELATION) else None
            key = (label.class_name.casefold(), own)
            seen = self._seen.get(key)
            if seen is None and len(self._seen) >= _MOST_NAMES:
                continue
            renamed = self._map.get(label.class_name.casefold())
            mapped = replace(label, class_name=renamed) if renamed else label
            found = None if renamed == "" else self._names.id_of(mapped)
            if seen is None:
                seen = self._seen[key] = NameMatch(
                    name=label.class_name,
                    what={Kind.ANSWER: "question", Kind.RELATION: "relation"}.get(own, "class"),  # type: ignore[arg-type]
                    count=0,
                    kinds=[],
                    id=None,
                    left_out=renamed == "",
                    is_guess=False,
                    values=[],
                )
            seen.count += 1
            seen.is_guess |= found is not None and not self._names.names_it(mapped)
            if label.kind not in seen.kinds:
                seen.kinds.append(label.kind)
            if own is Kind.ANSWER:
                given = self._given.setdefault(key, Counter())
                given.update(str(v)[:200] for v in _as_list(label.data.get("value")))
            seen.id = seen.id or found

    def names(self, called: Mapping[str, str]) -> list[NameMatch]:
        """Return the names in the items so far, those without a counterpart first.

        called has the names of the classes that the file has numbers for.
        """
        for seen in self._seen.values():
            seen.called = called.get(seen.name)
        for key, given in self._given.items():
            seen = self._seen[key]
            seen.id = self.guessed.get(key[0], seen.id)
            question = self._checker.questions.get(seen.id or "")
            if question and question.options:
                ours = self._values.get(key[0], {})
                seen.values = [
                    ValueMatch(value=v, count=n, id=self._names.option_of(question, ours.get(v, v)))
                    for v, n in given.most_common(_MOST_VALUES)
                ]
        return sorted(self._seen.values(), key=lambda m: (m.id is not None, -m.count))

    def look(self, item: ImportItem) -> None:
        """Collect the classes of an item that the schema does not have."""
        for label in self._mapped(item):
            is_object = label.kind not in (Kind.ANSWER, Kind.RELATION)
            if is_object and self._names.id_of(label) is None:
                name = label.class_name
                label = replace(label, attributes={}) if item.is_table else label
                self.new_classes.setdefault(name.casefold(), NewClass(name)).learn(label)

    def fit(self, item: ImportItem, target: Target) -> list[NewLabel]:
        """Return the labels of an item that fit."""
        scale = self._scale(item, target) if item.labels else None
        if scale is None:
            return []
        if item.times != "ms" and not target.series:
            message = (
                "Left out {n labels} of recordings that are still being read. Import again soon"
            )
            self._problems.note(message, target.key, len(item.labels))
            return []
        if item.crs is not None:
            item = self._on_picture(item, target)
        labels: list[NewLabel] = []
        places = _Places(item, target)
        placer = Placer(target.origin) if target.origin else None
        for label in item.labels:
            if self._map.get(label.class_name.casefold()) == "":
                message = f"Left out {{n labels}} called {label.class_name!r}, as you chose"
                self._problems.note(message, target.key)
        for label in self._mapped(item):
            if self._names.id_of(label) is None:
                what = {Kind.ANSWER: "question", Kind.RELATION: "relation"}.get(label.kind, "class")
                name = f"{what} {label.class_name!r}"
                message = f"Left out {{n labels}}: the label schema has no {name}"
                self._problems.note(message, target.key)
                continue
            try:
                resolved = places.moved(self._names.resolve(label))
                if item.times != "ms" and resolved.kind is Kind.SEGMENT:
                    data = _in_ms(resolved.data, target, item.times)
                    resolved = replace(resolved, data=data)
                if label.region:
                    resolved = self._placed(resolved, target, placer)
                labels.append(self._fit(resolved, target, scale))
            except ValueError as exc:
                why = reason(exc)
                asked = self._checker.questions.get(self._names.id_of(label) or "")
                if asked:  # people know its title and not its id
                    why = why.replace(f"{asked.id}: ", f"“{asked.title}”: ", 1)
                self._problems.note(f"Left out {{n labels}}: {why}", target.key)
            except (TypeError, KeyError, IndexError, AttributeError, ShapelyError):
                why = "the shape is not complete, or its places are not numbers"
                self._problems.note(f"Left out {{n labels}}: {why}", target.key)
        if placer and placer.has_moved:
            message = (
                "Took the nearest voxels for {n scans}, whose masks have voxels of another size"
            )
            self._problems.note(message, target.key)
        if placer and placer.has_guessed:
            message = (
                "Took the voxels of {n scans} in their order, as their masks lie in another place "
                "than the scan, or do not say where"
            )
            self._problems.note(message, target.key)
        return self._with_ends(labels, target)

    def _on_picture(self, item: ImportItem, target: Target) -> ImportItem:
        """Return an item whose labels are in pixels and not at places on the earth."""
        points = _points_in(item.labels)
        if not len(points):
            return item
        problem = None
        if target.ground and target.width and target.height:
            size = (target.width, target.height)
            try:
                system, pixels = _seen_on(points, item.crs or "", target.ground, *size)
            except ValueError as exc:
                problem = str(exc)
            else:
                if system:
                    moved = iter(pixels.tolist())
                    return replace(item, labels=[_with_points(x, moved) for x in item.labels])
                problem = "they are at places that this picture does not show"
        elif item.crs:
            problem = (
                "they are at places on the earth, and this picture does not say where it is. Add "
                "it as a GeoTIFF, or with crs and transform in its metadata"
            )
        if problem and (item.crs or np.abs(points).max() <= 180):
            message = f"Left out {{n labels}}, because {problem}"
            self._problems.note(message, target.key, len(item.labels))
            return replace(item, labels=[])
        return item  # pixels, as nothing in the file says otherwise

    def _placed(self, label: ImportLabel, target: Target, placer: Placer | None) -> ImportLabel:
        """Return voxels of a file as a mask on the slices of the item.

        Raises:
            ValueError: If the item is no scan that is ready, or shows another place.
        """
        assert label.region
        if placer is None:
            raise ValueError("their item is not a scan that is ready for labels")
        found = placer.place(label.region)
        if not found:
            raise ValueError("nothing of it is on this scan")
        masks = {n: (geometry.encode(area), {}) for n, area in found.items()}
        data = track_of(masks) if target.frame_count else masks[0][0]
        return replace(label, data=data, region=None)

    def _scale(self, item: ImportItem, target: Target) -> tuple[float, float] | None:
        """Return what to multiply x and y with, or None after reporting why that is not known."""
        size = (target.width, target.height)
        if item.relative:
            if not (size[0] and size[1]):
                self._problems.note(
                    "Left out {n labels}, because the size of the image is not known yet",
                    target.key,
                    len(item.labels),
                )
                return None
            return size[0], size[1]
        if item.size is None or not (size[0] and size[1]) or item.size == size:
            return 1, 1
        x, y = size[0] / item.size[0], size[1] / item.size[1]
        # Pictures of pages are often stretched, to a square in DocLayNet. Turned ones are not it.
        may_stretch = target.modality == Modality.DOCUMENT and not (
            (size[0] - size[1]) * (item.size[0] - item.size[1]) < 0
        )
        if abs(x / y - 1) > 0.02 and not may_stretch:
            self._problems.note(
                "Left out {n labels}, because the image has another shape than the file says",
                f"{target.key} ({size[0]} by {size[1]}, not {item.size[0]} by {item.size[1]})",
                len(item.labels),
            )
            return None
        self._problems.note("Scaled the labels of {n images} to another size", target.key)
        return x, y

    def _fit(self, label: ImportLabel, target: Target, scale: tuple[float, float]) -> NewLabel:
        kind, data, attributes = label.kind, label.data, label.attributes
        length = target.duration_ms if kind is Kind.SEGMENT else None
        if length and target.modality != Modality.SERIES and data["start_ms"] >= length:
            at_end = data["start_ms"] == data["end_ms"] == length  # a moment
            if not at_end:
                raise ValueError("they start after the recording ends")
        if kind not in (Kind.ANSWER, Kind.RELATION):
            owner = self._checker.classes[label.class_name]
            kind, data = self._shape_for(owner, label, target, scale)
            if kind is Kind.SEGMENT and owner.moments and data["end_ms"] - data["start_ms"] == 1:
                data = data | {"end_ms": data["start_ms"]}  # ELAN has no moments
            data = self._inside(owner, kind, data, target)
            lost: dict[str, None] = {}  # each once, however many keyframes it is in
            attributes = self._attributes(owner, attributes, lost)
            if "keyframes" in data:
                data = data | {
                    "keyframes": [
                        k | {"attributes": self._attributes(owner, k["attributes"], lost)}
                        if k.get("attributes")
                        else k
                        for k in data["keyframes"]
                    ]
                }
                if kind == Kind.BBOX:
                    self.positions += len(data["keyframes"])
                    if self._pixels_off:
                        data = thinned(data, self._pixels_off)
                    self.kept_positions += len(data["keyframes"])
            for message in lost:
                self._problems.note(message, target.key)
        confidence = label.confidence
        if confidence is not None and not 0 <= confidence <= 1:
            confidence = None
            self._problems.note("Ignored a confidence outside 0 to 1 of {n labels}", target.key)
        source, edited = label.source or "import", label.edited
        if self._is_suggestion:  # whoever made it, nobody has looked at it here yet
            source, edited = "model", False
        fitted = NewLabel(
            id=label.id or new_id(),
            class_id=label.class_name,
            kind=kind,
            data=data,
            attributes=attributes,
            source=source,
            confidence=confidence,
            edited=edited,
        )
        fitted.data = self._checker.check(fitted, target.modality)
        self._check_part(fitted, target)
        return fitted

    def _check_part(self, label: NewLabel, target: Target) -> None:
        """Raise ValueError when the item has no such part. Nobody would ever see the label."""
        part = label.data.get("target")
        # A conversation that somebody held with models comes with its turns, and not in the item.
        if part is None or target.content is None or part.startswith("turns/"):
            return
        if label.kind is Kind.SPAN:
            if part not in texts_in(target.content):
                raise ValueError("they are in a message or response that their item does not have")
        elif label.kind is Kind.ANSWER:
            question = self._checker.questions[label.class_id]
            if part not in targets_of(question, target.content):
                what = _PARTS[question.scope]
                raise ValueError(f"they are about {what} that their item does not have")

    # Shapes

    def _shape_for(
        self, owner: ObjectClass, label: ImportLabel, target: Target, scale: tuple[float, float]
    ) -> tuple[Kind, dict[str, Any]]:
        """Return the shape in pixels, as a kind that the class is labeled with."""
        shapes = [(label.kind, label.data), *label.also]
        fitting = [s for s in shapes if s[0] in owner.kinds]
        # The box around an outline says nothing new. That of a skeleton does.
        if len(fitting) > 1 and (fitting[0][0] == Kind.KEYPOINTS or len(fitting) > 2):
            message = f"Kept only the {NOUNS[fitting[0][0]]} of {{n labels}} with several shapes"
            self._problems.note(message, target.key)
        kind, data = (fitting or shapes)[0]
        size = (target.height, target.width) if target.height and target.width else None
        if "keyframes" in data:
            data = data | {
                "keyframes": [
                    k | {"shape": _scaled(kind, k["shape"], scale, size)} for k in data["keyframes"]
                ]
            }
        else:
            data = _scaled(kind, data, scale, size)
            if kind == Kind.BBOX:
                self._boxes += 1
                self._tiny += max(data["w"], data["h"]) <= 1
        if target.modality == Modality.DOCUMENT and data.get("page") is None:
            data = data | {"page": 0}
        if kind in owner.kinds:
            return kind, data
        return self._converted(owner, kind, data, target)

    def _converted(
        self, owner: ObjectClass, kind: Kind, data: dict[str, Any], target: Target
    ) -> tuple[Kind, dict[str, Any]]:
        """Return a shape as another kind, when the class is not labeled with its own."""
        size = (target.height, target.width) if target.height and target.width else None
        areas = (Kind.BBOX, Kind.POLYGON, Kind.MASK, Kind.TABLE)
        able = (Kind.POLYGON, Kind.MASK, Kind.BBOX, Kind.TABLE)
        wanted = next((k for k in able if k in owner.kinds), None)
        if wanted == Kind.MASK and size is None:
            wanted = Kind.BBOX if Kind.BBOX in owner.kinds else None
        if kind not in areas or wanted is None:
            raise ValueError(f"class {owner.name!r} is not labeled with {NOUNS[kind]}")

        page = {"page": data["page"]} if data.get("page") is not None else {}

        def convert(shape: dict[str, Any]) -> dict[str, Any]:
            if wanted == Kind.POLYGON:
                return geometry.to_polygon(kind, shape, tolerance=1)
            if wanted == Kind.MASK:
                assert size is not None
                return geometry.to_mask(kind, shape, size)
            x0, y0, x1, y1 = geometry.bounds_of(kind, shape)
            box = {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}
            # Nothing says where its rows are, so it is one cell until somebody divides it.
            return box | ({"cells": [{"row": 0, "column": 0}]} if wanted == Kind.TABLE else {})

        message = f"Turned {{n {NOUNS[kind]}}} into {NOUNS[wanted]}, which the class needs"
        self._problems.note(message, target.key)
        if "keyframes" not in data:
            return wanted, convert(data) | page
        keyframes = [k | {"shape": convert(k["shape"])} for k in data["keyframes"]]
        return wanted, data | {"keyframes": keyframes}

    def _inside(
        self, owner: ObjectClass, kind: Kind, data: dict[str, Any], target: Target
    ) -> dict[str, Any]:
        """Return a shape without what lies beyond the edge of the picture, unless it may.

        Raises:
            ValueError: If nothing of it is in the picture.
        """
        # Only the size of the first page of a document is known.
        if owner.beyond_edges or not (target.width and target.height) or data.get("page"):
            return data
        shapes = [k["shape"] for k in data["keyframes"]] if "keyframes" in data else [data]
        if kind not in _FLAT or not any(self._leaves(kind, s, target) for s in shapes):
            return data
        if not self._cuts:
            self.beyond.add(owner.id)
            return data
        cut = [geometry.within(kind, s, target.width, target.height) for s in shapes]
        if not any(cut):
            raise ValueError("nothing of it is in the picture")
        if cut == shapes:
            return data
        message = "Cut {n labels} at the edge of the picture, as their class does not go beyond it"
        self._problems.note(message, target.key)
        if "keyframes" not in data:
            return cut[0] or data
        # An object that left the picture is out of view until it comes back.
        keyframes = [
            k | ({"shape": shape} if shape else {"hidden": True})
            for k, shape in zip(data["keyframes"], cut, strict=True)
        ]
        return data | {"keyframes": keyframes}

    @staticmethod
    def _leaves(kind: Kind, shape: dict[str, Any], target: Target) -> bool:
        """Return whether a shape leaves the picture by more than a rounded number does."""
        assert target.width and target.height
        x0, y0, x1, y1 = geometry.bounds_of(kind, shape)
        return min(x0, y0, target.width - x1, target.height - y1) < -_ROUNDED

    # Attributes and relations

    def _attributes(
        self, owner: ObjectClass, values: dict[str, Any], lost: dict[str, None]
    ) -> dict[str, Any]:
        """Return the attributes that fit, and add what to say about the others to lost."""
        known = {a.id: a for a in owner.attributes}
        kept: dict[str, Any] = {}
        for name, value in values.items():
            attribute = known.get(name)
            if attribute is None:
                if _is_said(value):
                    message = f"Dropped {name!r} from {{n labels}}: {owner.name} has no such"
                    lost[f"{message} attribute"] = None
            elif value in (None, ""):
                continue
            elif problem := value_problem(attribute, value):
                lost[f"Dropped {attribute.name!r} from {{n labels}}: {problem}"] = None
            else:
                kept[name] = value
        return kept

    def _with_ends(self, labels: list[NewLabel], target: Target) -> list[NewLabel]:
        """Leave out relations to labels that are not there, and give repeated ids new ones."""
        ids: set[uuid.UUID] = set()
        for label in labels:
            if label.id in ids:
                label.id = new_id()
            ids.add(label.id)
        kept = []
        for label in labels:
            ends = {label.data["source"], label.data["target"]} if label.kind == "relation" else ()
            if all(uuid.UUID(end) in ids for end in ends):
                kept.append(label)
            else:
                message = "Left out {n relations}, because a label they join was left out"
                self._problems.note(message, target.key)
        return kept


async def _timed(db: AsyncSession, target: Target, *, by_row: bool) -> Target:
    """Return a target with what is needed to count the times of its recording."""
    if target.series:
        return target
    query = select(Item.series, Item.view_key).join(Task, Task.item_id == Item.id)
    series, view_key = (await db.execute(query.where(Task.id == target.task_id))).one()
    is_uneven = by_row and series and series["clocks"][main_clock(series)]["step"] is None
    times = await times_in(view_key) if is_uneven else None
    return replace(target, series=series, times=times)


def _in_ms(data: dict[str, Any], target: Target, times: str) -> dict[str, Any]:
    """Return a segment in milliseconds, from what its recording counts. See ImportItem.times.

    Raises:
        ValueError: If they are none of it.
    """
    series = target.series
    assert series
    start, end = data["start_ms"], data.get("end_ms")
    kept = {k: v for k, v in data.items() if k not in ("duration", "rows")}
    if times == "file":
        axis = series["axis"]
        began = ms_of(axis, start)
        ended = began + data["duration"] * axis["ms"] if "duration" in data else ms_of(axis, end)
        return kept | {"start_ms": began, "end_ms": round(ended, 3)}
    if times == "frame" and (frame := series.get("frame")):
        frames = round(series["length"] / frame)
        if start > frames:
            raise ValueError(f"the recording ends after {frames:,} frames")
        ended = series["length"] if end is None else round(end * frame, 3)
        return kept | {"start_ms": round(start * frame, 3), "end_ms": ended}
    clock = series["clocks"][main_clock(series)]
    count = clock["count"]
    if (rows := data.get("rows")) not in (None, count):
        raise ValueError(f"the recording has {count:,} rows, and the table of labels {rows:,}")
    if start > count or start < 0:
        raise ValueError(f"the recording ends after {count:,} rows")
    end = count if end is None else end
    if series["reversed"]:
        start, end = (count - end, count - start) if rows else (count - 1 - end, count - 1 - start)
    began = ms_of_row(clock, series["length"], target.times, start)
    ended = ms_of_row(clock, series["length"], target.times, end) if end > start else began
    if clock["gap"] and target.times is not None and start < end < count:
        # What was labeled until a pause does not go on during it.
        last = float(target.times[end - 1])
        if ended - last > clock["gap"]:
            usual = last - float(target.times[max(start, end - 2)])
            ended = round(last + min(usual, clock["gap"]), 3)
    return kept | {"start_ms": began, "end_ms": ended}


def _scaled(
    kind: Kind, data: dict[str, Any], scale: tuple[float, float], size: tuple[int, int] | None
) -> dict[str, Any]:
    """Return a shape in the pixels of the item."""
    sx, sy = scale
    if kind == Kind.BBOX and "rings" in data:
        return box_from_corners([(x * sx, y * sy) for x, y in data["rings"][0]])
    if kind == Kind.MASK and size and tuple(data["size"]) != size:
        return geometry.to_mask(kind, data, size)
    if (sx, sy) == (1, 1):
        return data
    if kind == Kind.BBOX:
        x, y, w, h = (data[k] for k in ("x", "y", "w", "h"))
        return data | {"x": x * sx, "y": y * sy, "w": w * sx, "h": h * sy}
    if kind == Kind.TABLE:
        return geometry.scaled_table(data, sx, sy)
    if kind == Kind.POLYGON:
        return data | {"rings": [[(x * sx, y * sy) for x, y in ring] for ring in data["rings"]]}
    if kind == Kind.POLYLINE:
        return data | {"points": [(x * sx, y * sy) for x, y in data["points"]]}
    if kind == Kind.KEYPOINTS:
        return data | {
            "points": {k: (x * sx, y * sy, v) for k, (x, y, v) in data["points"].items()}
        }
    return data


# --- Adding classes ----------------------------------------------------------------------

_DATE = re.compile(r"\d{4}-\d\d-\d\d")


def _attribute(
    name: str, values: list[Any], uses: int, taken: set[str], allowed: list[str] | None = None
) -> dict[str, Any]:
    """Return an attribute of the type its values have.

    Those that differ from label to label, such as numbers of houses, are no choice, nor are dates.
    allowed is what the file says about it: the values to choose from, or none for any text.
    """
    said = [v for v in values if v not in (None, "")]
    texts = [str(v).lower() for v in said]
    id_ = unique_slug(name.lower(), taken, "attribute")
    attribute: dict[str, Any] = {"id": id_, "name": name, "type": "text"}
    if allowed is not None:
        ids: set[str] = set()
        names = dict.fromkeys([*allowed, *map(str, said)]) if allowed else {}
        options = [{"id": unique_slug(v.lower(), ids, "option"), "name": v} for v in names]
        return attribute | ({"type": "select", "options": options} if options else {})
    if said and set(texts) <= {"true", "false"}:
        return attribute | {"type": "boolean"}
    if said and all(re.fullmatch(r"-?\d+(\.\d+)?", t) for t in texts):
        return attribute | {"type": "number"}
    if (len(said) > 4 and len(said) == uses) or all(_DATE.match(t) for t in texts):
        return attribute
    is_several = any(isinstance(v, list) for v in said)
    said = [each for v in said for each in _as_list(v)]
    if all(isinstance(v, str) for v in said) and len(set(said)) <= 20:
        ids = set()
        names = dict.fromkeys(said)
        options = [{"id": unique_slug(v.lower(), ids, "option"), "name": v} for v in names]
        kind = "multiselect" if is_several else "select"
        return attribute | {"type": kind, "options": options}
    return attribute


def _can_hold(entry: dict[str, Any], schema: dict[str, Any]) -> bool:
    """Return whether a class marks stretches of any length, which can lie in each other."""
    has_parts = entry.get("part_ms") or schema.get("part_ms")
    return Kind.SEGMENT in entry["kinds"] and not entry.get("bands") and not has_parts


def with_new_classes(
    schema: dict[str, Any], added: Sequence[NewClass], source: Source
) -> dict[str, Any]:
    """Return a label schema with more classes. Attributes get the type that their values have.

    The new classes have no color yet: LabelSchema chooses one for each. Keypoints keep the order
    that the file lists them in, because programs tell them apart by it.
    What classes belong to in the file becomes a heading, unless one stands above everything and so
    tells nothing apart.
    """
    everything = [*schema.get("classes", []), *schema.get("questions", [])]
    taken = {x["id"] for x in [*everything, *schema.get("relations", [])]}
    classes = list(schema.get("classes", []))
    by_name = {c["name"].casefold(): c for c in classes}
    tells_apart = len({source.parents.get(name) for name in source.classes}) > 1
    names_added = {n.name.casefold() for n in added}
    for new in added:
        parent = source.parents.get(new.name, "")
        above = by_name.get(parent.casefold())
        if parent and above is None and tells_apart and parent.casefold() not in names_added:
            above = by_name[parent.casefold()] = {
                "id": unique_slug(parent.lower(), taken, "class"),
                "name": parent,
                "kinds": [],
            }
            classes.append(above)
        entry: dict[str, Any] = {
            "id": unique_slug(new.name.lower(), taken, "class"),
            "name": new.name,
            "kinds": [k.value for k in new.kinds],
        }
        if new.moments and new.kinds == [Kind.SEGMENT]:
            entry["moments"] = True
        elif new.bands and new.kinds == [Kind.SEGMENT]:
            entry["bands"] = True
        if above and not above.get("parent"):
            entry["parent"] = above["id"]
        if Kind.KEYPOINTS in new.kinds:
            ids: set[str] = set()
            listed, edges = source.skeletons.get(new.name, ([], []))
            names = [*listed, *(p for p in new.points if p not in listed)]
            points = {name: unique_slug(name.lower(), ids, "point") for name in names}
            lines = [(points[a], points[b]) for a, b in edges]
            joints = [{"id": id_, "name": name} for name, id_ in points.items()]
            entry["skeleton"] = {"points": joints, "edges": lines}
        taken_here: set[str] = set()
        crowd = {CROWD[0]: [True]} if source.has_crowds else {}
        fields = source.fields.get(new.name, {})
        entry["attributes"] = [
            _attribute(n, values, new.uses[n], taken_here, fields.get(n))
            | {"per_frame": n in new.per_frame}
            for n, values in ({n: [] for n in fields} | crowd | new.values).items()
        ]
        classes.append(entry)
        by_name[new.name.casefold()] = entry
    for new in added:
        upper_name, fills = source.layers.get(new.name, ("", False))
        upper, entry = by_name.get(upper_name.casefold()), by_name[new.name.casefold()]
        if upper and all(_can_hold(c, schema) for c in (upper, entry)) and not upper.get("moments"):
            entry |= {"within": upper["id"], "fills": fills}
    return schema | {"classes": classes}


async def outdated(db: AsyncSession, project: Project) -> str | None:
    """Return why classes cannot be added to the schema of a project, or None when they can."""
    version = await db.get_one(OntologyVersion, project.ontology_version_id)
    ontology = await db.get_one(Ontology, version.ontology_id)
    if version.version == ontology.latest_version:
        return None
    return (
        f"This project uses version {version.version} of its label schema, but version "
        f"{ontology.latest_version} is the latest. Move the project to it before adding classes"
    )


async def _add_classes(
    job: Running, project_id: uuid.UUID, added: Sequence[NewClass], source: Source
) -> None:
    """Publish a version of the label schema with these classes and move the project to it."""
    async with session() as db:
        project = await db.get_one(Project, project_id, with_for_update=True)
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        ontology = await db.get_one(Ontology, version.ontology_id, with_for_update=True)
        if problem := await outdated(db, project):
            raise Permanent(problem)
        more = with_new_classes(version.label_schema, added, source)
        schema = LabelSchema.model_validate(more).model_dump(mode="json")
        ontology.latest_version += 1
        published = OntologyVersion(
            ontology_id=ontology.id,
            version=ontology.latest_version,
            label_schema=schema,
            note=f"Added by an import: {', '.join(c.name for c in added)}"[:500],
            created_by=job.created_by,
        )
        db.add(published)
        if ontology.draft is not None:
            # A draft without them would take the classes away again when it is published.
            known = {c["id"] for c in ontology.draft.get("classes", [])}
            new = [c for c in schema["classes"][-len(added) :] if c["id"] not in known]
            classes = [*ontology.draft.get("classes", []), *new]
            ontology.draft = ontology.draft | {"classes": classes}
        await db.flush()
        project.ontology_version_id = published.id
        user = await db.get(User, job.created_by) if job.created_by else None
        if user:
            names = [c.name for c in added]
            record(
                db,
                project.org_id,
                Caller(user),
                "ontology.published",
                ontology,
                version=published.version,
                added_classes=names[:100],
            )
        await db.commit()


# --- Writing -----------------------------------------------------------------------------

Work = dict[uuid.UUID, list[NewLabel]]
Pairs = list[tuple[ImportItem, Target | None]]


async def _insert_attempts(
    db: AsyncSession, project_id: uuid.UUID, tasks: Iterable[uuid.UUID], stage: str, origin: str
) -> dict[uuid.UUID, uuid.UUID]:
    """Add an assignment of nobody to each task. Returns their ids by task."""
    made = {task_id: new_id() for task_id in tasks}
    await db.execute(
        text("""
            INSERT INTO assignments (
                id, task_id, project_id, stage, state, origin, version, submitted_at
            )
            SELECT new.id, new.task_id, :project_id, :stage, 'submitted', :origin, 1, now()
            FROM unnest(CAST(:ids AS uuid[]), CAST(:tasks AS uuid[])) AS new (id, task_id)
        """),
        {
            "project_id": project_id,
            "stage": stage,
            "origin": origin,
            "ids": list(made.values()),
            "tasks": list(made),
        },
    )
    return made


async def _closed(
    db: AsyncSession,
    task_ids: Collection[uuid.UUID],
    origin: str,
    keys: Mapping[uuid.UUID, str],
    problems: Problems,
) -> set[uuid.UUID]:
    """Return the tasks that finished labels do not touch."""
    query = text("""
        SELECT t.id, t.gold IS NOT NULL AS is_gold
        FROM tasks t LEFT JOIN assignments f ON f.id = t.final_assignment_id
        WHERE t.id = ANY(:tasks) AND (
            t.gold IS NOT NULL OR t.state = 'review' OR t.state = 'done' AND NOT (
                f.id IS NOT NULL AND f.user_id IS NULL AND f.origin = :origin
            )
        )
        ORDER BY t.id
    """)
    found = set()
    for row in await db.execute(query, {"tasks": list(task_ids), "origin": origin}):
        done = "already finished or in review"
        why = "gold tasks keep their known answer" if row.is_gold else done
        problems.note(f"Left {{n tasks}} unchanged: {why}", keys[row.id])
        found.add(row.id)
    return found


@dataclass
class Importer:
    """Writes labels to tasks and returns how many.

    seen holds the tasks this run wrote to. When the file comes back to one, labels are added.
    """

    project_id: uuid.UUID
    origin: str
    user_id: uuid.UUID | None
    problems: Problems
    prioritize: bool = False
    seen: dict[uuid.UUID, uuid.UUID | None] = field(default_factory=dict)
    left: set[uuid.UUID] = field(default_factory=set)  # whose known answers are not complete
    # The conversations with models that labels are about, by task, until they are written.
    turns: dict[uuid.UUID, list[dict[str, Any]]] = field(default_factory=dict)

    async def suggest(self, db: AsyncSession, work: Work, keys: dict[uuid.UUID, str]) -> int:
        """Offer labels to whoever opens a task next, instead of older ones of the same origin."""
        await lock_tasks(db, list(work))
        new = [t for t in work if t not in self.seen]
        # Work that somebody has open still reads the suggestions it started from.
        await db.execute(
            text("""
                DELETE FROM assignments old
                WHERE old.project_id = :project_id AND old.stage = 'suggest'
                    AND old.origin = :origin AND old.task_id = ANY(:tasks)
                    AND NOT EXISTS (
                        SELECT 1 FROM tasks t
                        WHERE t.id = old.task_id AND t.final_assignment_id = old.id
                    )
                    AND NOT EXISTS (
                        SELECT 1 FROM assignments w
                        WHERE w.task_id = old.task_id AND w.based_on = old.id AND w.version = 0
                            AND w.state IN ('active', 'assigned', 'returned')
                    )
            """),
            {"project_id": self.project_id, "origin": self.origin, "tasks": new},
        )
        self.seen |= await _insert_attempts(db, self.project_id, new, "suggest", self.origin)
        await add_labels(db, self.project_id, self._rows(work))
        if self.prioritize and work:
            found = await db.execute(select(Task.id, Task.priority).where(Task.id.in_(work)))
            # As for a connected model: whole numbers that people set still come first.
            priorities = [
                {"id": task_id, "priority": floor(before) + min(uncertainty(work[task_id]), 0.999)}
                for task_id, before in found
            ]
            await db.execute(update(Task), priorities)
        return sum(map(len, work.values()))

    async def complete(self, db: AsyncSession, work: Work, keys: dict[uuid.UUID, str]) -> int:
        """Finish tasks with these labels. What people finished themselves stays."""
        await lock_tasks(db, list(work))
        new = [t for t in work if t not in self.seen]
        closed = await _closed(db, new, self.origin, keys, self.problems)
        work = {t: labels for t, labels in work.items() if t not in closed}
        new = [t for t in work if t not in self.seen]
        values = {"project_id": self.project_id, "origin": self.origin, "tasks": new}
        await db.execute(
            text("""
                DELETE FROM assignments
                WHERE project_id = :project_id AND stage = 'annotate' AND user_id IS NULL
                    AND origin = :origin AND task_id = ANY(:tasks)
            """),
            values,
        )
        # Whoever has one of these tasks open can no longer save, as somebody took over.
        await db.execute(
            text("""
                UPDATE assignments SET state = 'released', lease_until = NULL, updated_at = now()
                WHERE task_id = ANY(:tasks) AND state IN ('active', 'assigned', 'returned')
            """),
            {"tasks": new},
        )
        self.seen |= await _insert_attempts(db, self.project_id, new, "annotate", self.origin)
        said = {self.seen[t]: self.turns[t] for t in new if t in self.turns}
        await conversations.bring_in(db, said)
        self.turns.clear()
        assignments = self._assignments(work)
        await add_labels(db, self.project_id, self._rows(work))
        await db.execute(
            text("""
                UPDATE tasks t SET state = 'done', open_slots = 0, completed_at = now(),
                    updated_at = now(), final_assignment_id = new.assignment_id,
                    annotation_count = (
                        SELECT count(*) FROM annotations a WHERE a.assignment_id = new.assignment_id
                    )
                FROM unnest(CAST(:tasks AS uuid[]), CAST(:assignments AS uuid[]))
                    AS new (task_id, assignment_id)
                WHERE t.id = new.task_id
            """),
            {"tasks": list(assignments), "assignments": list(assignments.values())},
        )
        await db.execute(
            text("""
                INSERT INTO submissions (id, project_id, task_id, assignment_id, user_id, action,
                    round, comment)
                SELECT new.id, t.project_id, t.id, t.final_assignment_id, :user_id, 'bring_in',
                    t.round, :origin
                FROM unnest(CAST(:ids AS uuid[]), CAST(:tasks AS uuid[])) AS new (id, task_id)
                JOIN tasks t ON t.id = new.task_id
            """),
            {
                "ids": [new_id() for _ in new],
                "tasks": new,
                "user_id": self.user_id,
                "origin": self.origin,
            },
        )
        return sum(map(len, work.values()))

    async def set_gold(self, db: AsyncSession, work: Work, keys: dict[uuid.UUID, str]) -> int:
        """Make tasks known answers to measure people with, as api.tasks.set_gold does for one."""
        await lock_tasks(db, list(work))
        new = {t: labels for t, labels in work.items() if t not in self.seen and t not in self.left}
        checker = await checker_for(db, await db.get_one(Project, self.project_id))
        self.left |= await _incomplete(db, checker, new, keys, self.problems)
        work = {t: labels for t, labels in work.items() if t not in self.left}
        rows = [
            {
                "task_id": str(task_id),
                "again": task_id in self.seen,
                "gold": [
                    {
                        "id": str(x.id),  # relations refer to labels by id
                        "class_id": x.class_id,
                        "kind": x.kind,
                        "data": x.data,
                        "attributes": x.attributes,
                    }
                    for x in labels
                ],
            }
            for task_id, labels in work.items()
        ]
        await db.execute(
            text("""
                UPDATE tasks t SET state = 'todo', open_slots = 0, updated_at = now(),
                    gold = CASE WHEN new.again THEN t.gold || new.gold ELSE new.gold END
                FROM jsonb_to_recordset(CAST(:rows AS jsonb))
                    AS new (task_id uuid, again boolean, gold jsonb)
                WHERE t.id = new.task_id
            """),
            {"rows": json.dumps(rows)},
        )
        self.seen |= dict.fromkeys(work)
        return sum(map(len, work.values()))

    def _assignments(self, work: Work) -> dict[uuid.UUID, uuid.UUID]:
        return {t: found for t in work if (found := self.seen[t])}

    def _rows(self, work: Work) -> list[tuple[uuid.UUID, uuid.UUID, list[NewLabel]]]:
        return [(made, t, work[t]) for t, made in self._assignments(work).items()]


# --- Everybody's labels ------------------------------------------------------------------

KEPT_ONE = "Kept one set of labels of {n items} that several people labeled"


@dataclass
class PeopleImporter:
    """Fits what everybody said about items and writes it, a group of items at a time.

    What models suggested is offered as suggestions of the same name.
    """

    answers: Answers
    project_id: uuid.UUID
    problems: Problems
    fitter: Fitter
    suggestion_fitter: Fitter
    skip_empty: bool = False
    # What one person said about a few items, to show in a preview.
    examples: dict[uuid.UUID, list[NewLabel]] = field(default_factory=dict)
    _models: dict[str, Importer] = field(default_factory=dict)

    @property
    def suggested(self) -> set[uuid.UUID]:
        """The tasks with suggestions of models."""
        return {task_id for model in self._models.values() for task_id in model.seen}

    async def write(
        self, db: AsyncSession, pairs: Iterable[tuple[ImportItem, Target | None]]
    ) -> int:
        """Write the labels of everybody, and return how many fit."""
        said: dict[Said, Answer] = {}
        suggested: dict[str, Work] = defaultdict(dict)
        keys: dict[uuid.UUID, str] = {}
        for item, target in pairs:
            if target is None:
                continue
            keys[target.task_id] = target.key
            for one, part in item.one_by_one():
                if one.stage == "suggest":
                    fitted = self.suggestion_fitter.fit(part, target)
                    suggested[one.who or "import"].setdefault(target.task_id, []).extend(fitted)
                elif not one.who:
                    self.problems.note(_NOBODY, target.key)
                else:
                    self._add(said, one, self.fitter.fit(part, target), target)
            if item.labels and not item.everybody:
                self.problems.note(_NOBODY, target.key)
        count = await self.answers.write(db, said, keys)
        for origin, work in suggested.items():
            if origin not in self._models:
                user_id = self.answers.user_id
                self._models[origin] = Importer(self.project_id, origin, user_id, self.problems)
            count += await self._models[origin].suggest(db, work, keys)
        return count

    def _add(
        self, said: dict[Said, Answer], one: ImportSet, labels: list[NewLabel], target: Target
    ) -> None:
        key = (target.task_id, one.who.strip(), one.stage)
        if one.is_skipped:
            skipped = Answer([], one.submitted_at, one.active_ms, is_skipped=True)
            said.setdefault(key, skipped)
            return
        if (one.labels or one.is_unread) and not labels:
            # Without them it would say that this person saw nothing to label.
            message = "Left out {n answers}, because none of their labels could be used"
            self.problems.note(message, target.key)
            return
        if not one.labels and self.skip_empty:
            return
        before = said.get(key)
        if before and not before.is_skipped:
            before.labels += labels
            before.is_final |= one.is_final
        else:
            said[key] = Answer(labels, one.submitted_at, one.active_ms, one.is_final, one.turns)
            if labels and len(self.examples) < _SHOWN_ITEMS:
                self.examples.setdefault(target.task_id, labels)


_NOBODY = "Left out the labels of {n items}, because the file does not say who made them"


async def _numbers_of(db: AsyncSession, answers: Answers) -> dict[str, Any]:
    """Return what a preview and the result of the job say about people."""
    return {
        "people_count": len(answers.items),
        "people": answers.people(),
        "answers": answers.items.total() + answers.skips,
        "changed_answers": answers.changed,
        **await answers.outcome(db),
    }


# --- Reading the file --------------------------------------------------------------------


def upload_path(org_id: uuid.UUID, uri: str) -> str:
    """Return where an uploaded file is.

    Raises:
        Problem: 422 when it is not an upload of this organization.
    """
    if not is_upload_of(org_id, uri):
        raise Problem(422, "invalid", "Upload the file first, then import it by its uri")
    return uri.removeprefix(UPLOADS)


async def need_uploads(org_id: uuid.UUID, uris: Iterable[str]) -> None:
    """Refuse files that never arrived or were deleted, before a job is made for them.

    Raises:
        Problem: 422 when one is not an upload of this organization, 404 when it is not there.
    """
    paths = [upload_path(org_id, uri) for uri in uris]
    try:
        await asyncio.gather(*(obstore.head_async(own().store, path) for path in paths))
    except FileNotFoundError as exc:
        raise Problem(404, "not_found", "This upload is gone. Upload the file again") from exc


def _size(item: ImportItem) -> int:
    """Return how many labels an item has, everybody's included.

    One of voxels is a mask for each slice, so it counts for more.
    """
    regions = sum(x.region is not None for x in item.labels)
    return len(item.labels) + sum(len(s.labels) for s in item.everybody) + 50 * regions


def groups_of_items(items: Iterator[ImportItem]) -> Iterator[list[ImportItem]]:
    """Yield items a few hundred at a time, fewer when they have many labels."""
    group: list[ImportItem] = []
    labels = 0
    for item in items:
        group.append(item)
        labels += _size(item)
        if len(group) >= _ITEMS or labels >= _LABELS:
            yield group
            group, labels = [], 0
    if group:
        yield group


async def in_thread(groups: Iterator[list[ImportItem]]) -> AsyncIterator[list[ImportItem]]:
    """Read a file without keeping the server from doing anything else."""
    while group := await asyncio.to_thread(next, groups, None):
        yield group


def read_items(format_id: str, source: Source) -> Iterator[ImportItem]:
    """Yield the items of a file.

    Raises:
        Permanent: If it is not in this format, with a message for whoever sent it.
    """
    chosen = FORMATS[format_id]
    assert chosen.reader is not None
    try:
        yield from chosen.reader(source)
    except (ValueError, RuntimeError, zipfile.BadZipFile, zlib.error) as exc:
        # RuntimeError is what zipfile raises for archives with a password.
        raise Permanent(f"This file could not be read as {chosen.name}: {exc}") from exc
    except (KeyError, IndexError, TypeError, AttributeError) as exc:
        message = f"This file could not be read as {chosen.name}: something in it is missing"
        raise Permanent(f"{message} or in another place ({exc!r})") from exc


def _fitter(
    checker: SchemaChecker,
    body: LabelImport,
    problems: Problems,
    *,
    is_suggestion: bool | None = None,
    guessed: dict[str, str] | None = None,
) -> Fitter:
    if is_suggestion is None:
        is_suggestion = body.use_as == "suggestions"
    names = NameIndex(checker.schema)
    names.guessed |= guessed or {}
    return Fitter(
        checker,
        body.class_map,
        problems,
        is_suggestion=is_suggestion,
        value_map=body.value_map,
        names=names,
        pixels_off=body.pixels_off,
    )


def _has_both(items: Iterable[ImportItem]) -> bool:
    """Return whether some labels are of people and others only of a model."""
    return len({item.is_suggested for item in items if item.labels}) == 2


def _apart(
    pairs: Pairs, body: LabelImport, problems: Problems, *, has_both: bool
) -> tuple[Pairs, Pairs]:
    """Return what is used as somebody chose, and what is offered as suggestions beside it."""
    if not has_both or body.use_as == "everybody":
        return pairs, []
    people = [pair for pair in pairs if not pair[0].is_suggested]
    results = [pair for pair in pairs if pair[0].is_suggested]
    if body.use_as != "suggestions":
        return people, results
    for item, target in people:
        if target and item.labels:
            problems.note(_ONLY_RESULTS, target.key)
    return results, []


_ONLY_RESULTS = (
    "Left out the labels of people in {n items}. To bring in both, import the file as finished "
    "labels"
)


def _for_tasks(
    fitter: Fitter,
    pairs: Iterable[tuple[ImportItem, Target | None]],
    body: LabelImport,
    problems: Problems,
) -> Iterator[tuple[Target, list[NewLabel]]]:
    """Yield what each task gets. An item whose labels all do not fit says nothing about it."""
    for item, target in pairs:
        if target is None or (not item.labels and body.skip_empty):
            continue
        labels = fitter.fit(item, target)
        if labels or fitter.is_empty(item):
            yield target, labels
        else:
            problems.note("Left {n tasks} unchanged: no label in the file fits", target.key)


async def _incomplete(
    db: AsyncSession,
    checker: SchemaChecker,
    work: Work,
    keys: Mapping[uuid.UUID, str],
    problems: Problems,
) -> set[uuid.UUID]:
    """Return the tasks whose known answers lack something required. Nobody could match those."""
    query = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
    found = set()
    for task_id, content in await db.execute(query.where(Task.id.in_(work))):
        if missing := checker.missing(work[task_id], content):
            why = "because a known answer must be complete"
            problems.note(f"Left {{n tasks}} unchanged, {why}: {missing[0].message}", keys[task_id])
            found.add(task_id)
    return found


def _people_importer(
    project: Project,
    body: LabelImport,
    user_id: uuid.UUID | None,
    problems: Problems,
    checker: SchemaChecker,
    fitter: Fitter,
) -> PeopleImporter:
    return PeopleImporter(
        Answers(project, body.origin, user_id, problems),
        project.id,
        problems,
        fitter,
        _fitter(checker, body, problems, is_suggestion=True, guessed=fitter.guessed),
        body.skip_empty,
    )


def _parts(item: ImportItem, body: LabelImport) -> list[ImportItem]:
    """Return what is used of an item: one set of labels, or that of each person."""
    return [part for _, part in item.one_by_one()] if body.use_as == "everybody" else [item]


def _is_empty(item: ImportItem, body: LabelImport) -> bool:
    """Return whether an item has no labels, without those that everybody skipped as such."""
    if body.use_as == "everybody" and item.was_skipped:
        return False
    return not any(part.labels for part in _parts(item, body))


def source_of(file: Path | IO[bytes], name: str, *, is_preview: bool = False) -> Source:
    """Open an upload with labels in it, which can be compressed.

    Raises:
        Permanent: When it is damaged, or an archive that cannot be opened.
    """
    if re.search(r"(?<!\.nii)\.(gz|bz2|xz|tgz|tar)$", name, re.IGNORECASE):
        try:
            file, name = plain_file(file.open("rb") if isinstance(file, Path) else file, name)
        except BadFile as exc:
            raise Permanent(str(exc)) from exc
    return Source(file, name, is_preview=is_preview)


def recognized(source: Source, wanted: str, modalities: Collection[Modality]) -> str:
    """Return the format of a file, which is the one that was asked for unless that is auto.

    Raises:
        Permanent: When it is in none that can be read.
    """
    others = [m for m in modalities if m is not Modality.VOLUME]  # an X-ray is a picture as well
    if len(others or modalities) == 1:
        [source.modality] = others or modalities
    if wanted != AUTO:
        return wanted
    try:
        return recognize(source, modalities).id
    except (ValueError, RuntimeError, zipfile.BadZipFile, zlib.error) as exc:
        raise Permanent(str(exc)) from exc


def _names_asked(schema: LabelSchema) -> frozenset[str]:
    """Return what the questions of a project are called, by title and id."""
    return frozenset(name for q in schema.questions for name in (q.id, q.title))


def _first_items(
    path: str, body: LabelImport, modalities: Collection[Modality], asked: frozenset[str]
) -> tuple[list[ImportItem], Source, bool, str]:
    """Return the first items of an upload, whether those are all of them, and the format."""
    # Only the parts that are needed are fetched from storage.
    remote = obstore.open_reader(own().store, path)
    source = source_of(io.BufferedReader(KeepOpen(remote), 1 << 20), body.uri, is_preview=True)  # type: ignore[arg-type]
    source.questions = asked
    items: list[ImportItem] = []
    labels = 0
    format_id = recognized(source, body.format, modalities)
    reader = read_items(format_id, source)
    start = time.monotonic()
    for item in reader:
        items.append(item)
        labels += _size(item)
        is_late = time.monotonic() - start > _PREVIEW_SECONDS
        if len(items) == _PREVIEW_ITEMS or labels >= _PREVIEW_LABELS or is_late:
            return items, source, next(reader, None) is None, format_id
    return items, source, True, format_id


async def preview(
    db: AsyncSession, project: Project, body: LabelImport, user_id: uuid.UUID
) -> ImportPreview:
    """Read the first items of a file and say what importing them would do.

    Raises:
        Problem: 404 when the file is gone, 422 when it is not in this format.
    """
    path = upload_path(project.org_id, body.uri)
    modalities = await format_modalities(db, project)
    asked = _names_asked((await checker_for(db, project)).schema)
    try:
        items, source, complete, format_id = await asyncio.to_thread(
            _first_items, path, body, modalities, asked
        )
    except FileNotFoundError as exc:
        raise Problem(404, "not_found", "This upload is gone. Upload the file again") from exc
    except Permanent as exc:
        raise Problem(422, "bad_file", str(exc)) from exc
    problems = Problems()
    matcher = Matcher(project.id, body.pictures)
    found = await matcher.find(db, items, problems)
    items = [item for item, _ in found]  # a layer of a map is one for each of its pictures now
    pairs: Pairs = [(i, t) for i, t in found if t]
    has_both = _has_both(items)
    chosen, beside = _apart(pairs, body, problems, has_both=has_both)
    body, numbers_from, called = await _numbered(db, project, body, source)
    checker = await checker_for(db, project)
    fitter = _fitter(checker, body, problems)
    for item, _ in pairs:
        for part in _parts(item, body):
            fitter.look(part)
    unknown = list(fitter.new_classes.values())
    if body.add_classes and unknown:
        schema = checker.schema.model_dump(mode="json")
        added = with_new_classes(schema, unknown, source)
        checker = SchemaChecker(LabelSchema.model_validate(added))
        fitter = _fitter(checker, body, problems)
    shared = sum(item.people > 1 for item, _ in pairs)
    of_model = _fitter(checker, body, problems, is_suggestion=True)

    def fit(fitter: Fitter, pairs: Pairs) -> Work:
        found: Work = {}
        for target, labels in _for_tasks(fitter, pairs, body, problems):
            found.setdefault(target.task_id, []).extend(labels)
        return found

    def fit_all() -> tuple[Work, Work]:
        for item in items:
            for part in _parts(item, body):
                fitter.tell(part)
        return fit(fitter, chosen if body.use_as != "everybody" else []), fit(of_model, beside)

    work, suggested = await asyncio.to_thread(fit_all)
    keys = {target.task_id: target.key for _, target in pairs}
    if body.use_as == "gold":
        left = await _incomplete(db, checker, work, keys, problems)
        work = {t: labels for t, labels in work.items() if t not in left}
    count = sum(map(len, [*work.values(), *suggested.values()]))
    shown = ((t, labels) for t, labels in (suggested | work).items() if labels)
    examples = dict(islice(shown, _SHOWN_ITEMS))
    more: dict[str, Any] = {}
    changing: set[uuid.UUID] = set()
    if body.use_as == "everybody":
        # Only the rules themselves can say what becomes of a task, so they run and are undone.
        trial = await db.begin_nested()
        await say_who(db, project.org_id, body.people)
        importer = _people_importer(project, body, user_id, problems, checker, fitter)
        for some in batched(pairs, _ITEMS):
            count += await importer.write(db, some)
        more = await _numbers_of(db, importer.answers)
        examples = importer.examples
        await trial.rollback()
    else:
        for item, target in pairs:
            if item.has_choice:
                problems.note(KEPT_ONE, target.key)
        changed = set(work)
        if body.use_as == "final":
            changed -= await _closed(db, changed, body.origin, keys, problems)
        named = {s.who for i, _ in pairs for s in i.everybody if s.who and s.stage != "suggest"}
        changing = changed | suggested.keys()
        more = {"changes": len(changing), "people_count": len(named)}
        more |= {"finished": len(changed)} if body.use_as != "suggestions" else {}
    return ImportPreview(
        format=format_id,
        rows=len(items),
        labels=sum(len(part.labels) for item in items for part in _parts(item, body)),
        empty_items=sum(_is_empty(item, body) for item, _ in pairs),
        names=fitter.names(called),
        matched_items=len({t.task_id for _, t in pairs}),
        annotations=count,
        unknown_classes=[c.name for c in unknown],
        problems=[
            *fitter.doubts,
            *of_model.doubts,
            *problems.sentences(),
            *describe(source.warnings),
        ],
        complete=complete,
        shared_items=shared,
        suggested_items=len(work if body.use_as == "suggestions" else suggested) * has_both,
        numbers_from=numbers_from,
        examples=[
            ImportExample(task_id=t, labels=[AnnotationOut.model_validate(x) for x in labels])
            for t, labels in examples.items()
        ],
        positions=fitter.positions,
        kept_positions=fitter.kept_positions,
        first_keys=[k for t, k in keys.items() if t in changing][:_EXAMPLES],
        pictures=sorted(matcher.choices.values(), key=lambda x: (x.state == TaskState.DONE, x.key)),
        **more,
    )


# --- The job -----------------------------------------------------------------------------


@handler("labels.import")
async def import_labels(job: Running) -> dict[str, Any]:
    """Import a file of labels."""
    body = LabelImport.model_validate(job.payload)
    assert job.org_id and job.project_id
    path = upload_path(job.org_id, body.uri)
    with tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / "labels"
        await download(path, file)
        source = await asyncio.to_thread(source_of, file, body.uri)
        async with session() as db:
            project = await db.get_one(Project, job.project_id)
            modalities = await format_modalities(db, project)
            source.questions = _names_asked((await checker_for(db, project)).schema)
        body.format = await asyncio.to_thread(recognized, source, body.format, modalities)
        return await _import(job, body, source)


async def download(path: str, to: Path) -> None:
    """Copy an upload to this machine.

    Raises:
        Permanent: When it is gone.
    """
    try:
        found = await obstore.get_async(own().store, path)
    except FileNotFoundError as exc:
        raise Permanent("This upload is gone. Upload the file again") from exc
    with to.open("wb") as file:
        async for chunk in found.stream():
            await asyncio.to_thread(file.write, chunk)


async def _look_through(
    job: Running, body: LabelImport, source: Source, matcher: Matcher
) -> tuple[dict[str, int], Fitter, bool]:
    """Read the whole file once.

    Returns:
        Its numbers, what knows the names in it, and whether some labels are of people and others
        only of a model.
    """
    assert job.project_id is not None
    rows, labels, matched, example = 0, 0, set[uuid.UUID](), ""
    whose = set[bool]()  # of a model or not
    problems = Problems()
    async with session() as db:
        project = await db.get_one(Project, job.project_id)
        fitter = _fitter(await checker_for(db, project), body, Problems())
    async for items in in_thread(groups_of_items(read_items(body.format, source))):
        async with session() as db:
            pairs = await matcher.find(db, items, problems)
        for item, target in pairs:
            for part in _parts(item, body):
                fitter.tell(part)
                labels += len(part.labels)
                if target:
                    fitter.look(part)
            if target:
                matched.add(target.task_id)
        whose |= {item.is_suggested for item in items if item.labels}
        rows += len(pairs)
        example = example or items[0].key
        await job.progress(0, f"Checked {rows:,} items")
    if not matched:
        what = f"None of its {rows:,} items is in this project; the first is {example}"
        if problems.has(_SEVERAL_SCANS) or problems.has(_NOWHERE):
            what = problems.sentences()[0]
        raise Permanent(f"Nothing was imported. {what if rows else 'The file has no items'}")
    counts = {"rows": rows, "matched_items": len(matched), "labels": labels}
    return counts, fitter, len(whose) == 2


async def _import(job: Running, body: LabelImport, source: Source) -> dict[str, Any]:
    assert job.org_id and job.project_id
    project_id = job.project_id
    matcher, problems = Matcher(project_id, body.pictures), Problems()
    found, looked, has_both = await _look_through(job, body, source, matcher)
    numbers_from, called = None, dict[str, str]()
    if source.unnamed:
        async with session() as db:
            project = await db.get_one(Project, project_id)
            body, numbers_from, called = await _numbered(db, project, body, source)
        found, looked, has_both = await _look_through(job, body, source, matcher)
    total, unknown = found["rows"], list(looked.new_classes.values())
    if body.add_classes and unknown:
        await _add_classes(job, project_id, unknown, source)
    async with session() as db:
        project = await db.get_one(Project, project_id)
        checker = await checker_for(db, project)
    fitter = _fitter(checker, body, problems, guessed=looked.guessed)
    everybody = _people_importer(project, body, job.created_by, problems, checker, fitter)
    of_model = _fitter(checker, body, problems, is_suggestion=True)
    importer = Importer(project_id, body.origin, job.created_by, problems, body.prioritize)
    suggester = Importer(project_id, body.origin, job.created_by, problems, body.prioritize)
    write = {
        "suggestions": importer.suggest,
        "final": importer.complete,
        "gold": importer.set_gold,
    }.get(body.use_as)
    rows = labels = empty = shared = 0
    source.warnings.clear()  # they are counted again now
    async for items in in_thread(groups_of_items(read_items(body.format, source))):
        async with session() as db:
            pairs = await matcher.find(db, items, problems)
            work: Work = {}
            keys: dict[uuid.UUID, str] = {}
            for item, target in pairs:
                empty += target is not None and _is_empty(item, body)
                if target:
                    shared += item.people > 1
                    if write and item.has_choice:
                        problems.note(KEPT_ONE, target.key)
            importer.turns = {t.task_id: i.turns for i, t in pairs if t and i.turns}
            chosen, beside = _apart(pairs, body, problems, has_both=has_both)
            suggested: Work = {}
            for target, fitted in _for_tasks(fitter, chosen if write else (), body, problems):
                work.setdefault(target.task_id, []).extend(fitted)
                keys[target.task_id] = target.key
            for target, fitted in _for_tasks(of_model, beside, body, problems):
                suggested.setdefault(target.task_id, []).extend(fitted)
            labels += await (write(db, work, keys) if write else everybody.write(db, pairs))
            labels += await suggester.suggest(db, suggested, keys)
            await db.commit()
        rows += len(pairs)
        await job.progress(rows / total, f"{rows:,} of {total:,} items")
    more: dict[str, Any] = {}
    if not write:
        async with session() as db:
            more = await _numbers_of(db, everybody.answers)
    elif body.use_as != "suggestions":
        more = {"finished": len(importer.seen)}
    result = ImportPreview(
        **found,
        format=body.format,
        empty_items=empty,
        annotations=labels,
        names=looked.names(called),
        unknown_classes=[c.name for c in unknown],
        problems=[
            *([numbers_from] if numbers_from else []),
            *fitter.doubts,
            *of_model.doubts,
            *problems.sentences(),
            *describe(source.warnings),
        ],
        complete=True,
        shared_items=shared,
        suggested_items=len((importer if body.use_as == "suggestions" else suggester).seen)
        * has_both,
        numbers_from=numbers_from,
        positions=fitter.positions,
        kept_positions=fitter.kept_positions,
        **more,
    ).model_dump(mode="json")
    result |= numbers_in(source)
    async with session() as db:
        counts = {k: result[k] for k in ("rows", "matched_items", "annotations")}
        payload = {"project_id": str(project_id), "job_id": str(job.id), **counts}
        await count_again(db, project_id)
        await emit(db, "import.finished", payload, org_id=job.org_id, project_id=project_id)
        await db.commit()
    return result
