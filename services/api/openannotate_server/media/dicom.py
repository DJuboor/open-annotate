"""DICOM files: what they show, which belong together, and taking out who the patient is.

A folder of a hospital mixes everything: hundreds of files without an ending, several series, the
scout pictures they were planned on, reports. sort_out() finds the scans in it. Slices are ordered
by where they lie in the patient, never by their names or numbers.

clean() keeps what follows and nothing else, so a tag that nobody thought of is never kept:

    - numbers, codes and UIDs that describe the picture and how it was taken
    - the maker and model of the scanner, the kernel, and the unit of the values
    - the name of the series, without words that also are in the names and numbers of the patient,
      and without long numbers

That is more than the Basic Profile of DICOM PS3.15 removes, with one exception: UIDs stay, so that
results find their way back to the originals. In place of the number of the patient there is a code,
the same for all scans of a patient in this installation, that nobody can turn back.

Two numbers are worked out from what is taken out, and are all that stays of it:

    - the factor that turns the values of a PET into SUV by body weight. The weight, the dose and
      the times it is made of are gone
    - the day, counted from a secret one that is another for each patient. So it says how many days
      lie between two scans of a patient, and never when they were

Messages about a file never quote it, because pydicom repeats the values it stumbles over.
"""

import contextlib
import datetime
import hashlib
import io
import logging
import math
import re
import traceback
import warnings
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, field, replace
from functools import cached_property
from itertools import pairwise
from typing import Any

import numpy as np
import pydicom
from numpy.typing import NDArray
from pydicom import config, uid
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.pixels import apply_color_lut, apply_modality_lut, pixel_array

from openannotate_server.media import jpeg
from openannotate_server.media.files import Unreadable
from openannotate_server.security import sign

config.settings.reading_validation_mode = config.IGNORE
config.settings.writing_validation_mode = config.IGNORE
logging.getLogger("pydicom").setLevel(logging.CRITICAL + 1)
warnings.filterwarnings("ignore", module="pydicom")
jpeg.register()

log = logging.getLogger(__name__)

_METHOD = "OpenAnnotate: technical tags only"
_BARE = re.compile(rb"[\x02\x08]\x00[\x00-\x20]\x00(?:[A-Z]{2}|[\x00-\x40]\x00\x00\x00)", re.DOTALL)
_OTHER_KINDS = {"SEG", "RTSTRUCT", "RTPLAN", "RTDOSE", "RTRECORD", "PR", "SR", "KO", "REG"} | {
    *("FID", "DOC", "ECG", "AU", "RWV", "SMR"),
}
_MOVING = {"US", "IVUS", "XA", "RF", "ES", "XC", "GM", "IOL", "OPM"}
_SLIDE = "1.2.840.10008.5.1.4.1.1.77.1.6"  # a whole slide under a microscope, in tiles
_PHOTOGRAPHED = "1.2.840.10008.5.1.4.1.1.7"  # what somebody took from a screen or a film
_NEAR = 0.01  # millimeters; positions closer than this are the same


def is_dicom(start: bytes) -> bool:
    """Return whether these are the first bytes of a DICOM file, with or without its preamble."""
    return start[128:132] == b"DICM" or bool(_BARE.match(start))


def read(data: bytes, *, pixels: bool = True) -> FileDataset:
    """Read a file.

    Raises:
        Unreadable: If it is damaged, or something else.
    """
    try:
        found = pydicom.dcmread(io.BytesIO(data), force=True, stop_before_pixels=not pixels)
    except Exception:
        raise Unreadable("This is not a readable DICOM file") from None
    if len(found) == 0:
        raise Unreadable("This is not a readable DICOM file")
    return found


def head(start_of: Callable[[int], bytes], size: int) -> FileDataset:
    """Read everything but the pixels of a file that is elsewhere, with as little as it takes.

    Args:
        start_of: Returns the first bytes of the file.
        size: How many it has.

    Raises:
        Unreadable: If it is damaged, or something else.
    """
    for enough in (1 << 16, 1 << 22, size):
        data = io.BytesIO(start_of(min(enough, size)))
        try:
            found = pydicom.dcmread(data, force=True, stop_before_pixels=True)
        except Exception:  # noqa: S112  # cut off in the middle of a tag, so more is needed
            continue
        if enough >= size or data.tell() < data.getbuffer().nbytes:
            return found
    raise Unreadable("This is not a readable DICOM file")


@contextlib.contextmanager
def errors_without_values() -> Iterator[None]:
    """Turn every error into one that says nothing about what is in a file.

    The messages of pydicom, and what a log shows of them, quote the values it stumbled over.
    """
    try:
        yield
    except (Unreadable, MemoryError, OSError):
        raise
    except Exception as exc:
        at = traceback.extract_tb(exc.__traceback__)[-1]
        name = type(exc).__name__
        log.warning("%s in line %d of %s while reading a scan", name, at.lineno or 0, at.name)
        raise Unreadable("This DICOM file is damaged, or unlike any the server knows") from None


# --- Who the patient is ------------------------------------------------------------------

_KEPT_GROUPS = {0x0008, 0x0018, 0x0020, 0x0028, 0x0054, 0x5200, 0x7FE0}
_KEPT_KINDS = {"CS", "DS", "IS", "FD", "FL", "US", "SS", "UL", "SL", "AT", "SQ", "OB", "OW"} | {
    *("OF", "OD", "UI", "SV", "UV", "OV"),
}
# Of the group about the study, only these. The rest names people, places and times.
_KEPT_OF_STUDY = {
    *("SpecificCharacterSet", "ImageType", "SOPClassUID", "SOPInstanceUID", "Modality"),
    *("ConversionType", "PresentationIntentType", "FrameType", "PixelPresentation"),
    *("VolumetricProperties", "VolumeBasedCalculationTechnique", "ComplexImageComponent"),
    "AcquisitionContrast",
}
# With the factor for SUV, these would tell how heavy the patient is.
_DOSES = {
    *("RadionuclideTotalDose", "RadiopharmaceuticalVolume", "RadiopharmaceuticalSpecificActivity"),
}
_KEPT_TEXTS = {
    *("Manufacturer", "ManufacturerModelName", "ConvolutionKernel", "RescaleType"),
    *("WindowCenterWidthExplanation", "SeriesDescription"),
}
_NO_NAMES = {"anonymous", "anonymized", "anon", "patient", "name", "none", "unknown", "phantom"} | {
    *("dr", "md", "mr", "mrs", "the", "and", "ct", "pt", "us", "no", "id"),
}
_EMPTY = {  # which every file must have, even without a value
    *("StudyDate", "StudyTime", "AccessionNumber", "ReferringPhysicianName", "StudyID"),
    *("PatientName", "PatientBirthDate", "PatientSex"),
}


def is_clean(ds: Dataset) -> bool:
    """Return whether clean() made this file."""
    return ds.get("DeidentificationMethod") == _METHOD


@dataclass(frozen=True)
class Identity:
    """What a file says about who the patient is, to find it in names of folders and series."""

    words: frozenset[str]
    dates: frozenset[str]  # as eight digits, the year first
    patient: str | None  # the code that stands for the patient
    study: str
    is_code: bool  # somebody has replaced the names already, as in public collections

    def is_in(self, text: str) -> bool:
        """Return whether a text has a word that names the patient, or a number of theirs."""
        whole = text.casefold()
        parts = set(re.split(r"[\W_]+", whole))
        return any(w in parts or (len(w) >= 4 and w in whole) for w in self.words)

    def without(self, text: str) -> str:
        """Return a text without what could name the patient or say when the scan was made."""
        kept = [w for w in text.split() if not self.is_in(w) and not re.search(r"\d{6}", w)]
        return " ".join(kept)[:64]

    def path(self, path: str) -> str:
        """Return a path whose folders and names say nothing about the patient."""
        if self.is_code:
            return path

        # The same day as 20240131, 01312024 and 31012024.
        days = {o for d in self.dates for o in (d, d[4:] + d[:4], d[6:] + d[4:6] + d[:4])}

        def part(name: str) -> str:
            if self.is_in(name):
                return f"patient-{self.patient or 'unknown'}"
            digits = re.sub(r"\D", "", name)
            return f"study-{self.study}" if any(d in digits for d in days) else name

        return "/".join(part(p) for p in path.split("/"))


def identity_of(ds: Dataset) -> Identity:
    """Return what a file says about who the patient is."""
    names: list[str] = []
    dates: set[str] = set()

    def look(_: Dataset, element: pydicom.DataElement) -> None:
        if element.VR == "PN":
            names.extend(str(v) for v in _values(element.value))
        elif element.VR in ("DA", "DT"):
            dates.update(d for v in _values(element.value) if len(d := str(v)[:8]) == 8)

    ds.walk(look)
    numbers = [str(ds.get(k) or "") for k in ("PatientID", "OtherPatientIDs", "AccessionNumber")]
    patient = str(ds.get("PatientID") or "") or str(ds.get("PatientName") or "")
    words = {w for n in names for w in re.split(r"[\W_]+", n.casefold()) if len(w) > 1}
    words |= {n.strip().casefold() for n in numbers if len(n.strip()) > 2}
    is_code = str(ds.get("PatientIdentityRemoved") or "").upper() == "YES" and str(
        ds.get("PatientName") or ""
    ) in ("", str(ds.get("PatientID") or ""))
    code = patient if is_clean(ds) else sign("patient", patient)[:8] if patient else None
    study = hashlib.sha256(str(ds.get("StudyInstanceUID") or "").encode()).hexdigest()[:6]
    return Identity(frozenset(words - _NO_NAMES), frozenset(dates), code, study, is_code)


def _values(value: Any) -> Iterable[Any]:
    many = isinstance(value, Sequence) and not isinstance(value, str)
    return value if many else [value]


def clean(ds: FileDataset) -> tuple[FileDataset, Identity]:
    """Return a file with the pixels and what describes them, and who the patient was."""
    who = identity_of(ds)
    return _clean(ds, who), who


def _clean(ds: FileDataset, who: Identity) -> FileDataset:
    kept = FileDataset("", _kept(ds, who), preamble=bytes(128), file_meta=FileMetaDataset())
    kept.file_meta.TransferSyntaxUID = syntax_of(ds)
    kept.file_meta.MediaStorageSOPClassUID = ds.get("SOPClassUID", "")
    kept.file_meta.MediaStorageSOPInstanceUID = ds.get("SOPInstanceUID", "")
    if str(ds.get("ContrastBolusAgent") or "") or "ContrastBolusAgentSequence" in ds:
        kept.ContrastBolusAgent = "YES"
    for name in _EMPTY:
        setattr(kept, name, "")
    kept.PatientID = who.patient or ""
    if factor := suv_factor(ds):
        kept.RealWorldValueMappingSequence = [_as_suv(ds, factor)]
    if (day := day_of(ds)) is not None:
        kept.LongitudinalTemporalOffsetFromEvent = float(day)
        kept.LongitudinalTemporalEventType = "OTHER"
    kept.PatientIdentityRemoved = "YES"
    kept.DeidentificationMethod = _METHOD
    return kept


def _kept(ds: Dataset, who: Identity) -> Dataset:
    found = Dataset()
    for element in ds:
        tag = element.tag
        name = element.keyword
        if tag.is_private or tag.group not in _KEPT_GROUPS or element.is_empty or name in _DOSES:
            continue
        if name in _KEPT_TEXTS:
            values = [who.without(str(v)) for v in _values(element.value)]
            if any(values):
                found.add_new(tag, element.VR, values if len(values) > 1 else values[0])
        elif element.VR not in _KEPT_KINDS or (tag.group == 8 and name not in _KEPT_OF_STUDY):
            continue
        elif element.VR == "UI" and tag.group == 0x0018:
            continue  # the scanner itself
        elif element.VR == "SQ":
            items = [kept for item in element.value if len(kept := _kept(item, who))]
            if items:
                found.add_new(tag, "SQ", items)
        elif element.VR != "CS" or not any(_is_said(str(v), who) for v in _values(element.value)):
            found.add(element)
    return found


def _is_said(code: str, who: Identity) -> bool:
    """Return whether a field for codes holds something else, which some programs do."""
    return who.is_in(code) or not re.fullmatch(r"[\w \\.+-]{0,16}", code)


def day_of(ds: Dataset) -> int | None:
    """Return the day of a scan, counted from a secret one that is another for each patient."""
    if is_clean(ds):
        said = _number(ds.get("LongitudinalTemporalOffsetFromEvent"))
        return None if said is None else int(said)
    patient = str(ds.get("PatientID") or "") or str(ds.get("PatientName") or "")
    taken = _time_of(ds, "AcquisitionDate") or _time_of(ds, "SeriesDate")
    taken = taken or _time_of(ds, "StudyDate")
    if not patient or not taken:
        return None
    return taken.toordinal() - int(sign("first day", patient)[:8], 16) % 1_000_000


# --- Values of PET ------------------------------------------------------------------------


def suv_factor(ds: Dataset) -> float | None:
    """Return what the values of a PET are multiplied with to become SUV by body weight.

    This is the method of the Quantitative Imaging Biomarkers Alliance: the value over the dose per
    gram of the patient, both at the time of the scan. Without the weight, the dose or the times,
    and for pictures that were not corrected for what the body absorbs, there is none.
    """
    if ds.get("Modality") != "PT":
        return None
    if said := ds.get("RealWorldValueMappingSequence"):
        slope = _number(said[0].get("RealWorldValueSlope"))
        unit = (said[0].get("MeasurementUnitsCodeSequence") or [Dataset()])[0]
        if slope and unit.get("CodeValue") == _SUV_CODE:
            return slope / (_number(ds.get("RescaleSlope")) or 1.0)
    units = str(ds.get("Units") or "").upper()
    if units == "GML":
        return 1.0 if str(ds.get("SUVType") or "BW").upper() == "BW" else None
    if units == "CNTS" and (philips := ds.get((0x7053, 0x1000))):
        return _number(philips.value) or None
    corrected = {str(v).upper() for v in _values(ds.get("CorrectedImage") or [])}
    weight = _number(ds.get("PatientWeight"))
    if units != "BQML" or not weight or not {"ATTN", "DECY"} <= corrected:
        return None
    given = (ds.get("RadiopharmaceuticalInformationSequence") or [Dataset()])[0]
    dose = _number(given.get("RadionuclideTotalDose"))
    half_life = _number(given.get("RadionuclideHalfLife"))
    if not dose or not half_life:
        return None
    if str(ds.get("DecayCorrection")) == "ADMIN":
        return weight * 1000 / dose
    started, injected = _start_of_scan(ds, half_life), _injected(ds, given, half_life)
    if ds.get("DecayCorrection") != "START" or not started or not injected:
        return None
    waited = (started - injected).total_seconds()
    if not 0 <= waited <= 20 * half_life:
        return None
    return weight * 1000 / (dose * 2 ** (-waited / half_life))


_SUV_CODE = "{SUVbw}g/ml"


def _as_suv(ds: Dataset, factor: float) -> Dataset:
    """Return the factor in the way of DICOM: how stored numbers become values of the real world."""
    unit = Dataset()
    unit.CodeValue, unit.CodingSchemeDesignator = _SUV_CODE, "UCUM"
    unit.CodeMeaning = "Standardized Uptake Value body weight"
    found = Dataset()
    found.LUTExplanation, found.LUTLabel = "SUV by body weight", "SUVbw"
    found.MeasurementUnitsCodeSequence = [unit]
    ends = values_of(ds, None)
    kind = "SS" if ends.low < 0 else "US"
    found.add_new("RealWorldValueFirstValueMapped", kind, int(ends.low))
    found.add_new("RealWorldValueLastValueMapped", kind, int(ends.high))
    found.RealWorldValueSlope = ends.slope * factor
    found.RealWorldValueIntercept = ends.intercept * factor
    return found


def _time_of(ds: Dataset, date: str, time: str | None = None) -> datetime.datetime | None:
    """Return a moment from the tags with its date and its time."""
    day = str(ds.get(date) or "")[:8]
    clock = re.sub(r"\D", "", str(ds.get(time) or "").split(".")[0])[:6] if time else "000000"
    try:
        return datetime.datetime.strptime(day + clock.ljust(6, "0"), "%Y%m%d%H%M%S")
    except ValueError:
        return None


def _start_of_scan(ds: Dataset, half_life: float) -> datetime.datetime | None:
    """Return the moment that the decay of a PET was corrected to, when that is its start."""
    taken = _time_of(ds, "AcquisitionDate", "AcquisitionTime")
    series = _time_of(ds, "SeriesDate", "SeriesTime")
    if not taken or (series and series <= taken):
        return series
    # The series was made later, from another one. Scanners of Siemens count from its start to the
    # moment in each picture at which as much decayed before as after it.
    since, lasts = _number(ds.get("FrameReferenceTime")), _number(ds.get("ActualFrameDuration"))
    if since is None or not lasts:
        return None
    decays = math.log(2) / half_life * lasts / 1000
    middle = math.log(decays / (1 - math.exp(-decays))) / (math.log(2) / half_life)
    return taken + datetime.timedelta(seconds=middle - since / 1000)


def _injected(ds: Dataset, given: Dataset, half_life: float) -> datetime.datetime | None:
    """Return when the patient got the tracer. Older files have only the time of that day.

    Public archives move the dates of a study to hide them, and often forget the one of the dose.
    Nobody scans twenty half-lives later, so then only the time counts, for tracers of a day.
    """
    whole = str(given.get("RadiopharmaceuticalStartDateTime") or "")
    scanned = _time_of(ds, "SeriesDate", "SeriesTime")
    if len(whole) >= 12:
        moment = Dataset()
        moment.StudyDate, moment.StudyTime = whole[:8], whole[8:14]
        at = _time_of(moment, "StudyDate", "StudyTime")
        is_moved = at and scanned and not 0 <= (scanned - at).total_seconds() <= 20 * half_life
        if not is_moved or half_life > 86_400:
            return at
    day = Dataset()
    day.SeriesDate = ds.get("SeriesDate") or ds.get("AcquisitionDate") or ds.get("StudyDate")
    day.SeriesTime = given.get("RadiopharmaceuticalStartTime")
    at = _time_of(day, "SeriesDate", "SeriesTime") if day.SeriesTime else None
    if at and scanned and at > scanned:  # before midnight
        at -= datetime.timedelta(days=1)
    return at


def syntax_of(ds: Dataset) -> uid.UID:
    """Return how a file is written. Files without a header rarely say so."""
    said = getattr(ds, "file_meta", Dataset()).get("TransferSyntaxUID")
    if said:
        return uid.UID(said)
    implicit, little = ds.original_encoding
    if implicit:
        return uid.ImplicitVRLittleEndian
    return uid.ExplicitVRLittleEndian if little else uid.ExplicitVRBigEndian


def bytes_of(ds: FileDataset) -> bytes:
    """Return a dataset as a file."""
    out = io.BytesIO()
    pydicom.dcmwrite(out, ds, enforce_file_format=True)
    return out.getvalue()


# --- What a file shows -------------------------------------------------------------------


@dataclass(frozen=True)
class File:
    """A file, wherever it is."""

    name: str
    load: Callable[[], bytes]


Vector = tuple[float, ...]


@dataclass(frozen=True)
class Picture:
    """One picture of a file: the whole file, or one of its frames."""

    file: int  # its place in the list of files
    frame: int | None
    series: str
    number: float  # the order of the files, for those without a position
    size: tuple[int, int, int]  # rows, columns, colors
    position: Vector | None = None
    orientation: Vector | None = None
    spacing: Vector | None = None
    is_scout: bool = False
    # What tells pictures of the same place apart: the echo, the phase, the b-value.
    differs: tuple[Any, ...] = ()

    @cached_property
    def normal(self) -> Vector:
        """Return the direction from slice to slice."""
        assert self.orientation is not None
        return tuple(np.cross(self.orientation[:3], self.orientation[3:]).tolist())

    @cached_property
    def along(self) -> float:
        """Return how far the slice is along that direction."""
        assert self.position is not None
        return float(np.dot(self.position, self.normal))


@dataclass
class Scan:
    """The pictures that are one item, in order."""

    pictures: list[Picture]
    is_loop: bool = False
    notes: list[str] = field(default_factory=list)
    part: int = 0  # counted from 1, when a series holds several scans of the same place


def _numbers(value: Any, count: int) -> Vector | None:
    try:
        found = tuple(float(v) for v in value)
    except (TypeError, ValueError):
        return None
    return found if len(found) == count and all(map(math.isfinite, found)) else None


def _number(value: Any) -> float | None:
    found = _numbers([value], 1)
    return found[0] if found else None


def _group(frame: Dataset | None, shared: Dataset | None, name: str) -> Dataset:
    """Return a part of what a file with many frames says about one of them."""
    for place in (frame, shared):
        if place is not None and (found := place.get(name)):
            return found[0]
    return Dataset()


def groups_of(ds: Dataset, frame: int | None) -> tuple[Dataset | None, Dataset | None]:
    """Return what a file with many frames says about one frame, and about all of them."""
    each = ds.get("PerFrameFunctionalGroupsSequence")
    shared = ds.get("SharedFunctionalGroupsSequence")
    own = each[frame] if each and frame is not None and frame < len(each) else None
    return own, shared[0] if shared else None


def has_pictures(ds: Dataset) -> bool:
    """Return whether a file has pictures of a patient, and not marks, reports or plans."""
    has_some = bool(ds.get("Rows") and ds.get("Columns"))
    return has_some and ds.get("Modality") not in _OTHER_KINDS and not _is_slide(ds)


def _is_slide(ds: Dataset) -> bool:
    return str(ds.get("SOPClassUID") or "") == _SLIDE


def why_without(ds: Dataset) -> str:
    """Say why a file has no picture to open."""
    if _is_slide(ds):
        return f"This is a whole slide in DICOM. {_SLIDES_AS}"
    return f"This file holds no picture ({ds.get('Modality') or 'DICOM'})"


_SLIDES_AS = "Add the slide as SVS, NDPI or a TIFF in tiles, which open at any size"


def pictures_in(ds: Dataset, file: int) -> list[Picture]:
    """Return the pictures of a file, from everything but its pixels."""
    frames = int(_number(ds.get("NumberOfFrames")) or 1)
    detector = _group(ds, None, "DetectorInformationSequence")
    first = Picture(
        file=file,
        frame=None,
        series=str(ds.get("SeriesInstanceUID") or ""),
        number=_number(ds.get("InstanceNumber")) or 0,
        size=(int(ds.Rows), int(ds.Columns), int(ds.get("SamplesPerPixel") or 1)),
        position=_numbers(_said(ds, detector, "ImagePositionPatient"), 3),
        orientation=_numbers(_said(ds, detector, "ImageOrientationPatient"), 6),
        spacing=_numbers(ds.get("PixelSpacing"), 2),
        is_scout="LOCALIZER" in [str(v).upper() for v in _values(ds.get("ImageType") or [])],
        differs=(
            _number(ds.get("EchoTime")),
            _number(ds.get("DiffusionBValue")),
            _number(ds.get("TemporalPositionIdentifier")),
            _number(ds.get("AcquisitionNumber")),
            _number(ds.get("TriggerTime")),
            str(ds.get("ImageType") or ""),
        ),
    )
    if frames == 1 and "PerFrameFunctionalGroupsSequence" not in ds:
        return [first]
    if "PerFrameFunctionalGroupsSequence" in ds:
        return [_frame(ds, first, n) for n in range(frames)]
    step = _number(ds.get("SpacingBetweenSlices")) or _number(ds.get("SliceThickness"))
    if detector and first.position and first.orientation and step:  # a tomogram of nuclear medicine
        return [
            replace(first, frame=n, position=_moved(first.position, first.normal, n * step))
            for n in range(frames)
        ]
    return [replace(first, frame=n, position=None) for n in range(frames)]


def _said(ds: Dataset, detector: Dataset, name: str) -> Any:
    return ds.get(name) or detector.get(name)


def _moved(position: Vector, normal: Vector, by: float) -> Vector:
    return tuple(p + n * by for p, n in zip(position, normal, strict=True))


def _frame(ds: Dataset, first: Picture, n: int) -> Picture:
    own, shared = groups_of(ds, n)
    content = _group(own, None, "FrameContentSequence")
    kind = _group(own, shared, "MRImageFrameTypeSequence")
    return replace(
        first,
        frame=n,
        number=n,
        position=_numbers(
            _group(own, shared, "PlanePositionSequence").get("ImagePositionPatient"), 3
        ),
        orientation=_numbers(
            _group(own, shared, "PlaneOrientationSequence").get("ImageOrientationPatient"), 6
        ),
        spacing=_numbers(_group(own, shared, "PixelMeasuresSequence").get("PixelSpacing"), 2),
        differs=(
            _number(_group(own, shared, "MREchoSequence").get("EffectiveEchoTime")),
            _number(_group(own, shared, "MRDiffusionSequence").get("DiffusionBValue")),
            _number(content.get("TemporalPositionIndex")),
            _number(content.get("FrameAcquisitionNumber")),
            str(kind.get("FrameType") or ""),
            str(content.get("StackID") or ""),
        ),
    )


# --- Which pictures belong together ------------------------------------------------------


def sort_out(pictures: Iterable[Picture], kinds: dict[str, str]) -> list[Scan]:
    """Return the scans among the pictures of some files.

    Args:
        pictures: Those of all files, in any order.
        kinds: The modality of each series, such as "US".
    """
    by_series: dict[str, list[Picture]] = defaultdict(list)
    for picture in pictures:
        by_series[picture.series].append(picture)
    found = []
    for series, group in by_series.items():
        found += _scans_of(group, is_moving=kinds.get(series) in _MOVING)
    return found


def _scans_of(series: list[Picture], *, is_moving: bool) -> list[Scan]:
    placed: dict[Any, list[Picture]] = defaultdict(list)
    alone: dict[int, list[Picture]] = defaultdict(list)
    for p in series:
        if p.position and p.orientation:
            turned = tuple(round(v, 2) + 0.0 for v in p.orientation)
            placed[p.size, turned, p.spacing and tuple(round(s, 3) for s in p.spacing)].append(p)
        else:
            alone[p.file].append(p)
    stacks = sorted(placed.values(), key=len, reverse=True)
    main = [s for s in stacks if not all(p.is_scout for p in s)] or stacks
    # A few pictures across the direction of all others were made to plan the scan.
    main = [s for s in main if len(s) > 3 or len(s) * 5 > len(main[0])]
    left = sum(len(s) for s in stacks) - sum(len(s) for s in main)
    found = [scan for stack in main for scan in _stacked(stack)]
    if found and left:
        them = "1 picture" if left == 1 else f"{left:,} pictures"
        note = f"Left out {them} of another direction or size, such as the scout of this series"
        found[0].notes.append(note)
    for frames in alone.values():
        found.append(Scan(sorted(frames, key=lambda p: p.frame or 0), is_loop=is_moving))
    return found


def _stacked(pictures: list[Picture]) -> list[Scan]:
    """Split pictures of one direction into scans that have each place once."""
    seen: dict[int, list[Picture]] = defaultdict(list)
    for p in sorted(pictures, key=lambda p: (p.number, p.file, p.frame or 0)):
        seen[round(p.along / _NEAR)].append(p)
    whole = _in_order(pictures)
    is_one = len(seen) == len(pictures)
    if is_one and _is_even(whole):
        return [Scan(whole)]
    count = max(map(len, seen.values()))
    for n in range(len(pictures[0].differs)):
        groups: dict[Any, list[Picture]] = defaultdict(list)
        for p in pictures:
            groups[p.differs[n]].append(p)
        ordered = sorted(groups.items(), key=lambda g: (g[0] is None, str(type(g[0])), g[0]))
        if 1 < len(groups) <= 2 * count and all(_are_apart(g) for g in groups.values()):
            joined = _joined([g for _, g in ordered])
            if is_one and not _lie_between(joined):
                continue
            return [Scan(_in_order(g), part=i) for i, g in enumerate(joined, 1)]
    if is_one:
        return [Scan(whole)]
    parts = [[ps[i] for ps in seen.values() if i < len(ps)] for i in range(count)]
    return [Scan(_in_order(g), part=i) for i, g in enumerate(parts, 1)]


def _are_apart(pictures: list[Picture]) -> bool:
    """Return whether no two pictures show the same place."""
    return len({round(p.along / _NEAR) for p in pictures}) == len(pictures)


def _is_even(pictures: list[Picture]) -> bool:
    """Return whether some pictures in order all have the same distance."""
    gaps = np.diff([p.along for p in pictures])
    return len(gaps) == 0 or not _uneven(gaps, float(np.median(gaps)))


def _lie_between(groups: list[list[Picture]]) -> bool:
    """Return whether groups are scans of the same region, whose slices only miss each other."""
    ordered = sorted((_in_order(g) for g in groups), key=lambda g: g[0].along)
    if len(ordered) < 2 or not all(len(g) > 3 and _is_even(g) for g in ordered):
        return False
    pairs = pairwise(ordered)
    return all(after[0].along < before[-1].along for before, after in pairs)


def _joined(groups: list[list[Picture]]) -> list[list[Picture]]:
    """Join groups that go on where another ends, as when a scan was made in two parts."""
    found: list[list[Picture]] = []
    for group in groups:
        for earlier in reversed(found):
            both = _in_order([*earlier, *group])
            gaps = np.diff([p.along for p in both])
            if _are_apart(both) and gaps.max() < 1.5 * np.median(gaps):
                earlier.extend(group)
                break
        else:
            found.append(group)
    return found


def _in_order(pictures: Iterable[Picture]) -> list[Picture]:
    return sorted(pictures, key=lambda p: p.along)


# --- Where slices lie --------------------------------------------------------------------


@dataclass(frozen=True)
class Place:
    """Where the slices of a scan lie in the patient."""

    matrix: NDArray[np.float64] | None  # 4 x 4, from the middle of a pixel to millimeters
    spacing: Vector | None  # between columns, rows and slices
    notes: list[str]


def place_of(scan: Scan, first: Dataset) -> Place:
    """Return where the slices of a scan lie, and what is wrong with their distances."""
    pictures = scan.pictures
    at = pictures[0]
    pixel = at.spacing or _spacing_without_position(first)
    if not at.position or not at.orientation or scan.is_loop:
        return Place(None, (pixel[1], pixel[0]) if pixel else None, [])
    down, across = pixel or (1.0, 1.0)
    along = np.array([p.along for p in pictures])
    step, notes = _step(first), []
    direction = np.array(at.normal)
    if len(pictures) > 1:
        gaps = np.diff(along)
        step = float(np.median(gaps))
        notes = _uneven(gaps, step)
        ends = np.array(pictures[-1].position) - np.array(at.position)
        # Not the normal: with a tilted scanner, each slice is also shifted a little.
        direction = ends / (along[-1] - along[0])
        step = float((along[-1] - along[0]) / len(gaps)) if notes else step
    matrix = np.eye(4)
    matrix[:3, 0] = np.array(at.orientation[:3]) * across
    matrix[:3, 1] = np.array(at.orientation[3:]) * down
    matrix[:3, 2] = direction * step
    matrix[:3, 3] = at.position
    return Place(matrix, (across, down, step), notes)


def _uneven(gaps: NDArray[np.float64], step: float) -> list[str]:
    allowed = max(0.02 * step, 0.05)
    off = np.abs(gaps - step) > allowed
    if not off.any():
        return []
    times = gaps[off] / step
    is_few = off.sum() <= max(0.1 * len(gaps), 1)
    if is_few and (np.abs(times - times.round()) < 0.1).all() and (times > 1.5).all():
        n = int((times.round() - 1).sum())
        where = int(np.flatnonzero(off)[0]) + 1
        what = "1 slice is missing" if n == 1 else f"{n:,} slices are missing"
        return [f"{what}, the first after slice {where}. Distances and volumes are not exact there"]
    low, high = gaps.min(), gaps.max()
    return [f"The slices are {low:.1f} to {high:.1f} mm apart, so volumes are not exact"]


def _step(ds: Dataset) -> float:
    own, shared = groups_of(ds, 0)
    measures = _group(own, shared, "PixelMeasuresSequence")
    for value in (ds.get("SpacingBetweenSlices"), ds.get("SliceThickness")):
        if found := _number(value):
            return abs(found)
    return abs(_number(measures.get("SliceThickness")) or 1.0)


def _spacing_without_position(ds: Dataset) -> Vector | None:
    """Return the size of the pixels of X-rays and ultrasound, as rows and columns."""
    if found := _numbers(ds.get("ImagerPixelSpacing"), 2):
        return found
    regions = ds.get("SequenceOfUltrasoundRegions") or []
    centimeters = 3
    sizes = {
        (abs(float(r.PhysicalDeltaY)) * 10, abs(float(r.PhysicalDeltaX)) * 10)
        for r in regions
        if r.get("PhysicalUnitsXDirection") == r.get("PhysicalUnitsYDirection") == centimeters
        and r.get("PhysicalDeltaX")
        and r.get("PhysicalDeltaY")
    }
    return sizes.pop() if len(sizes) == 1 else None


# --- Pixels ------------------------------------------------------------------------------


@dataclass(frozen=True)
class Values:
    """How the numbers in a file become the values they stand for."""

    slope: float
    intercept: float
    low: float  # what stored numbers can be at least and at most
    high: float


def is_color(ds: Dataset) -> bool:
    """Return whether a file shows colors."""
    return int(ds.get("SamplesPerPixel") or 1) > 1 or "PALETTE" in str(
        ds.get("PhotometricInterpretation")
    )


def values_of(ds: Dataset, frame: int | None) -> Values:
    """Return how the numbers of a picture become values."""
    own, shared = groups_of(ds, frame)
    scale = _group(own, shared, "PixelValueTransformationSequence") or ds
    slope, intercept = _number(scale.get("RescaleSlope")), _number(scale.get("RescaleIntercept"))
    bits = int(ds.get("BitsStored") or ds.get("BitsAllocated") or 16)
    signed = bool(ds.get("PixelRepresentation"))
    low, high = (-(1 << (bits - 1)), (1 << (bits - 1)) - 1) if signed else (0, (1 << bits) - 1)
    if ds.get("ModalityLUTSequence"):
        slope, intercept, low, high = 1.0, 0.0, 0, 0xFFFF
    return Values(slope or 1.0, intercept or 0.0, low, high)


def pixels_of(ds: Dataset, frame: int | None) -> NDArray[Any]:
    """Return a picture as the stored numbers [row, column], or as colors with 8 bits.

    Raises:
        Unreadable: If it is damaged or in a form that nothing here decodes.
    """
    try:
        if "TransferSyntaxUID" not in getattr(ds, "file_meta", Dataset()):
            ds.file_meta = getattr(ds, "file_meta", None) or FileMetaDataset()
            ds.file_meta.TransferSyntaxUID = syntax_of(ds)
        found = pixel_array(ds, index=frame if frame is not None else 0)
        if "PALETTE" in str(ds.get("PhotometricInterpretation")):
            found = apply_color_lut(found, ds)
        elif ds.get("ModalityLUTSequence"):
            found = apply_modality_lut(found, ds)
    except MemoryError:
        raise
    except Exception:
        name = syntax_of(ds).name
        raise Unreadable(f"The pixels of a file are damaged or cannot be read ({name})") from None
    if found.ndim == 3 and found.dtype != np.uint8:
        found = (found >> (int(ds.get("BitsStored") or 16) - 8)).astype(np.uint8)
    return found


# --- What is known about a scan ----------------------------------------------------------

_KIND_NAMES = {
    **{"CT": "CT", "MR": "MR", "PT": "PET", "NM": "Nuclear medicine", "US": "Ultrasound"},
    **{"DX": "X-ray", "CR": "X-ray", "RF": "X-ray", "XA": "Angiography", "MG": "Mammogram"},
    **{"OCT": "OCT", "OPT": "OCT", "OP": "Eye", "ES": "Endoscopy", "IVUS": "Ultrasound"},
}
_UNITS = {"HU": "HU", "BQML": "Bq/ml", "GML": "SUV", "SUV": "SUV", "OD": "OD", "CNTS": "counts"}


def kind_of(ds: Dataset) -> str:
    """Return what kind of scan a file is of, as people say it."""
    code = str(ds.get("Modality") or "")
    return _KIND_NAMES.get(code, code or "Scan")


def unit_of(ds: Dataset) -> str | None:
    """Return the unit of the values."""
    said = str(ds.get("RescaleType") or ds.get("Units") or "").upper()
    if said in _UNITS:
        return _UNITS[said]
    return "HU" if ds.get("Modality") == "CT" else None


def windows_of(ds: Dataset, frame: int | None) -> list[tuple[str, float, float]]:
    """Return the windows that a file proposes: a name, the center and the width."""
    own, shared = groups_of(ds, frame)
    place = _group(own, shared, "FrameVOILUTSequence") or ds
    centers = [_number(v) for v in _values(place.get("WindowCenter"))]
    widths = [_number(v) for v in _values(place.get("WindowWidth"))]
    names = [str(v or "") for v in _values(place.get("WindowCenterWidthExplanation"))]
    names += [""] * len(centers)
    found = [
        (name.strip().capitalize() or "As taken", c, w)
        for name, c, w in zip(names, centers, widths, strict=False)
        if c is not None and w is not None and w >= 1
    ]
    return found


def loop_rate(ds: Dataset) -> float:
    """Return how many pictures a second a loop shows."""
    for name in ("RecommendedDisplayFrameRate", "CineRate"):
        if found := _number(ds.get(name)):
            return min(max(found, 1), 120)
    time = _number(ds.get("FrameTime"))
    if not time and (times := ds.get("FrameTimeVector")):
        steps = [t for v in _values(times) if (t := _number(v))]
        time = float(np.median(steps)) if steps else None
    return min(max(round(1000 / time, 2), 1), 120) if time else 15.0


def about(ds: Dataset, who: Identity) -> dict[str, Any]:
    """Return the technical facts that people filter by. Nothing else of a file is kept."""
    side = {"L": "left", "R": "right"}.get(
        str(ds.get("ImageLaterality") or ds.get("Laterality") or "").upper(), ""
    )
    view = " ".join(filter(None, [str(ds.get("ViewPosition") or "")[:16], side]))
    texts = {
        "scan": kind_of(ds),
        "body_part": str(ds.get("BodyPartExamined") or "").capitalize(),
        "view": view,
        "series": str(ds.get("SeriesDescription") or ""),
        "maker": str(ds.get("Manufacturer") or ""),
        "model": str(ds.get("ManufacturerModelName") or ""),
    }
    found: dict[str, Any] = {k: v for k, t in texts.items() if (v := who.without(t))}
    if str(ds.get("ContrastBolusAgent") or "") or "ContrastBolusAgentSequence" in ds:
        found["contrast"] = True
    for name, tag in (("tube_kv", "KVP"), ("field_t", "MagneticFieldStrength")):
        if value := _number(ds.get(tag)):
            found[name] = value
    if who.patient:
        found["patient"] = who.patient
    if series := str(ds.get("SeriesInstanceUID") or ""):
        found["series_uid"] = series
    return found


def warnings_of(ds: Dataset) -> list[str]:
    """Return what people should know about a file before they open it."""
    said = str(ds.get("BurnedInAnnotation") or "").upper()
    if said == "YES":
        return ["The file says that patient data is written into the picture"]
    return [LOOK_FOR_NAMES] if may_show_names(ds) else []


LOOK_FOR_NAMES = "Look for names in the picture. The file does not say that there are none"


def may_show_names(ds: Dataset) -> bool:
    """Return whether a name could be written into the picture, and the file does not say.

    Ultrasound machines write it at the top, and pictures taken from a screen show what was there.
    """
    if str(ds.get("BurnedInAnnotation") or "").upper() in ("YES", "NO"):
        return False
    is_photographed = str(ds.get("SOPClassUID") or "").startswith(_PHOTOGRAPHED)
    return is_photographed or ds.get("Modality") in ("US", "IVUS", "ES", "XC", "OT", "SC")


def left_out(kinds: Counter[str]) -> Iterator[str]:
    """Say which files of a folder show nothing to label."""
    for kind, n in kinds.most_common():
        files = "1 file" if n == 1 else f"{n:,} files"
        if kind in ("SEG", "RTSTRUCT"):
            yield (
                f"{files} with labels ({kind}) were left out. Import {kind} files as labels of a "
                "project"
                if kind == "SEG"
                else f"{files} with outlines (RTSTRUCT) were left out"
            )
        elif kind == "SM":
            them = "a whole slide" if n == 1 else "whole slides"
            yield f"{files} with {them} in DICOM (SM) were left out. {_SLIDES_AS}"
        else:
            yield f"{files} without a picture were left out ({kind or 'DICOMDIR'})"
