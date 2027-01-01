"""A model server that outlines organs in whole scans, for suggestions before anybody opens them.

uv run --project organs uvicorn organs.server:app --port 8091
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from importlib.metadata import version
from pathlib import Path
from typing import Any

import nibabel
import numpy as np
from fastapi import HTTPException
from numpy.typing import NDArray
from openannotate import files as copies

from openannotate_ml import shapes
from openannotate_ml.files import Files
from openannotate_ml.protocol import (
    Capability,
    ClassHint,
    PredictedLabel,
    PredictRequest,
    PredictResponse,
)
from openannotate_ml.serving import create_app, stop_if_nobody_waits
from openannotate_ml.settings import Settings
from organs import tasks

settings = Settings.from_env()
files = Files(settings.allowed_hosts)
HOME = settings.models_dir / "totalsegmentator"
# One scan at a time: a look takes all of a card, or all of the processor.
_turn = threading.Lock()


def device() -> str:
    """Return what TotalSegmentator calls the device to compute on."""
    import torch

    if settings.device != "auto":
        return settings.device.replace("cuda", "gpu")
    if torch.cuda.is_available():
        return "gpu"
    return "mps" if torch.backends.mps.is_available() else "cpu"


DEVICE = device()
# At 3 mm one model finds everything. At 1.5 mm it takes five, which need a card.
IS_FAST = (os.environ.get("OA_ORGANS_MM") or ("1.5" if DEVICE.startswith("gpu") else "3")) == "3"


def capabilities() -> list[Capability]:
    """Say what can be found."""
    return [
        Capability(
            task="detect",
            modalities=["volume"],
            kinds=["mask"],
            model=f"totalsegmentator-{version('totalsegmentator')}-{'3' if IS_FAST else '1.5'}mm",
            license="Apache-2.0",
            classes=[ClassHint(id=name, name=name) for name in tasks.names()],
            at_once=1,
        )
    ]


def predict(request: PredictRequest) -> PredictResponse:
    """Outline what was asked for, wherever it is in the scan."""
    scan = copies.read(files.path(request.item).read_bytes())
    if not isinstance(scan, copies.Volume) or scan.values.ndim != 3:
        raise HTTPException(422, "This is no scan in shades of gray.")
    if scan.matrix is None:
        raise HTTPException(
            422,
            "This scan does not say how the patient lies in it, so left is not known from right.",
        )
    wanted = tasks.by_task([c.name for c in request.classes], _kind(scan))
    found: dict[str, NDArray[np.bool_]] = {}
    with tempfile.TemporaryDirectory() as folder, _turn:
        source = Path(folder) / "scan.nii.gz"
        nibabel.save(as_nifti(scan), source)
        for task, names in wanted.items():
            found |= _look(source, task, names)
    here = tasks.found_in(_kind(scan))
    labels = []
    for c in request.classes:
        parts = [found[p] for p in here.get(c.name, ("", ()))[1] if p in found]
        if parts and (track := track_of(np.logical_or.reduce(parts))):
            labels.append(PredictedLabel(class_id=c.id, kind="mask", data=track))
    return PredictResponse(labels=labels)


def _kind(scan: copies.Volume) -> str:
    """Return CT or MR. Files that do not say it have the values of one or the other."""
    if scan.kind in ("CT", "MR"):
        return scan.kind
    return "CT" if scan.unit == "HU" or scan.values.min() < -500 else "MR"


def as_nifti(scan: copies.Volume) -> nibabel.Nifti1Image:
    """Return a scan as NIfTI, where x goes to the right and y to the front."""
    affine = np.diag([-1.0, -1.0, 1.0, 1.0]) @ scan.matrix
    return nibabel.Nifti1Image(scan.values.transpose(2, 1, 0), affine)


def _look(source: Path, task: str, names: list[str]) -> dict[str, NDArray[np.bool_]]:
    """Run one task, and return where each of these things is, slice by slice."""
    # Smooth edges are less to correct than steps of 3 mm, and nearer to what people draw.
    options: dict[str, Any] = {"task": task, "device": DEVICE, "higher_order_resampling": True}
    if task in tasks.USUAL:
        # With only some organs, it first looks where they are, and then only there.
        options |= {"fast": True} if IS_FAST else {"roi_subset": sorted(set(names))}
    target = source.with_name(f"{task}.nii.gz")
    command = [sys.executable, "-m", "organs.segment", source, target, json.dumps(options)]
    with tempfile.TemporaryFile() as said:
        running = subprocess.Popen(  # noqa: S603 nothing in it comes from the request
            command,
            stdout=said,
            stderr=subprocess.STDOUT,
            cwd=Path(__file__).parents[1],
            env=os.environ | {"TOTALSEG_HOME_DIR": str(HOME)},
        )
        try:
            while running.poll() is None:
                stop_if_nobody_waits()
                time.sleep(0.2)
        finally:
            running.kill()
            running.wait()
        if running.returncode:
            said.seek(0)
            last = said.read().decode(errors="replace").strip().splitlines()[-1:]
            raise HTTPException(500, f"TotalSegmentator failed: {last[0] if last else 'no reason'}")
    numbers = {name: n for n, name in tasks.get_task_classes(task).items()}
    voxels = np.asarray(nibabel.load(target).dataobj).transpose(2, 1, 0)
    return {name: voxels == numbers[name] for name in names}


def track_of(solid: NDArray[np.bool_]) -> dict[str, Any] | None:
    """Return the label of a thing: a mask on each slice that it is on. None when it is nowhere."""
    keyframes: list[dict[str, Any]] = []
    for n in np.flatnonzero(solid.any((1, 2))).tolist():
        if keyframes and keyframes[-1]["frame"] < n - 1:  # it is not on the slices in between
            before = keyframes[-1]
            keyframes.append({**before, "frame": before["frame"] + 1, "hidden": True})
        keyframes.append({"frame": n, "shape": shapes.to_mask(solid[n])})
    return {"keyframes": keyframes, "end_frame": keyframes[-1]["frame"]} if keyframes else None


def health() -> dict[str, Any]:
    """Say on what it computes."""
    return {"device": DEVICE}


app = create_app(capabilities, predict, key=settings.key, health=health)
