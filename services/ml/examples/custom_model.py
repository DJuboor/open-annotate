"""Connect your own detector to OpenAnnotate. This one finds QR codes; put yours in find().

Run it:      OA_ML_ALLOWED_HOSTS=localhost uvicorn examples.custom_model:app --port 8091
Connect it:  in OpenAnnotate, Models > Connect a model, with the address http://localhost:8091
"""

import cv2
import numpy as np

from openannotate_ml.files import Files
from openannotate_ml.protocol import Capability, PredictedLabel, PredictRequest, PredictResponse
from openannotate_ml.serving import create_app
from openannotate_ml.settings import Settings

files = Files(Settings.from_env().allowed_hosts)


def find(image: np.ndarray) -> list[tuple[str, float, list[float]]]:
    """Return the name, the confidence and the box (x, y, width, height) of each object."""
    found, corners = cv2.QRCodeDetector().detectMulti(image)
    boxes = [(c.min(0), c.max(0) - c.min(0)) for c in corners] if found else []
    return [("QR code", 1.0, [*map(float, (*start, *size))]) for start, size in boxes]


def capabilities() -> list[Capability]:
    """Say what the model does, so OpenAnnotate offers it where it is useful."""
    detect = {"task": "detect", "modalities": ["image"], "kinds": ["bbox"], "interactive": True}
    return [Capability(**detect, model="qr-codes-1", license="Apache-2.0")]


def predict(request: PredictRequest) -> PredictResponse:
    """Find objects and call them by the ids of the classes that were asked for."""
    ids = {c.name.lower(): c.id for c in request.classes}
    labels = [
        PredictedLabel(
            class_id=ids[name.lower()],
            kind="bbox",
            data=dict(zip("xywh", box, strict=True)),
            confidence=confidence,
        )
        for name, confidence, box in find(np.asarray(files.image(request.item)))
        if name.lower() in ids and confidence >= request.min_confidence
    ]
    return PredictResponse(labels=labels)


app = create_app(capabilities, predict)
