"""Moving in from another tool: one file becomes a dataset, a label schema and a project.

A file of labels says what the items are, or where their files are, and what people labeled in
them. When it does not come with a schema, the labels themselves say what classes and questions
there are. Looking (preview) and moving (the job) read the file the same way.
"""

import asyncio
import hashlib
import io
import re
import tempfile
import time
import uuid
import zipfile
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Iterator
from dataclasses import dataclass, field, replace
from itertools import batched
from pathlib import Path, PurePosixPath
from typing import Any, Literal

import obstore
from pydantic import Field
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import purge
from openannotate_server.answers import LISTED, Answers, ImportPerson, WhoIsWho, find_people
from openannotate_server.api.datasets import DatasetIn, create_dataset
from openannotate_server.api.projects import ProjectIn, add_members, create_project
from openannotate_server.batches import FILL, fill_batch
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.formats import FORMATS
from openannotate_server.formats.argilla import schema_from_settings, settings_in
from openannotate_server.formats.base import ImportItem, ImportLabel, KeepOpen, Source, describe
from openannotate_server.formats.label_studio import config_in
from openannotate_server.formats.label_studio_config import hex_color, schema_from_config
from openannotate_server.formats.names import NameIndex, unique_slug
from openannotate_server.imports import add_chunk, labelable, store_files
from openannotate_server.items import media_type_of, modality_of, preview_of
from openannotate_server.label_imports import (
    AUTO,
    KEPT_ONE,
    Fitter,
    Importer,
    Matcher,
    NewClass,
    PeopleImporter,
    Problems,
    Target,
    Work,
    download,
    groups_of_items,
    in_thread,
    is_layer,
    numbers_in,
    read_items,
    recognized,
    source_of,
    upload_path,
    with_new_classes,
)
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.media import process_items
from openannotate_server.media.sheets import SUFFIXES
from openannotate_server.models import (
    Assignment,
    Dataset,
    Item,
    ItemState,
    Job,
    Membership,
    OntologyVersion,
    Organization,
    Project,
    StorageConnection,
    Task,
    User,
    new_id,
)
from openannotate_server.progress import count_again
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.rows import (
    BadFile,
    Candidate,
    NewFile,
    Report,
    check_archive,
    format_of,
)
from openannotate_server.samples import Part, grant_for
from openannotate_server.schemas import In, Out, Talk, UserRef, Workflow
from openannotate_server.storage import SCHEMES, own

MOVE = "labels.move_in"
# Scans come first and labels on them later, because only the scan says on which slices those are.
_MODALITIES = tuple(m for m in Modality if m is not Modality.VOLUME)
_LOOK_SECONDS = 15
_CHUNK_BYTES = 64 << 20
_CHUNK_ITEMS = 200
_MOST_OPTIONS = 30
_MOST_CLASSES = 1000  # of a question that is known to have options
_EXAMPLES = 6
_PATIENCE = 60  # seconds without progress before going on without the sizes of files


# --- What people send and see --------------------------------------------------------------


class MoveInTry(In):
    """A file to look into before anything is made of it."""

    uri: str = Field(description="An uploaded file or archive, with the setup of the tool in it")
    format: str = Field(AUTO, description="auto finds out")
    pictures: list[str] = Field(
        [], max_length=500_000, description="Paths of files that will be uploaded too"
    )


class MoveIn(In):
    """A file to make a dataset, a label schema and a project of."""

    uri: str = Field(description="An uploaded file or archive, with the setup of the tool in it")
    format: str = Field(AUTO, description="auto finds out")
    media_uris: list[str] = Field([], description="Uploaded archives with pictures and other files")
    name: str = Field(min_length=1, max_length=200, description="Of the project and its dataset")
    label_schema: LabelSchema | None = Field(
        None, description="The one of the preview, with other names and colors. Ids must stay"
    )
    left_out: list[str] = Field([], description="Ids in the preview whose labels nobody needs")
    empty: Literal["todo", "done"] = Field(
        "todo",
        description="Items without labels still need them, or have nothing to label. Those that "
        "the preview counts as checked are finished either way",
    )
    labeled: Literal["todo", "done"] = Field(
        "done",
        description="Items with labels of people are finished, or still to label. People start "
        "from one set of these labels then. Conversations with models are finished either way",
    )
    people: WhoIsWho = {}
    everybody: bool | None = Field(
        None,
        description="Keep who made the labels, and those of each person apart, instead of one set "
        "per item. null does it wherever the file says who that was",
    )


class Counted(Out):
    """How often a class, question or relation is in the file."""

    id: str
    count: int


class MoveInExample(Out):
    """An item as it will be, with the number of its labels."""

    key: str
    preview: str | None
    labels: int


class BucketUse(Out):
    """A bucket that items of the file are in."""

    address: str
    count: int
    connection: str | None = Field(description="The storage connection that opens it, if any")


class MoveInPreview(Out):
    """What moving in will make."""

    format: str
    format_name: str
    modality: Modality
    items: int = Field(description="Items that can be made")
    finished: int = Field(description="Items with labels of people")
    suggested: int = Field(description="Items with labels that only a model made")
    checked: int = Field(
        description="Items that the file lists without labels, while others have labels of people, "
        "so somebody looked and there is nothing in them. They are finished"
    )
    skipped: int = Field(
        description="Items that everybody who opened them skipped. They come along as skipped"
    )
    empty_items: int = Field(description="Other items without labels in the file")
    unlisted: int = Field(description="Files that came along and that no label is about")
    labels: int
    shared_items: int = Field(description="Items that several people labeled")
    people_count: int = Field(description="People who labeled or skipped something, by name")
    people: list[ImportPerson] = Field(
        description="Those who labeled most. user is null for people who become a name"
    )
    has_talk: bool = Field(description="People talked with models in it")
    label_schema: LabelSchema
    has_own_schema: bool = Field(description="The file brought it, so nothing was guessed")
    counts: list[Counted]
    examples: list[MoveInExample]
    files_found: int
    addresses: int = Field(description="Items whose file stays at its address")
    at_places: int = Field(
        description="Labels at places on the earth, in a file that is not called like a picture. "
        "Each goes to the pictures that show its place, which only the import can tell"
    )
    missing: int = Field(description="Items that cannot be made, because their file is not there")
    missing_examples: list[str]
    buckets: list[BucketUse]
    problems: list[str] = Field(description="What is changed or cannot be taken over, and why")
    complete: bool = Field(description="The whole file was read, so these numbers are final")


# --- Files that came along -----------------------------------------------------------------

_LS_PREFIX = re.compile(r"^[0-9a-f]{8}-")  # Label Studio puts it before the names of uploads


class Media:
    """Pictures and other files, found by what a file of labels calls them.

    drawn holds those that are labels themselves, which a reader may only find while it reads.
    """

    def __init__(self, names: Iterable[str], drawn: Collection[str] = ()) -> None:
        self.drawn = drawn
        everything = list(names)
        self._sheets = [n for n in everything if _is_sheet(n)]
        self.names: list[str] = []
        self._all: set[str] = set()
        self._by_stem: dict[str, list[str]] = defaultdict(list)
        self._by_number: dict[int, list[str]] = defaultdict(list)
        self._add(n for n in everything if _is_media(n))

    def take_sheets(self) -> None:
        """Take tables as recordings too, for labels of time series."""
        self._add(self._sheets)
        self._sheets = []

    def _add(self, names: Iterable[str]) -> None:
        for name in names:
            self.names.append(name)
            self._all.add(name)
            stem = PurePosixPath(name).stem.lower()
            for each in {stem, _LS_PREFIX.sub("", stem)}:
                self._by_stem[each].append(name)
            if stem.isdecimal():
                self._by_number[int(stem)].append(name)

    def find(self, item: ImportItem) -> str | None:
        """Return the path of the file of an item. When several could be meant, there is none."""
        if item.file in self._all:
            return item.file
        path = PurePosixPath(item.key.replace("\\", "/").partition("?")[0])
        found = self._by_stem.get(path.name.lower()) or self._by_stem.get(path.stem.lower(), [])
        if not found and path.name.isdecimal():
            found = self._by_number.get(int(path.name), [])  # 540502 is 000000540502.jpg
        found = [n for n in found if n not in self.drawn]
        for likeness in (lambda n: PurePosixPath(n).name == path.name, lambda n: _folders(n, path)):
            if len(found) > 1:
                best = max(map(likeness, found))
                found = [n for n in found if likeness(n) == best]
        return found[0] if len(found) == 1 else None


def _is_media(name: str) -> bool:
    hidden = any(p.startswith((".", "__MACOSX")) for p in name.split("/"))
    return not hidden and labelable(name) and modality_of(media_type_of(name)) != Modality.TEXT


def _is_sheet(name: str) -> bool:
    path = PurePosixPath(name)
    return path.suffix.lower() in SUFFIXES and not name.startswith(("__MACOSX", "."))


def _folders(name: str, path: PurePosixPath) -> int:
    """Return how many folders before the name are the same."""
    n = 0
    for a, b in zip(PurePosixPath(name).parts[-2::-1], path.parts[-2::-1], strict=False):
        if a != b:
            break
        n += 1
    return n


# --- Schemas -------------------------------------------------------------------------------


@dataclass
class _NewQuestion:
    """A question that the file answers, and what its answers are like."""

    name: str
    count: int = 0
    parts: Counter[str] = field(default_factory=Counter)
    values: dict[Any, None] = field(default_factory=dict)  # each once, in order
    kinds: set[str] = field(default_factory=set)
    is_several: bool = False
    is_typed: bool = False
    is_choice: bool = False
    longest: int = 0

    def learn(self, label: ImportLabel) -> None:
        """Remember an answer."""
        value = label.data.get("value")
        self.count += 1
        self.is_typed |= label.is_typed or False
        self.is_choice |= label.is_typed is False
        place = str(label.data.get("target") or "item")
        self.parts["criteria" if "criteria/" in place else place.partition("/")[0]] += 1
        if isinstance(value, list) and value and isinstance(value[0], list):
            self.kinds.add("groups")
            return
        if isinstance(value, list) and value and isinstance(value[0], dict):
            self.kinds.add("criteria")
            return
        given = value if isinstance(value, list) else [value]
        self.is_several |= len(given) > 1
        for each in given:
            number = isinstance(each, int | float) and not isinstance(each, bool)
            self.kinds.add("bool" if isinstance(each, bool) else "number" if number else "words")
            self.longest = max(self.longest, len(str(each)))
            if len(self.values) <= (_MOST_CLASSES if self.is_choice else _MOST_OPTIONS):
                self.values[each if isinstance(each, str | int | float) else str(each)] = None

    def question(self, taken: set[str]) -> dict[str, Any]:
        """Return the question these are answers to."""
        words = self.name.replace("_", " ").replace("-", " ").strip()
        scope = {"responses": "response", "messages": "message", "context": "context"}
        scope["criteria"] = "criterion"
        found: dict[str, Any] = {
            "id": unique_slug(self.name, taken, "question"),
            "title": (words[:1].upper() + words[1:]) or "Question",
            "scope": scope.get(self.parts.most_common(1)[0][0], "item"),
        }
        if self.kinds == {"groups"}:
            return found | {"type": "ranking"}
        if self.kinds == {"criteria"}:
            return found | {"type": "rubric"}
        if self.kinds == {"bool"} or (self.kinds == {"number"} and self.values.keys() == {0, 1}):
            return found | {"type": "boolean"}
        if self.kinds == {"number"}:
            return found | self._number()
        few = len(self.values) <= _MOST_OPTIONS and self.longest <= 60
        rarely_same = len(self.values) > 5 and len(self.values) * 1.5 > self.count
        is_choice = few and not rarely_same and not self.is_typed
        if not (self.is_choice and len(self.values) <= _MOST_CLASSES) and not is_choice:
            return found | {"type": "text"}
        ids: set[str] = set()
        options = [{"id": unique_slug(str(v), ids, "option"), "name": str(v)} for v in self.values]
        kind = "multiselect" if self.is_several else "select"
        return found | {"type": kind, "options": options}

    def _number(self) -> dict[str, Any]:
        low, high = min(self.values), max(self.values)
        # How a choice between two is read. From -1 to 1 it could also be a feeling or a grade.
        compares = self.parts.keys() == {"item"} and (low < -1 or low == high == 2)
        if compares and set(self.values) <= {-3, -2, -1, 0, 1, 2, 3}:
            return {"type": "preference"}
        whole = all(float(v).is_integer() for v in self.values)
        if whole and low >= 0 and 1 <= high <= 10:
            return {"type": "rating", "min": min(low, 1), "max": 5 if high <= 5 else 10}
        return {"type": "number"}


def _own_schema(
    source: Source, format_id: str
) -> tuple[LabelSchema | None, Any, list[str], str, str | None]:
    """Return the schema that a file brings, what it labels, notes, instructions, and its keys."""
    try:
        if format_id == "openannotate":
            name = next((n for n in source.files("schema.json")), None)
            if name and name != source.name:
                return LabelSchema.model_validate(source.json(name)), None, [], "", None
        elif format_id == "label_studio" and (config := config_in(source)):
            made = schema_from_config(config)
            return made.label_schema, made.modality, made.notes, made.instructions, made.keys
        elif format_id == "argilla" and (settings := settings_in(source)):
            guidelines = settings.get("guidelines") or ""
            return schema_from_settings(settings), None, [], guidelines, None
    except ValueError as exc:
        note = f"The setup in this file could not be read, so labels say what there is: {exc}"
        return None, None, [note], "", None
    return None, None, [], "", None


_ONE_START = "Left out {n labels} of a model, because people start from those of people"
_ONLY_NUMBERS = (
    "Some classes are called by their number, because no file here has a name for it. Add {}, or "
    "rename them in the label schema"
)
_CHOOSE_MODELS = (
    "People talked with models. Models do not move along, so to go on with that, choose in the "
    "settings of the project who answers"
)


def _own_talk(source: Source, format_id: str) -> Talk | None:
    """Return how people talk with models in a project of ours, without the models."""
    name = next(iter(source.files("export.json")), None) if format_id == "openannotate" else None
    talk = source.json(name).get("talk") if name and name != source.name else None
    return Talk.model_validate(talk | {"models": []}) if talk else None


# --- Reading -------------------------------------------------------------------------------


@dataclass
class _Plan:
    """What an item of the file becomes."""

    candidate: Candidate
    modality: Modality


def _without_folders(path: str) -> str:
    """Return what to call a picture: its path in the folder of all of them."""
    parts = PurePosixPath(path).parts
    return "/".join(parts[parts.index("images") + 1 :] if "images" in parts[:-1] else parts)


class _Reading:
    """One way through a file. It gives the same item the same key every time."""

    def __init__(self, media: Media, hint: Modality | None, files: "_Archives | None") -> None:
        self._media, self._hint, self._files = media, hint, files
        if hint is Modality.SERIES:
            media.take_sheets()
        self._keys: dict[str, int] = {}
        self.used: set[str] = set()

    def plan(self, item: ImportItem) -> _Plan | None:
        """Return the new item for one of the file, or None when what it is about is not there."""
        about: dict[str, Any] = {"metadata": item.metadata, "tags": item.tags}
        if item.content:
            kind = Modality.TEXT if isinstance(item.content.get("text"), str) else Modality.CHAT
            key = self._key(item.key, repr(item.content))
            return _Plan(Candidate(0, about | {"key": key, "content": item.content}), kind)
        path = self._media.find(item)
        address = item.uri or (item.key if "://" in item.key else None)
        if path is not None:
            self.used.add(path)
            name = item.key.partition("?")[0].rpartition("://")[2]
            suffix = PurePosixPath(path).suffix
            is_number = name.isdecimal() and PurePosixPath(path).stem != name
            is_elsewhere = re.match(r"/|[A-Za-z]:[\\/]", name)  # on the computer of somebody
            if is_number or is_elsewhere or name == path == item.file:
                name = _without_folders(path)
            elif PurePosixPath(name).suffix.lower() != suffix.lower():
                # What follows the dot is part of site.v2.jpg, but talk.en.vtt is about talk.wav.
                stem = PurePosixPath(path).stem.lower()
                is_whole = PurePosixPath(name).name.lower() in (stem, _LS_PREFIX.sub("", stem))
                name = (
                    f"{name}{suffix}" if is_whole else str(PurePosixPath(name).with_suffix(suffix))
                )
            about["key"] = self._key(name, path)
            file = self._files.file(path) if self._files else None
            return self._of_kind(path, Candidate(0, about, file))
        if address and address.partition("://")[0] in ("http", "https", *SCHEMES):
            key = item.key.partition("://")[2] or item.key
            about |= {"key": self._key(key.partition("?")[0], address), "uri": address}
            return self._of_kind(address, Candidate(0, about), item.modality)
        return None

    def unlisted(self) -> Iterator[_Plan]:
        """Yield the files that no label was about. Call it at the end."""
        for path in self._media.names:
            if path not in self.used and path not in self._media.drawn:
                file = self._files.file(path) if self._files else None
                about = {"key": self._key(_without_folders(path), path)}
                yield self._of_kind(path, Candidate(0, about, file))

    def _of_kind(self, name: str, candidate: Candidate, said: Modality | None = None) -> _Plan:
        kind = modality_of(media_type_of(name))
        is_recording = self._hint is Modality.SERIES and _is_sheet(name.partition("?")[0])
        if kind is None or is_recording:
            kind = self._hint or said or Modality.IMAGE
            candidate.item["modality"] = kind
        return _Plan(candidate, kind)

    def _key(self, wanted: str, content: str) -> str:
        """Return a key that no item with other content has."""
        key, n, digest = wanted, 1, hash(content)
        while self._keys.setdefault(key, digest) != digest:
            n += 1
            key = f"{wanted} ({n})"
        return key


def _parts(item: ImportItem) -> list[ImportItem]:
    """Return an item with the labels of each person, or the item when the file names nobody."""
    return [part for _, part in item.one_by_one()] or [item]


def _labels_of(item: ImportItem) -> list[ImportLabel]:
    return [label for part in _parts(item) for label in part.labels]


def _says_who(item: ImportItem) -> bool:
    """Return whether the labels of an item that count are those of people with a name."""
    named = [s for s in item.everybody if s.who and s.by_person and s.stage != "suggest"]
    if any(one.labels or one.turns for one in named):
        return True
    has_others = bool(item.labels or item.turns) and not item.is_suggested
    return any(one.who for one in item.everybody) and not has_others


class _Survey:
    """What a file holds: its items, its schema and what does not fit."""

    def __init__(self, source: Source, format_id: str, media: Media, seconds: float) -> None:
        self.source, self.format_id, self.media = source, format_id, media
        self._until = time.monotonic() + seconds
        self.listed: Counter[Modality] = Counter()  # what the labels are about
        self.others: Counter[Modality] = Counter()  # files that came along without being named
        self.items = self.labels = 0
        self.found = self.addresses = self.missing = self.unlisted = self.repeated = 0
        self.at_places = 0  # labels of a map, for whichever picture shows their place
        # The items by key: 4 when people labeled one, 3 when they found nothing in it, 2 when they
        # skipped it, 1 when only a model labeled it, 0 without labels.
        self._states: dict[str, int] = {}
        self._shared: set[str] = set()
        self.people: Counter[str] = Counter()  # by the items they labeled
        # Who labeled an item that is there once for each of several people.
        self._labeled_by: dict[str, set[str]] = {}
        self.missing_examples: list[str] = []
        self.talk = _own_talk(source, format_id)
        self.examples: list[MoveInExample] = []
        self.buckets: Counter[str] = Counter()
        self.counts: Counter[str] = Counter()
        self.complete = True
        self.problems = Problems()
        found = _own_schema(source, format_id)
        own_schema, self.hint, self.notes, self.instructions, self.keys = found
        self.has_own_schema = own_schema is not None
        chosen = FORMATS[format_id]
        if self.hint is None and len(chosen.modalities) == 1:
            self.hint = next(iter(chosen.modalities))
        self._learn(own_schema or LabelSchema())
        self._fit()

    @property
    def modality(self) -> Modality:
        """What most items are. Exports of videos can have every frame as a picture beside them."""
        kinds = self.listed or self.others
        return kinds.most_common(1)[0][0] if kinds else self.hint or Modality.IMAGE

    def _learn(self, base: LabelSchema) -> None:
        """Go through the file once and complete the schema with what labels say."""
        fitter = Fitter(SchemaChecker(base), {}, Problems(), is_suggestion=False)
        names = NameIndex(base)
        questions: dict[str, _NewQuestion] = {}
        relations: dict[str, None] = {}
        reading = _Reading(self.media, self.hint, None)
        used_kinds: Counter[Kind] = Counter()
        by_people: set[str] = set()  # the classes that somebody labeled something with
        for item in read_items(self.format_id, self.source):
            for label in _labels_of(item):
                if label.kind is Kind.ANSWER:
                    if names.id_of(label) is None:
                        asked = questions.setdefault(
                            label.class_name, _NewQuestion(label.class_name)
                        )
                        asked.learn(label)
                elif label.kind is Kind.RELATION:
                    if names.id_of(label) is None:
                        relations[label.class_name] = None
                else:
                    label.class_name = label.class_name or "object"
                    if not item.is_suggested:
                        used_kinds[label.kind] += 1
                        by_people.add(label.class_name.casefold())
            for part in _parts(item):
                fitter.look(part)
            self._count(item, reading.plan(item))
            if time.monotonic() > self._until:
                self.complete = False
                break
        if self.complete:
            for plan in reading.unlisted():
                self.others[plan.modality] += 1
                self._show(plan)
            self.unlisted = self.others[self.modality]
            self.items += self.unlisted
        usual = [k for k, _ in used_kinds.most_common() if k is not Kind.KEYPOINTS][:1]
        if usual and any(Kind.BBOX in new.kinds for new in fitter.new_classes.values()):
            usual = list(dict.fromkeys([*usual, Kind.BBOX]))
        for name, new in fitter.new_classes.items():
            if name not in by_people:  # what a model finds, people label like everything else
                new.kinds = list(dict.fromkeys([*usual, *new.kinds]))
        self.schema = self._completed(base, fitter.new_classes, questions, relations, usual)
        states = Counter(self._states.values())
        self.finished, self.skipped, self.suggested = states[4], states[2], states[1]
        # Where nobody labeled anything, nobody has looked at those without labels either.
        self.checked, self.empty = (
            (states[3], states[0]) if states[4] else (0, states[0] + states[3])
        )
        self.shared = len(self._shared)
        self.warnings = describe(self.source.warnings)
        if self.source.unnamed:
            is_yolo = self.format_id == "yolo"
            file = "data.yaml or classes.txt" if is_yolo else "the COCO file that has their names"
            self.notes = [*self.notes, _ONLY_NUMBERS.format(file)]
        if self.repeated:
            message = "Put {n tasks} together with an earlier one about the same file or text"
            self.warnings += describe({message: self.repeated})
        if self.talk:
            self.notes = [*self.notes, _CHOOSE_MODELS]

    def _is_on_map(self, item: ImportItem) -> bool:
        return bool(self.media.names) and is_layer(item)

    def is_labeled(self, key: str) -> bool:
        """Return whether people labeled an item."""
        return self._states.get(key) == 4

    def is_merged(self, key: str) -> bool:
        """Return whether an item gets the labels of several people as one set.

        A file that has the same picture in several tasks, one for each person, says that they
        shared the work on it, unless people label the same tasks in it too.
        """
        return not self.shared and len(self._labeled_by.get(key, ())) > 1

    def _count(self, item: ImportItem, plan: _Plan | None) -> None:
        if plan is None and self._is_on_map(item):
            self.at_places += len(_labels_of(item))
            self.labels += len(_labels_of(item))
            return
        if plan is None:
            self.missing += 1
            if len(self.missing_examples) < 3:
                self.missing_examples.append(item.key)
            return
        about = plan.candidate.item
        key = about["key"]
        labels = len(_labels_of(item))
        if self.talk is None and any(p.turns for p in _parts(item)):
            self.talk = Talk()
        self.labels += labels
        for one in item.everybody:
            if one.stage == "annotate" and one.who and one.by_person:
                self.people[one.who.strip()] += bool(one.labels or one.turns)
        if item.people > 1:
            self._shared.add(key)
        if labels and not item.is_suggested:
            names = {s.who for s in item.everybody if s.labels and s.stage != "suggest"}
            self._labeled_by.setdefault(key, set()).update(names or {""})
        is_known = key in self._states
        state = 1 if item.is_suggested else 4
        if item.was_skipped:
            state = 2
        elif not labels:
            state = 3 if item.is_checked and not item.is_unread else 0
        self._states[key] = max(state, self._states.get(key, 0))
        if is_known:
            self.repeated += not item.is_suggested
            for example in self.examples:
                example.labels += labels if example.key == key else 0
            return
        self.items += 1
        self.listed[plan.modality] += 1
        if uri := about.get("uri"):
            self.addresses += 1
            scheme, _, rest = uri.partition("://")
            if scheme in SCHEMES:
                self.buckets[f"{scheme}://{rest.partition('/')[0]}"] += 1
        elif not item.content:
            self.found += 1
        self._show(plan, preview_of(item.content), labels)

    def _show(self, plan: _Plan, preview: str | None = None, labels: int = 0) -> None:
        if len(self.examples) < _EXAMPLES:
            key = plan.candidate.item["key"]
            self.examples.append(MoveInExample(key=key, preview=preview, labels=labels))

    def _completed(
        self,
        base: LabelSchema,
        classes: dict[str, NewClass],
        questions: dict[str, _NewQuestion],
        relations: dict[str, None],
        usual: list[Kind],
    ) -> LabelSchema:
        """Return the schema with everything that is in the file.

        usual is how most objects are labeled, for classes that are only listed.
        """
        listed = self.source.classes
        known = {n.casefold() for c in base.classes for n in (c.id, c.name)}
        ordered: dict[str, NewClass] = {}
        held = FORMATS[self.format_id].kinds
        usual = usual or (list(held) if len(held) == 1 else [Kind.BBOX])
        for name in listed:
            if name and name.casefold() not in known:
                new = classes.pop(name.casefold(), None)
                is_moment = name in self.source.moments
                unused = NewClass(name, usual, moments=is_moment, bands=False)
                ordered[name.casefold()] = new or unused
        # Without a list, a frequent class should not be the last one.
        added = [*ordered.values(), *classes.values()]
        schema = with_new_classes(base.model_dump(mode="json"), added, self.source)
        colors = {n.casefold(): hex_color(c) for n, c in listed.items() if c}
        for entry in schema["classes"]:
            if color := colors.get(entry["name"].casefold()):
                entry["color"] = color
        taken = {x["id"] for part in ("classes", "questions", "relations") for x in schema[part]}
        schema["questions"] = [
            *schema["questions"],
            *(q.question(taken) for q in questions.values()),
        ]
        schema["relations"] = [
            *schema["relations"],
            *({"id": unique_slug(r, taken, "relation"), "name": r or "related"} for r in relations),
        ]
        return LabelSchema.model_validate(schema)

    def _fit(self) -> None:
        """Go through the file again and find the labels that this schema cannot hold."""
        names = NameIndex(self.schema)
        checker = SchemaChecker(self.schema)
        fitters = [
            Fitter(checker, {}, self.problems, is_suggestion=suggested, names=names, cuts=False)
            for suggested in (False, True)
        ]
        reading = _Reading(self.media, self.hint, None)
        for item in read_items(self.format_id, self.source):
            if reading.plan(item) is None:
                if self._is_on_map(item):
                    self.counts.update(filter(None, map(names.id_of, _labels_of(item))))
                continue
            # Shares of a picture whose size nobody knows yet fit any size equally well.
            size = (1000, 1000) if item.relative else item.size or (None, None)
            for part in _parts(item):
                for label in part.labels:
                    label.class_name = label.class_name or "object"
                    if part.times != "ms" and label.kind is Kind.SEGMENT:
                        # What its times mean is known once the recording was read.
                        label.data |= {"start_ms": 0, "end_ms": 0}
                part.times = "ms"
                for label in fitters[item.is_suggested].fit(
                    part, Target(new_id(), item.key, *size)
                ):
                    self.counts[label.class_id] += 1
            if time.monotonic() > self._until + _LOOK_SECONDS:
                break
        self.doubts = [doubt for fitter in fitters for doubt in fitter.doubts]

    def sentences(self) -> list[str]:
        """Return everything that cannot be taken over."""
        found = [*self.doubts, *self.notes, *self.problems.sentences(), *self.warnings]
        most = self.modality
        for kind, n in (self.listed + self.others).items():
            if kind != most:
                found.append(
                    f"Left out {n:,} files of the kind {kind}. The project is for {most} only"
                )
        return list(dict.fromkeys(found))


# --- Looking -------------------------------------------------------------------------------


def _format_of(source: Source, wanted: str, modalities: Iterable[Modality], media: Media) -> str:
    """Return the format of a file. What came along says whether a table is about sound."""
    kinds = {modality_of(media_type_of(name)) for name in media.names}
    if len(kinds) == 1 and kinds <= {Modality.AUDIO, Modality.VIDEO}:
        [source.modality] = kinds
    return recognized(source, wanted, tuple(modalities))


def _open_remote(path: str, name: str) -> Source:
    remote = obstore.open_reader(own().store, path)
    return source_of(io.BufferedReader(KeepOpen(remote), 1 << 20), name)  # type: ignore[arg-type]


async def preview(db: AsyncSession, org_id: uuid.UUID, body: MoveInTry) -> MoveInPreview:
    """Read a file and say what moving in with it makes.

    Raises:
        Problem: 404 when the file is gone, 422 when it cannot be read.
    """
    path = upload_path(org_id, body.uri)

    def look() -> _Survey:
        source = _open_remote(path, body.uri)
        media = Media([*source.all_files(), *body.pictures], source.drawn)
        format_id = _format_of(source, body.format, _MODALITIES, media)
        return _Survey(source, format_id, media, _LOOK_SECONDS)

    try:
        found = await asyncio.to_thread(look)
    except FileNotFoundError as exc:
        raise Problem(404, "not_found", "This upload is gone. Upload the file again") from exc
    except (Permanent, BadFile) as exc:
        raise Problem(422, "bad_file", str(exc)) from exc
    connections = await _connections(db, org_id)
    people = found.people.most_common(LISTED)
    known = await find_people(db, org_id, [who for who, _ in people])
    return MoveInPreview(
        format=found.format_id,
        format_name=FORMATS[found.format_id].name,
        modality=found.modality,
        items=found.items,
        finished=found.finished,
        suggested=found.suggested,
        checked=found.checked,
        skipped=found.skipped,
        empty_items=found.empty,
        unlisted=found.unlisted,
        labels=found.labels,
        shared_items=found.shared,
        people_count=len(found.people),
        people=[
            ImportPerson(
                name=who,
                items=n,
                user=UserRef.model_validate(known[who]) if who in known else None,
            )
            for who, n in people
        ],
        has_talk=found.talk is not None,
        label_schema=found.schema,
        has_own_schema=found.has_own_schema,
        counts=[Counted(id=i, count=n) for i, n in found.counts.items()],
        examples=found.examples,
        files_found=found.found,
        addresses=found.addresses,
        at_places=found.at_places,
        missing=found.missing,
        missing_examples=found.missing_examples,
        buckets=[
            BucketUse(
                address=address,
                count=n,
                connection=connections[address].name if address in connections else None,
            )
            for address, n in found.buckets.most_common()
        ],
        problems=[*found.sentences(), *([found.keys] if found.keys else [])],
        complete=found.complete,
    )


async def _connections(db: AsyncSession, org_id: uuid.UUID) -> dict[str, StorageConnection]:
    """Return the storage connections of an organization by address."""
    schemes = {provider: scheme for scheme, provider in SCHEMES.items()}
    rows = await db.scalars(select(StorageConnection).where(StorageConnection.org_id == org_id))
    return {f"{schemes[c.provider]}://{c.bucket}": c for c in rows}


# --- The job -------------------------------------------------------------------------------


class _Archives:
    """The files inside of what was uploaded, by path."""

    def __init__(self, paths: Iterable[Path]) -> None:
        self._found: dict[str, tuple[zipfile.ZipFile, zipfile.ZipInfo]] = {}
        for path in paths:
            with path.open("rb") as file:
                if format_of(file, path.name) != "zip":  # but one file of labels, or a workbook
                    continue
            archive = zipfile.ZipFile(path)
            check_archive(archive.infolist(), path.stat().st_size)
            for member in archive.infolist():
                self._found.setdefault(member.filename, (archive, member))

    def names(self) -> list[str]:
        """Return all paths."""
        return list(self._found)

    def file(self, path: str) -> NewFile:
        """Return a file to store."""
        archive, member = self._found[path]
        about = f"{path}\n{member.CRC}\n{member.file_size}".encode()
        digest = hashlib.sha256(about).hexdigest()
        return NewFile(path, digest, member.file_size, lambda: archive.open(member))  # type: ignore[arg-type,return-value]


async def _remember(job: Running, **values: str) -> None:
    """Keep what was made with the job, so a second try goes on with it."""
    job.payload |= values
    async with session() as db:
        await db.execute(update(Job).where(Job.id == job.id).values(payload=job.payload))
        await db.commit()


@handler(MOVE)
async def move_in(job: Running) -> dict[str, Any]:
    """Make a dataset, a label schema and a project of a file, with the labels in it."""
    body = MoveIn.model_validate(job.payload["move_in"])
    assert job.org_id and job.created_by
    with tempfile.TemporaryDirectory() as folder:
        paths = []
        for n, uri in enumerate([body.uri, *body.media_uris]):
            await job.progress(0, "Getting the files")
            paths.append(Path(folder) / f"{n}")
            await download(upload_path(job.org_id, uri), paths[-1])
        try:
            return await _Move(job, body, paths).run()
        except BadFile as exc:
            raise Permanent(str(exc)) from exc


class _Move:
    """One run of the job."""

    def __init__(self, job: Running, body: MoveIn, paths: list[Path]) -> None:
        self._job, self._body = job, body
        self._source = source_of(paths[0], body.uri)
        self._archives = _Archives(paths)
        self._media = Media(self._archives.names(), self._source.drawn)
        self._report = Report()
        self._problems = Problems()

    async def run(self) -> dict[str, Any]:
        """Do everything, one part after the other."""
        job, body = self._job, self._body
        await job.progress(0, "Reading the file")
        format_id = await asyncio.to_thread(
            _format_of, self._source, body.format, Modality, self._media
        )
        self._survey = await asyncio.to_thread(
            _Survey, self._source, format_id, self._media, float("inf")
        )
        if not self._survey.items:
            raise Permanent(self._why_nothing())
        self._schema = self._wanted_schema()
        dataset_id = await self._dataset()
        await self._add_items(dataset_id)
        await self._wait_for_files(dataset_id)
        project_id = await self._project(dataset_id)
        numbers = await self._add_labels(project_id)
        await self._let_in(project_id)
        async with session() as db:
            tasks = await db.scalar(
                select(func.count()).select_from(Task).where(Task.project_id == project_id)
            )
            await count_again(db, project_id)
            await db.commit()
        problems = [
            *(f"{e['key']}: {e['message']}" for e in self._report.errors[:10]),
            *self._survey.doubts,
            *self._problems.sentences(),
            *self._survey.notes,
            *self._survey.warnings,
        ]
        if missing := self._survey.missing:
            examples = ", ".join(self._survey.missing_examples)
            said = describe({"Left out {n items} whose file did not come along": missing})[0]
            problems.insert(0, f"{said}, for example {examples}")
        return {
            "project_id": str(project_id),
            "dataset_id": str(dataset_id),
            "items": tasks,
            **numbers,
            "problems": list(dict.fromkeys(problems)),
            **numbers_in(self._source),
        }

    def _why_nothing(self) -> str:
        survey = self._survey
        if survey.missing:
            return (
                f"Nothing was made: of the {survey.missing:,} files that the labels are about, "
                f"none came along, for example {survey.missing_examples[0]}"
            )
        return "Nothing was made: there are no items in this file"

    def _wanted_schema(self) -> LabelSchema:
        """Return the schema people agreed to, and what the preview had no time to find."""
        found, wanted = self._survey.schema, self._body.label_schema
        if wanted is None:
            wanted = found
        left_out = set(self._body.left_out)
        known = {x.id for x in (*wanted.classes, *wanted.questions, *wanted.relations)}
        parts = {
            part: [
                *(x for x in getattr(wanted, part) if x.id not in left_out),
                *(x for x in getattr(found, part) if x.id not in known | left_out),
            ]
            for part in ("classes", "questions", "relations")
        }
        # Without the words in between, the sounds lie in the sentences.
        gone = {c.id: c for c in (*found.classes, *wanted.classes) if c.id in left_out}
        for i, c in enumerate(parts["classes"]):
            within, parent = c.within, c.parent
            while within in gone:
                within = gone[within].within
            while parent in gone:
                parent = gone[parent].parent
            fills = c.fills and within is not None
            parts["classes"][i] = c.model_copy(
                update={"within": within, "parent": parent, "fills": fills}
            )
        return LabelSchema.model_validate(
            {part: [x.model_dump(mode="json") for x in things] for part, things in parts.items()}
            | wanted.model_dump(mode="json", include={"part_ms", "lanes"})
        )

    async def _dataset(self) -> uuid.UUID:
        if known := self._job.payload.get("dataset_id"):
            return uuid.UUID(known)
        job = self._job
        async with session() as db:
            org = await db.get_one(Organization, job.org_id)
            user = await db.get_one(User, job.created_by)
            connections = await _connections(db, org.id)
            most = next((b for b, _ in self._survey.buckets.most_common() if b in connections), "")
            made = await create_dataset(
                DatasetIn(
                    name=self._body.name,
                    storage_connection_id=connections[most].id if most else None,
                ),
                await grant_for(db, user, org),
                db,
            )
        await _remember(job, dataset_id=str(made.id))
        return made.id

    async def _add_items(self, dataset_id: uuid.UUID) -> None:
        """Add the items of the file, and files that no label is about."""
        assert self._job.org_id
        reading = _Reading(self._media, self._survey.hint, self._archives)
        wanted = self._survey.modality

        def plans() -> Iterator[_Plan]:
            for n, item in enumerate(read_items(self._survey.format_id, self._source), 1):
                if plan := reading.plan(item):
                    plan.candidate.row = n
                    yield plan
            yield from reading.unlisted()

        def chunks() -> Iterator[list[Candidate]]:
            chunk: list[Candidate] = []
            keys: set[str] = set()
            size = 0
            for plan in plans():
                candidate = plan.candidate
                if plan.modality != wanted or candidate.item["key"] in keys:
                    continue
                chunk.append(candidate)
                keys.add(candidate.item["key"])
                size += candidate.file.size if candidate.file else 0
                if len(chunk) >= _CHUNK_ITEMS or size >= _CHUNK_BYTES:
                    yield chunk
                    chunk, size = [], 0
            if chunk:
                yield chunk

        ready, done = chunks(), 0
        while chunk := await asyncio.to_thread(next, ready, None):
            stored = await store_files(self._job.org_id, dataset_id, chunk, self._report)
            await add_chunk(dataset_id, stored, self._report)
            done += len(chunk)
            total = max(self._survey.items, done)
            await self._job.progress(done / total * 0.4, f"Added {done:,} of {total:,} items")

    async def _wait_for_files(self, dataset_id: uuid.UUID) -> None:
        """Wait until the files are opened: boxes in shares need the size of their picture."""
        waiting = select(Item.id).where(
            Item.dataset_id == dataset_id, Item.state == ItemState.PROCESSING
        )
        total = left = 0
        changed = time.monotonic()
        while True:
            async with session() as db:
                ids = (await db.scalars(waiting)).all()
            total = max(total, len(ids))
            if len(ids) != left:
                left, changed = len(ids), time.monotonic()
            still = time.monotonic() - changed
            if not ids or still > _PATIENCE:
                break
            opened = total - left
            await self._job.progress(
                0.4 + 0.3 * opened / total, f"Opened {opened:,} of {total:,} files"
            )
            if still > 3:
                # Every worker is busy, perhaps with jobs like this one, so this one helps.
                await self._open(list(ids[:50]))
            else:
                await asyncio.sleep(0.5)
        await self._tell_failed(dataset_id)

    async def _open(self, ids: list[uuid.UUID]) -> None:
        part = Part(**vars(replace(self._job, payload={"item_ids": [str(i) for i in ids]})))
        try:
            await process_items(part)
        except RuntimeError:  # some could not be reached yet
            await asyncio.sleep(2)

    async def _tell_failed(self, dataset_id: uuid.UUID) -> None:
        """Report files that cannot be opened. When that is all of them, undo everything."""
        async with session() as db:
            of_dataset = Item.dataset_id == dataset_id
            failed = of_dataset & (Item.state == ItemState.FAILED)
            n = await db.scalar(select(func.count(Item.id)).where(failed)) or 0
            good = await db.scalar(select(func.count(Item.id)).where(of_dataset, ~failed))
            first = await db.scalar(select(Item).where(failed).order_by(Item.id).limit(1))
            if first is None and (good or not self._report.errors):
                return
            if first is None:
                message = self._report.errors[0]["message"]
            else:
                message = describe({"{n files} could not be opened": n})[0]
                message += f", for example {first.key}: {first.error}"
            if good:
                self._report.errors.insert(0, {"key": "Left out", "message": message})
                return
            org = await db.get_one(Organization, self._job.org_id)
            grant = await grant_for(db, await db.get_one(User, self._job.created_by), org)
            purge.remove(db, await db.get_one(Dataset, dataset_id), grant.caller)
            await db.commit()
        raise Permanent(f"Nothing was made. {message}{self._instead()}")

    def _instead(self) -> str:
        """Return what to do about files at addresses that do not open."""
        if not self._survey.addresses:
            return ""
        return ". You can also start again and drop the files themselves together with the labels"

    async def _project(self, dataset_id: uuid.UUID) -> uuid.UUID:
        job = self._job
        if known := job.payload.get("project_id"):
            project_id = uuid.UUID(known)
        else:
            async with session() as db:
                org = await db.get_one(Organization, job.org_id)
                user = await db.get_one(User, job.created_by)
                made = await create_project(
                    ProjectIn(
                        name=self._body.name,
                        modality=self._survey.modality,
                        label_schema=self._schema,
                        instructions=self._survey.instructions,
                        dataset_id=dataset_id,
                        workflow=Workflow(talk=self._survey.talk),
                    ),
                    await grant_for(db, user, org),
                    db,
                )
            project_id = made.id
            await _remember(job, project_id=str(project_id))
        async with session() as db:
            query = select(Job.payload).where(Job.project_id == project_id, Job.kind == FILL)
            payload = (await db.scalars(query)).one()
        # Creating the project asked for this in a job of its own. Labels need the tasks now.
        await fill_batch(Part(**vars(replace(job, project_id=project_id, payload=payload))))
        return project_id

    async def _add_labels(self, project_id: uuid.UUID) -> dict[str, int]:
        """Finish tasks with the labels of people, and offer those of models as suggestions."""
        names = NameIndex(self._survey.schema)
        checker = SchemaChecker(self._schema)
        origin = FORMATS[self._survey.format_id].name
        importers, fitters = {}, {}
        for suggested in (False, True):
            importers[suggested] = Importer(
                project_id, origin, self._job.created_by, self._problems
            )
            fitters[suggested] = Fitter(
                checker, {}, self._problems, is_suggestion=suggested, names=names, cuts=False
            )
        async with session() as db:
            project = await db.get_one(Project, project_id)
        # This work is over, so none of it is sent to a reviewer as a sample.
        answers = Answers(project, origin, self._job.created_by, self._problems, review=False)
        everybody = PeopleImporter(
            answers, project_id, self._problems, fitters[False], fitters[True]
        )
        is_start = self._body.labeled == "todo"
        # Who held a conversation with a model matters even when people label it again.
        keep_all = self._survey.talk is not None if is_start else self._body.everybody is not False
        matcher = Matcher(project_id)
        reading = _Reading(self._media, self._survey.hint, None)
        done, labels = 0, 0
        self._source.warnings.clear()
        async for items in in_thread(
            groups_of_items(read_items(self._survey.format_id, self._source))
        ):
            named, on_map = [], []
            for item in items:
                if plan := reading.plan(item):
                    item.key = plan.candidate.item["key"]
                    named.append(item)
                elif is_layer(item):
                    on_map.append(item)
            async with session() as db:
                # What is not there has been reported: its file is missing or cannot be opened.
                pairs = await matcher.find(db, named, Problems())
                pairs += await matcher.find(db, on_map, self._problems)
                work: dict[bool, Work] = {False: {}, True: {}}
                keys: dict[uuid.UUID, str] = {}
                by_people: list[tuple[ImportItem, Target | None]] = []
                for item, target in pairs:
                    if target is None:
                        continue
                    is_apart = keep_all and not self._survey.is_merged(item.key)
                    if item.was_skipped or (is_apart and _says_who(item)):
                        for one in item.everybody:
                            one.labels = self._wanted(one.labels, item.key, names)
                        has_work = any(one.labels or one.turns for one in item.everybody)
                        if has_work or item.was_skipped or self._body.empty == "done":
                            by_people.append((item, target))
                        continue
                    if item.has_choice:
                        self._problems.note(KEPT_ONE, item.key)
                    item.labels = self._wanted(item.labels, item.key, names)
                    is_suggested = item.is_suggested
                    if is_start and is_suggested and self._survey.is_labeled(item.key):
                        self._problems.note(_ONE_START, item.key, len(item.labels))
                        continue
                    is_suggested |= is_start and bool(item.labels) and not item.turns
                    fitted = fitters[is_suggested].fit(item, target)
                    if item.turns:
                        importers[False].turns[target.task_id] = item.turns
                    is_done = self._body.empty == "done"
                    is_done |= item.is_checked and self._survey.finished > 0 and not is_start
                    is_empty = not item.labels and not item.is_unread
                    if fitted or item.turns or (is_empty and is_done):
                        work[is_suggested].setdefault(target.task_id, []).extend(fitted)
                        keys[target.task_id] = target.key
                labels += await importers[False].complete(db, work[False], keys)
                labels += await importers[True].suggest(db, work[True], keys)
                labels += await everybody.write(db, by_people)
                await db.commit()
            done += len(items)
            total = max(self._survey.items + self._survey.missing, done)
            await self._job.progress(0.7 + 0.3 * done / total, f"Labels of {done:,} items")
        if self._body.empty == "done":
            rest = [ImportItem(plan.candidate.item["key"], []) for plan in reading.unlisted()]
            for some in batched(rest, _CHUNK_ITEMS):
                async with session() as db:
                    pairs = await matcher.find(db, some, Problems())
                    keys = {t.task_id: t.key for _, t in pairs if t}
                    await importers[False].complete(db, {task_id: [] for task_id in keys}, keys)
                    await db.commit()
        if beyond := fitters[False].beyond | fitters[True].beyond:
            await self._let_leave(project, beyond)
        async with session() as db:
            skipped = (await answers.outcome(db))["skipped"]
        return {
            "labels": labels,
            "finished": len(importers[False].seen) + len(answers.tasks) - skipped,
            "suggested": len(importers[True].seen.keys() | everybody.suggested),
            "skipped": skipped,
            "people": len(answers.items),
        }

    async def _let_in(self, project_id: uuid.UUID) -> None:
        """Add the members who labeled to the project, so that they find it and can go on."""
        org_id = self._job.org_id
        labeled = select(Assignment.user_id).where(Assignment.project_id == project_id)
        members = select(Membership.user_id).where(
            Membership.org_id == org_id, Membership.user_id.in_(labeled)
        )
        async with session() as db:
            if user_ids := (await db.scalars(members)).all():
                user = await db.get_one(User, self._job.created_by)
                grant = await grant_for(db, user, await db.get_one(Organization, org_id))
                project = await db.get_one(Project, project_id)
                await add_members(db, grant, project, user_ids, role=None)
                await db.commit()

    async def _let_leave(self, project: Project, class_ids: set[str]) -> None:
        """Allow classes to go beyond the edge of the picture, because labels of them do."""
        async with session() as db:
            version = await db.get_one(OntologyVersion, project.ontology_version_id)
            schema = LabelSchema.model_validate(version.label_schema)
            for each in schema.classes:
                each.beyond_edges |= each.id in class_ids
            version.label_schema = schema.model_dump(mode="json")
            await db.commit()

    def _wanted(self, labels: list[ImportLabel], key: str, names: NameIndex) -> list[ImportLabel]:
        """Return labels without those of classes and questions that people chose to leave out."""
        wanted = {
            x.id for x in (*self._schema.classes, *self._schema.questions, *self._schema.relations)
        }
        kept = []
        for label in labels:
            label.class_name = label.class_name or "object"
            found = names.id_of(label)
            if found is None or found in wanted:
                kept.append(label)
            else:
                message = f"Left out {{n labels}} called {label.class_name!r}, as you chose"
                self._problems.note(message, key)
        return kept
