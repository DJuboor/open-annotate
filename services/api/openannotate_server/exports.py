"""Making exports: the labels of a project as a ZIP file, frozen at one moment.

Everything is read in one repeatable-read transaction, so work that goes on meanwhile does not
show, and in small chunks, so memory stays the same however large the project is. Media files are
copied afterwards, because downloads take long and the database should not wait for them.
"""

import asyncio
import gzip
import hashlib
import io
import json
import re
import tempfile
import uuid
import zipfile
from collections import Counter
from collections.abc import AsyncIterator, Callable, Collection, Iterator, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from functools import partial
from itertools import islice
from pathlib import Path, PurePosixPath
from typing import IO, Any, Self

import httpx
import numpy as np
import obstore
from obstore.exceptions import BaseError as StorageError
from pydantic import Field, model_validator
from python_calamine import CalamineWorkbook
from sqlalchemy import (
    ARRAY,
    ColumnElement,
    Row,
    Select,
    Uuid,
    any_,
    case,
    func,
    literal,
    or_,
    select,
    tuple_,
    update,
)
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import net, scans
from openannotate_server.conversations import content_with, talk_of, turns_of_all
from openannotate_server.db import session
from openannotate_server.events import emit
from openannotate_server.formats import FORMATS, measurements
from openannotate_server.formats.base import (
    Archive,
    ExportBeside,
    ExportInfo,
    ExportItem,
    ExportLabel,
    Format,
    LabelSource,
    Record,
    Writer,
    describe,
    safe_name,
)
from openannotate_server.formats.common import NOUNS, stem
from openannotate_server.formats.names import slug
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.measuring import MEASURES, agreement
from openannotate_server.media import drive_in_bucket, files_in_bucket
from openannotate_server.media.drives import with_names
from openannotate_server.media.files import Source, Unreachable, Unreadable
from openannotate_server.media.signals import without_patient
from openannotate_server.media.volumes import nifti_of_copy, nifti_onto, png_of_copy
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Dataset,
    Export,
    Item,
    OntologyVersion,
    Project,
    Stage,
    StorageConnection,
    Task,
    TaskState,
    User,
)
from openannotate_server.parts import (
    FIELD,
    FOLDER,
    Alike,
    Choice,
    Largest,
    Part,
    Remedy,
    Split,
    Together,
    choices,
    counts,
    group_of,
    largest,
    look_at,
    part_at,
    place_of,
    remedy,
    seed_for,
    sizes_of,
)
from openannotate_server.patients import SERIES_NAME, are_placed
from openannotate_server.poses import Poses, drive_in, poses_in
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.rows import sheets_of
from openannotate_server.schemas import In, Moment, Out
from openannotate_server.series import Times, times_in
from openannotate_server.shown import asked_since
from openannotate_server.storage import UPLOADS, delete_files, locate, own, writing
from openannotate_server.voxels import Origin, origin_in

_TASKS = 500  # read at a time
_LABELS = 5000  # held in memory at a time, unless one item has more
_DOWNLOADS = 16  # media files fetched at once
_IN_MEMORY = 4 << 20  # larger media files wait on disk


# --- Options -----------------------------------------------------------------------------


class ExportOptions(In):
    """What goes into an export.

    An item always lands in the same split, whatever is added later, because the split comes
    from a hash of its key and the seed. Items that are kept together share one hash.
    """

    states: list[TaskState] = Field([TaskState.DONE], min_length=1)
    batch_ids: list[uuid.UUID] = Field([], description="Empty exports every batch")
    finished_since: Moment | None = Field(
        None, description="Only tasks that were finished then or later, to fetch what is new"
    )
    finished_until: Moment | None = Field(
        None, description="Only tasks that were finished before this time"
    )
    classes: list[str] = Field(
        [],
        description="Ids of the classes whose labels to export. Empty exports every class. Items "
        "without any of them stay in the export, because models learn from them too",
    )
    splits: list[Split] = []
    keep_together: Together | None = Field(
        None,
        description="Puts all items with the same folder, or the same value of a field, into one "
        "split: folder, or for example metadata:video. Items without one count by themselves",
    )
    seed: int | None = Field(
        None,
        description="Another one divides the items in another way. Leave it out to get the one "
        "that brings the splits closest to their shares, and the same in later exports",
    )
    include_media: bool = Field(False, description="Copy the files into the archive")
    all_labels: bool = Field(
        False,
        description="Everybody's labels instead of only the final ones, in formats where "
        "holds_everybody is set",
    )
    suggestions: bool = Field(
        False, description="What a model suggested, for items that nobody has labeled"
    )
    gold: bool = Field(
        False, description="Also gold tasks that are to label, with their known answers"
    )
    canary: bool = Field(
        False, description="Mark every record with a unique string, to detect it in training data"
    )

    leave_out_if: str | None = Field(
        None,
        description="Id of a yes or no question about the whole item, such as whether both "
        "responses are too bad to use. Where the answer is yes, trl_preference has no pair",
    )
    keep_if: str | None = Field(
        None,
        description="Id of a yes or no question about the whole item, such as whether an episode "
        "is a good example. Where the answer is no, lerobot leaves the episode out",
    )
    min_votes: int = Field(
        0,
        ge=0,
        description="How many people at least must have preferred the better response of a pair in "
        "trl_preference",
    )
    page_edges: bool = Field(
        False,
        description="Headers, footers and page numbers too, in documents as Markdown or HTML",
    )

    @model_validator(mode="after")
    def _splits_add_up(self) -> Self:
        names = [s.name.lower() for s in self.splits]
        if len(set(names)) != len(names):
            raise ValueError("every split needs a name of its own")
        total = sum(s.share for s in self.splits)
        if self.splits and abs(total - 1) > 1e-6:
            raise ValueError(f"the shares of the splits add up to {total:g}, not to 1")
        return self


def split_of(options: ExportOptions, key: str, group: str | None = None) -> str | None:
    """Return the split of an item, by its key and what it shares with those kept together."""
    if not options.splits:
        return None
    return part_at(options.splits, place_of(options.seed or 0, group or key))


# --- Reading -----------------------------------------------------------------------------


def _matching(project_id: uuid.UUID, options: ExportOptions) -> list[ColumnElement[bool]]:
    found = [Task.project_id == project_id]
    if options.batch_ids:
        found.append(Task.batch_id.in_(options.batch_ids))
    if options.finished_since:
        found.append(Task.completed_at >= options.finished_since)
    if options.finished_until:
        found.append(Task.completed_at < options.finished_until)
    if not options.gold:
        found.append(or_(Task.gold.is_(None), Task.state != TaskState.TODO))
    return found


def _items(project_id: uuid.UUID, options: ExportOptions) -> Select[uuid.UUID]:
    where = [*_matching(project_id, options), Task.state.in_(options.states)]
    return select(Task.item_id).where(*where)


async def _tasks(
    db: AsyncSession, project_id: uuid.UUID, options: ExportOptions
) -> AsyncIterator[list[Row[Any]]]:
    """Yield tasks with their items, few enough at a time to hold their labels in memory.

    One state after the other, because the index that finds tasks quickly is by state and id.
    """
    columns = (
        Task.id,
        Task.state,
        Task.gold,
        Task.agreement,
        Task.annotation_count,
        Task.final_assignment_id,
        Task.completed_at,
        Item.id.label("item_id"),
        Item.dataset_id,
        Item.key,
        Item.modality,
        Item.media_type,
        Item.uri,
        Item.content,
        Item.meta,
        Item.tags,
        Item.width,
        Item.height,
        Item.duration_ms,
        Item.fps,
        Item.frame_count,
        Item.page_count,
        Item.view_key,
        Item.series,
        Item.origin_key,
        Item.beside,
        select(Dataset.keep_dates)
        .where(Dataset.id == Item.dataset_id)
        .scalar_subquery()
        .label("keep_dates"),
        group_of(options.keep_together).label("kept_with"),
    )
    for state in dict.fromkeys(options.states):
        query = select(*columns).join(Item, Item.id == Task.item_id)
        query = query.where(*_matching(project_id, options), Task.state == state)
        query = query.order_by(Task.id).limit(_TASKS)
        last: uuid.UUID | None = None
        while rows := (await db.execute(query.where(Task.id > last) if last else query)).all():
            last = rows[-1].id
            for group in _groups(rows):
                yield group


def _groups(rows: Sequence[Row[Any]]) -> Iterator[list[Row[Any]]]:
    group: list[Row[Any]] = []
    labels = 0
    for row in rows:
        if group and labels + row.annotation_count > _LABELS:
            yield group
            group, labels = [], 0
        group.append(row)
        labels += row.annotation_count
    yield group


def _any(column: Any, ids: Collection[uuid.UUID]) -> ColumnElement[bool]:
    """Match a list of ids with one parameter, so the database sees the same query every time."""
    return column == any_(literal(list(ids), ARRAY(Uuid)))


async def _attempts(
    db: AsyncSession, tasks: Sequence[Row[Any]], *, everybody: bool
) -> dict[uuid.UUID, list[Row[Any]]]:
    """Return the finished attempts at tasks, by task and from old to new.

    When only final labels are wanted, those that are not final are read for tasks without any.
    With everybody, it returns those too that ended without labels, as somebody skipped the task.
    """
    a = Assignment
    finished = or_(a.state == AssignmentState.SUBMITTED, a.stage == Stage.SUGGEST)
    if everybody:
        finished |= a.state == AssignmentState.SKIPPED
    open_tasks = [t.id for t in tasks if everybody or t.final_assignment_id is None]
    finals = [t.final_assignment_id for t in tasks if t.final_assignment_id]
    query = (
        select(
            a.id,
            a.task_id,
            a.based_on,
            a.origin,
            a.stage,
            a.state,
            a.version,
            a.active_ms,
            a.submitted_at,
            case((User.named_in.is_(None), User.email), else_=User.name).label("who"),
        )
        .outerjoin(User, User.id == a.user_id)
        .where(or_(_any(a.id, finals), _any(a.task_id, open_tasks) & finished))
        .order_by(a.submitted_at.nulls_first(), a.id)
    )
    found: dict[uuid.UUID, list[Row[Any]]] = {t.id: [] for t in tasks}
    for row in await db.execute(query):
        found[row.task_id].append(row)
    return found


def _final_of(
    task: Row[Any], attempts: Sequence[Row[Any]], *, suggestions: bool
) -> Row[Any] | None:
    """Return the attempt whose labels count: the final one, or else the newest by a person.

    With suggestions, the newest of those counts where no person made one.
    """
    if task.final_assignment_id:
        return next((a for a in attempts if a.id == task.final_assignment_id), None)
    for stage in (Stage.ANNOTATE, Stage.SUGGEST) if suggestions else (Stage.ANNOTATE,):
        for attempt in reversed(attempts):
            if attempt.stage == stage and attempt.state != AssignmentState.SKIPPED:
                return attempt
    return None


def _holder(attempt: Row[Any]) -> uuid.UUID:
    """Return the assignment that holds the labels of an attempt, see work.labels_of."""
    return attempt.based_on or attempt.id if attempt.version == 0 else attempt.id


async def _labels(
    db: AsyncSession, holders: Collection[uuid.UUID]
) -> dict[uuid.UUID, list[ExportLabel]]:
    a = Annotation
    query = (
        select(
            a.assignment_id,
            a.id,
            a.class_id,
            a.kind,
            a.data,
            a.attributes,
            a.source,
            a.confidence,
            a.edited,
        )
        .where(_any(a.assignment_id, holders))
        .order_by(a.created_at, a.id)
    )
    found: dict[uuid.UUID, list[ExportLabel]] = {h: [] for h in holders}
    for holder, label_id, class_id, kind, *rest in await db.execute(query):
        found[holder].append(ExportLabel(label_id, class_id, Kind(kind), *rest))
    return found


def _known_answer(task: Row[Any]) -> list[ExportLabel]:
    """Return the answer of a gold task."""
    return [
        ExportLabel(
            uuid.UUID(label["id"]),
            label["class_id"],
            Kind(label["kind"]),
            label["data"],
            label["attributes"],
        )
        for label in task.gold
    ]


# --- Building ----------------------------------------------------------------------------


_NOTHING = "Found no finished labels for {n items}"
_UNDECIDED = "Took what a person submitted last for {n items} without a final decision"
_NOBODY = (
    "Left out who labeled {n items}, and second opinions. Choose “What every person and model "
    "said” to keep them"
)
_LISTED = (Modality.VOLUME, Modality.POINTCLOUD)  # may be a list of files in a bucket
_SCAN = re.compile(r"\.(dcm|dicom|ima|nii|nii\.gz)$", re.IGNORECASE)


class _Names:
    """Gives files names that differ in more than their extension, as labels are named after them.

    Only hashes are kept, so millions of names fit in memory.
    """

    def __init__(self) -> None:
        self._used: set[int] = set()

    def of(self, item: ExportItem) -> tuple[str, bool]:
        """Return the name of an item, and whether it had to change."""
        name = safe_name(item.key, item.media_type)
        head = candidate = stem(name)

        def spelled() -> int:
            # Formats for scans have no folders, so there a/b is written as a_b.
            is_flat = item.modality is Modality.VOLUME
            return hash(re.sub(r"[/\s]", "_", candidate.lower()) if is_flat else candidate.lower())

        n = 1
        while spelled() in self._used:
            n += 1
            candidate = f"{head}-{n}"
        self._used.add(spelled())
        return candidate + name[len(head) :], n > 1


@dataclass
class _Build:
    """An export that is being made."""

    project_id: uuid.UUID
    format: Format
    options: ExportOptions
    info: ExportInfo
    archive: Archive
    writer: Writer
    media: IO[bytes]  # a line per file to copy
    splits: Counter[str]
    names: _Names
    label_count: int = 0  # those that are in the file, answers too
    answer_count: int = 0
    empty_count: int = 0  # items without a label
    media_count: int = 0  # files to copy
    has_scans: bool = False
    most_values: int | None = None  # of how many scans to look at the values, for a preview

    def __post_init__(self) -> None:
        schema = self.info.schema
        self._known = {
            Kind.ANSWER: {q.id for q in schema.questions},
            Kind.RELATION: {r.id for r in schema.relations},
        }
        self._classes = {c.id for c in schema.classes}
        self._media_path = getattr(self.writer, "media_path", self.format.media_path)
        self._needs_everybody = self.options.all_labels or self.format.counts_votes
        self._forgets_people = (
            self.format.holds_everybody and not self.format.lossless and not self.options.all_labels
        )

    def _chosen(self, labels: list[ExportLabel]) -> list[ExportLabel]:
        """Leave out labels of classes that were not chosen, and relations that lose an end."""
        if not self.options.classes:
            return labels
        chosen = set(self.options.classes)
        others = {x.id for x in labels if x.kind not in self._known and x.class_id not in chosen}
        gone = {str(i) for i in others}
        return [
            x
            for x in labels
            if x.id not in others
            and not (
                x.kind is Kind.RELATION and {str(x.data["source"]), str(x.data["target"])} & gone
            )
        ]

    def _of_known_classes(self, labels: list[ExportLabel]) -> list[ExportLabel]:
        """Leave out labels made before their class was removed. Our own format keeps them."""
        if self.format.lossless:
            return labels
        kept = [x for x in labels if x.class_id in self._known.get(x.kind, self._classes)]
        for _ in range(len(labels) - len(kept)):
            version = self.info.schema_version
            self.archive.warn(
                f"Left out {{n labels}} whose class is not in version {version} of the label schema"
            )
        return kept

    async def read(self, db: AsyncSession, tasks: Sequence[Row[Any]]) -> list[Record]:
        """Return tasks with their labels, as formats take them."""
        attempts = await _attempts(db, tasks, everybody=self._needs_everybody)
        suggestions = self.options.suggestions
        finals = {t.id: _final_of(t, attempts[t.id], suggestions=suggestions) for t in tasks}
        wanted = [a for a in finals.values() if a]
        if self._needs_everybody:
            wanted += [a for group in attempts.values() for a in group]
        read = await _labels(db, {_holder(a) for a in wanted})
        labels = {holder: self._chosen(made) for holder, made in read.items()}
        if self.options.all_labels:
            labels = {holder: self._of_known_classes(made) for holder, made in labels.items()}
        asks = self.format.joins_series or (self.format.needs_values and self.most_values != 0)
        others = await _others(db, tasks) if asks else {}
        talks = await turns_of_all(db, {a.id for a in wanted}) if self.info.talk else {}
        said = {a: content_with(None, turns)["turns"] for a, turns in talks.items()}
        files = await _files_of(tasks) if self.format.needs_file else {}
        records = []
        for task in tasks:
            final = finals[task.id]
            if task.gold is not None:
                own_labels = self._chosen(_known_answer(task))
            else:
                own_labels = labels[_holder(final)] if final else []
            everybody = [
                LabelSource(
                    labels=[] if a.state == AssignmentState.SKIPPED else labels[_holder(a)],
                    stage=a.stage,
                    user=a.who,
                    origin=a.origin,
                    is_final=a.id == task.final_assignment_id,
                    active_ms=a.active_ms,
                    submitted_at=a.submitted_at.isoformat() if a.submitted_at else None,
                    turns=said.get(a.id),
                    is_skipped=a.state == AssignmentState.SKIPPED,
                )
                for a in (attempts[task.id] if self._needs_everybody else ())
            ]
            if self.options.all_labels and everybody:
                pass  # all that was said is there, whatever is final
            elif final is None and task.gold is None:
                self.archive.warn(_NOTHING)
            elif final and final.stage == Stage.ANNOTATE and not task.final_assignment_id:
                self.archive.warn(_UNDECIDED)
            if self._forgets_people and final and final.stage != Stage.SUGGEST:
                self.archive.warn(_NOBODY)
            is_drive = task.modality == Modality.POINTCLOUD and task.frame_count and task.view_key
            poses = await poses_in(task.view_key) if is_drive else None
            drive = None
            if self.format.needs_drives and task.modality == Modality.POINTCLOUD and task.view_key:
                drive = await drive_in(task.view_key) | {"key": task.view_key}
            times = None
            if self.format.needs_times and task.series and task.view_key:
                times = await times_in(task.view_key)
            origin = await origin_in(task.origin_key) if task.origin_key else None
            kept = self._of_known_classes(own_labels)
            beside = others.get(task.item_id, [])
            record = self._record(task, kept, everybody, poses, drive, times, origin, beside)
            if task.item_id in files:
                record = replace(record, item=replace(record.item, file=files[task.item_id]))
            if final and final.stage == Stage.SUGGEST and task.final_assignment_id:
                record = replace(record, finished_by=final.origin)
            turns = said.get(final.id) if final else None
            records.append(replace(record, turns=turns) if turns else record)
        return records

    def _record(
        self,
        task: Row[Any],
        labels: list[ExportLabel],
        everybody: list[LabelSource],
        poses: Poses | None,
        drive: dict[str, Any] | None,
        times: Times | None,
        origin: Origin | None,
        beside: list[dict[str, Any]],
    ) -> Record:
        modality, media_type = Modality(task.modality), task.media_type
        if modality not in self.format.modalities:
            modality, media_type = Modality.IMAGE, "image/png"  # an X-ray is written as a picture
        elif media_type == "application/json" and modality in _LISTED:
            media_type = "application/zip"  # not a list of files in a bucket, but the files
        item = ExportItem(
            id=task.item_id,
            key=task.key,
            modality=modality,
            media_type=media_type,
            uri=task.uri,
            content=task.content,
            metadata=task.meta,
            tags=task.tags,
            width=task.width,
            height=task.height,
            duration_ms=task.duration_ms,
            fps=task.fps,
            frame_count=task.frame_count,
            page_count=task.page_count,
            poses=poses,
            drive=drive,
            series=task.series,
            times=times,
            origin=origin,
            series_name=task.meta.get(SERIES_NAME),
            others=[other["series"] for other in beside],
            copy=self._copy_of(task),
            beside=[
                ExportBeside(other["series"], other["lead"], partial(_copy_in, other["view_key"]))
                for other in beside
            ],
        )
        self.has_scans |= modality is Modality.VOLUME
        is_drawn = modality != task.modality
        key = f"{_SCAN.sub('', item.key)}.png" if is_drawn else item.key
        uri = item.uri
        if self.options.include_media and media_type == "image/heic" and task.view_key:
            # Few programs that train on images open the photos of an iPhone.
            uri = f"upload://{task.view_key}"
            key = str(PurePosixPath(key).with_suffix(PurePosixPath(task.view_key).suffix))
        name, is_changed = self.names.of(replace(item, key=key))
        if is_changed:
            self.archive.warn("Renamed {n files} because another has the same name")
        is_mixed = set(self.options.states) != {TaskState.DONE}
        record = Record(
            item=item,
            labels=labels,
            state=("gold" if task.gold is not None else task.state) if is_mixed else None,
            split=split_of(self.options, item.key, task.kept_with),
            task_id=task.id,
            agreement=task.agreement,
            completed_at=task.completed_at.isoformat() if task.completed_at else None,
            everybody=everybody,
            canary=self.info.canary,
            name=name,
        )
        self.splits[record.split or ""] += 1
        if not self.options.include_media or not item.uri:
            return record
        if not (path := self._media_path(record)):
            return record
        place = {"path": path, "uri": uri, "dataset_id": str(task.dataset_id)}
        if task.modality == Modality.VOLUME:
            place |= {
                "view_key": task.view_key,
                "origin_key": task.origin_key,
                "media_type": task.media_type,
            }
        elif task.media_type == "application/x-edf":
            place["keep_date"] = task.keep_dates
        elif task.modality == Modality.POINTCLOUD:
            place["is_list"] = task.media_type == "application/json"
            if self.format.drive_files:
                place["files"] = self.format.drive_files(record)
        if self.format.joins_series:
            place |= {"series": item.series_name, "is_own": True}
            for other in beside:
                self._will_copy(place | {"is_own": False, "onto": task.origin_key} | other)
        self._will_copy(place)
        return replace(record, media_path=path)

    def _will_copy(self, place: dict[str, Any]) -> None:
        self.media.write(json.dumps(place).encode() + b"\n")
        self.media_count += 1

    def _copy_of(self, task: Row[Any]) -> Callable[[], bytes] | None:
        """Return what loads the values of a scan, if the format wants to know them."""
        if not self.format.needs_values or not task.view_key or self.most_values == 0:
            return None
        if self.most_values is not None:
            self.most_values -= 1
        return partial(_copy_in, task.view_key)

    def write(self, records: Sequence[Record]) -> None:
        """Write items. This is slow work without waiting, so it runs in a thread."""
        for record in records:
            archive = self.archive
            before, answers_before = archive.left_out, archive.answers_left_out
            self.writer.add(record)
            given = record.labels
            if self.options.all_labels and record.everybody:
                given = [label for source in record.everybody for label in source.labels]
            labels = max(len(given) - (archive.left_out - before), 0)
            answers = sum(label.kind is Kind.ANSWER for label in given)
            answers -= archive.answers_left_out - answers_before
            self.label_count += labels
            self.empty_count += not given
            self.answer_count += min(max(answers, 0), labels)

    def finish(self) -> None:
        """Write what comes last."""
        self.writer.finish()
        self.archive.write("README.txt", _readme(self))
        self.archive.close()


async def _files_of(tasks: Sequence[Row[Any]]) -> dict[uuid.UUID, bytes]:
    """Return the uploaded files of items, for formats that write them again."""
    limit = asyncio.Semaphore(_DOWNLOADS)

    async def read(uri: str) -> bytes | None:
        async with limit:
            try:
                found = await obstore.get_async(own().store, uri.removeprefix(UPLOADS))
                return bytes(await found.bytes_async())
            except FileNotFoundError:
                return None

    uploaded = [t for t in tasks if t.uri and t.uri.startswith(UPLOADS)]
    found = await asyncio.gather(*(read(t.uri) for t in uploaded))
    return {t.item_id: data for t, data in zip(uploaded, found, strict=True) if data}


def _copy_in(view_key: str) -> bytes:
    return bytes(obstore.get(own().store, view_key).bytes())


async def _others(
    db: AsyncSession, tasks: Sequence[Row[Any]]
) -> dict[uuid.UUID, list[dict[str, Any]]]:
    """Return the scans beside each item whose place is known, to copy them onto its slices."""
    given = {t.item_id: [b for b in t.beside or [] if b.get("key")] for t in tasks}
    wanted = {(t.dataset_id, b["key"]) for t in tasks for b in given[t.item_id]}
    if not wanted:
        return {}
    query = select(Item.dataset_id, Item.key, Item.view_key, Item.origin_key)
    rows = await db.execute(
        query.where(
            tuple_(Item.dataset_id, Item.key).in_(list(wanted)),
            Item.modality == Modality.VOLUME,
            Item.view_key.is_not(None),
            Item.origin_key.is_not(None),
        )
    )
    there = {(r.dataset_id, r.key): r for r in rows}
    found: dict[uuid.UUID, list[dict[str, Any]]] = {}
    for task in tasks:
        if not task.origin_key or not given[task.item_id]:
            continue
        here = await origin_in(task.origin_key)
        for other in given[task.item_id]:
            scan = there.get((task.dataset_id, other["key"]))
            if scan is None:
                continue
            shift, origin = other.get("shift"), await origin_in(scan.origin_key)
            if shift is None and not are_placed(here, origin):
                continue
            lead = here.lead_to(origin, shift or (0, 0, 0)).tolist()
            about = {"series": other["name"], "view_key": scan.view_key, "lead": lead}
            found.setdefault(task.item_id, []).append(about)
    return found


_IN_PICTURES = (
    "Coordinates belong to the picture as browsers show it, so after applying its EXIF",
    "orientation. If your program ignores that orientation, turn the pictures first, for",
    "example with PIL.ImageOps.exif_transpose.",
)
_IN_SCANS = (
    "Coordinates are pixels of a slice, from its upper left corner. Slices count from 0, along",
    "the position in the patient: those of DICOM from the first position to the last one, those",
    "of NIfTI so that they look as in DICOM. NIfTI and DICOM SEG need none of this, as they are",
    "written in the order and the place of the original.",
)


def _kept_together(options: ExportOptions) -> list[str]:
    if not options.splits or not options.keep_together:
        return []
    what = options.keep_together.removeprefix(FIELD)
    same = "in the same folder" if what == FOLDER else f"with the same {what} in their metadata"
    return [f"Items {same} are in the same split."]


def _limits(build: _Build) -> list[str]:
    """Say what was left out on purpose."""
    since, until = build.info.since, build.options.finished_until
    before = until.isoformat(timespec="seconds") if until else None
    lines = []
    if since or before:
        when = [f"newer than {since}"] if since else []
        when += [f"older than {before}"] if before else []
        lines.append(f"It has only the items whose final labels are {' and '.join(when)}.")
    if since:
        lines.append("Items that were exported before and are here again replace the earlier ones.")
    if build.options.classes:
        names = ", ".join(c.name for c in build.info.schema.markable)
        lines += [
            f"It has only the labels of these classes: {names}.",
            "An item without a label can have some of other classes.",
        ]
    return ["", *lines] if lines else []


def _amounts(build: _Build) -> str:
    """Say how many labels there are: "57 boxes and 25 answers"."""
    answers = build.answer_count
    marks = build.label_count - answers
    schema = build.info.schema
    kinds = {kind for c in schema.classes for kind in c.kinds}
    is_one = len(kinds) == 1 and not schema.relations
    noun = NOUNS[kinds.pop()] if is_one else "marks" if kinds else "labels"
    counted = {f"{{n {noun}}}": marks, "{n answers}": answers}
    return " and ".join(describe({k: n for k, n in counted.items() if n})) or f"no {noun}"


def _ids(schema: LabelSchema) -> Iterator[str]:
    """Say what the ids of questions mean, and of options that are not called like their id."""
    for question in schema.questions:
        yield f"{question.id}: {question.title}"
        for option in question.options:
            if slug(option.name).casefold() != option.id.casefold():
                yield f"    {option.id}: {option.name}"


def _readme(build: _Build) -> str:
    info, chosen = build.info, build.format
    title = f"{info.project}: {info.name}"
    count = sum(build.splits.values())
    lines = [
        title,
        "=" * len(title),
        "",
        f"{count:,} item{'' if count == 1 else 's'} with {_amounts(build)},",
        f"exported from OpenAnnotate on {info.created_at}",
        f"with version {info.schema_version} of the label schema.",
        f"The format is {chosen.name}.",
        *(f"    {name}: {build.splits[name]:,} items" for name in info.splits),
        *_kept_together(build.options),
        *_limits(build),
        "",
        "How to use it",
        "-------------",
        "",
        chosen.how_to_load or chosen.description,
    ]
    if chosen.uses_ids and info.schema.questions:
        lines += [
            "",
            "Questions",
            "---------",
            "",
            "The files call questions and options by their ids. This is what people read:",
            "",
            *_ids(info.schema),
        ]
    if {kind for c in info.schema.classes for kind in c.kinds} - {Kind.SEGMENT, Kind.SPAN}:
        lines += [
            "",
            "Coordinates",
            "-----------",
            "",
            *(_IN_SCANS if build.has_scans else _IN_PICTURES),
        ]
    if info.canary:
        lines += ["", "Canary", "------", "", "This text is in no other data:", info.canary]
    if warnings := describe(build.archive.warnings):
        lines += ["", "What to know", "------------", "", *(f"- {w}" for w in warnings)]
    return "\n".join(lines) + "\n"


# --- Media -------------------------------------------------------------------------------


async def _fetch(uri: str, connection: StorageConnection | None) -> IO[bytes] | None:
    """Return the content of a file wherever it is, or None when it cannot be read."""
    content = tempfile.SpooledTemporaryFile(_IN_MEMORY)  # noqa: SIM115  # the caller closes it
    try:
        if (place := locate(uri, connection)) is not None:
            found = await obstore.get_async(place[0].store, place[1])
            async for chunk in found.stream():
                content.write(chunk)
        else:
            async with (
                net.client(seconds=60, follow_redirects=True) as client,
                client.stream("GET", uri) as response,
            ):
                response.raise_for_status()
                async for chunk in response.aiter_bytes():
                    content.write(chunk)
    except (LookupError, FileNotFoundError, StorageError, httpx.HTTPError):
        content.close()
        return None
    content.seek(0)
    return content


async def _fetch_edf(
    place: dict[str, Any], connection: StorageConnection | None
) -> IO[bytes] | None:
    """Return an EDF. One in a bucket may name the patient. What is copied from there does not."""
    content = await _fetch(place["uri"], connection)
    if content and (start := without_patient(content, keep_date=place["keep_date"])):
        content.seek(0)
        content.write(start)
    if content:
        content.seek(0)
    return content


async def _fetch_scan(
    place: dict[str, Any], connection: StorageConnection | None
) -> IO[bytes] | None:
    """Return a medical image as the path that it gets says, or None when it cannot be read.

    Files in a bucket may name the patient. What is copied from there does not.
    """
    path, uri = place["path"], place["uri"]
    if "onto" in place:
        return await _fetch_onto(place)
    with tempfile.TemporaryDirectory(prefix="oa-export-", ignore_cleanup_errors=True) as name:
        folder = Path(name)
        try:
            origin = await origin_in(place["origin_key"]) if place["origin_key"] else None
            is_nifti = origin is not None and origin.nifti is not None
            if path.endswith(".png") or (path.endswith(".nii.gz") and not is_nifti):
                if origin is None:
                    return None
                found = await obstore.get_async(own().store, place["view_key"])
                copy = bytes(await found.bytes_async())
                if path.endswith(".png"):
                    return io.BytesIO(await asyncio.to_thread(png_of_copy, copy))
                return io.BytesIO(await asyncio.to_thread(nifti_of_copy, copy, origin))
            file = await Source(uri, connection).on_disk(folder)
            if place["media_type"] == "application/json":
                files = await files_in_bucket(file, connection, folder)
                file = await asyncio.to_thread(scans.in_one_file, files, folder)
            else:
                file = await asyncio.to_thread(scans.cleaned, file, folder) or file
        except (LookupError, FileNotFoundError, StorageError, Unreachable, Unreadable):
            return None
        if path.endswith(".gz"):
            with file.open("rb") as plain:
                if plain.read(2) != b"\x1f\x8b":
                    plain.seek(0)
                    return io.BytesIO(await asyncio.to_thread(gzip.compress, plain.read(), 4))
        return file.open("rb")  # it can be read to its end after it is deleted


async def _fetch_onto(place: dict[str, Any]) -> IO[bytes] | None:
    """Return a scan on the voxels of the one that it lies beside, as .nii.gz."""
    try:
        onto = await origin_in(place["onto"])
        copy = await obstore.get_async(own().store, place["view_key"])
        content = bytes(await copy.bytes_async())
    except (LookupError, FileNotFoundError, StorageError):
        return None
    lead = np.array(place["lead"])
    return io.BytesIO(await asyncio.to_thread(nifti_onto, content, lead, onto))


async def _fetch_drive(
    place: dict[str, Any], connection: StorageConnection | None
) -> IO[bytes] | None:
    """Return the ZIP of a drive whose files stay in a bucket, or None when one cannot be read."""
    with tempfile.TemporaryDirectory(prefix="oa-export-", ignore_cleanup_errors=True) as name:
        folder = Path(name)
        try:
            listed = await Source(place["uri"], connection).on_disk(folder)
            path = await drive_in_bucket(listed, connection, folder)
        except (LookupError, FileNotFoundError, StorageError, Unreachable, Unreadable):
            return None
        return path.open("rb")  # it can be read to its end after it is deleted


def _add_drive(archive: Archive, place: dict[str, Any], content: IO[bytes]) -> None:
    """Copy the scans and pictures of a drive to where a format has them, and a single scan too."""
    with tempfile.TemporaryDirectory(prefix="oa-export-") as folder:
        for path, file in with_names(content, place["uri"], place["files"], Path(folder)):
            archive.copy(path, file)


def _add_file(archive: Archive, path: str, content: IO[bytes]) -> None:
    """Copy a file into an export, or the files that are in it.

    A recording of PhysioNet becomes the header and the signals that it was, and a scan the files
    of its slices when the path is that of a folder.
    """
    is_folder = path.endswith("/")
    if not is_folder and not path.endswith(".hea"):
        archive.copy(path, content)
    elif zipfile.is_zipfile(content):
        folder = path.rpartition("/")[0]
        with zipfile.ZipFile(content) as files:
            names = files.namelist()
            # A long recording has headers of its segments as well.
            headers = [name for name in names if name.endswith(".hea")]
            own = path.rpartition("/")[2]
            header = own if own in headers else next(iter(headers), None)
            for name in names:
                with files.open(name) as file:
                    target = path if name == header else f"{folder}/{name}".lstrip("/")
                    archive.copy(target, file)
    else:
        content.seek(0)
        archive.copy(f"{path}0001.dcm" if is_folder else path, content)


def _channel(build: _Build, place: dict[str, Any]) -> str | None:
    """Return where a file goes, now that all series of an export are known, or None for nowhere."""
    if not build.format.joins_series:
        return str(place["path"])
    number = build.writer.number_of(place["series"], is_own=place["is_own"])  # type: ignore[attr-defined]
    return None if number is None else place["path"].replace("_0000.nii", f"_{number:04}.nii")


async def _copy_media(job: Running, build: _Build) -> None:
    """Copy the files of all items into the archive, a few at a time."""
    total = build.media_count
    connections: dict[str, StorageConnection | None] = {}
    build.media.seek(0)
    done, missing = 0, []
    while lines := [line for _ in range(_DOWNLOADS) if (line := build.media.readline())]:
        places = [json.loads(line) for line in lines]
        places = [p | {"path": path} for p in places if (path := _channel(build, p))]
        for place in places:
            if place["dataset_id"] not in connections:
                connections[place["dataset_id"]] = await _connection(place["dataset_id"])
        files = await asyncio.gather(
            *(
                _fetch_scan(p, connections[p["dataset_id"]])
                if "origin_key" in p
                else _fetch_edf(p, connections[p["dataset_id"]])
                if "keep_date" in p
                else _fetch_drive(p, connections[p["dataset_id"]])
                if p.get("is_list")
                else _fetch(p["uri"], connections[p["dataset_id"]])
                for p in places
            )
        )
        for place, content in zip(places, files, strict=True):
            if content is None:
                missing.append(place["path"])
                continue
            with content:
                if "files" in place:
                    await asyncio.to_thread(_add_drive, build.archive, place, content)
                else:
                    await asyncio.to_thread(_add_file, build.archive, place["path"], content)
        done += len(places)
        await job.progress(0.5 + done / total / 2, f"{done:,} of {total:,} files")
    if done and len(missing) == done:
        raise Permanent(
            f"None of the {done:,} files could be read, for example {missing[0]}. "
            "Check that they still exist and that the storage connection works"
        )
    if missing:
        examples = ", ".join(missing[:3])
        message = f"Files that could not be read are missing ({len(missing):,}): {examples}"
        build.archive.warn(message)


async def _connection(dataset_id: str) -> StorageConnection | None:
    async with session() as db:
        query = select(StorageConnection).join(
            Dataset, Dataset.connection_id == StorageConnection.id
        )
        return await db.scalar(query.where(Dataset.id == uuid.UUID(dataset_id)))


# --- Looking before exporting --------------------------------------------------------------

_PREVIEW_TASKS = 1000
_PREVIEW_SCANS = 5  # whose values are read for it
_EXAMPLE = 6000  # characters of a file that are shown
_ROWS, _CELL = 21, 200  # of a workbook, with the names of the columns, and characters of a cell
_READABLE = {".json", ".jsonl", ".txt", ".csv", ".tsv", ".xml", ".yaml", ".conll", ".iob"} | {
    ".rttm",
    ".uem",
    ".ctm",
    ".srt",
    ".vtt",
    ".textgrid",
}


class ExampleFile(Out):
    """The beginning of a file in an export."""

    name: str
    text: str
    is_cut: bool
    rows: list[list[str]] | None = Field(
        None, description="The first rows of a workbook, which has no text"
    )


class ExportPreview(Out):
    """What an export would hold, found by making one of the first tasks."""

    items: int = Field(description="Items in the whole export")
    checked: int = Field(description="Items that the other numbers are about")
    labels: int = Field(description="Everything people said: marks, and answers to questions")
    answers: int = Field(description="How many of the labels are answers to questions")
    empty: int = Field(description="Checked items without any label of the chosen classes")
    splits: dict[str, int] = Field(description="Checked items by split")
    warnings: list[str] = Field(description="What the format cannot hold")
    files: list[ExampleFile]
    file_count: int
    bytes: int = Field(
        description="About how large the download is, judged by the checked items and the files"
    )
    media_bytes: int = Field(description="How large the files of all items are together")
    media_is_here: bool = Field(description="This installation stores all of these files itself")


def _with_classes(schema: LabelSchema, chosen: Collection[str]) -> LabelSchema:
    """Return a schema with only these classes, for the lists of classes that formats write.

    What they belong to stays as a heading, and relations stay that can still have both ends.
    """
    if not chosen:
        return schema
    parents = {c.id: c.parent for c in schema.classes}
    kept: set[str | None] = set(chosen)
    for class_id in chosen:
        above = parents.get(class_id)
        while above not in kept and above is not None:
            kept.add(above)
            above = parents.get(above)
    classes = [
        c if c.id in chosen else c.model_copy(update={"kinds": []})
        for c in schema.classes
        if c.id in kept
    ]
    relations = []
    for relation in schema.relations:
        ends = {
            end: [c for c in getattr(relation, end) if c in chosen] for end in ("source", "target")
        }
        if all(ends[end] or not getattr(relation, end) for end in ends):
            relations.append(relation.model_copy(update=ends))
    return schema.model_copy(update={"classes": classes, "relations": relations})


async def _info(
    db: AsyncSession,
    project: Project,
    version: OntologyVersion,
    name: str,
    options: ExportOptions,
    created_at: str,
) -> ExportInfo:
    tagged = select(Task.id).join(Item, Item.id == Task.item_id)
    tagged = tagged.where(Task.project_id == project.id, Item.tags != [])
    return ExportInfo(
        project=project.name,
        name=name,
        created_at=created_at,
        schema=_with_classes(LabelSchema.model_validate(version.label_schema), options.classes),
        schema_version=version.version,
        splits=[s.name for s in options.splits],
        keep_together=options.keep_together if options.splits else None,
        has_tags=await db.scalar(tagged.limit(1)) is not None,
        talk=_talk(project),
        asked_since=await asked_since(db, version.id),
        leave_out_if=options.leave_out_if,
        min_votes=options.min_votes,
        keep_if=options.keep_if,
        blocks=project.workflow.get("blocks") or {},
        page_edges=options.page_edges,
    )


def _talk(project: Project) -> dict[str, Any] | None:
    """Return how people talk with models, without what says where the models are."""
    talk = talk_of(project)
    if talk is None:
        return None
    return talk.model_dump(mode="json", exclude={"models": {"__all__": {"model_id"}}})


def _first_rows(name: str, workbook: bytes) -> Iterator[ExampleFile]:
    """Yield the beginning of each sheet of a workbook the way it looks to people."""
    book = CalamineWorkbook.from_filelike(io.BytesIO(workbook))
    titles = sheets_of(book)
    for title in titles:
        sheet = book.get_sheet_by_name(title, load_merged_cells=False)
        rows = [
            [str(int(c) if isinstance(c, float) and c.is_integer() else c)[:_CELL] for c in row]
            for row in islice(sheet.iter_rows(), _ROWS)
        ]
        called = name if title == titles[0] else f"{name}, sheet {title}"
        yield ExampleFile(name=called, text="", is_cut=sheet.height > _ROWS, rows=rows)


def _examples(path: Path) -> tuple[list[ExampleFile], int]:
    """Return the beginning of the files that people can read, first those with labels."""
    with zipfile.ZipFile(path) as archive:
        members = [m for m in archive.infolist() if m.filename != "README.txt"]
        readable = [
            m
            for m in members
            if PurePosixPath(m.filename).suffix.lower() in _READABLE and m.file_size
        ]
        # Lists of names and settings say less than what was labeled.
        readable.sort(key=lambda m: m.filename.startswith(("ImageSets", "schema", "export.json")))
        books = [m for m in members if m.filename.endswith(".xlsx")]
        found = [s for m in books for s in _first_rows(m.filename, archive.read(m))]
        kinds = set()
        for member in readable:
            path_ = PurePosixPath(member.filename)
            kind = (path_.suffix, len(path_.parts))
            if kind in kinds or len(kinds) == 3:
                continue
            kinds.add(kind)
            with archive.open(member) as file:
                text = io.TextIOWrapper(file, "utf-8", errors="replace").read(_EXAMPLE + 1)
            found.append(
                ExampleFile(name=member.filename, text=text[:_EXAMPLE], is_cut=len(text) > _EXAMPLE)
            )
        return found, len(members)


async def preview(
    db: AsyncSession, project: Project, chosen: Format, options: ExportOptions
) -> ExportPreview:
    """Export the first tasks to a file nobody gets, and tell what happened."""
    version = await db.get_one(OntologyVersion, project.ontology_version_id)
    info = await _info(db, project, version, "Preview", options, datetime.now(UTC).isoformat())
    where = [*_matching(project.id, options), Task.state.in_(options.states)]
    total = await db.scalar(select(func.count()).select_from(Task).where(*where)) or 0
    assert chosen.writer is not None
    with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryFile() as media:
        path = Path(folder) / "export.zip"
        archive = Archive(path, info.schema)
        writer = chosen.writer(archive, info)
        build = _Build(
            project.id, chosen, options, info, archive, writer, media, Counter(), _Names()
        )
        build.most_values = _PREVIEW_SCANS
        await _write_first(db, build)
        await asyncio.to_thread(build.finish)
        files, count = await asyncio.to_thread(_examples, path)
        size = path.stat().st_size * total / max(build.splits.total(), 1)
    is_here = func.coalesce(func.bool_and(Item.uri.startswith(UPLOADS)), False)
    media = select(func.coalesce(func.sum(Item.size_bytes), 0), is_here)
    media = media.join(Task, Task.item_id == Item.id).where(*where)
    media_bytes, media_is_here = (await db.execute(media)).one()
    if options.include_media:
        size += int(media_bytes)
    return ExportPreview(
        items=total,
        checked=build.splits.total(),
        labels=build.label_count,
        answers=build.answer_count,
        empty=build.empty_count,
        splits={s.name: build.splits[s.name] for s in options.splits},
        warnings=describe(archive.warnings),
        files=files if total else [],
        file_count=count,
        bytes=round(size) if total else 0,
        media_bytes=media_bytes,
        media_is_here=media_is_here,
    )


async def _write_first(db: AsyncSession, build: _Build) -> None:
    """Write the first tasks of an export."""
    async for tasks in _tasks(db, build.project_id, build.options):
        records = await build.read(db, tasks)
        await asyncio.to_thread(build.write, records)
        if build.splits.total() >= _PREVIEW_TASKS or build.label_count >= 4 * _LABELS:
            break


class ReaderPair(Out):
    """How two readers differ: the first one minus the second one, after Bland and Altman."""

    first: str
    second: str
    points: list[tuple[float, float]] = Field(description="The mean of both, and the difference")
    bias: float = Field(description="The mean difference")
    low: float = Field(description="95 of 100 differences are expected between low and high")
    high: float


class ReadersAgree(Out):
    """How far readers agree on one measure of a class."""

    class_id: str
    measure: str = Field(description="length_mm, width_mm, area_mm2 or volume_ml")
    unit: str
    things: int = Field(description="What at least two readers measured")
    readers: int
    correlation: float | None = Field(
        description="The intraclass correlation of single readings, absolute agreement: 1 is the "
        "best. Nothing when all things are equally large"
    )
    low: float | None = Field(description="95 of 100 samples of these things fall above it")
    high: float | None
    same_readers: bool = Field(
        description="Every reader measured everything, so that this is ICC(2,1), else ICC(1,1)"
    )
    pairs: list[ReaderPair]


class ReadersReport(Out):
    """How far readers agree on sizes, from the first tasks of a project."""

    checked: int = Field(description="Items that the numbers are about")
    measures: list[ReadersAgree]


async def readers_report(
    db: AsyncSession, project: Project, options: ExportOptions
) -> ReadersReport:
    """Say how far readers agree on how large things in medical images are."""
    chosen = FORMATS["measurements"]
    options = options.model_copy(update={"all_labels": True})
    version = await db.get_one(OntologyVersion, project.ontology_version_id)
    info = await _info(db, project, version, "Readers", options, datetime.now(UTC).isoformat())
    with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryFile() as media:
        archive = Archive(Path(folder) / "export.zip", info.schema)
        writer = measurements.Writer(archive, info)
        build = _Build(
            project.id, chosen, options, info, archive, writer, media, Counter(), _Names()
        )
        build.most_values = 0
        await _write_first(db, build)
        await asyncio.to_thread(archive.close)
    found = await asyncio.to_thread(agreement, writer.readings, _SIZES)
    return ReadersReport(
        checked=build.splits.total(),
        measures=[ReadersAgree(**asdict(one), unit=MEASURES[one.measure]) for one in found],
    )


_SIZES = ("length_mm", "width_mm", "area_mm2", "volume_ml")


class Fairness(Out):
    """What each part of an export holds, and whether a score on it would say something."""

    seed: int
    parts: list[Part]
    largest: Largest | None = Field(description="The most items that are kept together")
    alike: Alike | None = Field(
        description="Nothing where that cannot be told: without vectors, as for sounds and scans"
    )
    remedy: Remedy | None = Field(description="Only when many are alike, and something helps")


async def settled(db: AsyncSession, project: Project, options: ExportOptions) -> ExportOptions:
    """Return options that say which seed they use."""
    if options.seed is not None:
        return options
    by = options.keep_together
    sizes = await sizes_of(db, _items(project.id, options), by) if by and options.splits else {}
    seed = await seed_for(db, project.id, options.splits, by, sizes)
    return options.model_copy(update={"seed": seed})


async def what_to_keep_together(
    db: AsyncSession, project: Project, options: ExportOptions
) -> list[Choice]:
    """Return what the items of an export share."""
    version = await db.get_one(OntologyVersion, project.ontology_version_id)
    schema = LabelSchema.model_validate(version.label_schema)
    return await choices(db, _items(project.id, options), schema)


async def fairness(db: AsyncSession, project: Project, options: ExportOptions) -> Fairness:
    """Say what is in each part, and how much of what is for checking is known already."""
    items, by, splits = _items(project.id, options), options.keep_together, options.splits
    sizes = await sizes_of(db, items, by) if by else {}
    seed = options.seed
    if seed is None:
        seed = await seed_for(db, project.id, splits, by, sizes)
    found = Fairness(
        seed=seed,
        parts=await counts(db, items, splits, seed, by),
        largest=largest(sizes),
        alike=None,
        remedy=None,
    )
    if look := await look_at(db, items):
        shared = (await look.groups(db, [by]))[0] if by else [None] * len(look.ids)
        found.alike = await asyncio.to_thread(look.alike, look.checking(splits, seed, shared))
        if found.alike.is_much:
            offered = await what_to_keep_together(db, project, options)
            found.remedy = await remedy(db, look, found.alike, splits, offered)
    return found


# --- The job -----------------------------------------------------------------------------


async def _write_labels(job: Running, build: _Build) -> int:
    """Write all items. Returns how many there are."""
    share = 0.5 if build.options.include_media else 1
    done = 0
    async with session() as db:
        await db.connection(execution_options={"isolation_level": "REPEATABLE READ"})
        where = _matching(build.project_id, build.options)
        count = select(func.count()).select_from(Task)
        total = await db.scalar(count.where(*where, Task.state.in_(build.options.states))) or 0
        async for tasks in _tasks(db, build.project_id, build.options):
            records = await build.read(db, tasks)
            await asyncio.to_thread(build.write, records)
            done += len(tasks)
            await job.progress(done / max(total, 1) * share, f"{done:,} of {total:,} items")
    return done


def _measure(path: Path) -> tuple[int, str]:
    with path.open("rb") as file:
        return path.stat().st_size, hashlib.file_digest(file, "sha256").hexdigest()


def file_key(project: Project, export: Export) -> str:
    """Return where the file of an export goes, which is the same when the job runs again.

    People download it with this name, so it says which project it is of.
    """
    name = safe_name(f"{project.name} {export.name}".replace("/", "-")).replace(" ", "-")
    name = name.encode()[:200].decode(errors="ignore")  # disks take 255 bytes
    return f"{project.org_id}/{project.id}/exports/{export.id.hex}/{name}.zip"


async def _since(db: AsyncSession, project_id: uuid.UUID, time: datetime | None) -> str | None:
    """Name the export that was made at a time, or else the time."""
    if time is None:
        return None
    query = select(Export.name).where(Export.project_id == project_id, Export.created_at == time)
    name = await db.scalar(query.limit(1))
    said = time.isoformat(timespec="seconds")
    return f"the export {name} of {said}" if name else said


@handler("labels.export")
async def make_export(job: Running) -> dict[str, Any] | None:
    """Make the file of an export."""
    async with session() as db:
        export = await db.get(Export, uuid.UUID(job.payload["export_id"]))
        if export is None or export.file_key:
            return None  # it was deleted, or an earlier run finished it
        project = await db.get_one(Project, export.project_id)
        version = await db.get_one(OntologyVersion, export.ontology_version_id)
        chosen, options = FORMATS[export.format], ExportOptions.model_validate(export.options)
        since = await _since(db, project.id, options.finished_since)
        created_at = export.created_at.isoformat(timespec="seconds")
        info = await _info(db, project, version, export.name, options, created_at)
    info = replace(info, canary=export.canary, since=since)
    assert chosen.writer is not None
    with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryFile() as media:
        path = Path(folder) / "export.zip"
        archive = Archive(path, info.schema)
        writer = chosen.writer(archive, info)
        build = _Build(
            project.id, chosen, options, info, archive, writer, media, Counter(), _Names()
        )
        count = await _write_labels(job, build)
        if options.include_media:
            await _copy_media(job, build)
        await asyncio.to_thread(build.finish)
        size, checksum = await asyncio.to_thread(_measure, path)
        key = file_key(project, export)
        await obstore.put_async(own().store, key, path, **writing())
    result = {
        "file_key": key,
        "size_bytes": size,
        "checksum": checksum,
        "task_count": count,
        "annotation_count": build.label_count,
        "warnings": describe(archive.warnings),
    }
    async with session() as db:
        saved = await db.scalar(
            update(Export).where(Export.id == export.id).values(**result).returning(Export.id)
        )
        if saved is None:  # somebody deleted it while it was made
            await delete_files([key])
            return None
        payload = {
            "project_id": str(project.id),
            "export_id": str(export.id),
            "name": export.name,
            "format": export.format,
            "task_count": count,
            "annotation_count": build.label_count,
        }
        await emit(db, "export.ready", payload, org_id=project.org_id, project_id=project.id)
        await db.commit()
    # What the list of exports shows has its place in the export, except the answers.
    found = {"items": count, "labels": build.label_count, "answers": build.answer_count}
    return {"export_id": str(export.id)} | found
