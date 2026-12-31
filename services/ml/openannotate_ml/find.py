"""Find objects in a picture with model.onnx. Needs onnxruntime, numpy and pillow.

python find.py photo.jpg
"""

import json
import os
import sys
from pathlib import Path

os.environ["ORT_DISABLE_TELEMETRY"] = "1"  # ONNX Runtime reports to Microsoft otherwise

import numpy as np
import onnxruntime
from PIL import Image, ImageDraw, ImageOps

HERE = Path(__file__).parent
ABOUT = json.loads((HERE / "model.json").read_text(encoding="utf-8"))
GPU = [p for p in onnxruntime.get_available_providers() if p == "CUDAExecutionProvider"]
MODEL = onnxruntime.InferenceSession(HERE / "model.onnx", providers=[*GPU, "CPUExecutionProvider"])


def once(boxes: np.ndarray, limit: float) -> np.ndarray:
    """Return which boxes are left when each one that overlaps a surer one by more is dropped."""
    size, keep = (boxes[:, 2:] - boxes[:, :2]).prod(1), []
    for i, box in enumerate(boxes):
        low, high = np.maximum(boxes[keep, :2], box[:2]), np.minimum(boxes[keep, 2:], box[2:])
        both = np.clip(high - low, 0, None).prod(1)
        if (both <= limit * (size[keep] + size[i] - both)).all():
            keep.append(i)
    return np.array(keep, int)


def find(path: str, min_confidence: float = ABOUT["min_confidence"]) -> tuple[Image.Image, list]:
    """Return the objects: class, confidence, box as x, y, width, height, and mask if it has one."""
    picture = ImageOps.exif_transpose(Image.open(path)).convert("RGB")
    square = picture.resize((ABOUT["size"], ABOUT["size"]), Image.Resampling.BILINEAR)
    pixels = (np.asarray(square, np.float32) / 255 - ABOUT["mean"]) / ABOUT["deviation"]
    said = MODEL.run(None, {"pictures": pixels.transpose(2, 0, 1)[None].astype(np.float32)})
    boxes, classes = said[0][0].astype(float), said[1][0]
    own = once(boxes + 2 * classes[:, None], 0.6)  # moved apart, so classes do not overlap
    own = own[once(boxes[own], 0.85)]
    objects = []
    for i in own[said[2][0, own] >= min_confidence]:
        left, top, right, bottom = said[0][0, i] * [*picture.size, *picture.size]
        box = [round(float(v), 2) for v in (left, top, right - left, bottom - top)]
        name = ABOUT["classes"][said[1][0, i]]
        objects.append({"class": name, "confidence": float(said[2][0, i]), "box": box})
        if len(said) > 3:
            mask = Image.fromarray(said[3][0, i]).resize(picture.size, Image.Resampling.BILINEAR)
            objects[-1]["mask"] = np.asarray(mask) > 0
    return picture, objects


if __name__ == "__main__":
    picture, objects = find(sys.argv[1])
    draw = ImageDraw.Draw(picture)
    for one in objects:
        x, y, width, height = one["box"]
        print(f"{one['class']}  {one['confidence']:.2f}  {one['box']}")
        draw.rectangle([x, y, x + width, y + height], outline="red", width=3)
        draw.text((x + 4, y + 4), one["class"], fill="red")
    picture.save("found.png")
