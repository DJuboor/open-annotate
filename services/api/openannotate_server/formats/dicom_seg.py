"""DICOM segmentations: masks that hospital systems show on the pictures they were drawn on.

Every label is a segment of its own, with a code for what it shows, and says for each slice which
picture of the original series it belongs to. The ids of the study, the series and the pictures
are those of the original, so an archive files the masks with the patient they are about, although
nobody here knows who that is.
"""

import datetime
import io
import re
import uuid
from collections import defaultdict
from collections.abc import Collection, Iterator, Sequence
from functools import partial
from typing import Any

import numpy as np
from numpy.typing import NDArray
from pydicom import dcmread, dcmwrite
from pydicom.datadict import tag_for_keyword
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.errors import InvalidDicomError
from pydicom.pixels import pack_bits, pixel_array
from pydicom.uid import ExplicitVRLittleEndian, SegmentationStorage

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
    drawn,
    drop_attributes,
    leave_out,
    warn_about_canary,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.formats.nifti import case_of
from openannotate_server.labels import Kind, Modality
from openannotate_server.media import dicom
from openannotate_server.voxels import DicomOrigin, Matrix, Origin, Part, Region

_MAKER = "OpenAnnotate"
_OWN_CODES = "99OPENANNOTATE"
Code = tuple[str, str, str]  # the code, the list it is from, and what it means
_SEGMENTED: Code = ("113076", "DCM", "Segmentation")
_SOURCE: Code = ("121322", "DCM", "Source image for image processing operation")
_NORMAL: Code = ("91723000", "SCT", "Anatomical Structure")
_CHANGED: Code = ("49755003", "SCT", "Morphologically Abnormal Structure")
_SIDES: dict[str, Code] = {
    "left": ("7771000", "SCT", "Left"),
    "right": ("24028007", "SCT", "Right"),
}
# What people call things, where the terminology has another word.
_WORDS = {
    "tumor": "Neoplasm",
    "tumour": "Neoplasm",
    "metastases": "Metastasis",
    "cancer": "Neoplasm",
    "bleeding": "Hemorrhage",
    "oedema": "Edema",
    "oesophagus": "Esophagus",
    "adrenal": "AdrenalGland",
    "urinary bladder": "Bladder",
    "vessel": "BloodVessel",
}
_ABNORMAL = re.compile(
    "lesion|tumou?r|neoplasm|mass|nodule|cyst|metasta|cancer|carcinoma|edema|necrosis|hemorrhage"
    "|bleeding|infarct|effusion|pneumothorax|consolidation|opacity|fracture|abscess|polyp"
)


def code_of(name: str) -> tuple[Code, Code, Code | None]:
    """Return the category of a thing, its code, and the side of the body when the name has it.

    What SNOMED CT has no word for gets a code of our own, as DICOM has it.
    """
    from pydicom.sr import codes  # 130 MB, and most processes never need them

    words = re.findall(r"[a-z0-9]+", name.lower())
    side = next((_SIDES[w] for w in words if w in _SIDES), None)
    plain = " ".join(w for w in words if w not in _SIDES)
    category = _CHANGED if _ABNORMAL.search(plain) else _NORMAL
    for spelling in (plain, plain.removesuffix("s")):
        keyword = _WORDS.get(spelling) or "".join(w.capitalize() for w in spelling.split())
        if keyword and (found := getattr(codes.SCT, keyword, None)):
            return category, (found.value, found.scheme_designator, found.meaning), side
    short = re.sub(r"[^A-Z0-9]+", "_", name.upper()).strip("_")[:16] or "LABEL"
    return category, (short, _OWN_CODES, name[:64]), None


def _coded(code: Code) -> Dataset:
    ds = Dataset()
    ds.CodeValue, ds.CodingSchemeDesignator, ds.CodeMeaning = code
    return ds


def _tag(keyword: str) -> int:
    found = tag_for_keyword(keyword)
    assert found is not None
    return found


def _decimal(value: float) -> str:
    """Return a number in the 16 characters that DICOM has for one."""
    for digits in range(12, 3, -1):
        if len(text := f"{value:.{digits}g}") <= 16:
            return text
    return f"{value:.3g}"


# --- Writing -----------------------------------------------------------------------------


def _helped_by(label: ExportLabel, slices: Collection[int]) -> str | None:
    """Say what made slices of a label that nobody drew, or None when a person drew all of them."""
    keyframes = label.data.get("keyframes")
    if keyframes is None:
        return None
    computed = {k.get("computed") for k in keyframes}
    if "model" in computed:
        return f"{_MAKER}: slices outlined by a model"
    if "followed" in computed:
        return f"{_MAKER}: slices followed by gray values and edges"
    by_hand = {k["frame"] for k in keyframes if not k.get("computed")}
    return None if by_hand.issuperset(slices) else f"{_MAKER}: slices filled in between drawn ones"


def _segment(
    number: int, label: ExportLabel, name: str, count: int, slices: Collection[int]
) -> Dataset:
    category, kind, side = code_of(name)
    ds = Dataset()
    ds.SegmentNumber = number
    ds.SegmentLabel = name[:64]
    if label.source == "human" and (helped := _helped_by(label, slices)):
        ds.SegmentAlgorithmType = "SEMIAUTOMATIC"
        ds.SegmentAlgorithmName = helped
    elif label.source == "human":
        ds.SegmentAlgorithmType = "MANUAL"
    else:
        ds.SegmentAlgorithmType = "SEMIAUTOMATIC" if label.edited else "AUTOMATIC"
        ds.SegmentAlgorithmName = label.source[:64]
    ds.SegmentedPropertyCategoryCodeSequence = [_coded(category)]
    ds.SegmentedPropertyTypeCodeSequence = [_coded(kind)]
    if side:
        ds.SegmentedPropertyTypeCodeSequence[0].SegmentedPropertyTypeModifierCodeSequence = [
            _coded(side)
        ]
    ds.TrackingID = f"{name[:56]} {count}"
    ds.TrackingUID = f"2.25.{label.id.int}"
    return ds


def _instance(came: DicomOrigin, file: int) -> Dataset:
    ds = Dataset()
    ds.ReferencedSOPClassUID, ds.ReferencedSOPInstanceUID = came.files[file]
    return ds


def _frame(origin: Origin, came: DicomOrigin, n: int, segment: int, order: list[int]) -> Dataset:
    """Return what belongs to one slice of one segment."""
    ds = Dataset()
    content = Dataset()
    content.DimensionIndexValues = order
    ds.FrameContentSequence = [content]
    number = Dataset()
    number.ReferencedSegmentNumber = segment
    ds.SegmentIdentificationSequence = [number]
    file, there = came.slices[n]
    source = _instance(came, file)
    if there is not None:
        source.ReferencedFrameNumber = there
    source.PurposeOfReferenceCodeSequence = [_coded(_SOURCE)]
    source.SpatialLocationsPreserved = "YES"
    derived = Dataset()
    derived.SourceImageSequence = [source]
    derived.DerivationCodeSequence = [_coded(_SEGMENTED)]
    ds.DerivationImageSequence = [derived]
    if came.orientation and len(came.positions) == origin.slices:
        place = Dataset()
        place.ImagePositionPatient = [_decimal(v) for v in came.positions[n]]
        ds.PlanePositionSequence = [place]
    return ds


def segmentation(
    origin: Origin, labels: Sequence[ExportLabel], names: dict[str, str], info: ExportInfo
) -> bytes | None:
    """Return the masks of a scan as a file, or None when they have no pixel."""
    came = origin.dicom
    assert came is not None
    made = datetime.datetime.fromisoformat(info.created_at)
    ds = Dataset()
    ds.SOPClassUID = SegmentationStorage
    # The same export gives the same file, so an archive that has it already keeps one of them.
    seed = f"{info.created_at}{came.series}{''.join(str(x.id) for x in labels)}"
    series, instance, dimensions = (
        f"2.25.{uuid.uuid5(uuid.NAMESPACE_OID, seed + what).int}" for what in ("a", "b", "c")
    )
    ds.SOPInstanceUID, ds.SeriesInstanceUID = instance, series
    ds.StudyInstanceUID = came.study
    ds.PatientID, ds.PatientName = came.patient or "", ""
    ds.PatientBirthDate = ds.PatientSex = ds.StudyDate = ds.StudyTime = ds.StudyID = ""
    ds.AccessionNumber = ds.ReferringPhysicianName = ""
    ds.Modality, ds.SeriesNumber, ds.InstanceNumber = "SEG", 1000, 1
    ds.Manufacturer = ds.ManufacturerModelName = _MAKER
    ds.DeviceSerialNumber, ds.SoftwareVersions = "0", _MAKER
    ds.SeriesDescription = info.project[:64]
    ds.SeriesDate = ds.ContentDate = ds.InstanceCreationDate = made.strftime("%Y%m%d")
    ds.SeriesTime = ds.ContentTime = ds.InstanceCreationTime = made.strftime("%H%M%S")
    if came.frame_of_reference:
        ds.FrameOfReferenceUID, ds.PositionReferenceIndicator = came.frame_of_reference, ""
    ds.ImageType = ["DERIVED", "PRIMARY"]
    ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
    ds.PixelRepresentation = ds.HighBit = 0
    ds.BitsAllocated = ds.BitsStored = 1
    ds.Rows, ds.Columns = origin.height, origin.width
    ds.LossyImageCompression = "00"
    ds.SegmentationType = "BINARY"
    ds.ContentLabel, ds.ContentDescription = "SEGMENTATION", info.project[:64]
    ds.ContentCreatorName = ""

    ds.SegmentSequence, frames, pixels, used = [], [], [], set[int]()
    count: dict[str, int] = defaultdict(int)
    for label in labels:
        name = names[label.class_id]
        areas = [(n, a) for n, a in drawn(label, (origin.height, origin.width), origin.slices)]
        areas = [(n, a) for n, a in areas if a.any()]
        if not areas:
            continue
        count[name] += 1
        number = len(ds.SegmentSequence) + 1
        ds.SegmentSequence.append(_segment(number, label, name, count[name], [n for n, _ in areas]))
        for n, area in areas:
            frames.append(_frame(origin, came, n, number, [number, n + 1]))
            pixels.append(area)
            used.add(n)
    if not frames:
        return None

    shared = Dataset()
    if came.orientation:
        plane = Dataset()
        plane.ImageOrientationPatient = [_decimal(v) for v in came.orientation]
        shared.PlaneOrientationSequence = [plane]
    if origin.spacing:
        size = Dataset()
        size.PixelSpacing = [_decimal(origin.spacing[1]), _decimal(origin.spacing[0])]
        if len(origin.spacing) > 2:
            size.SliceThickness = _decimal(origin.spacing[2])
            size.SpacingBetweenSlices = _decimal(origin.spacing[2])
        shared.PixelMeasuresSequence = [size]
    ds.SharedFunctionalGroupsSequence = [shared]
    ds.PerFrameFunctionalGroupsSequence = frames
    ds.NumberOfFrames = len(frames)
    organization = Dataset()
    organization.DimensionOrganizationUID = dimensions
    ds.DimensionOrganizationSequence = [organization]
    ds.DimensionIndexSequence = []
    for tag, group, what in (
        ("ReferencedSegmentNumber", "SegmentIdentificationSequence", "Segment"),
        ("ImagePositionPatient", "PlanePositionSequence", "Slice")
        if came.orientation
        else ("ReferencedSOPInstanceUID", "DerivationImageSequence", "Slice"),
    ):
        index = Dataset()
        index.DimensionOrganizationUID = dimensions
        index.DimensionIndexPointer = _tag(tag)
        index.FunctionalGroupPointer = _tag(group)
        index.DimensionDescriptionLabel = what
        ds.DimensionIndexSequence.append(index)
    about = Dataset()
    about.SeriesInstanceUID = came.series
    files = sorted({came.slices[n][0] for n in used})
    about.ReferencedInstanceSequence = [_instance(came, file) for file in files]
    ds.ReferencedSeriesSequence = [about]
    packed = pack_bits(np.stack(pixels).astype(np.uint8).ravel())
    ds.PixelData = packed if len(packed) % 2 == 0 else packed + b"\0"
    ds["PixelData"].VR = "OB"

    ds.file_meta = FileMetaDataset()
    ds.file_meta.MediaStorageSOPClassUID = SegmentationStorage
    ds.file_meta.MediaStorageSOPInstanceUID = instance
    ds.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    out = io.BytesIO()
    dcmwrite(out, ds, enforce_file_format=True)
    return out.getvalue()


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive, self._info = archive, info
        self._names = unique_names(info.schema.classes)
        self._order = {c.id: n for n, c in enumerate(info.schema.classes)}

    def add(self, record: Record) -> None:
        origin = record.item.origin
        if origin is None or origin.dicom is None:
            if record.labels:
                self._archive.leave_out(
                    "Left out the labels of {n scans} that did not come as DICOM. Export NIfTI "
                    "masks for them",
                    len(record.labels),
                )
            return
        labels = []
        for label in record.labels:
            if label.kind in AREAS:
                drop_attributes(self._archive, label)
                labels.append(label)
            else:
                leave_out(self._archive, label.kind)
        labels.sort(key=lambda x: self._order[x.class_id])
        made = segmentation(origin, labels, self._names, self._info)
        if made is None:
            self._archive.warn("Wrote no file for {n scans} without a label, as DICOM has none")
            return
        folder = f"segmentations/{record.split}" if record.split else "segmentations"
        self._archive.write(f"{folder}/{case_of(record)}.dcm", made)

    def finish(self) -> None:
        """Everything is written already."""


# --- Reading -----------------------------------------------------------------------------


class _Loaded:
    """Opens the files of a source, and keeps the last one, as several segments are in it."""

    def __init__(self, source: Source) -> None:
        self._source = source
        self._last: tuple[str, Dataset] | None = None

    def get(self, name: str) -> Dataset:
        if self._last is None or self._last[0] != name:
            self._last = None
            with self._source.open(name) as file:
                self._last = name, dcmread(io.BytesIO(file.read()))
        return self._last[1]


def _is_dicom(source: Source, name: str) -> bool:
    with source.open(name) as file:
        return dicom.is_dicom(file.read(132))


def _first(ds: Dataset, *path: str) -> Any:
    """Return what is at the end of a path of sequences, or None."""
    for step in path:
        found = ds.get(step)
        if found is None or (isinstance(found, Sequence) and not found):
            return None
        ds = found[0] if step.endswith("Sequence") else found
    return ds


def _matrix(shared: Dataset, frame: Dataset) -> Matrix | None:
    """Return the 4 x 4 matrix from (column, row, slice) of a frame to the patient."""

    def either(*path: str) -> Any:
        return _first(frame, *path) or _first(shared, *path)

    place = either("PlanePositionSequence", "ImagePositionPatient")
    turn = either("PlaneOrientationSequence", "ImageOrientationPatient")
    size = either("PixelMeasuresSequence", "PixelSpacing")
    if not (place and turn and size):
        return None
    across, down = np.array(turn[:3], np.float64), np.array(turn[3:], np.float64)
    found = np.eye(4)
    found[:3, 0], found[:3, 1] = across * float(size[1]), down * float(size[0])
    found[:3, 2], found[:3, 3] = np.cross(across, down), [float(v) for v in place]
    return found


def _pixels(ds: Dataset, n: int, number: int) -> NDArray[np.bool_]:
    """Return the pixels [row, column] of a segment in a frame."""
    if ds.BitsAllocated == 1 and not ds.file_meta.TransferSyntaxUID.is_compressed:
        size = ds.Rows * ds.Columns
        first, last = n * size, (n + 1) * size
        some = np.frombuffer(ds.PixelData, np.uint8)[first // 8 : (last + 7) // 8]
        bits = np.unpackbits(some, bitorder="little")[first % 8 :][:size]
        return bits.reshape(ds.Rows, ds.Columns).astype(np.bool_)
    found = pixel_array(ds, index=n)
    if ds.SegmentationType == "LABELMAP":
        return found == number
    return found > 0.5 * float(ds.get("MaximumFractionalValue") or 1)


def _parts(loaded: _Loaded, name: str, number: int) -> Iterator[Part]:
    ds = loaded.get(name)
    shared = _first(ds, "SharedFunctionalGroupsSequence") or Dataset()
    for n, frame in enumerate(ds.PerFrameFunctionalGroupsSequence):
        if number not in _segments_of(ds, shared, frame):
            continue
        source = _first(frame, "DerivationImageSequence", "SourceImageSequence")
        instance = None
        if source is not None and "ReferencedSOPInstanceUID" in source:
            there = source.get("ReferencedFrameNumber")
            there = there[0] if isinstance(there, Sequence) else there
            instance = str(source.ReferencedSOPInstanceUID), there and int(there)
        yield Part(_pixels(ds, n, number).T[:, :, None], _matrix(shared, frame), instance)


def _segments_of(ds: Dataset, shared: Dataset, frame: Dataset) -> list[int]:
    if ds.SegmentationType == "LABELMAP":
        return [int(s.SegmentNumber) for s in ds.SegmentSequence]
    path = "SegmentIdentificationSequence", "ReferencedSegmentNumber"
    found = _first(frame, *path) or _first(shared, *path)
    return [int(found)]


def _instances(ds: Dataset) -> frozenset[str]:
    """Return the ids of some pictures that a file is about."""
    about = _first(ds, "ReferencedSeriesSequence")
    listed = about.get("ReferencedInstanceSequence") if about is not None else None
    found = [str(i.ReferencedSOPInstanceUID) for i in listed or []]
    for frame in ds.PerFrameFunctionalGroupsSequence:
        source = _first(frame, "DerivationImageSequence", "SourceImageSequence")
        if source is not None and "ReferencedSOPInstanceUID" in source:
            found.append(str(source.ReferencedSOPInstanceUID))
    return frozenset(found)


def _places(ds: Dataset) -> frozenset[tuple[float, ...]]:
    """Return where the frames of a file begin, in the patient."""
    path = "PlanePositionSequence", "ImagePositionPatient"
    found = [_first(frame, *path) for frame in ds.PerFrameFunctionalGroupsSequence]
    return frozenset(tuple(float(v) for v in place) for place in found if place)


def _read(source: Source) -> Iterator[ImportItem]:
    loaded = _Loaded(source)
    others = has_segments = False
    for name in source.files():
        if not _is_dicom(source, name):
            continue
        try:
            ds = loaded.get(name)
        except InvalidDicomError as exc:
            raise ValueError(f"{name} is not a readable DICOM file") from exc
        if ds.get("Modality") != "SEG":
            others = True
            continue
        has_segments = True
        labels = []
        for segment in ds.SegmentSequence:
            kind = _first(segment, "SegmentedPropertyTypeCodeSequence", "CodeMeaning")
            called = str(segment.get("SegmentLabel") or kind or f"Segment {segment.SegmentNumber}")
            parts = partial(_parts, loaded, name, int(segment.SegmentNumber))
            labels.append(ImportLabel(called.strip(), Kind.MASK, {}, region=Region(parts)))
        series = _first(ds, "ReferencedSeriesSequence", "SeriesInstanceUID")
        yield ImportItem(str(series or name), labels, instances=_instances(ds), places=_places(ds))
    if not has_segments:
        what = "the DICOM files hold no segmentation" if others else "there is no DICOM file"
        raise ValueError(what)


register(
    Format(
        id="dicom_seg",
        name="DICOM SEG",
        description="For archives and viewers in hospitals: every label is a segment that refers "
        "to the original pictures.",
        modalities=frozenset({Modality.VOLUME}),
        kinds=AREAS,
        writer=_Writer,
        reader=_read,
        media_path=lambda r: "/".join(filter(None, ["images", r.split, case_of(r)])) + "/",
        how_to_load=(
            "segmentations/ has a file for each scan. Send them to your archive next to the\n"
            "original series: they carry the ids of its study and its pictures, so they are shown\n"
            "on them. Names of patients are not in them. PatientID is a code, so if your archive\n"
            "goes by that number, set it back first.\n\n"
            "Every label is a segment of its own. Its name is that of the class, and it has a\n"
            "code of SNOMED CT where there is one for that name.\n\n"
            "    import highdicom\n"
            '    seg = highdicom.seg.segread("segmentations/case.dcm")\n'
            "    [s.SegmentLabel for s in seg.SegmentSequence]"
        ),
    )
)
