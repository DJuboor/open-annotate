r"""Connect nnInteractive to OpenAnnotate: outlines in 3D from clicks, for those who may use it.

Point into a lesion on one slice, and its outline appears on all of them. The weights are under
CC BY-NC-SA 4.0, so not for commercial work, and OpenAnnotate neither contains nor downloads them.
Read that first: https://github.com/MIC-DKFZ/nnInteractive#license. Its server needs an NVIDIA card
with 10 GB. This only passes on what people click, and runs on any machine.

Start it:    pip install nnInteractive
             nninteractive-server --model nnInteractive_v2.0 --port 1527 --api-key SECRET
Get this:    uv pip install nninteractive-client openannotate-sdk   (where services/ml is installed)
Run it:      NN_INTERACTIVE=http://localhost:1527 NN_INTERACTIVE_API_KEY=SECRET \
             OA_ML_ALLOWED_HOSTS=localhost uvicorn examples.nninteractive:app --port 8094
Connect it:  in OpenAnnotate, Models > Connect a model, with the address http://localhost:8094
"""

import os
from collections.abc import Callable

import numpy as np
from fastapi import HTTPException
from nnInteractive.inference.remote import (
    ServerAtCapacityError,
    SessionExpiredError,
    nnInteractiveRemoteInferenceSession,
)
from openannotate.files import Volume

from openannotate_ml.files import Files
from openannotate_ml.protocol import Capability, Mark, PredictRequest, PredictResponse
from openannotate_ml.serving import create_app
from openannotate_ml.sessions import Sessions, Solid, drawn, index_of
from openannotate_ml.settings import Settings

SERVER = os.environ.get("NN_INTERACTIVE", "http://localhost:1527")


def ask[Answer](question: Callable[[], Answer]) -> Answer:
    """Ask the server of nnInteractive, and say in our words what is wrong."""
    try:
        return question()
    except SessionExpiredError as error:  # OpenAnnotate opens the scan again after a 404
        raise HTTPException(404, "This scan is not open any more.") from error
    except ServerAtCapacityError as error:
        raise HTTPException(
            503,
            "nnInteractive has as many scans open as it takes. Close one, or start it with a "
            "higher --max-sessions.",
        ) from error


class Scan:
    """A scan that nnInteractive has open. It keeps the clicks, and we keep the outline."""

    def __init__(self, volume: Volume) -> None:
        self.shape = volume.values.shape
        self.session = ask(lambda: nnInteractiveRemoteInferenceSession(SERVER))
        ask(lambda: self.session.set_image(volume.values[None]))
        self.solid = np.zeros(self.shape, np.uint8)
        ask(lambda: self.session.set_target_buffer(self.solid))

    def mark(self, mark: Mark) -> Solid:
        """Pass on a point, a box, a stroke or a lasso. It changes the outline in place."""
        is_in = mark.inside
        if mark.kind == "point":
            place = index_of(mark.places[0], self.shape)
            ask(lambda: self.session.add_point_interaction(place, include_interaction=is_in))
            return self.solid > 0
        thickness = int(np.max(self.session.preferred_scribble_thickness))
        voxels, part = drawn(mark, self.shape, thickness)
        box = [[side.start, side.stop] for side in part]
        if mark.kind == "box":
            ask(lambda: self.session.add_bbox_interaction(box, include_interaction=is_in))
            return self.solid > 0
        is_stroke = mark.kind == "stroke"
        add = (
            self.session.add_scribble_interaction
            if is_stroke
            else self.session.add_lasso_interaction
        )
        picture = voxels.astype(np.uint8)
        ask(lambda: add(picture, include_interaction=is_in, interaction_bbox=box))
        return self.solid > 0

    def undo(self) -> Solid:
        """Take the last one back."""
        ask(self.session.undo)
        return self.solid > 0

    def clear(self) -> None:
        """Start another outline in the same scan."""
        ask(self.session.reset_interactions)

    def close(self) -> None:
        """Make room on the card for other people."""
        self.session.close()


def capabilities() -> list[Capability]:
    """Say what the model does, so OpenAnnotate offers it where it is useful."""
    outline = {"task": "segment", "modalities": ["volume"], "kinds": ["mask"]}
    outline |= {"interactive": True, "sessions": True}
    return [Capability(**outline, model="nnInteractive-2.0", license="CC-BY-NC-SA-4.0")]


def predict(request: PredictRequest) -> PredictResponse:
    """Nothing is found without a click."""
    raise HTTPException(422, "nnInteractive outlines what people click on in an open scan.")


settings = Settings.from_env()
scans = Sessions(Files(settings.allowed_hosts), Scan, at_most=3)  # its server takes 3 as well
app = create_app(capabilities, predict, scans=scans)
