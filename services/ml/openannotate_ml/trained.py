"""Models that were trained here: their files, their answers, and the ZIP to take them along.

Each has a folder in `trained` below the models folder, named after its id. training.py starts
them, train.py makes them.
"""

import json
import logging
import warnings
import zipfile
from dataclasses import dataclass
from math import floor
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from pydantic import BaseModel

from openannotate_ml.detect import Found
from openannotate_ml.detr import Detr, Said
from openannotate_ml.pictures import DEVIATION, MEAN, as_input, prepare
from openannotate_ml.protocol import ClassHint, Score
from openannotate_ml.registry import Model
from openannotate_ml.runtime import Runtime, Together
from openannotate_ml.settings import Settings
from openannotate_ml.shapes import Bitmap

LICENSE = "Apache-2.0"  # of what it started from
ABOUT, ZIP = "about.json", "model.zip"
_PROGRAM = Path(__file__).with_name("find.py")


class About(BaseModel):
    """What is known about a trained model."""

    id: str
    name: str
    classes: list[ClassHint]
    outlines: bool
    score: Score


def folder_of_all(settings: Settings) -> Path:
    """Return where trained models are."""
    return settings.models_dir / "trained"


@dataclass(frozen=True)
class TrainedModel(Model):
    """A trained model, as the runtime loads and unloads it. Its name is its id."""

    def folder(self, settings: Settings) -> Path:
        """Return where its files are."""
        return folder_of_all(settings) / self.name


def as_model(id_: str, folder: Path) -> TrainedModel:
    """Describe a trained model to the runtime."""
    weights = "model.safetensors"
    size = (folder / weights).stat().st_size // 1024**2
    return TrainedModel(id_, "trained", LICENSE, "trained here", "", size, ("config.json", weights))


class TrainedDetector:
    """Finds the objects of its own classes."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._device = device
        self._model = Detr.load(folder).to(device).eval()
        self._look = Together(runtime, self._look_at, runtime.pictures_at_once())

    def __call__(
        self, image: Image.Image, min_confidence: float, size: tuple[int, int]
    ) -> list[tuple[Found, Bitmap | None]]:
        """Return the objects in an image, the surest first.

        Each comes with the outline it drew, if it does, as a bitmap of that height and width.
        """
        [said] = self._look([prepare(image, self._model.size)])
        found = []
        for i in np.flatnonzero(said.sureness >= min_confidence):
            x0, y0, x1, y1 = said.boxes[i].tolist()
            one = Found(int(said.classes[i]), (x0, y0, x1 - x0, y1 - y0), float(said.sureness[i]))
            found.append((one, None if said.masks is None else enlarge(said.masks[i], size)))
        return found

    def _look_at(self, squares: list[np.ndarray]) -> list[Said]:
        return self._model.answer(as_input(squares).to(self._device)).said()


def enlarge(mask: np.ndarray, size: tuple[int, int]) -> Bitmap:
    """Return which pixels of a picture belong to an object. find.py does the same."""
    whole = Image.fromarray(mask.astype(np.float32)).resize(size[::-1], Image.Resampling.BILINEAR)
    return np.asarray(whole) > 0


def pack(folder: Path, model: Detr, about: About, learned_from: int) -> None:
    """Write the ZIP: the model as ONNX, its classes, and a program of a few lines that runs it."""
    file = folder / "model.onnx"
    names = ["boxes", "classes", "sureness", *(["masks"] if model.has_masks else [])]
    pictures = torch.zeros(1, 3, model.size, model.size)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        logging.getLogger("onnxscript").setLevel(logging.ERROR)
        torch.onnx.export(
            model.cpu().eval(),
            (pictures,),
            file,
            input_names=["pictures"],
            output_names=names,
            opset_version=18,
            external_data=False,
            verbose=False,
        )
    facts = {
        "name": about.name,
        "classes": [c.name for c in about.classes],
        "size": model.size,
        "mean": MEAN.round(3).tolist(),
        "deviation": DEVIATION.round(3).tolist(),
        "min_confidence": about.score.min_confidence,
    }
    part = folder / f"{ZIP}.part"
    with zipfile.ZipFile(part, "w") as archive:
        archive.write(file, "model.onnx")
        archive.writestr("model.json", json.dumps(facts, indent=2, ensure_ascii=False))
        archive.write(_PROGRAM, "find.py")
        archive.writestr("README.md", _readme(about, model, learned_from))
    part.replace(folder / ZIP)
    file.unlink()


def _readme(about: About, model: Detr, learned_from: int) -> str:
    score = about.score
    right = "" if score.right is None else f", and {_share(score.right)} of what it finds is right"
    objects = sum(c.objects for c in score.classes)
    rows = "\n".join(
        f"| {hint.name} | {_share(c.found)} | {_share(c.right)} | {c.objects} |"
        for hint, c in zip(about.classes, score.classes, strict=True)
    )
    outline = (
        "- `masks`: 1, 100, h, w. Enlarged to the size of the picture, above 0 is the object.\n"
        if model.has_masks
        else ""
    )
    return f"""# {about.name}

Finds {", ".join(c.name for c in about.classes)} in pictures. It learned from {learned_from:,}
labeled pictures. When it was trained, it was checked on {objects:,} objects in others. It finds
{_share(score.found)} of them{right}, when it only says what it is
{_share(score.min_confidence)} sure of. mAP50 is {_share(score.ap50)}, mAP {_share(score.ap)}.

| Class | Finds | Is right | Objects checked |
|---|---|---|---|
{rows}

## Run it

```bash
pip install onnxruntime numpy pillow
python find.py photo.jpg
```

It prints every object with its box in pixels, and writes `found.png` with the boxes drawn.
`find("photo.jpg")` returns the same to your own program. For a GPU, install `onnxruntime-gpu`.

## The model

`model.onnx` takes `pictures`: 1, 3, {model.size}, {model.size}, in RGB. The picture is resized
to that square without keeping its shape. Its values are divided by 255, then `mean` of
`model.json` is subtracted, then they are divided by `deviation`. It gives its 100 surest
answers, the surest first:

- `boxes`: 1, 100, 4. Left, top, right and bottom, as shares of the picture from 0 to 1.
- `classes`: 1, 100. The place in `classes` of `model.json`.
- `sureness`: 1, 100. From 0 to 1.
{outline}
One object can have several of these answers. `find.py` keeps the surest one where boxes of the
same class overlap by more than 60%, or boxes of any classes by more than 85%. The numbers above
count each object once, too.

It is RF-DETR, which is Apache-2.0. What it learned from your labels is yours.
"""


def _share(value: float | None) -> str:
    """As the page of OpenAnnotate writes it: 0.625 is 63%, and only all of them is 100%."""
    if value is None:
        return ""
    percent = floor(value * 100 + 0.5)
    if value < 1:
        percent = min(percent, 99)
    if value > 0:
        percent = max(percent, 1)
    return f"{percent}%"
