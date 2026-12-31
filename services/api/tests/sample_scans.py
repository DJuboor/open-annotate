"""Scans made for tests: DICOM files as a scanner writes them, and NIfTI files."""

import gzip
import io
import tarfile
from typing import Any

import numpy as np
import pydicom
from numpy.typing import NDArray
from pydicom import uid
from pydicom.dataset import Dataset, FileMetaDataset

from openannotate_server.media import nifti

PATIENT = "Franklin^Rosalind"
STUDY, SERIES, PLACE = uid.generate_uid(), uid.generate_uid(), uid.generate_uid()


def body(slices: int = 6, rows: int = 40, columns: int = 48) -> NDArray[np.int16]:
    """Return Hounsfield units [slice, row, column]: a body in air, with a liver in it."""
    s, y, x = np.mgrid[:slices, :rows, :columns]
    values = np.full((slices, rows, columns), -1000, np.int16)
    values[(y - 20) ** 2 / 300 + (x - 24) ** 2 / 400 < 1] = 30
    values[liver(slices, rows, columns)] = 110
    return values + ((x + 2 * y + 3 * s) % 7).astype(np.int16)


def liver(slices: int = 6, rows: int = 40, columns: int = 48) -> NDArray[np.bool_]:
    """Return which voxels of the body are the liver."""
    s, y, x = np.mgrid[:slices, :rows, :columns]
    return ((y - 16) ** 2 + (x - 15) ** 2 < 40) & (s >= 1) & (s < slices - 1)


def dicom_file(
    values: NDArray[Any], n: int = 0, *, syntax: str = uid.ExplicitVRLittleEndian, **tags: Any
) -> bytes:
    """Return a slice of a CT as a file. tags replace those of the file, None leaves one out."""
    ds = Dataset()
    ds.file_meta = FileMetaDataset()
    ds.file_meta.TransferSyntaxUID = syntax
    about = {
        "SOPClassUID": uid.CTImageStorage,
        "SOPInstanceUID": f"{SERIES[:50]}.{n + 1}",
        "StudyInstanceUID": STUDY,
        "SeriesInstanceUID": SERIES,
        "FrameOfReferenceUID": PLACE,
        "Modality": "CT",
        "PatientName": PATIENT,
        "PatientID": "MRN-4471902",
        "PatientBirthDate": "19200725",
        "StudyDate": "20260114",
        "InstitutionName": "King's College Hospital",
        "ReferringPhysicianName": "Wilkins^Maurice",
        "SeriesDescription": "Abdomen 5.0 for Franklin",
        "SeriesNumber": 3,
        "InstanceNumber": n + 1,
        "BodyPartExamined": "ABDOMEN",
        "Manufacturer": "Scanner works",
        "KVP": 120,
        "ImagePositionPatient": [-18.0, -15.0, 5.0 * n],
        "ImageOrientationPatient": [1, 0, 0, 0, 1, 0],
        "PixelSpacing": [0.8, 0.75],
        "SliceThickness": 5,
        "RescaleSlope": 1,
        "RescaleIntercept": -1024,
        "WindowCenter": 40,
        "WindowWidth": 400,
        "SamplesPerPixel": 1,
        "PhotometricInterpretation": "MONOCHROME2",
        "BitsAllocated": 16,
        "BitsStored": 12,
        "HighBit": 11,
        "PixelRepresentation": 0,
    } | tags
    for name, value in about.items():
        if value is not None:
            setattr(ds, name, value)
    ds.Rows, ds.Columns = values.shape[-2:]
    stored = values.astype(np.int32) - int(ds.get("RescaleIntercept", 0))
    order = ">" if syntax == uid.ExplicitVRBigEndian else "<"
    ds.PixelData = stored.astype(f"{order}u2").tobytes()
    ds["PixelData"].VR = "OW"
    out = io.BytesIO()
    if ds.file_meta.TransferSyntaxUID.is_encapsulated:
        ds.file_meta.TransferSyntaxUID = uid.ExplicitVRLittleEndian
        ds.compress(syntax)
    implicit = syntax == uid.ImplicitVRLittleEndian
    pydicom.dcmwrite(out, ds, implicit_vr=implicit, little_endian=order == "<")
    return out.getvalue()


def ct(slices: int = 6, folder: str = "scan/", **tags: Any) -> dict[str, bytes]:
    """Return the files of a CT by path, in an order that says nothing."""
    values = body(slices)
    made = {n: dicom_file(values[n], n, **tags) for n in range(slices)}
    return {f"{folder}IM{(n * 7) % 101:03}": made[n] for n in range(slices)}


def tar(files: dict[str, bytes]) -> bytes:
    """Return files as the browser sends them."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as archive:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    return out.getvalue()


def nifti_file(
    voxels: NDArray[Any], matrix: NDArray[np.float64] | None = None, **fields: Any
) -> bytes:
    """Return voxels [i, j, k] as a .nii.gz. The matrix leads to the patient as in DICOM (LPS)."""
    raw = nifti.new_header(voxels.shape[:3], np.eye(4) if matrix is None else matrix)
    header = nifti.parse(raw).fields.copy()
    kinds = {"u1": (2, 8), "i2": (4, 16), "f4": (16, 32), "u2": (512, 16)}
    header["datatype"], header["bitpix"] = kinds[voxels.dtype.str[1:]]
    if voxels.ndim > 3:
        header["dim"] = [voxels.ndim, *voxels.shape, *([1] * (7 - voxels.ndim))]
    for name, value in fields.items():
        header[name] = value
    return gzip.compress(header.tobytes() + bytes(4) + voxels.tobytes(order="F"), 1)
