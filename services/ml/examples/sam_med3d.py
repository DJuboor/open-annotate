r"""Connect SAM-Med3D to OpenAnnotate: outlines in 3D from clicks, under an open license.

It is weaker than nnInteractive (see nninteractive.py), and both its code and its weights are
Apache-2.0, so it may be used for any work. It sees 19 cm around the first click in steps of
1.5 mm and answers in steps of 6 mm, which suits organs and large lesions, not small ones.

Get it:      uv pip install medim requests scipy openannotate-sdk   (where services/ml is installed)
             hf download blueyo0/SAM-Med3D sam_med3d_turbo.pth --local-dir .
Run it:      SAM_MED3D=sam_med3d_turbo.pth OA_ML_ALLOWED_HOSTS=localhost \
             uvicorn examples.sam_med3d:app --port 8095
Connect it:  in OpenAnnotate, Models > Connect a model, with the address http://localhost:8095
"""

import os
from functools import cache
from typing import NamedTuple

import medim
import numpy as np
import torch
from fastapi import HTTPException
from numpy.typing import NDArray
from openannotate.files import Volume
from scipy.ndimage import label
from torch.nn.functional import grid_sample, interpolate

from openannotate_ml.files import Files
from openannotate_ml.protocol import Capability, Mark, PredictRequest, PredictResponse
from openannotate_ml.runtime import Runtime
from openannotate_ml.serving import create_app
from openannotate_ml.sessions import Sessions, Solid, drawn, index_of
from openannotate_ml.settings import Settings

SIDE, STEP = 128, 1.5  # the cube that it looks at: voxels, and millimeters from one to the next
# Its axes go to the right, to the front and up. Those of scans go to the left, to the back and up.
AXES = np.diag([-STEP, -STEP, STEP])
settings = Settings.from_env()
runtime = Runtime(settings)


@cache
def model() -> torch.nn.Module:
    """Load the model, when it is first asked for."""
    net = medim.create_model("SAM-Med3D")
    saved = torch.load(os.environ["SAM_MED3D"], map_location="cpu", weights_only=True)
    net.load_state_dict(saved["model_state_dict"])
    return net.to(runtime.device).eval()


class Step(NamedTuple):
    """All clicks so far, and what the model made of them."""

    points: list[NDArray[np.float64]]
    insides: list[bool]
    answer: torch.Tensor


class Scan:
    """A scan, and the cube around the first click that the model has looked at."""

    def __init__(self, volume: Volume) -> None:
        if volume.matrix is None:
            raise HTTPException(422, "This scan does not say how the patient lies in it.")
        self.values = torch.from_numpy(volume.values.astype(np.float32))
        self.matrix = volume.matrix
        self.clear()

    def clear(self) -> None:
        """Forget all clicks. The next one chooses another cube."""
        self.steps: list[Step] = []
        self.to_scan: NDArray[np.float64] | None = None  # from the cube to column, row and slice
        self.seen: torch.Tensor | None = None

    def close(self) -> None:
        """Nothing is kept elsewhere."""

    def mark(self, mark: Mark) -> Solid:
        """Take one more click. It knows points only, so others become one in their middle."""
        if mark.kind == "point":
            place = index_of(mark.places[0], self.values.shape)
        else:
            voxels, part = drawn(mark, self.values.shape)
            inside = np.argwhere(voxels)
            middle = inside[np.abs(inside - inside.mean(0)).sum(1).argmin()]
            place = tuple(int(m + side.start) for m, side in zip(middle, part, strict=True))
        runtime.compute(lambda: self._take(place, mark.inside))
        return self._solid()

    def undo(self) -> Solid:
        """Forget the last click."""
        if self.steps:
            self.steps.pop()
        return self._solid()

    @torch.inference_mode()
    def _take(self, place: tuple[int, int, int], is_inside: bool) -> None:
        if self.to_scan is None:
            self._look(place)
        self.steps.append(self._next(place, is_inside))

    def _look(self, place: tuple[int, int, int]) -> None:
        """Cut the cube around a voxel out of the scan, and let the model look at it."""
        turned = np.linalg.inv(self.matrix[:3, :3]) @ AXES
        corner = np.array(place[::-1]) - turned @ np.full(3, SIDE // 2)
        self.to_scan = np.column_stack([turned, corner])
        steps = np.stack(np.meshgrid(*[np.arange(SIDE)] * 3, indexing="ij"), -1)
        cube = _sample(self.values, steps @ turned.T + corner)
        body = cube[cube > 0]  # as it was trained: what is above water counts
        cube = (cube - body.mean()) / body.std() if len(body) > 1 else cube - cube.mean()
        self.seen = model().image_encoder(cube[None, None].to(runtime.device))

    def _next(self, place: tuple[int, int, int], is_inside: bool) -> Step:
        """Ask the model with all clicks, and with its last answer to go on from."""
        assert self.to_scan is not None and self.seen is not None
        turned, corner = self.to_scan[:, :3], self.to_scan[:, 3]
        point = np.linalg.solve(turned, np.array(place[::-1]) - corner)
        if not ((point >= 0) & (point < SIDE)).all():
            raise HTTPException(422, "SAM-Med3D sees 9 cm in each direction from the first click.")
        last = self.steps[-1] if self.steps else None
        points = [*(last.points if last else []), point]
        insides = [*(last.insides if last else []), is_inside]
        side, device = SIDE // 4, runtime.device
        before = last.answer if last else torch.zeros(1, 1, side, side, side, device=device)
        net = model()
        where = torch.tensor(np.array(points)[None], dtype=torch.float32, device=device)
        how = torch.tensor([insides], dtype=torch.int64, device=device)
        sparse, dense = net.prompt_encoder(points=[where, how], boxes=None, masks=before)
        answer, _ = net.mask_decoder(
            image_embeddings=self.seen,
            image_pe=net.prompt_encoder.get_dense_pe(),
            sparse_prompt_embeddings=sparse,
            dense_prompt_embeddings=dense,
            multimask_output=False,
        )
        return Step(points, insides, answer)

    def _solid(self) -> Solid:
        """Return the last answer on the voxels of the scan."""
        solid = np.zeros(self.values.shape, np.bool_)
        if not self.steps or self.to_scan is None:
            return solid
        turned, corner = self.to_scan[:, :3], self.to_scan[:, 3]
        corners = np.array([[i, j, k] for i in (0, SIDE) for j in (0, SIDE) for k in (0, SIDE)])
        ends = corners @ turned.T + corner
        size = np.array(solid.shape[::-1])
        low = np.clip(np.floor(ends.min(0)), 0, size).astype(int)
        high = np.clip(np.ceil(ends.max(0)) + 1, 0, size).astype(int)
        ranges = [np.arange(a, b) for a, b in zip(low, high, strict=True)]
        voxels = np.stack(np.meshgrid(*ranges, indexing="ij"), -1)  # column, row, slice
        answer = interpolate(self.steps[-1].answer.cpu().float(), (SIDE,) * 3, mode="trilinear")
        in_cube = (voxels - corner) @ np.linalg.inv(turned).T
        found = _sample(answer[0, 0], in_cube[..., ::-1], outside=-1.0) > 0
        part = tuple(slice(a, b) for a, b in zip(low[::-1], high[::-1], strict=True))
        solid[part] = found.numpy().transpose(2, 1, 0)
        # It leaves crumbs elsewhere. What hangs together with a click is meant.
        pieces, _ = label(solid)
        step = self.steps[-1]
        meant = [p for p, is_in in zip(step.points, step.insides, strict=True) if is_in]
        clicked = [np.rint(turned @ p + corner).astype(int)[::-1] for p in meant]
        hit = [n for c in clicked if (n := pieces[tuple(c)])]
        return np.isin(pieces, hit) if hit else solid


def _sample(
    values: torch.Tensor, places: NDArray[np.float64], outside: float | None = None
) -> torch.Tensor:
    """Return the values at places between voxels. Places have the last axis of the values first.

    What lies outside has the value of the next voxel, or the one that is given.
    """
    size = np.array(values.shape[::-1])
    grid = torch.from_numpy((places * 2 / np.maximum(size - 1, 1) - 1).astype(np.float32))
    found = grid_sample(values[None, None], grid[None], align_corners=True, padding_mode="border")[
        0, 0
    ]
    if outside is not None:
        found[(grid.abs() > 1.02).any(-1)] = outside
    return found


def capabilities() -> list[Capability]:
    """Say what the model does, so OpenAnnotate offers it where it is useful."""
    outline = {"task": "segment", "modalities": ["volume"], "kinds": ["mask"]}
    outline |= {"interactive": True, "sessions": True}
    return [Capability(**outline, model="sam-med3d-turbo", license="Apache-2.0")]


def predict(request: PredictRequest) -> PredictResponse:
    """Nothing is found without a click."""
    raise HTTPException(422, "SAM-Med3D outlines what people click on in an open scan.")


scans = Sessions(Files(settings.allowed_hosts), Scan)
app = create_app(capabilities, predict, scans=scans)
