"""All scans of a patient together: how they find each other, and what a study takes from them."""

import csv
import io
import json
from typing import Any
from uuid import uuid4

import highdicom
import numpy as np
import pydicom
import pytest
from pydicom import uid
from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.formats.base import ExportItem, ExportLabel
from openannotate_server.labels import Kind
from openannotate_server.measuring import Measured, Reading, agreement, measure
from openannotate_server.media import dicom
from openannotate_server.models import Dataset, Job, Project
from openannotate_server.voxels import Origin
from tests import sample_scans as sample
from tests.test_exports import do_task, make
from tests.test_formats_scans import AREAS, LIVER, load, scans, track, unpacked
from tests.test_media import stored
from tests.test_scans import header_of, send
from tests.world import Person, World

PET = {
    "SOPClassUID": uid.PositronEmissionTomographyImageStorage,
    "Modality": "PT",
    "SeriesInstanceUID": f"{sample.SERIES[:50]}.77",
    "SeriesDescription": "Torso AC",
    "SeriesNumber": 7,
    "Units": "BQML",
    "RescaleIntercept": 0,
    "WindowCenter": None,
    "WindowWidth": None,
    "CorrectedImage": ["ATTN", "DECY"],
    "DecayCorrection": "START",
    "SeriesDate": "20260114",
    "SeriesTime": "140000",
    "AcquisitionDate": "20260114",
    "AcquisitionTime": "140300",
    "PatientWeight": 70,
}


def dose(becquerels: float = 350e6, start: str = "121000.00") -> pydicom.Dataset:
    """Return what was given to a patient, 110 minutes before a scan at two: one half-life."""
    ds = pydicom.Dataset()
    ds.RadionuclideTotalDose, ds.RadionuclideHalfLife = becquerels, 6600
    ds.RadiopharmaceuticalStartTime = start
    return ds


def pet(folder: str = "pet/", slices: int = 6, **tags: Any) -> dict[str, bytes]:
    """Return a PET of the same study as sample.ct(), with 2,500 Bq/ml in the liver."""
    values = np.where(sample.liver(slices), 2500, 100).astype(np.int16)
    tags = PET | {"RadiopharmaceuticalInformationSequence": [dose()]} | tags
    return {
        f"{folder}{n}": sample.dicom_file(values[n], 50 + n, **tags | place(n))
        for n in range(slices)
    }


def place(n: int) -> dict[str, Any]:
    return {"ImagePositionPatient": [-18.0, -15.0, 5.0 * n]}


async def link(world: World, dataset: Dataset) -> dict[str, Any]:
    """Look for the scans of each patient now, and return what was found."""
    manager = await world.person("manager")
    job = await manager.post(f"/datasets/{dataset.id}/patients", expect=202)
    await world.run_jobs()
    return (await manager.get(f"/jobs/{job['id']}"))["result"]


def beside(item: Any) -> dict[str, str]:
    return {b["name"]: b["key"] for b in item.beside or []}


# --- Finding each other ------------------------------------------------------------------


async def test_the_series_of_a_study_find_each_other(world: World):
    """Given CT and PET of one study, and a CT of it six weeks later, only the first two join.

    The days between the scans are there, and the job for it starts by itself after the import.
    """
    later = {
        "StudyInstanceUID": f"{sample.STUDY[:50]}.9",
        "SeriesInstanceUID": f"{sample.SERIES[:50]}.9",
        "FrameOfReferenceUID": f"{sample.PLACE[:50]}.9",
        "StudyDate": "20260225",
    }
    other = {"PatientID": "MRN-1", "PatientName": "Somebody^Else"}
    other |= {name: f"1.2.3.{n}" for n, name in enumerate(later) if name.endswith("UID")}
    files = sample.ct(folder="a/ct/") | pet("a/pet/") | sample.ct(folder="b/", **later)
    dataset, _ = await send(world, "x.tar", sample.tar(files | sample.ct(folder="c/", **other)))
    async with session() as db:
        job = await db.scalar(select(Job).where(Job.kind == "dataset.patients"))
        assert job and job.state == "queued" and not job.payload["everything"]
    assert await link(world, dataset) == {"scans": 4, "linked": 2, "patients": 1}
    items = await world.items_of(dataset)
    assert beside(items["a/ct"]) == {"PET": "a/pet"} and beside(items["a/pet"]) == {"CT": "a/ct"}
    assert not beside(items["b"]) and not beside(items["c"])
    assert items["a/pet"].meta["series_name"] == "PET"
    days = {k: i.meta["days_since_first_scan"] for k, i in items.items()}
    assert days == {"a/ct": 0, "a/pet": 0, "b": 42, "c": 0}


async def test_names_of_files_tell_which_are_of_one_patient(world: World):
    """Given folders as nnU-Net and BraTS have them, channels and sequences join.

    Scans that are only numbered are those of several patients, and what somebody had put beside
    a scan stays.
    """
    scan = sample.nifti_file(sample.body().transpose(2, 1, 0))
    names = ["imagesTr/a_0000", "imagesTr/a_0001", "p1/p1_t1ce", "p1/p1_flair", "p1/p1_t2"]
    names += ["x/scan_0000", "x/scan_0001"]
    dataset, _ = await send(world, "x.tar", sample.tar({f"{n}.nii.gz": scan for n in names}))
    manager = await world.person("manager")
    given = {"key": "p1/p1_t2.nii.gz", "metadata": {}, "beside": [
        {"name": "Mine", "key": "p1/p1_flair.nii.gz"}]}  # fmt: skip
    uri = (await world.items_of(dataset))["p1/p1_t2.nii.gz"].uri
    await manager.post(f"/datasets/{dataset.id}/items", {"items": [given | {"uri": uri}]}, 201)
    await world.run_jobs()
    await link(world, dataset)
    items = await world.items_of(dataset)
    assert beside(items["imagesTr/a_0000.nii.gz"]) == {"Channel 1": "imagesTr/a_0001.nii.gz"}
    assert list(beside(items["p1/p1_flair.nii.gz"])) == ["T1 with contrast", "T2"]
    assert list(beside(items["p1/p1_t2.nii.gz"])) == ["Mine", "T1 with contrast"]
    assert not beside(items["x/scan_0000.nii.gz"])


async def test_series_without_a_shared_place_are_linked_by_hand(world: World):
    """Given two MR of one day whose files do not agree on where things are, a person says it.

    Whoever opens the item then finds both at the same place, and so does an export.
    """
    mr = {"Modality": "MR", "SOPClassUID": uid.MRImageStorage, "WindowCenter": None}
    first = mr | {"SeriesDescription": "t1 axial"}
    second = mr | {"SeriesDescription": "t2_flair", "SeriesInstanceUID": "1.2.3.1"}
    second |= {"StudyInstanceUID": "1.2.3.2", "FrameOfReferenceUID": "1.2.3.3"}
    values = sample.body()
    moved = {
        f"b/{n}": sample.dicom_file(
            values[n], 70 + n, **second | {"ImagePositionPatient": [-18.0, -15.0, 5.0 * n + 100]}
        )
        for n in range(6)
    }
    owner, project, dataset = await scans(world, sample.ct(folder="a/", **first) | moved)
    await link(world, dataset)
    space = await owner.post(f"/projects/{project.id}/next")
    [other] = space["item"]["beside"]
    assert (space["item"]["key"], other["name"]) == ("a", "FLAIR")
    assert other["placed"] is False and other["shift"] is None
    body = {"name": "FLAIR", "shift": [0, 0, 100]}
    stranger = await world.person("annotator")
    await stranger.put(f"/tasks/{space['task']['id']}/beside", body, 404)
    await owner.put(f"/tasks/{space['task']['id']}/beside", body, 204)
    again = await owner.get(f"/tasks/{space['task']['id']}")
    assert again["item"]["beside"][0]["shift"] == [0, 0, 100]
    [back] = (await world.items_of(dataset))["b"].beside or []
    assert back["shift"] == [0, 0, -100], "the same the other way round"

    await do_task(owner, project, track("liver", LIVER))
    files = await unpacked(owner, await make(world, owner, project, "nifti", include_media=True))
    assert json.loads(files["dataset.json"])["channel_names"] == {"0": "T1", "1": "FLAIR"}
    here, there = (load(files[f"imagesTr/a_000{n}.nii.gz"]) for n in (0, 1))
    assert np.array_equal(here.get_fdata(), there.get_fdata())
    assert np.array_equal(here.affine, there.affine)


# --- What a study takes from them --------------------------------------------------------


def _ramp(matrix: np.ndarray, shape: tuple[int, int, int]) -> np.ndarray:
    """Return voxels [i, j, k] whose value says where they are: 10 x + 3 y + z in millimeters."""
    i, j, k = np.mgrid[: shape[0], : shape[1], : shape[2]]
    places = (
        np.einsum("ab,bijk->aijk", matrix[:3, :3], np.stack([i, j, k]))
        + matrix[:3, 3, None, None, None]
    )
    return np.rint(10 * places[0] + 3 * places[1] + places[2]).astype(np.int16)


async def test_nnunet_gets_every_series_on_the_voxels_of_the_labeled_one(world: World):
    """Given a sagittal scan beside an axial one, both channels have the same voxels.

    The values of the other one are those of the same places.
    """
    axial, sagittal = np.diag([2.0, 2, 4, 1]), np.zeros((4, 4))
    sagittal[1, 0], sagittal[2, 1], sagittal[0, 2], sagittal[3, 3] = 1, 1, 1.5, 1
    sagittal[:3, 3] = -10, -10, -10
    files = {
        "p1/t1.nii.gz": sample.nifti_file(_ramp(axial, (20, 18, 6)), axial),
        "p1/flair.nii.gz": sample.nifti_file(_ramp(sagittal, (60, 50, 40)), sagittal),
    }
    owner, project, dataset = await scans(world, files)
    await link(world, dataset)
    box = {"frame": 2, "shape": {"x": 3, "y": 3, "w": 4, "h": 5}}
    mark = {"id": str(uuid4()), "class_id": "tumor", "kind": "bbox"}
    await do_task(owner, project, mark | {"data": {"keyframes": [box], "end_frame": 2}})
    made = await make(world, owner, project, "nifti", include_media=True)
    files_ = await unpacked(owner, made)
    channels = json.loads(files_["dataset.json"])["channel_names"]
    [case] = {n.split("/")[1][:-12] for n in files_ if n.startswith("imagesTr/")}
    first, second = (load(files_[f"imagesTr/{case}_000{n}.nii.gz"]) for n in (0, 1))
    assert set(channels.values()) == {"T1", "FLAIR"} and first.shape == second.shape
    assert np.array_equal(first.affine, second.affine)
    inside = second.get_fdata() > second.get_fdata().min()
    assert inside.mean() > 0.3
    assert np.abs(first.get_fdata() - second.get_fdata())[inside].max() <= 1


async def test_a_pet_is_shown_in_suv_and_forgets_what_that_is_made_of(world: World):
    """Given a PET with the dose and the weight, only the factor stays, and it is right.

    Half of 350 MBq in 70 kg is 2,500 Bq in each gram, so 2,500 Bq/ml are an SUV of 1. Without
    a correction for what the body absorbs there is no SUV.
    """
    raw = dicom.read(pet()["pet/0"])
    assert dicom.suv_factor(raw) == pytest.approx(1 / 2500)
    kept, _ = dicom.clean(raw)
    assert dicom.suv_factor(kept) == pytest.approx(1 / 2500, rel=1e-5)
    text = str(kept)
    assert "Weight" not in text and "Dose" not in text and "1210" not in text
    raw.CorrectedImage = ["DECY"]
    assert dicom.suv_factor(raw) is None
    night = dicom.read(pet(SeriesTime="001000", AcquisitionTime="001000")["pet/0"])
    night.RadiopharmaceuticalInformationSequence = [dose(start="222000")]
    assert dicom.suv_factor(night) == pytest.approx(1 / 2500), "given before midnight"
    moved = dicom.read(pet()["pet/0"])
    given = moved.RadiopharmaceuticalInformationSequence[0]
    given.RadiopharmaceuticalStartDateTime = "19900101121000"
    assert dicom.suv_factor(moved) == pytest.approx(1 / 2500), "only the other dates were moved"

    dataset, _ = await send(world, "x.tar", sample.tar(pet()))
    header = header_of(await stored((await world.items_of(dataset))["pet"].view_key))
    assert header["unit"] == "Bq/ml" and header["suv"] == pytest.approx(1 / 2500, rel=1e-5)
    first = header["windows"][0]
    assert (first["name"], first["center"], first["width"]) == ("SUV 0 to 5", 6250, 12500)


DIAMETERS = {
    "points": [{"id": i, "name": i} for i in ("a", "b", "c", "d")],
    "edges": [["a", "b"], ["c", "d"]],
}
MEASURED = {
    "classes": [
        *AREAS["classes"],
        {"id": "size", "name": "Size", "color": "#111111", "kinds": ["keypoints"],
         "skeleton": DIAMETERS},
    ]
}  # fmt: skip


def diameters(long: float) -> dict[str, Any]:
    """Return two diameters on the third slice: so many pixels across, and 10 down."""
    points = {"a": [5, 15, 2], "b": [5 + long, 15, 2], "c": [10, 10, 2], "d": [10, 20, 2]}
    keyframes = [{"frame": 2, "shape": {"points": points}}]
    data = {"keyframes": keyframes, "end_frame": 2}
    return {"id": str(uuid4()), "class_id": "size", "kind": "keypoints", "data": data}


async def _read_by_two(world: World) -> tuple[Person, Project]:
    """Return a project with three PET that two readers measured, and its owner."""
    files: dict[str, bytes] = {}
    for n in range(3):
        own = {"PatientID": f"MRN-{n}000", "StudyInstanceUID": f"1.2.{n}.1"}
        own |= {"SeriesInstanceUID": f"1.2.{n}.2", "FrameOfReferenceUID": f"1.2.{n}.3"}
        files |= pet(f"p{n}/", **own)
    dataset, _ = await send(world, "x.tar", sample.tar(files))
    owner = await world.person()
    body = {"name": "Lesions", "modality": "volume", "label_schema": MEASURED}
    body |= {"dataset_id": str(dataset.id)}
    body |= {"workflow": {"review_percent": 0, "labels_per_item": 2}}
    made = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    project = Project(id=made["id"], org_id=world.org.id)
    for reader, more in ((owner, 0), (await world.person("manager"), 2)):
        for n in range(3):
            marks = [diameters(20 + 4 * n + more)]
            await do_task(reader, project, *marks, *([track("liver", LIVER)] if not more else []))
    return owner, project


async def test_measurements_are_a_row_for_each_label_and_reader(world: World):
    """Given two readers of three lesions, the table has their numbers in the units of the scan.

    One reader always measures 1.5 mm more, which the comparison says.
    """
    owner, project = await _read_by_two(world)
    options = {"all_labels": True}
    files = await unpacked(owner, await make(world, owner, project, "measurements", **options))
    rows = list(csv.DictReader(io.StringIO(files["measurements.csv"].decode())))
    sizes = [r for r in rows if r["class"] == "Size"]
    assert len(sizes) == 6 and len({r["reader"] for r in sizes}) == 2
    assert {r["slice"] for r in sizes} == {"3"} and {r["width_mm"] for r in sizes} == {"8.0"}
    assert sorted(float(r["length_mm"]) for r in sizes) == [15, 16.5, 18, 19.5, 21, 22.5]
    liver = next(r for r in rows if r["class"] == "Liver")
    voxels = LIVER.sum() * 0.75 * 0.8 * 5 / 1000
    assert float(liver["volume_ml"]) == pytest.approx(voxels, rel=1e-4)
    assert (liver["unit"], float(liver["mean"])) == ("Bq/ml", 2500)
    assert float(liver["suv_highest"]) == pytest.approx(1, rel=1e-4)
    assert liver["patient"] and "MRN" not in liver["patient"]
    assert b"ICC(2,1)" in files["agreement.csv"]

    body = {"format": "measurements", "options": options}
    found = await owner.post(f"/projects/{project.id}/exports/readers", body)
    length = next(m for m in found["measures"] if m["measure"] == "length_mm")
    assert (length["things"], length["readers"], length["same_readers"]) == (3, 2, True)
    [pair] = length["pairs"]
    assert abs(pair["bias"]) == pytest.approx(1.5) and pair["low"] == pytest.approx(pair["high"])


async def test_a_lesion_on_ct_is_measured_in_the_pet_beside_it(world: World):
    """Given a CT with the liver marked and a PET beside it, the table has the SUV of the PET."""
    owner, project, dataset = await scans(world, sample.ct(folder="ct/") | pet())
    await link(world, dataset)
    await do_task(owner, project, track("liver", LIVER))
    files = await unpacked(owner, await make(world, owner, project, "measurements"))
    [row] = csv.DictReader(io.StringIO(files["measurements.csv"].decode()))
    assert (row["unit"], row["suv_from"]) == ("HU", "PET")
    assert [float(row[f"suv_{n}"]) for n in ("lowest", "mean", "highest")] == pytest.approx([1] * 3)


def test_the_correlation_is_that_of_shrout_and_fleiss():
    """Given the six things and four judges of their paper, both correlations are theirs."""
    table = [[9, 2, 5, 8], [6, 1, 3, 2], [8, 4, 6, 8], [7, 1, 2, 6], [10, 5, 6, 9], [6, 2, 4, 7]]

    def reading(n: int, judge: int, value: float) -> Reading:
        return Reading(f"{n}", "x", f"{judge}", Measured(0, numbers={"length_mm": value}))

    whole = [reading(n, j, v) for n, row in enumerate(table) for j, v in enumerate(row)]
    [found] = agreement(whole, ["length_mm"])
    assert round(found.correlation or 0, 2) == 0.29 and found.same_readers
    assert len(found.pairs) == 6
    named = [
        Reading(r.item, "x", r.reader if r.item != "0" else f"other {r.reader}", r.measured)
        for r in whole
    ]
    [mixed] = agreement(named, ["length_mm"])
    assert round(mixed.correlation or 0, 2) == 0.17 and not mixed.same_readers


def test_an_outline_has_two_diameters_on_its_largest_slice():
    """Given a turned box that grows over the slices, its length and width are those of the last."""
    origin = Origin(width=100, height=100, slices=3, spacing=[2.0, 2.0, 3.0])
    item = ExportItem(uuid4(), "a", "volume", "", frame_count=3, origin=origin)  # type: ignore[arg-type]
    shapes = [
        {"frame": n, "shape": {"x": 20, "y": 20, "w": 10 + n, "h": 4, "r": 30}} for n in range(3)
    ]
    label = ExportLabel(uuid4(), "x", Kind.BBOX, {"keyframes": shapes, "end_frame": 2})
    found = measure(label, item, None)
    assert found and found.slice == 2 and found.slices == 3
    assert found.numbers["length_mm"] == pytest.approx(2 * np.hypot(12, 4))
    assert found.numbers["area_mm2"] == pytest.approx(12 * 4 * 4)
    assert found.numbers["volume_ml"] == pytest.approx((10 + 11 + 12) * 4 * 4 * 3 / 1000)


# --- Said truthfully ---------------------------------------------------------------------


async def test_dicom_seg_says_what_drew_the_slices(world: World):
    """Given a mask with slices that nobody drew, its segment is not called manual."""
    owner, project, _ = await scans(world, sample.ct())
    helped = track("liver", LIVER)
    frames = [n for n in range(6) if LIVER[n].any()]
    shape = helped["data"]["keyframes"][0]["shape"]
    helped["data"]["keyframes"] = [
        {"frame": n, "shape": shape} | ({"computed": "filled"} if n == frames[1] else {})
        for n in frames
    ]
    by_hand = track("tumor", LIVER) | {"id": str(uuid4())}
    by_hand["data"] = {"keyframes": [{"frame": 2, "shape": shape}], "end_frame": 2}
    await do_task(owner, project, helped, by_hand)
    files = await unpacked(owner, await make(world, owner, project, "dicom_seg"))
    seg = highdicom.seg.segread(io.BytesIO(files["segmentations/scan.dcm"]))
    said = {s.SegmentLabel: s for s in seg.SegmentSequence}
    assert said["Liver"].SegmentAlgorithmType == "SEMIAUTOMATIC"
    assert "filled in" in said["Liver"].SegmentAlgorithmName
    assert said["Left tumor"].SegmentAlgorithmType == "MANUAL"


async def test_a_slide_in_dicom_is_refused_with_what_works(world: World):
    """Given a whole slide and an ultrasound, one is left out and the other may show a name."""
    slide = sample.dicom_file(
        sample.body()[0], SOPClassUID=uid.VLWholeSlideMicroscopyImageStorage, Modality="SM"
    )
    echo = sample.dicom_file(
        sample.body()[1], 1, Modality="US", SOPClassUID=uid.UltrasoundImageStorage,
        SeriesInstanceUID="1.2.3.4",
    )  # fmt: skip
    dataset, result = await send(world, "x.tar", sample.tar({"a/slide": slide, "b/echo": echo}))
    notes = " ".join(result["notes"])
    assert "SVS, NDPI or a TIFF in tiles" in notes and "Look for names in the picture" in notes
    [item] = (await world.items_of(dataset)).values()
    assert item.notes == [dicom.LOOK_FOR_NAMES]
    await world.add_files(dataset, {"slide.dcm": slide})
    await world.run_jobs()
    assert "SVS" in ((await world.items_of(dataset))["slide.dcm"].error or "")
