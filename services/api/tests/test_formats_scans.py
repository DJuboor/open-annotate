"""Masks on medical images: NIfTI and DICOM SEG, checked with nibabel and highdicom."""

import gzip
import io
import json
import zipfile
from typing import Any
from uuid import uuid4

import highdicom
import nibabel
import numpy as np
import pydicom
import pytest

from openannotate_server import geometry
from openannotate_server.formats.common import track_of
from openannotate_server.models import Dataset, Project
from tests import sample_scans as sample
from tests.test_exports import do_task, download, make, records_of
from tests.test_label_imports import bring_in
from tests.test_scans import send
from tests.world import Person, World

AREAS = {
    "classes": [
        {"id": "liver", "name": "Liver", "color": "#0891B2", "kinds": ["mask", "polygon"]},
        {"id": "tumor", "name": "Left tumor", "color": "#DC2626", "kinds": ["mask", "bbox"]},
    ]
}
LIVER = sample.liver()  # [slice, row, column]


async def scans(
    world: World, files: dict[str, bytes], modality: str = "volume"
) -> tuple[Person, Project, Dataset]:
    """Return a project with an item for each scan in some files, and its owner."""
    dataset, result = await send(world, "scans.tar", sample.tar(files))
    assert result["failed"] == 0
    owner = await world.person()
    body = {"name": "Livers", "modality": modality, "label_schema": AREAS}
    body |= {"dataset_id": str(dataset.id), "workflow": {"review_percent": 0}}
    made = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    project = Project(id=made["id"], org_id=world.org.id)
    return owner, project, dataset


async def unpacked(owner: Person, export: dict[str, Any]) -> dict[str, bytes]:
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    return {n: archive.read(n) for n in archive.namelist()}


def load(data: bytes) -> nibabel.Nifti1Image:
    return nibabel.Nifti1Image.from_bytes(gzip.decompress(data))


def track(class_id: str, voxels: np.ndarray) -> dict[str, Any]:
    """Return a mask [slice, row, column] as a label."""
    data = track_of({n: (geometry.encode(a), {}) for n, a in enumerate(voxels) if a.any()})
    return {"id": str(uuid4()), "class_id": class_id, "kind": "mask", "data": data}


def tilted() -> np.ndarray:
    """Return the place of voxels that run from right to left, up, and to the front."""
    matrix = np.zeros((4, 4))
    matrix[0, 0], matrix[2, 1], matrix[1, 2], matrix[3, 3] = 0.75, 0.8, -5, 1
    matrix[:3, 3] = -18, -400, 30
    return matrix


def mask_in(records: dict[str, dict]) -> dict[str, Any]:
    """Return the liver of the only scan."""
    [record] = records.values()
    return next(x["data"] for x in record["labels"] if x["class_id"] == "liver")


async def test_masks_on_a_nifti_scan_lie_on_its_voxels(world: World):
    """Given a scan whose voxels are stored in another order, masks come back in and go out alike.

    An independent reader sees the same numbers at the same voxels, and the same affine.
    """
    values = sample.body().transpose(2, 1, 0)  # [i, j, k]
    truth = sample.liver().transpose(2, 1, 0).astype(np.uint8)
    truth[30:34, 30:35, 2] = 2
    scan, mask = sample.nifti_file(values, tilted()), sample.nifti_file(truth, tilted())
    owner, project, _ = await scans(world, {"ann/ct.nii.gz": scan})
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as archive:
        archive.writestr("imagesTr/ann_0000.nii.gz", scan)
        archive.writestr("labelsTr/ann.nii.gz", mask)
        archive.writestr(
            "dataset.json", '{"labels": {"0": "background", "1": "liver", "2": "LEFT_TUMOR"}}'
        )
    done = await bring_in(
        world, owner, project, packed.getvalue(), "task.zip", format="auto", use_as="final"
    )
    assert done["result"]["labels"] == 2 and not done["result"]["problems"], done

    files = await unpacked(owner, await make(world, owner, project, "nifti", include_media=True))
    found, original = load(files["labelsTr/ann_ct.nii.gz"]), load(scan)
    assert np.array_equal(np.asarray(found.dataobj), truth)
    assert np.array_equal(found.affine, original.affine) and found.shape == original.shape
    assert np.array_equal(load(files["imagesTr/ann_ct_0000.nii.gz"]).get_fdata(), values)
    about = json.loads(files["dataset.json"])
    assert about["labels"] == {"background": 0, "Liver": 1, "Left tumor": 2}
    assert (about["numTraining"], about["file_ending"]) == (1, ".nii.gz")


async def test_a_file_for_each_class_as_totalsegmentator_writes_them(world: World):
    """Given masks of single classes beside a scan, empty ones say nothing and the others overlap.

    An export then has a file for each class too, and the import of that export changes nothing.
    """
    values = sample.body().transpose(2, 1, 0)
    truth = sample.liver().transpose(2, 1, 0).astype(np.uint8)
    inside = truth.copy()
    inside[:14] = 0
    owner, project, _ = await scans(world, {"s1/ct.nii.gz": sample.nifti_file(values, tilted())})
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as archive:
        for name, voxels in {"liver": truth, "left_tumor": inside, "spleen": truth * 0}.items():
            file = sample.nifti_file(voxels, tilted())
            archive.writestr(f"s1/segmentations/{name}.nii.gz", file)
    options = {"format": "nifti", "use_as": "final"}
    done = await bring_in(world, owner, project, packed.getvalue(), "s.zip", **options)
    # So nobody is asked how far the boxes of these tracks may be off.
    assert done["result"]["positions"] == 0
    assert done["result"]["labels"] == 2 and not done["result"]["problems"], done

    export = await make(world, owner, project, "nifti")
    files = await unpacked(owner, export)
    assert np.array_equal(load(files["classes/s1_ct/Liver.nii.gz"]).get_fdata(), truth)
    assert np.array_equal(load(files["classes/s1_ct/Left_tumor.nii.gz"]).get_fdata(), inside)
    assert any("overlap" in w for w in export["warnings"])
    before = await records_of(owner, await make(world, owner, project, "openannotate"))
    again = await download(owner, export)
    await bring_in(world, owner, project, again, "ours.zip", **options)
    after = await records_of(owner, await make(world, owner, project, "openannotate"))
    shapes = [
        {x["class_id"]: x["data"] for x in r["s1/ct.nii.gz"]["labels"]} for r in (before, after)
    ]
    assert shapes[0] == shapes[1] and len(shapes[0]) == 2


async def test_masks_with_other_voxels_are_moved_to_the_nearest_ones(world: World):
    """Given a mask of twice the resolution, and one without a place, each lands where it should."""
    matrix = np.diag([0.75, 0.8, 5, 1])
    values = sample.body().transpose(2, 1, 0)
    truth = sample.liver().transpose(2, 1, 0).astype(np.uint8)
    owner, project, _ = await scans(world, {"a.nii.gz": sample.nifti_file(values, matrix)})
    fine = matrix.copy()
    fine[:3, :2] /= 2
    fine[:3, 3] = -0.75 / 4, -0.8 / 4, 0
    double = truth.repeat(2, 0).repeat(2, 1)
    for mask, said in (
        (sample.nifti_file(double, fine), "nearest voxels"),
        (sample.nifti_file(truth, sform_code=0, qform_code=0), "in their order"),
    ):
        options = {"format": "nifti", "use_as": "final", "class_map": {"1": "Liver"}}
        done = await bring_in(world, owner, project, mask, "a_seg.nii.gz", **options)
        assert said in done["result"]["problems"][0], done
        files = await unpacked(owner, await make(world, owner, project, "nifti"))
        assert np.array_equal(load(files["labelsTr/a.nii.gz"]).get_fdata(), truth)


async def test_dicom_seg_refers_to_the_original_pictures(world: World):
    """Given masks on a CT, highdicom reads them with their places, codes and pictures.

    The file comes back in as the same labels, and shapes that are not masks are filled.
    """
    owner, project, _ = await scans(world, sample.ct())
    box = {"id": str(uuid4()), "class_id": "tumor", "kind": "bbox", "data": {"keyframes": [
        {"frame": 2, "shape": {"x": 10, "y": 12, "w": 4, "h": 3}},
        {"frame": 4, "shape": {"x": 14, "y": 12, "w": 4, "h": 3}},
    ], "end_frame": 4}}  # fmt: skip
    await do_task(owner, project, track("liver", LIVER), box)
    export = await make(world, owner, project, "dicom_seg", include_media=True)
    files = await unpacked(owner, export)
    seg = highdicom.seg.segread(io.BytesIO(files["segmentations/scan.dcm"]))
    assert [s.SegmentLabel for s in seg.SegmentSequence] == ["Liver", "Left tumor"]
    kinds = [s.SegmentedPropertyTypeCodeSequence[0].CodeMeaning for s in seg.SegmentSequence]
    assert kinds == ["Liver", "Neoplasm"]
    assert seg.SeriesInstanceUID != sample.SERIES and seg.StudyInstanceUID == sample.STUDY
    originals = [pydicom.dcmread(io.BytesIO(files[f"images/scan/{n:04}.dcm"])) for n in range(1, 7)]
    originals.sort(key=lambda ds: ds.ImagePositionPatient[2])
    # An area on the picture that each frame names, and then in space.
    found = seg.get_pixels_by_source_instance(
        [ds.SOPInstanceUID for ds in originals], [1, 2], assert_missing_frames_are_empty=True
    )
    assert np.array_equal(found[..., 0], LIVER)
    assert found[3, 12:15, 12:16, 1].all() and found[..., 1].sum() == 3 * 4 * 3
    volume = seg.get_volume(segment_numbers=[1], combine_segments=True, rescale_fractional=False)
    assert volume.spacing == (5, 0.8, 0.75) and volume.position[:2] == (-18, -15)

    options = {"format": "auto", "use_as": "final", "origin": "again"}
    seen = await records_of(owner, await make(world, owner, project, "openannotate"))
    other_owner, other, _ = await scans(world, sample.ct())
    raw = files["segmentations/scan.dcm"]
    done = await bring_in(world, other_owner, other, raw, "scan.dcm", **options)
    assert done["result"]["labels"] == 2 and not done["result"]["problems"], done
    back = await records_of(other_owner, await make(world, other_owner, other, "openannotate"))
    assert mask_in(back) == mask_in(seen)


@pytest.mark.parametrize("slices", [4, 2])
async def test_masks_that_name_two_scans(world: World, slices: int):
    """Given a SEG that names pictures of two phases of a CT, the places of its frames decide.

    When both phases have all of them, the import says what to do.
    """
    files = {}
    for phase, count in ((1, 4), (2, slices)):
        for n in range(count):
            name = f"{sample.SERIES[:50]}.{phase}.{n}"
            more = {"AcquisitionNumber": phase, "SOPInstanceUID": name}
            files[f"liver/{phase}{n}.dcm"] = sample.dicom_file(sample.body()[n], n, **more)
    owner, project, _ = await scans(world, files)
    await do_task(owner, project, track("liver", sample.liver(4)))
    out = await unpacked(owner, await make(world, owner, project, "dicom_seg"))
    [mask] = [data for name, data in out.items() if name.startswith("segmentations/")]
    first, second = (f"{sample.SERIES[:50]}.{phase}.1".encode() for phase in (1, 2))
    assert first in mask
    options = {"format": "dicom_seg", "use_as": "final"}
    options["state"] = "failed" if slices == 4 else "succeeded"
    done = await bring_in(world, owner, project, mask.replace(first, second), "m.dcm", **options)
    if slices == 4:
        assert "belong to several scans of one series" in done["error"]
    else:
        assert done["result"]["matched_items"] == 1


async def test_dicom_masks_as_nifti_have_the_matrix_of_the_scan(world: World):
    """Given masks on a CT that came as DICOM, NIfTI has them and the scan at the same place."""
    owner, project, _ = await scans(world, sample.ct())
    await do_task(owner, project, track("liver", LIVER))
    files = await unpacked(owner, await make(world, owner, project, "nifti", include_media=True))
    mask, scan = load(files["labelsTr/scan.nii.gz"]), load(files["imagesTr/scan_0000.nii.gz"])
    assert np.array_equal(mask.get_fdata().transpose(2, 1, 0), LIVER)
    assert np.array_equal(scan.get_fdata().transpose(2, 1, 0), sample.body())
    lps = np.array([[0.75, 0, 0, -18], [0, 0.8, 0, -15], [0, 0, 5, 0], [0, 0, 0, 1]])
    expected = np.diag([-1, -1, 1, 1]) @ lps
    assert np.allclose(mask.affine, expected) and np.allclose(scan.affine, expected)
    assert np.allclose(mask.get_qform(), expected) and nibabel.aff2axcodes(mask.affine) == tuple(
        "LPS"
    )


async def test_an_x_ray_is_a_picture_for_other_formats(world: World):
    """Given a single picture, COCO holds it as a PNG, while a stack is not offered COCO."""
    picture = {"xray.dcm": sample.dicom_file(sample.body()[2])}
    owner, project, _ = await scans(world, picture)
    shown = await owner.get(f"/projects/{project.id}")
    assert shown["format_modalities"] == ["volume", "image"]
    mask = track("liver", LIVER) | {"data": geometry.encode(LIVER[2])}
    await do_task(owner, project, mask)
    files = await unpacked(owner, await make(world, owner, project, "coco", include_media=True))
    [name] = [n for n in files if n.endswith(".png")]
    [coco] = [json.loads(files[n]) for n in files if n.endswith(".json")]
    assert files[name].startswith(b"\x89PNG") and coco["images"][0]["file_name"] in name
    again = json.dumps(coco).encode()
    done = await bring_in(world, owner, project, again, "coco.json", format="auto")
    assert done["result"]["labels"] == 1, done
    seg = await unpacked(owner, await make(world, owner, project, "dicom_seg"))
    read = highdicom.seg.segread(io.BytesIO(seg["segmentations/xray.dcm"]))
    assert np.array_equal(read.pixel_array.squeeze(), LIVER[2])

    owner, project, _ = await scans(world, sample.ct())
    assert (await owner.get(f"/projects/{project.id}"))["format_modalities"] == ["volume"]
    body = {"name": "x", "format": "coco"}
    await owner.post(f"/projects/{project.id}/exports", body, expect=422)


@pytest.mark.parametrize(
    ("name", "said"),
    [("ct.nii.gz", "no .nii or .nii.gz file with labels"), ("case.nii.gz", "measured values")],
)
async def test_a_scan_is_not_taken_for_a_label_map(world: World, name: str, said: str):
    """Given the scan itself in place of its labels, the import says so."""
    scan = sample.nifti_file(sample.body().transpose(2, 1, 0))
    owner, project, _ = await scans(world, {"a.nii.gz": scan})
    options = {"format": "nifti", "state": "failed"}
    done = await bring_in(world, owner, project, scan, name, **options)
    assert said in done["error"]
