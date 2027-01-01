"""NIfTI: a scan whose voxels are the numbers of classes, which lies exactly on the original.

An export is laid out as nnU-Net wants its data, which most programs that train on scans read or
come close to. Files are read in that layout, in that of the Medical Segmentation Decathlon, as
TotalSegmentator writes them (a file for each class in a folder for each scan), and alone.
"""

import csv
import re
from collections import defaultdict
from collections.abc import Callable, Iterator, Sequence
from functools import cached_property, partial
from itertools import chain
from pathlib import PurePosixPath
from typing import IO, Any, cast

import numpy as np
from numpy.typing import NDArray

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    AREAS,
    csv_row,
    drawn,
    drop_attributes,
    leave_out,
    warn_about_canary,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.media import nifti
from openannotate_server.media.files import Unreadable
from openannotate_server.voxels import Matrix, Origin, Part, Region

_ENDINGS = (".nii", ".nii.gz")
_CHANNELS = {"CT": "CT", "MR": "MRI", "PT": "PET", "US": "Ultrasound"}
_TEST = "test"


def case_of(record: Record) -> str:
    """Return what the files of an item are called. nnU-Net wants all of them in one folder."""
    return re.sub(r"[\s/]+", "_", re.sub(r"\.(nii(\.gz)?|dcm|zip)$", "", record.name))


def _folder(kind: str, record: Record) -> str:
    return f"{kind}{'Ts' if record.split == _TEST else 'Tr'}"


def write(origin: Origin, slices: NDArray[Any]) -> bytes:
    """Return numbers [slice, row, column] as a file that lies where that of the item does."""
    if origin.nifti:
        header = origin.nifti.header_bytes
    else:
        matrix = origin.to_patient if origin.matrix else None
        header = nifti.new_header((origin.width, origin.height, origin.slices), matrix)
    return nifti.packed(header, origin.as_in_file(slices))


# --- Writing -----------------------------------------------------------------------------


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive, self._info = archive, info
        classes = [c for c in info.schema.markable if AREAS & set(c.kinds)]
        self._names = unique_names(classes)
        self._numbers = {c.id: n for n, c in enumerate(classes, 1)}
        self._type = np.uint8 if len(classes) < 256 else np.uint16
        self._cases = archive.open("cases.csv")
        self._cases.write(csv_row(["case", "item", "split", "overlaps"]))
        self._splits: dict[str, list[str]] = defaultdict(list)
        self._series: list[tuple[str, Sequence[str]]] = []  # of each case, and those beside it

    def add(self, record: Record) -> None:
        item = record.item
        if item.origin is None:
            if record.labels:
                self._archive.leave_out(
                    "Left out the labels of {n scans} that are not ready yet", len(record.labels)
                )
            return
        case = case_of(record)
        labels = []
        for label in record.labels:
            if label.kind in AREAS and label.class_id in self._numbers:
                drop_attributes(self._archive, label)
                labels.append(label)
            else:
                leave_out(self._archive, label.kind)
        numbers, overlap = self._drawn(item.origin, labels)
        path = f"{_folder('labels', record)}/{case}.nii.gz"
        self._archive.write(path, write(item.origin, numbers))
        if overlap:
            self._archive.warn(
                "Wrote a file for each class in classes/ as well for {n scans} with labels that "
                "overlap"
            )
            self._write_classes(case, item.origin, labels)
        self._cases.write(csv_row([case, item.key, record.split or "", str(overlap).lower()]))
        self._splits[record.split or ""].append(case)
        kind = str(item.metadata.get("scan") or "")
        name = item.series_name or _CHANNELS.get(kind, kind or "Scan")
        self._series.append((name, item.others))

    def _drawn(self, origin: Origin, labels: Sequence[ExportLabel]) -> tuple[NDArray[Any], bool]:
        """Return the number of the class at every voxel, and whether some have several."""
        numbers = np.zeros((origin.slices, origin.height, origin.width), self._type)
        overlap = False
        for label in labels:
            number = self._numbers[label.class_id]
            if label.kind is Kind.BBOX:
                self._archive.warn("Filled {n boxes}, as every voxel has a class")
            for n, area in drawn(label, (origin.height, origin.width), origin.slices):
                under = numbers[n][area]
                overlap = overlap or bool(((under != 0) & (under != number)).any())
                numbers[n][area] = number
        return numbers, overlap

    def _write_classes(self, case: str, origin: Origin, labels: Sequence[ExportLabel]) -> None:
        for class_id in dict.fromkeys(x.class_id for x in labels):
            voxels = np.zeros((origin.slices, origin.height, origin.width), np.uint8)
            for label in labels:
                if label.class_id == class_id:
                    for n, area in drawn(label, (origin.height, origin.width), origin.slices):
                        voxels[n][area] = 1
            name = re.sub(r"[\s/\\:]+", "_", self._names[class_id])
            self._archive.write(f"classes/{case}/{name}.nii.gz", write(origin, voxels))

    @cached_property
    def _channels(self) -> list[str]:
        """The series that all cases have, as nnU-Net needs the same ones in each."""
        if not self._series:
            return ["Scan"]
        shared = set.intersection(*({name, *others} for name, others in self._series))
        labeled = {name for name, _ in self._series}
        if labeled <= shared:
            return [name for name in dict.fromkeys(chain(*self._in_order())) if name in shared]
        return [" or ".join(sorted(labeled))]

    def _in_order(self) -> Iterator[Sequence[str]]:
        name, others = self._series[0]
        yield [name]
        yield others

    def number_of(self, series: str | None, *, is_own: bool) -> int | None:
        """Return the channel of a series, or None when not every case has it. See Format."""
        if series in self._channels:
            return self._channels.index(series)
        return 0 if is_own else None

    def _tell_left_out(self) -> None:
        there = {name for own, others in self._series for name in (own, *others)}
        if len(self._channels) == 1 and self._channels[0] not in there:
            there -= {own for own, _ in self._series}
        for name in sorted(there - set(self._channels)):
            for own, others in self._series:
                if name not in (own, *others):
                    self._archive.warn(
                        f"Left out the series {name}, as {{n scans}} have none beside them"
                    )

    def finish(self) -> None:
        self._tell_left_out()
        trained = [c for split, cases in self._splits.items() if split != _TEST for c in cases]
        about = {
            "name": self._info.project,
            "channel_names": {str(n): name for n, name in enumerate(self._channels)},
            "labels": {"background": 0} | {self._names[c]: n for c, n in self._numbers.items()},
            "numTraining": len(trained),
            "file_ending": ".nii.gz",
        }
        self._archive.write("dataset.json", about)
        if checked := self._splits.get("val"):
            learned = [c for c in trained if c not in set(checked)]
            self._archive.write("splits_final.json", [{"train": learned, "val": checked}])


# --- Reading -----------------------------------------------------------------------------

_SCAN_NAMES = re.compile(r"^(ct|cta|mri?|pet|image|img|scan|volume|t1|t1c|t1ce|t2|flair)$", re.I)
_SCAN_FOLDERS = re.compile(r"^(images?(t[rs])?|imgs?|scans?|volumes?)$", re.I)
_MAP_FOLDERS = re.compile(r"^(labels?(t[rs])?|masks?|annotations?|ground.?truth)$", re.I)
_LABEL_NAMES = re.compile(r"[_.-](labels?|masks?|seg|segs|segmentations?|gt)$", re.I)


def _bare(name: str) -> str:
    """Return the name of a file without its folders and its ending."""
    return re.sub(r"\.nii(\.gz)?$", "", PurePosixPath(name).name, flags=re.I)


def _is_scan(name: str) -> bool:
    folders = PurePosixPath(name).parts[:-1]
    # The number at the end is the channel of a scan for nnU-Net, whose labels have none.
    return bool(
        any(_SCAN_FOLDERS.match(f) for f in folders)
        or _SCAN_NAMES.match(_bare(name))
        or (_bare(name).endswith("_0000") and not any(_MAP_FOLDERS.match(f) for f in folders))
    )


def _of_classes(files: Sequence[str]) -> dict[str, list[str]]:
    """Return the files that are the mask of one class each, by the scan they are about.

    They are in a folder for the scan, or in one called "segmentations" in it. Files whose names
    repeat that of their folder are label maps, as in BraTS.
    """
    by_folder: dict[PurePosixPath, list[str]] = defaultdict(list)
    for name in files:
        by_folder[PurePosixPath(name).parent].append(name)
    found = {}
    for folder, names in by_folder.items():
        if folder.name.lower() == "segmentations" and folder.parent.name:
            found[str(folder.parent)] = names
        elif folder.parent.name == "classes":
            found[folder.name] = names
        elif folder.name and not _MAP_FOLDERS.match(folder.name) and len(names) > 1:
            bare = [_bare(n) for n in names]
            if not any(_LABEL_NAMES.search(b) or b.startswith(folder.name) for b in bare):
                found[str(folder)] = names
    return found


def _numbers_of(source: Source) -> dict[str, list[int]]:
    """Return the numbers that each class has, from the dataset.json of nnU-Net or the MSD."""
    for name in source.files("dataset.json"):
        about = source.json(name)
        labels = about.get("labels") if isinstance(about, dict) else None
        if not isinstance(labels, dict):
            continue
        found = {}
        for key, value in labels.items():
            if isinstance(value, str):  # {"1": "liver"} in the Decathlon
                found[value] = [int(key)]
            else:  # {"liver": 1}, or {"whole tumor": [1, 2, 3]}
                found[key] = [int(v) for v in (value if isinstance(value, list) else [value])]
        return {n: values for n, values in found.items() if n.lower() != "background"}
    return {}


class _Loaded:
    """Opens the label maps of a source, and keeps the last one, as several labels are in it."""

    def __init__(self, source: Source) -> None:
        self._source = source
        self._name: str | None = None
        self._last: tuple[nifti.Header, NDArray[np.uint16], dict[int, str]] | None = None

    def get(self, name: str) -> tuple[nifti.Header, NDArray[np.uint16], dict[int, str]]:
        if self._last is None or self._name != name:
            self._last = None
            try:
                with self._source.open(name) as file:
                    self._last = nifti.label_map(cast(IO[bytes], file))
            except Unreadable as exc:
                raise ValueError(f"{name} {exc}") from exc
            self._name = name
        return self._last


def _part(loaded: _Loaded, name: str, numbers: Sequence[int]) -> Iterator[Part]:
    header, voxels, _ = loaded.get(name)
    matrix: Matrix | None = header.matrix if header.knows_place else None
    yield Part(np.isin(voxels, numbers) if len(numbers) > 1 else voxels == numbers[0], matrix)


def _region(loaded: _Loaded, class_name: str, file: str, numbers: Sequence[int]) -> ImportLabel:
    parts: Callable[[], Iterator[Part]] = partial(_part, loaded, file, numbers)
    return ImportLabel(class_name, Kind.MASK, {}, region=Region(parts))


def _read(source: Source) -> Iterator[ImportItem]:
    files = [n for n in source.files(*_ENDINGS) if not _is_scan(n)]
    if not files:
        raise ValueError("there is no .nii or .nii.gz file with labels in it")
    keys = _keys_of(source)
    loaded = _Loaded(source)
    single = _of_classes(files)
    # Where labels overlap, our own exports have both, and the files of single classes say more.
    done = {n for names in single.values() for n in names}
    for key, names in single.items():
        labels = []
        for name in names:
            if loaded.get(name)[1].any():
                _, voxels, _ = loaded.get(name)
                numbers = [int(v) for v in np.unique(voxels) if v]
                labels.append(_region(loaded, _bare(name), name, numbers))
        yield ImportItem(keys.get(key, key), labels)
    names_of = _numbers_of(source)
    source.classes |= dict.fromkeys(names_of)
    for name in files:
        case = _LABEL_NAMES.sub("", _bare(name))
        if name in done or case in single:
            continue
        _, voxels, own_names = loaded.get(name)
        there = {int(v) for v in np.unique(voxels) if v}
        known = names_of or {own_names[n]: [n] for n in there if n in own_names}
        known = {c: hits for c, values in known.items() if (hits := sorted(there & set(values)))}
        for number in sorted(there.difference(*known.values())):
            known[str(number)] = [number]  # people say which class that is
        labels = [_region(loaded, c, name, values) for c, values in known.items()]
        folder = PurePosixPath(name).parent
        yield ImportItem(keys.get(case) or str(folder / case), labels)


def _keys_of(source: Source) -> dict[str, str]:
    """Return the items of an export of ours by what their files are called."""
    found = {}
    for name in source.files("cases.csv"):
        for row in csv.DictReader(source.lines(name)):
            if row.get("case") and row.get("item"):
                found[row["case"]] = row["item"]
    return found


register(
    Format(
        id="nifti",
        name="NIfTI masks",
        description="For organs and lesions in scans: every voxel has the number of its class, in "
        "the shape and place of the original.",
        modalities=frozenset({Modality.VOLUME}),
        kinds=AREAS,
        writer=_Writer,
        reader=_read,
        joins_series=True,
        media_path=lambda r: f"{_folder('images', r)}/{case_of(r)}_0000.nii.gz",
        how_to_load=(
            "The folders are those of nnU-Net: labelsTr/ has a file for each scan, labelsTs/\n"
            "those of the split called test. Each voxel has the number of a class, which\n"
            "dataset.json explains, or 0. The files have the shape, the order and the place of\n"
            "the scan, so they fit on it in every program. cases.csv says which file belongs to\n"
            "which item.\n\n"
            "With the files of the scans, imagesTr/ has all series of a patient that every case\n"
            "has: _0000 is the first channel in dataset.json, _0001 the second. All of them are\n"
            "on the voxels of the one that was labeled, so the values of the others were mixed\n"
            "from their neighbors.\n\n"
            "Where classes overlap, the one that was labeled last is on top. classes/ then has a\n"
            "file for each class as well, in which nothing is hidden. Several objects of one\n"
            "class are one area here; DICOM SEG and OpenAnnotate JSON Lines keep them apart.\n\n"
            "    import nibabel\n"
            '    numbers = nibabel.load("labelsTr/case.nii.gz").get_fdata()'
        ),
    )
)
