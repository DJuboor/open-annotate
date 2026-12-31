"""Medical images: DICOM and NIfTI files become one item for each scan, without the patient."""

import io
import json
import logging
import struct
import zipfile
from typing import Any

import numpy as np
import obstore
import pydicom
import pytest
from pydicom import uid
from pydicom.datadict import DicomDictionary
from sqlalchemy import text

from openannotate_server.db import session
from openannotate_server.media import dicom, jpeg, nifti
from openannotate_server.media.volumes import slice_of
from openannotate_server.models import Dataset, Item
from openannotate_server.scans import receive
from openannotate_server.storage import own
from openannotate_server.voxels import origin_in
from tests import sample_scans as sample
from tests.test_imports import bucket, run
from tests.test_media import files_of, stored
from tests.world import World


async def send(
    world: World, name: str, *parts: bytes, dataset: Dataset | None = None, **more: Any
) -> Any:
    """Send parts of a folder, import them, and return the dataset and the result of the import."""
    manager = await world.person("manager")
    dataset = dataset or await world.dataset()
    path = f"/datasets/{dataset.id}"
    uris = [
        (await manager.post(f"{path}/scans", content=p, params={"name": name}, expect=201))["uri"]
        for p in parts
    ]
    job = await manager.post(f"{path}/imports", {"source": "scans", "uris": uris} | more, 202)
    await world.run_jobs()
    return dataset, (await manager.get(f"/jobs/{job['id']}"))["result"]


async def values_in(item: Item) -> np.ndarray:
    """Return the values in the copy of an item [slice, row, column]."""
    copy = await stored(item.view_key)
    return np.stack([slice_of(copy, n) for n in range(item.frame_count or 1)])


def header_of(copy: bytes) -> dict[str, Any]:
    """Return the header of a copy."""
    assert copy[:4] == b"OAVL"
    (length,) = struct.unpack("<I", copy[4:8])
    return json.loads(copy[8 : 8 + length])


# --- One item for each scan --------------------------------------------------------------


async def test_a_folder_becomes_one_item_with_real_values(world: World):
    """Given files without endings in two parts, one item has the slices in their order in space."""
    files = list(sample.ct().items())
    dataset, result = await send(
        world, "scan.tar", sample.tar(dict(files[:2])), sample.tar(dict(files[2:])), tags=["night"]
    )
    assert (result["created"], result["failed"], result["notes"]) == (1, 0, [])
    item = (await world.items_of(dataset))["scan"]
    assert (item.state, item.modality, item.frame_count) == ("ready", "volume", 6), item.error
    assert (item.width, item.height) == (48, 40)
    assert np.array_equal(await values_in(item), sample.body())
    assert item.tags == ["night"]
    header = header_of(await stored(item.view_key))
    assert header["spacing"] == [0.75, 0.8, 5] and header["unit"] == "HU"
    assert header["matrix"] == [0.75, 0, 0, -18, 0, 0.8, 0, -15, 0, 0, 5, 0]
    assert header["letters"]["left"] == "R" and header["letters"]["last"] == "S"
    assert header["windows"][0] == {"name": "As taken", "center": 40, "width": 400}
    assert item.meta | {"scan": "CT", "tube_kv": 120, "slice_mm": 5} == item.meta
    left = [f for f in await files_of(world) if f.endswith("scans.zip")]
    assert not left, "the parcels are deleted once the items have files of their own"


async def test_a_mixed_folder_is_sorted_out(world: World):
    """Given two series, a scout, a report and a mask in one folder, there is an item for each."""
    other = uid.generate_uid()
    scout = [1, 0, 0, 0, 0, -1]
    files = sample.ct(folder="ann/") | {
        "ann/x1": sample.dicom_file(
            sample.body()[0], 90, ImageOrientationPatient=scout, ImageType=["ORIGINAL", "LOCALIZER"]
        ),
        "ann/report": sample.dicom_file(sample.body()[0], 91, Modality="SR"),
        "ann/seg": sample.dicom_file(sample.body()[0], 92, Modality="SEG"),
        "ann/notes.txt": b"hello",
    }
    files |= {
        f"ann/b{n}": sample.dicom_file(
            sample.body()[n], n, SeriesInstanceUID=other, SOPInstanceUID=f"{other[:50]}.{n}",
            SeriesDescription="Lung", SeriesNumber=4,
        )
        for n in range(4)
    }  # fmt: skip
    dataset, result = await send(world, "ann.tar", sample.tar(files))
    items = await world.items_of(dataset)
    assert {k: i.frame_count for k, i in items.items()} == {
        "ann/3 Abdomen 5.0 for": 6,
        "ann/4 Lung": 4,
    }
    said = " ".join(result["notes"])
    assert "Left out 1 picture" in said and "SR" in said and "Import SEG files as labels" in said
    assert result["skipped"] == {"txt": 1}


async def test_scans_of_the_same_place_are_told_apart(world: World):
    """Given two phases in one series, each is an item."""
    files = {}
    for phase in (1, 2):
        for n in range(4):
            data = sample.dicom_file(
                sample.body()[n] + phase,
                n,
                AcquisitionNumber=phase,
                SOPInstanceUID=f"{sample.SERIES[:50]}.{phase}.{n}",
            )
            files[f"liver/{phase}{n}.dcm"] = data
    dataset, _ = await send(world, "liver.tar", sample.tar(files))
    items = sorted((await world.items_of(dataset)).items())
    assert [i.frame_count for _, i in items] == [4, 4]
    for phase, (key, item) in enumerate(items, 1):
        assert key.endswith(f"({phase})")
        assert np.array_equal(await values_in(item), sample.body()[:4] + phase)


async def test_phases_between_each_other_are_told_apart(world: World):
    """Given two phases whose slices lie between those of the other, they are not mixed up."""
    files = {}
    for phase, count in ((1, 6), (2, 9)):
        for n in range(count):
            files[f"liver/{phase}{n}.dcm"] = sample.dicom_file(
                sample.body()[n % 6] + phase,
                n,
                AcquisitionNumber=phase,
                InstanceNumber=10 * phase + n,
                SOPInstanceUID=f"{sample.SERIES[:50]}.{phase}.{n}",
                ImagePositionPatient=[-18, -15, 5 * n + 2.5 * (phase - 1)],
            )
    dataset, _ = await send(world, "liver.tar", sample.tar(files))
    items = sorted((await world.items_of(dataset)).items())
    assert [(i.frame_count, i.notes) for _, i in items] == [(6, []), (9, [])]


async def test_windows_that_differ_by_slice_are_not_used(world: World):
    """Given an MR whose files each say their own range, it opens with one that suits the scan."""
    files = {}
    for n in range(6):
        window = {"WindowCenter": 3000 + 100 * n, "WindowWidth": 6000 + 200 * n}
        about = {"Modality": "MR", "RescaleType": None} | window
        files[f"mr/{n}.dcm"] = sample.dicom_file(sample.body()[n], n, **about)
    dataset, _ = await send(world, "mr.tar", sample.tar(files))
    (item,) = (await world.items_of(dataset)).values()
    names = [w["name"] for w in header_of(await stored(item.view_key))["windows"]]
    assert names == ["Contrast", "All values"]


async def test_missing_slices_are_told(world: World):
    """Given a series without two of its slices, the item says so."""
    files = [d for n, d in enumerate(sample.ct(10).values()) if n not in (4, 5)]
    dataset, _ = await send(world, "gap.zip", zipped({f"{n}.dcm": d for n, d in enumerate(files)}))
    (item,) = (await world.items_of(dataset)).values()
    assert item.key == "gap" and item.frame_count == 8
    assert item.notes == [
        "2 slices are missing, the first after slice 4. Distances and volumes are not exact there"
    ]
    header = header_of(await stored(item.view_key))
    assert header["positions"] == [0, 5, 10, 15, 30, 35, 40, 45]


async def test_scans_stay_in_a_bucket(world: World):
    """Given a bucket with a series, a mask and a NIfTI file, items point into it, without names."""
    files = {f"mri/{path}": data for path, data in sample.ct(folder="Franklin/ct/").items()}
    brain = sample.nifti_file(sample.body().transpose(2, 1, 0))
    files |= {"mri/x/brain.nii.gz": brain, "mri/x/brain_mask.nii.gz": brain, "mri/a.txt": b"hello"}
    dataset = await bucket(world, files)
    result = await run(world, dataset, source="bucket")
    await world.run_jobs()
    assert (result["created"], result["failed"]) == (3, 0), result
    items = {i.key: i for i in (await world.items_of(dataset)).values() if i.modality == "volume"}
    code = dicom.identity_of(dicom.read(files["mri/Franklin/ct/IM000"])).patient
    assert sorted(items) == [f"mri/patient-{code}/ct", "mri/x/brain.nii.gz"]
    series, brain = items[f"mri/patient-{code}/ct"], items["mri/x/brain.nii.gz"]
    assert brain.uri == "s3://photos/mri/x/brain.nii.gz" and brain.state == "ready"
    assert np.array_equal(await values_in(series), sample.body())
    assert series.size_bytes == sum(len(d) for p, d in files.items() if "/ct/" in p)
    for key in (series.view_key, series.origin_key, series.thumb_key):
        assert b"Franklin" not in await stored(key) and b"4471902" not in await stored(key)


async def test_a_zip_that_comes_as_a_file_is_cleaned_and_deleted(world: World):
    """Given a ZIP that a program uploads like any other, no file that names a patient stays."""
    dataset = await world.dataset()
    uri = await world.upload("study.zip", zipped(sample.ct()))
    await run(world, dataset, source="file", uri=uri)
    await world.run_jobs()
    (item,) = (await world.items_of(dataset)).values()
    assert (item.key, item.frame_count) == ("study/scan", 6)
    for key in await files_of(world):
        assert b"Franklin" not in await stored(key), key


def zipped(files: dict[str, bytes]) -> bytes:
    """Return a ZIP of files."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return out.getvalue()


async def test_pictures_and_loops(world: World):
    """Given an X-ray with white air and an ultrasound of 5 frames, one is a picture, one plays."""
    xray = sample.dicom_file(
        sample.body()[3], Modality="DX", PhotometricInterpretation="MONOCHROME1",
        ImagePositionPatient=None, ImageOrientationPatient=None, PixelSpacing=None,
        ImagerPixelSpacing=[0.2, 0.2], ViewPosition="AP",
    )  # fmt: skip
    loop = sample.dicom_file(
        sample.body(5), 7, Modality="US", NumberOfFrames=5, FrameTime=40,
        SeriesInstanceUID=uid.generate_uid(), ImagePositionPatient=None,
        ImageOrientationPatient=None, PixelSpacing=None,
    )  # fmt: skip
    dataset, _ = await send(world, "x", sample.tar({"a/xray.dcm": xray, "a/heart": loop}))
    items = await world.items_of(dataset)
    picture, moving = items["a/xray.dcm"], items["a/heart"]
    assert picture.frame_count is None and picture.meta["scan"] == "X-ray"
    header = header_of(await stored(picture.view_key))
    assert header["inverted"] and header["at_detector"] and header["spacing"] == [0.2, 0.2]
    assert (moving.frame_count, moving.fps, moving.duration_ms) == (5, 25, 200)


async def test_a_nifti_file_is_turned_the_way_doctors_look_at_it(world: World):
    """Given axes in another order and direction, slices are axial and nothing is resampled."""
    # i goes to the head, j to the right, k to the front.
    matrix = np.array([[0, -2.0, 0, 90], [0, 0, -1.5, 60], [2.5, 0, 0, 7], [0, 0, 0, 1]])
    voxels = np.random.default_rng(1).integers(-1000, 1500, (6, 40, 30), np.int16)
    voxels[0, 0, 0] = -1024
    dataset, _ = await send(world, "ct.nii.gz", sample.nifti_file(voxels, matrix))
    (item,) = (await world.items_of(dataset)).values()
    assert (item.key, item.state) == ("ct.nii.gz", "ready"), item.error
    assert (item.width, item.height, item.frame_count) == (40, 30, 6)
    shown = await values_in(item)
    assert np.array_equal(shown, voxels[:, ::-1, ::-1].transpose(0, 2, 1))
    origin = await origin_in(item.origin_key)
    assert np.array_equal(origin.as_in_file(shown), voxels)
    header = header_of(await stored(item.view_key))
    assert header["letters"] == {
        "left": "R", "right": "L", "top": "A", "bottom": "P", "first": "I", "last": "S"
    }  # fmt: skip
    # The first pixel that is shown is the last voxel along j and k.
    assert np.allclose(origin.to_patient @ [0, 0, 0, 1], matrix @ [0, 39, 29, 1])


async def test_several_scans_in_one_nifti_file_are_refused(world: World):
    """Given a file with a scan for each moment, the item says how to split it."""
    four = np.zeros((4, 5, 6, 3), np.int16)
    dataset, _ = await send(world, "bold.nii.gz", sample.nifti_file(four))
    (item,) = (await world.items_of(dataset)).values()
    assert item.state == "failed" and "holds 3 scans" in item.error and "fslsplit" in item.error


# --- Everything scanners write -----------------------------------------------------------

_SYNTAXES = [
    uid.ImplicitVRLittleEndian,
    uid.ExplicitVRLittleEndian,
    uid.ExplicitVRBigEndian,
    uid.RLELossless,
    uid.JPEGLSLossless,
    uid.JPEG2000Lossless,
]


@pytest.mark.parametrize("syntax", _SYNTAXES)
def test_every_way_to_write_pixels_is_read(syntax: str):
    """Given the same slice in another transfer syntax, its pixels are the same after cleaning."""
    values = sample.body()[3]
    ds = dicom.read(sample.dicom_file(values, syntax=syntax))
    again = dicom.read(dicom.bytes_of(dicom.clean(ds)[0]))
    assert np.array_equal(dicom.pixels_of(again, None).astype(int) - 1024, values)


@pytest.mark.parametrize("predictor", range(1, 8))
@pytest.mark.parametrize("bits", [8, 16])
def test_lossless_jpeg(predictor: int, bits: int):
    """Given a picture written with any of the seven predictors, every pixel comes back."""
    rng = np.random.default_rng(predictor)
    pixels = np.cumsum(rng.integers(-9, 9, (31, 47)), axis=1) + (1 << (bits - 1))
    pixels[4:9, 5:20] = rng.integers(0, 1 << bits, (5, 15))
    found = jpeg.lossless_pixels(_lossless(pixels.astype(np.int64), predictor, bits))
    assert np.array_equal(found[..., 0], pixels)


def _lossless(pixels: np.ndarray, predictor: int, bits: int) -> bytes:
    """Write a lossless JPEG in the slow way of the standard, with codes of five bits."""
    rows, columns = pixels.shape
    said = []
    for y in range(rows):
        for x in range(columns):
            left, above = pixels[y, x - 1], pixels[y - 1, x]
            corner = pixels[y - 1, x - 1]
            guess = {
                1: left, 2: above, 3: corner, 4: left + above - corner,
                5: left + ((above - corner) >> 1), 6: above + ((left - corner) >> 1),
                7: (left + above) >> 1,
            }[predictor]  # fmt: skip
            guess = left if y == 0 else above if x == 0 else guess
            guess = 1 << (bits - 1) if x == y == 0 else guess
            step = (int(pixels[y, x]) - int(guess) + 32768) % 65536 - 32768
            size = 16 if step == -32768 else abs(step).bit_length()
            said.append(f"{size:05b}")
            if 0 < size < 16:
                said.append(f"{step if step > 0 else step + (1 << size) - 1:0{size}b}")
    stream = "".join(said)
    stream += "1" * (-len(stream) % 8)
    data = int(stream, 2).to_bytes(len(stream) // 8).replace(b"\xff", b"\xff\x00")
    table = bytes([0, *([0] * 4), 17, *([0] * 11), *range(17)])
    frame = bytes([bits]) + struct.pack(">HH", rows, columns) + bytes([1, 1, 0x11, 0])
    scan = bytes([1, 1, 0, predictor, 0, 0])
    parts = [(0xC4, table), (0xC3, frame), (0xDA, scan)]
    return (
        b"\xff\xd8"
        + b"".join(bytes([0xFF, m]) + struct.pack(">H", len(b) + 2) + b for m, b in parts)
        + data
        + b"\xff\xd9"
    )


async def test_slopes_that_differ_and_fractions(world: World):
    """Given slices with slopes of their own, as in PET, values are right to 16 bits."""
    values = sample.body()[:4] + 1000
    files = {
        f"pet/{n}": sample.dicom_file(
            values[n], n, Modality="PT", RescaleSlope=0.5 + n, RescaleIntercept=0
        )
        for n in range(4)
    }
    dataset, _ = await send(world, "pet", sample.tar(files))
    (item,) = (await world.items_of(dataset)).values()
    wanted = values * (0.5 + np.arange(4))[:, None, None]
    assert np.abs(await values_in(item) - wanted).max() <= 4095 * 3.5 / 65535


# --- Privacy -----------------------------------------------------------------------------

MARK = "ZZYZXQ"
_TEXTS = {"LO", "LT", "PN", "SH", "ST", "UC", "UR", "UT", "AE"}
_DAYS = {"DA": "19340521", "DT": "19340521101112", "TM": "101112", "AS": "092Y"}


def full_of_names() -> bytes:
    """Return a file with a name or a day in every field that can hold one, also inside others."""
    ds = dicom.read(sample.dicom_file(sample.body()[3], SeriesDescription=f"Liver {MARK} 19340521"))
    inside = pydicom.Dataset()
    for tag, (vr, _, _, _, name) in DicomDictionary.items():
        if not name or tag >> 16 in (2, 0) or name == "SeriesDescription":
            continue
        for place in (ds, inside):
            if vr in _TEXTS:
                place.add_new(tag, vr, f"{MARK}^Ann" if vr == "PN" else MARK)
            elif vr in _DAYS:
                place.add_new(tag, vr, _DAYS[vr])
    ds.RequestAttributesSequence = [inside]
    ds.SharedFunctionalGroupsSequence = [inside]
    ds.ContentQualification = MARK
    ds.private_block(0x0009, MARK, create=True).add_new(1, "LO", MARK)
    ds.add_new(0x60003000, "OW", MARK.encode() * 2)
    ds.preamble = MARK.encode().ljust(128, b"\0")
    ds.file_meta.SourceApplicationEntityTitle = MARK
    out = io.BytesIO()
    pydicom.dcmwrite(out, ds)
    return out.getvalue()


async def test_a_name_appears_nowhere(world: World, caplog: pytest.LogCaptureFixture):
    """Given names in every field, in folders and in damaged files, none is kept or logged."""
    caplog.set_level(logging.DEBUG)
    whole = full_of_names()
    assert whole.count(MARK.encode()) > 1000, "the test has something to find"
    damaged = whole[: whole.index(b"\xe0\x7f\x10\x00") + 40]
    header = {"descrip": MARK, "db_name": MARK, "intent_name": MARK, "aux_file": MARK}
    brain = sample.nifti_file(sample.body().transpose(2, 1, 0), **header)
    files = {
        f"{MARK}_Ann/CT 1934-05-21/a": whole,
        f"{MARK}_Ann/broken/b": damaged,
        "brain.nii.gz": brain,
    }
    dataset, _ = await send(world, "x.tar", sample.tar(files))
    # The same files by the way of other files, which cleans them when they are processed.
    await world.add_files(dataset, {"one.dcm": whole, "two.dcm": damaged, "three.nii.gz": brain})
    await world.run_jobs()
    items = await world.items_of(dataset)
    assert sorted(i.state for i in items.values()) == ["failed", "failed", *["ready"] * 4]
    assert any(k.startswith("patient-") and "/study-" in k for k in items)

    async with session() as db:
        tables = await db.scalars(
            text("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")
        )
        for table in tables.all():
            rows = await db.scalar(text(f'SELECT string_agg(t::text, chr(10)) FROM "{table}" t'))
            assert MARK not in (rows or ""), table
            assert "19340521" not in (rows or ""), table
    for key in await files_of(world):
        data = bytes(await (await obstore.get_async(own().store, key)).bytes_async())
        if data[:2] == b"\x1f\x8b":
            data = nifti.gzip.decompress(data)
        assert MARK.encode() not in data and b"19340521" not in data, key
    assert MARK not in caplog.text


def test_what_is_kept(tmp_path):
    """Given a scan, the UIDs, the geometry and the technical tags stay, and a code for a person."""
    whole = sample.dicom_file(sample.body()[3], ContrastBolusAgent="Omnipaque for Franklin")
    index = receive(io.BytesIO(whole), "a.dcm", tmp_path / "a.zip")
    with zipfile.ZipFile(tmp_path / "a.zip") as parcel:
        ds = dicom.read(parcel.read(index.entries[0].at))
    old = dicom.read(whole)
    same = ["SOPInstanceUID", "SeriesInstanceUID", "StudyInstanceUID", "FrameOfReferenceUID"]
    same += ["ImagePositionPatient", "PixelSpacing", "KVP", "Manufacturer", "PixelData"]
    for name in same:
        assert ds[name].value == old[name].value, name
    assert ds.SeriesDescription == "Abdomen 5.0 for" and ds.ContrastBolusAgent == "YES"
    assert ds.PatientID and "4471902" not in ds.PatientID and ds.PatientIdentityRemoved == "YES"
    assert not ds.PatientName and not ds.StudyDate and "InstitutionName" not in ds
    again = dicom.read(sample.dicom_file(sample.body()[2], 2))
    assert dicom.identity_of(again).patient == ds.PatientID, "the same patient has the same code"


async def test_labelers_never_get_a_link_to_the_original(world: World):
    """Given a scan that cannot be shown, there is no link to its file, which may name somebody."""
    dataset, _ = await send(world, "bold.nii.gz", sample.nifti_file(np.zeros((4, 5, 6, 3), "i2")))
    (item,) = (await world.items_of(dataset)).values()
    manager = await world.person("manager")
    assert (await manager.get(f"/items/{item.id}"))["url"] is None
