"""Connect SAM 3 to OpenAnnotate, for those who have its weights.

SAM 3 finds everything that has a name or looks like an example, draws its outline, and follows
it through a video. Meta gives the weights to those who accept its license, which is not an
open-source license, so OpenAnnotate neither contains nor downloads them. Read it before you use
them for work: https://huggingface.co/facebook/sam3

Get it:      hf download facebook/sam3 --local-dir sam3     (after you accepted the license there)
Run it:      SAM3=sam3 OA_ML_ALLOWED_HOSTS=localhost uvicorn examples.sam3:app --port 8092
Connect it:  in OpenAnnotate, Models > Connect a model, with the address http://localhost:8092
"""

import os
from functools import cache
from pathlib import Path

import numpy as np
import torch
from fastapi import HTTPException
from PIL import Image
from transformers import Sam3Model, Sam3Processor, Sam3TrackerVideoModel

from openannotate_ml import media, shapes
from openannotate_ml.app import labels_of, what_to_return
from openannotate_ml.files import Files
from openannotate_ml.protocol import (
    Capability,
    PredictedLabel,
    PredictRequest,
    PredictResponse,
)
from openannotate_ml.runtime import Runtime
from openannotate_ml.sam import ObjectTracker
from openannotate_ml.serving import create_app
from openannotate_ml.settings import Settings
from openannotate_ml.tracks import TrackBuilder

KINDS = ["mask", "polygon", "bbox"]
FOLDER = Path(os.environ.get("SAM3", "sam3"))  # config.json, model.safetensors, tokenizer.json ...
settings = Settings.from_env()
files = Files(settings.allowed_hosts)
runtime = Runtime(settings)  # lets one computation at a time onto the GPU


class Pixels:
    """Prepares pictures the way SAM 3 was trained: squeezed into a square, from -1 to 1."""

    def __init__(self, side: int) -> None:
        self.side = side

    def __call__(self, image: Image.Image) -> torch.Tensor:
        """Return a picture as the model takes it."""
        small = image.resize((self.side, self.side), Image.Resampling.BILINEAR, reducing_gap=2)
        pixels = torch.from_numpy(np.array(small)).to(runtime.device).permute(2, 0, 1).float()
        return pixels[None] / 127.5 - 1


@cache
def finder() -> tuple[Sam3Model, Sam3Processor]:
    """Load what finds objects, when it is first asked for."""
    model = Sam3Model.from_pretrained(FOLDER, local_files_only=True).to(runtime.device).eval()
    return model, Sam3Processor.from_pretrained(FOLDER, local_files_only=True)


@cache
def tracker() -> Sam3TrackerVideoModel:
    """Load what follows objects, when it is first asked for."""
    model = Sam3TrackerVideoModel.from_pretrained(FOLDER, local_files_only=True)
    return model.to(runtime.device).eval()


def capabilities() -> list[Capability]:
    """Say what the model does. by_example makes "Find the rest" ask this model."""
    about = {"model": "sam3", "license": "SAM License", "kinds": KINDS}
    return [
        Capability(
            task="detect", modalities=["image", "video"], interactive=True, by_example=True, **about
        ),
        Capability(task="track", modalities=["video"], **about),
    ]


def predict(request: PredictRequest) -> PredictResponse:
    """Answer one request."""
    if request.task == "track":
        return PredictResponse(labels=track(request))
    if request.task == "detect":
        return PredictResponse(labels=detect(request))
    raise HTTPException(422, f"SAM 3 cannot {request.task}.")


def detect(request: PredictRequest) -> list[PredictedLabel]:
    """Find every object of the classes, or everything that looks like the examples."""
    item, prompt = request.item, request.prompt
    if item.modality == "video":
        image = media.Video(files.path(item)).frame(prompt.frame or 0)
    else:
        image = files.image(item)
    size = (item.height or image.height, item.width or image.width)
    examples = [e.model_dump() for e in prompt.examples]
    model, processor = finder()
    pixels = Pixels(model.config.image_size)(image)
    seen = runtime.compute(lambda: model.get_vision_features(pixels))
    labels = []
    for hint in request.classes:
        label, kind = what_to_return([hint], KINDS)
        inputs = processor(
            text=hint.name,
            original_sizes=[size],
            input_boxes=[[list(shapes.around_turned(e)) for e in examples]] if examples else None,
            return_tensors="pt",
        ).to(runtime.device)
        inputs.pop("original_sizes")
        output = runtime.compute(lambda inputs=inputs: model(vision_embeds=seen, **inputs))
        [found] = processor.post_process_instance_segmentation(
            output, threshold=request.min_confidence, target_sizes=[size]
        )
        turned = next((e for e in reversed(examples) if e["r"]), None)
        for score, bitmap in zip(found["scores"].tolist(), found["masks"], strict=True):
            labels += labels_of(label, kind, bitmap.cpu().numpy() > 0, score, turned)
    return labels


def track(request: PredictRequest) -> list[PredictedLabel]:
    """Follow the object in a box through a video, up to a frame."""
    item, prompt = request.item, request.prompt
    if prompt.frame is None or prompt.track_to is None:
        raise HTTPException(422, "Say in which frame the object is and where to follow it to.")
    label, kind = what_to_return(request.classes, KINDS)
    step = 1 if prompt.track_to >= prompt.frame else -1
    model, tracks = tracker(), TrackBuilder(kind)
    pixels, follow, sureness = Pixels(model.config.image_size), None, []
    frames = media.Video(files.path(item)).frames(prompt.frame, prompt.track_to)
    for i, image in enumerate(frames):
        if follow is None:
            size = (item.height or image.height, item.width or image.width)
            follow = ObjectTracker(runtime, model, pixels, prompt, size)
        bitmap, present = follow.next(image)
        tracks.add(prompt.frame + i * step, bitmap)
        sureness += [present] if bitmap.any() else []
    data = tracks.build()
    if data is None:
        return []
    sure = round(sum(sureness) / len(sureness), 4)
    return [PredictedLabel(class_id=label, kind=kind, data=data, confidence=sure)]


app = create_app(capabilities, predict, key=settings.key)
