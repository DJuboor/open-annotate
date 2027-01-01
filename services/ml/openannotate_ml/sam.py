"""Masks from clicks and boxes, in images and through videos, with SAM 2.1."""

from collections import OrderedDict
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from fastapi import HTTPException
from PIL import Image
from torch.nn import functional
from transformers import Sam2Model, Sam2VideoInferenceSession, Sam2VideoModel

from openannotate_ml.protocol import Prompt
from openannotate_ml.runtime import Runtime, Together
from openannotate_ml.shapes import Bitmap

Box = tuple[float, float, float, float]  # x, y, w, h as shares of the image, 0 to 1
Size = tuple[int, int]  # height, width
_REMEMBERED_IMAGES = 32  # each takes 17 MB on the device
_BOXES_AT_ONCE = 32


def points_of(prompt: Prompt, size: Size) -> tuple[torch.Tensor, torch.Tensor]:
    """Return a prompt as SAM takes it: points from 0 to 1, and what each one means.

    1 is inside the object, 0 is outside, 2 and 3 are the corners of a box.
    """
    height, width = size
    points = [(x / width, y / height) for x, y, _ in prompt.points]
    labels = [label for _, _, label in prompt.points]
    if prompt.box:
        x, y, w, h = prompt.box
        points = [(x / width, y / height), ((x + w) / width, (y + h) / height), *points]
        labels = [2, 3, *labels]
    if not any(labels):
        raise HTTPException(422, "Click on the object or draw a box around it first.")
    return torch.tensor(points), torch.tensor(labels)


class _Pixels:
    """Prepares images the way SAM was trained: squeezed into a square, then normalized."""

    def __init__(self, side: int, device: torch.device) -> None:
        self.side = side
        self._device = device
        self._mean = torch.tensor([0.485, 0.456, 0.406], device=device).view(3, 1, 1)
        self._deviation = torch.tensor([0.229, 0.224, 0.225], device=device).view(3, 1, 1)

    def small(self, image: Image.Image) -> torch.Tensor:
        """Return an image in the size that the model takes, still in 8 bits."""
        size = (self.side, self.side)
        return torch.from_numpy(
            np.array(image.resize(size, Image.Resampling.BILINEAR, reducing_gap=2))
        )

    def input(self, small: Sequence[torch.Tensor]) -> torch.Tensor:
        """Return what the model takes, on the device."""
        pixels = torch.stack(list(small)).to(self._device).permute(0, 3, 1, 2).float() / 255
        return (pixels - self._mean) / self._deviation

    def __call__(self, image: Image.Image) -> torch.Tensor:
        return self.input([self.small(image)])


def _to_bitmaps(logits: torch.Tensor, size: Size) -> list[Bitmap]:
    """Enlarge masks to the size of the image, one at a time because they can be large."""
    return [
        (functional.interpolate(one[None, None].float(), size, mode="bilinear")[0, 0] > 0)
        .cpu()
        .numpy()
        for one in logits
    ]


@dataclass(frozen=True)
class Look:
    """An image as SAM sees it."""

    levels: list[torch.Tensor]
    size: Size


class ImageSegmenter:
    """SAM 2.1 for images. Reading an image is slow and remembered; each click is fast."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        self._device = device
        self._model = Sam2Model.from_pretrained(folder).to(device).eval()
        self._pixels = _Pixels(self._model.config.prompt_encoder_config.image_size, device)
        self._remembered: OrderedDict[str, Look] = OrderedDict()
        self._read = Together(runtime, self._look_at, runtime.pictures_at_once())

    def remembered(self, key: str) -> Look | None:
        """Return an image that was read before under this key, or None."""
        with suppress(KeyError):  # others read images meanwhile, and the oldest are forgotten
            self._remembered.move_to_end(key)
        return self._remembered.get(key)

    def look_at(self, key: str, image: Image.Image) -> Look:
        """Read an image, unless it is remembered under this key."""
        if look := self.remembered(key):
            return look
        size = (image.height, image.width)
        [look] = self._read([(key, self._pixels.small(image), size)])
        return look

    def _look_at(self, images: list[tuple[str, torch.Tensor, Size]]) -> list[Look]:
        """Read some images. One that two people clicked at the same moment is read once."""
        fresh = {key: (small, size) for key, small, size in images if key not in self._remembered}
        if fresh:
            pixels = self._pixels.input([small for small, _ in fresh.values()])
            levels = self._model.get_image_embeddings(pixels)
            for i, (key, (_, size)) in enumerate(fresh.items()):
                # A copy of each, or one that is remembered would hold the memory of all.
                self._remembered[key] = Look([level[[i]] for level in levels], size)
        looks = [self._remembered[key] for key, *_ in images]
        while len(self._remembered) > _REMEMBERED_IMAGES:
            self._remembered.popitem(last=False)
        return looks

    def mask_at(self, look: Look, prompt: Prompt, size: Size) -> tuple[Bitmap, float]:
        """Return the object a prompt points at, and how good SAM believes the mask to be."""
        points, labels = points_of(prompt, size)
        # A single click is ambiguous: a shirt, or the person wearing it. SAM then offers three.
        several = len(labels) == 1

        def step() -> tuple[list[Bitmap], float]:
            output = self._model(
                image_embeddings=look.levels,
                input_points=(points * self._pixels.side)[None, None].to(self._device),
                input_labels=labels[None, None].to(self._device),
                multimask_output=several,
            )
            scores = output.iou_scores[0, 0]
            best = int(scores.argmax())
            return _to_bitmaps(output.pred_masks[0, 0, best][None], size), float(scores[best])

        bitmaps, score = self._runtime.compute(step)
        return bitmaps[0], score

    def masks_in(self, look: Look, boxes: Sequence[Box], size: Size) -> list[Bitmap]:
        """Return the object in each box."""
        bitmaps: list[Bitmap] = []
        corners = torch.tensor([[x, y, x + w, y + h] for x, y, w, h in boxes]) * self._pixels.side
        for some in corners.split(_BOXES_AT_ONCE):

            def step(some: torch.Tensor = some) -> list[Bitmap]:
                output = self._model(
                    image_embeddings=look.levels,
                    input_boxes=some[None].to(self._device),
                    multimask_output=False,
                )
                return _to_bitmaps(output.pred_masks[0, :, 0], size)

            bitmaps += self._runtime.compute(step)
        return bitmaps


class VideoSegmenter:
    """SAM 2.1 for videos."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        self._device = device
        self._model = Sam2VideoModel.from_pretrained(folder).to(device).eval()
        self._pixels = _Pixels(self._model.config.prompt_encoder_config.image_size, device)

    def start(self, prompt: Prompt, size: Size) -> "ObjectTracker":
        """Begin to follow the object a prompt points at in the next frame that is added."""
        return ObjectTracker(self._runtime, self._model, self._pixels, prompt, size)


class ObjectTracker:
    """Follows one object. Frames may come in either order of time, one after the other."""

    def __init__(
        self, runtime: Runtime, model: Sam2VideoModel, pixels: _Pixels, prompt: Prompt, size: Size
    ) -> None:
        self._runtime = runtime
        self._model = model
        self._pixels = pixels
        self._size = size
        self._memory = max(model.num_maskmem, model.config.max_object_pointers_in_encoder)
        self._count = 0
        self._session = Sam2VideoInferenceSession(
            video_height=size[0],
            video_width=size[1],
            inference_device=model.device,
            inference_state_device=model.device,
            video_storage_device=model.device,
            dtype=model.dtype,
        )
        points, labels = points_of(prompt, size)
        self._session.add_point_inputs(
            self._session.obj_id_to_idx(1),
            0,
            {
                "point_coords": (points * pixels.side)[None, None],
                "point_labels": labels[None, None].int(),
            },
        )
        self._session.obj_with_new_inputs = [1]

    def next(self, image: Image.Image) -> tuple[Bitmap, float]:
        """Return where the object is in the next frame, and how sure SAM is that it is there."""
        number = self._count

        def step() -> tuple[Bitmap, float]:
            output = self._model(self._session, frame=self._pixels(image), frame_idx=number)
            present = float(output.object_score_logits.flatten()[0].sigmoid())
            bitmap = _to_bitmaps(output.pred_masks[0], self._size)[0]
            return (bitmap if present > 0.5 else np.zeros_like(bitmap)), present

        result = self._runtime.compute(step)
        # The session would keep every frame; SAM looks only at the latest ones and the first.
        self._session.processed_frames.pop(number)
        history = self._session.output_dict_per_obj[0]["non_cond_frame_outputs"]
        history.pop(number - self._memory, None)
        self._count += 1
        return result
