"""Which scans are of the same patient, so that people see all of them while they label one.

The job "dataset.patients" runs once new scans are ready, and when somebody asks for it. It gives
each scan the others beside it (Item.beside), with names that people know, such as "FLAIR" or "CT":

    DICOM    series of one patient that share the study or the frame of reference. Public
             collections often give every series its own study, so MR series of one day count too
    NIfTI    files whose names say it: case_0000 and case_0001 as nnU-Net calls its channels, or
             case_t1, case_t1ce, case_t2 and case_flair as in BraTS

In the metadata of each scan it notes series_name, which people choose by what to label, and
days_since_first_scan, which it counts from the earliest scan of the patient in the dataset. What
people wrote there or beside an item stays as it is.
"""

import asyncio
import json
import re
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import PurePosixPath
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.db import session
from openannotate_server.labels import Modality
from openannotate_server.media import nifti
from openannotate_server.models import Dataset, Item, ItemState, Job, JobState
from openannotate_server.queue import Running, enqueue, handler
from openannotate_server.voxels import Origin, origin_in

LINK = "dataset.patients"
_AFTER, _AT_MOST_AFTER = timedelta(seconds=5), timedelta(minutes=1)
_MOST = 16  # beside one scan, as in items.ItemIn
_AT_ONCE = 32  # origins that are read together
_TOGETHER = 1000  # items that change in one statement

SERIES_NAME, DAYS = "series_name", "days_since_first_scan"

CONTRAST = "T1 with contrast"
# What files and folders of scans are called, in the order in which people list them.
_SPELLINGS = {
    "T1": {"t1", "t1n", "t1w", "t1pre", "mprage", "spgr", "bravo"},
    CONTRAST: {"t1c", "t1ce", "t1gd", "t1gad", "t1post", "t1km", "t1cw", "t1wce", "t1contrast"},
    "T2": {"t2", "t2w"},
    "FLAIR": {"flair", "t2f", "t2flair"},
    "PD": {"pd", "pdw"},
    "DWI": {"dwi", "diff", "diffusion", "mddw"},
    "ADC": {"adc"},
    "SWI": {"swi", "swan"},
    "Perfusion": {"perf", "dsc", "dce", "cbv", "rcbv"},
    "CT": {"ct", "ctres"},
    "PET": {"pet", "pt", "suv"},
}
_NAMES = {word: name for name, words in _SPELLINGS.items() for word in words}
_ORDER = list(_SPELLINGS)
_WITH_CONTRAST = re.compile(r"\b(post|gd|gad|ce|km|contrast)\b|\+ ?c\b")
_NOT_CORRECTED = re.compile(r"\b(nac|no ?ac|uncorrected|non ?ac)\b")
_CHANNEL = re.compile(r"_(\d{4})$")
_CHANNEL_FOLDER = re.compile(r"^images(t[rs])?$", re.I)


@dataclass
class _Series:
    """A scan of a patient, with what tells which others belong to it."""

    id: uuid.UUID
    key: str
    meta: dict[str, Any]
    beside: list[dict[str, Any]]
    origin_key: str | None
    name: str = ""
    study: str = ""
    frame: str | None = None
    day: int | None = None
    others: list["_Series"] = field(default_factory=list)


async def link_soon(
    db: AsyncSession, dataset: Dataset, *, by: uuid.UUID | None = None, everything: bool = False
) -> Job:
    """Have the scans of a dataset linked, once no more of them come. The caller commits.

    Args:
        db: The session.
        dataset: Where the scans are.
        by: Who asked for it. It then starts at once.
        everything: Look at scans again that were looked at before.
    """
    await db.refresh(dataset, ["item_count"], with_for_update={"key_share": True})
    now, payload = datetime.now(UTC), {"dataset_id": str(dataset.id), "everything": everything}
    job = await db.scalar(
        select(Job).where(
            Job.org_id == dataset.org_id,
            Job.kind == LINK,
            Job.state == JobState.QUEUED,
            Job.payload == payload,
        )
    )
    if job is None:
        # Somebody waits for it, and it is done long before the files of other datasets are read.
        job = enqueue(db, LINK, payload, org_id=dataset.org_id, created_by=by, priority=15)
    if by is None:
        job.run_at = min(now + _AFTER, (job.created_at or now) + _AT_MOST_AFTER)
    return job


@handler(LINK)
async def link(job: Running) -> dict[str, Any]:
    """Give the scans of each patient the others beside them."""
    dataset_id = uuid.UUID(job.payload["dataset_id"])
    async with session() as db:
        rows = await db.execute(
            select(Item.id, Item.key, Item.meta, Item.beside, Item.origin_key)
            .where(
                Item.dataset_id == dataset_id,
                Item.modality == Modality.VOLUME,
                Item.state == ItemState.READY,
                Item.frame_count > 1,
                Item.fps.is_(None),  # a loop has no place in the patient
            )
            .order_by(Item.key)
        )
        found = [_Series(r.id, r.key, r.meta, r.beside or [], r.origin_key) for r in rows]
    in_dicom = [s for s in found if s.meta.get("series_uid")]
    others = [s for s in found if not s.meta.get("series_uid")]
    wanted = in_dicom
    if not job.payload.get("everything"):
        # A new scan changes what is known of its own patient only.
        new = {s.meta.get("patient") for s in in_dicom if SERIES_NAME not in s.meta}
        wanted = [s for s in in_dicom if s.meta.get("patient") in new]
    await _read_origins(job, wanted)
    groups = [*_of_patients(wanted), *by_names(others)]
    days = _days(wanted)
    changes = [change for group in groups for change in _changes(group, days)]
    await _write(changes)
    return {
        "scans": len(found),
        "linked": sum(bool(s.others) for g in groups for s in g),
        "patients": sum(len(g) > 1 for g in groups),
    }


async def _read_origins(job: Running, series: Sequence[_Series]) -> None:
    """Read from the files next to the scans which study they are of, and when it was."""

    async def one(of: _Series) -> None:
        if of.origin_key and (came := (await origin_in(of.origin_key)).dicom):
            of.study, of.frame, of.day = came.study, came.frame_of_reference, came.day

    for start in range(0, len(series), _AT_ONCE):
        await asyncio.gather(*(one(s) for s in series[start : start + _AT_ONCE]))
        if start % (32 * _AT_ONCE) == 0:
            await job.progress(start / len(series), f"{start:,} of {len(series):,} scans")


# --- Which belong together ---------------------------------------------------------------


def _of_patients(series: Iterable[_Series]) -> Iterator[list[_Series]]:
    """Yield the DICOM series that belong together. Without a patient, the study tells."""
    by_patient: dict[str, list[_Series]] = defaultdict(list)
    for one in series:
        by_patient[str(one.meta.get("patient") or f"study {one.study}")].append(one)
    for group in by_patient.values():
        joined: list[list[_Series]] = []
        for one in group:
            mine = [g for g in joined if any(_are_together(one, other) for other in g)]
            joined = [g for g in joined if g not in mine]
            joined.append([*(s for g in mine for s in g), one])
        for together in joined:
            _name(together)
            yield together


def _are_together(a: _Series, b: _Series) -> bool:
    if (a.study and a.study == b.study) or (a.frame and a.frame == b.frame):
        return True
    is_mr = a.meta.get("scan") == b.meta.get("scan") == "MR"
    return is_mr and a.day is not None and a.day == b.day


def _name(group: list[_Series]) -> None:
    """Give DICOM series names that people know, and that differ."""
    names = {s.id: s.meta.get(SERIES_NAME) or name_of(s.meta) for s in group}
    for series in group:
        name = names[series.id]
        if sum(n == name for n in names.values()) > 1 and (said := series.meta.get("series")):
            name = f"{name} ({said})"
        series.name = _unlike(name, {s.name for s in group})


def _unlike(name: str, taken: set[str]) -> str:
    """Return a name that none of the others has."""
    name = name[:90]
    n = 1
    while (found := name if n == 1 else f"{name} {n}") in taken:
        n += 1
    return found


def name_of(meta: dict[str, Any]) -> str:
    """Return what people call a DICOM series, from what it says about how it was made."""
    kind, said = str(meta.get("scan") or "Scan"), str(meta.get("series") or "").lower()
    if kind == "PET" and _NOT_CORRECTED.search(said.replace("_", " ")):
        return "PET without correction"
    if kind != "MR":
        return kind
    words = re.split(r"[^a-z0-9]+", said)
    there = {_NAMES[w] for w in words if w in _NAMES} - {"CT", "PET"}
    if not there:
        return "MR"
    # A FLAIR is a T2, and is called t2_flair. What says more wins.
    name = max(there, key=_ORDER.index) if there != {"T1", "T2"} else "T2"
    has_contrast = _WITH_CONTRAST.search(said.replace("_", " ")) or meta.get("contrast")
    return CONTRAST if name == "T1" and has_contrast else name


def by_names(series: Iterable[_Series]) -> list[list[_Series]]:
    """Return the NIfTI files that belong together, with a name for each."""
    channels: dict[str, list[_Series]] = defaultdict(list)
    sequences: dict[str, list[_Series]] = defaultdict(list)
    for one in series:
        at = PurePosixPath(one.key)
        stem = re.sub(r"\.nii(\.gz)?$", "", at.name, flags=re.I)
        if number := _CHANNEL.search(stem):
            one.name = str(one.meta.get(SERIES_NAME) or "")
            if not one.name:
                is_ct = one.meta.get("scan") == "CT"
                one.name = "CT" if is_ct else f"Channel {int(number[1])}"
            channels[str(at.parent / stem[: number.start()])].append(one)
        elif parts := _sequence_in(stem):
            case, name = parts
            one.name = str(one.meta.get(SERIES_NAME) or name)
            sequences[str(at.parent / case)].append(one)
    return [*_cases(channels), *(g for g in sequences.values() if _differ(g))]


def _differ(group: list[_Series]) -> bool:
    return 1 < len(group) == len({s.name for s in group})


def _cases(channels: dict[str, list[_Series]]) -> Iterator[list[_Series]]:
    """Yield files that are channels of a case, and not scan_0001 and scan_0002 of two patients."""
    numbered = [g for g in channels.values() if len(g) > 1]
    folders = Counter(PurePosixPath(g[0].key).parent for g in numbered)
    for group in numbered:
        folder = PurePosixPath(group[0].key).parent
        is_known = _CHANNEL_FOLDER.match(folder.name) or folders[folder] > 1
        begins = any("_0000.nii" in s.key.lower() for s in group)
        if begins and is_known and len(group) <= _MOST:
            for n, one in enumerate(group):
                one.name = _unlike(one.name, {s.name for s in group[:n]})
            yield group


def _sequence_in(stem: str) -> tuple[str, str] | None:
    """Return what is left of a file name without the name of its sequence, and that one."""
    parts = re.split(r"([_. -])", stem)
    for n in range(len(parts) - 1, -1, -2):
        if name := _NAMES.get(parts[n].lower()):
            rest = "".join(parts[: max(n - 1, 0)] + parts[n + 1 :])
            if name == "T1" and "ce-gadolinium" in stem.lower():  # as BIDS says it
                name, rest = CONTRAST, re.sub(r"_ce-gadolinium", "", rest, flags=re.I)
            return rest, name
    return None


# --- What changes ------------------------------------------------------------------------


def _changes(
    group: list[_Series], days: dict[uuid.UUID, int]
) -> Iterator[tuple[_Series, dict[str, Any]]]:
    """Yield what is new about the scans of a group. What people gave them stays."""

    def place(other: _Series, of: _Series) -> tuple[bool, int, str]:
        base = other.name.split(" (")[0]
        known = _ORDER.index(base) if base in _ORDER else len(_ORDER)
        return other.frame != of.frame, known, other.name

    for series in group:
        about: dict[str, Any] = {}
        if series.name and SERIES_NAME not in series.meta:
            about[SERIES_NAME] = series.name
        if series.meta.get(DAYS) != (day := days.get(series.id)) and day is not None:
            about[DAYS] = day
        new: dict[str, Any] = {"metadata": about} if about else {}
        series.others = sorted(
            (s for s in group if s is not series), key=lambda s: place(s, series)
        )
        there = {b.get("key") for b in series.beside}
        names = {b["name"] for b in series.beside}
        more = []
        for other in series.others:
            if other.key not in there and len(series.beside) + len(more) < _MOST:
                more.append({"name": _unlike(other.name, names), "key": other.key})
                names.add(more[-1]["name"])
        if more:
            new["beside"] = [*series.beside, *more]
        if new:
            yield series, new


def _days(series: Iterable[_Series]) -> dict[uuid.UUID, int]:
    """Return how many days after the first scan of its patient each one was made."""
    by_patient: dict[str, list[_Series]] = defaultdict(list)
    for one in series:
        if one.day is not None and (patient := one.meta.get("patient")):
            by_patient[str(patient)].append(one)
    found = {}
    for group in by_patient.values():
        first = min(s.day for s in group if s.day is not None)
        found |= {s.id: s.day - first for s in group if s.day is not None}
    return found


async def _write(changes: Sequence[tuple[_Series, dict[str, Any]]]) -> None:
    """Change the items, unless somebody gave them something else beside them in the meantime."""
    for start in range(0, len(changes), _TOGETHER):
        rows = [
            {
                "id": str(series.id),
                "metadata": new.get("metadata", {}),
                "beside": new.get("beside"),
                "old": series.beside,
            }
            for series, new in changes[start : start + _TOGETHER]
        ]
        async with session() as db:
            await db.execute(_CHANGE, {"rows": json.dumps(rows)})
            await db.commit()


_CHANGE = text("""
    UPDATE items SET metadata = items.metadata || new.metadata, updated_at = now(),
        beside = CASE WHEN new.beside IS NOT NULL
            AND coalesce(items.beside, '[]') = new.old THEN new.beside ELSE items.beside END
    FROM jsonb_to_recordset(CAST(:rows AS jsonb))
        AS new(id uuid, metadata jsonb, beside jsonb, old jsonb)
    WHERE items.id = new.id AND items.state = 'ready'
""")


def are_placed(a: Origin, b: Origin) -> bool:
    """Return whether the same millimeters mean the same place in two scans."""
    if not a.matrix or not b.matrix:
        return False
    if a.dicom and b.dicom:
        return bool(a.dicom.frame_of_reference) and (
            a.dicom.frame_of_reference == b.dicom.frame_of_reference
        )
    is_same_grid = a.matrix == b.matrix and (a.width, a.height, a.slices) == (
        *(b.width, b.height, b.slices),
    )
    return is_same_grid or (_knows_place(a) and _knows_place(b))


def _knows_place(origin: Origin) -> bool:
    return origin.nifti is None or nifti.parse(origin.nifti.header_bytes).knows_place
