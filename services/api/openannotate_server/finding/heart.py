"""The heartbeats of a recording, as suggestions: the model that is always there for time series.

It is listed wherever models are, like the built-in finder for pictures, and runs over a project in
the same way. The editor starts a job for it (FIND), because a recording of a day takes a while.
beats.py does the finding. Here it is decided which class the beats get, and in which order they
come: those that look least like the others of their recording first, because they are the ones
that a person has to look at.
"""

import tempfile
import time
import uuid
from collections.abc import Iterator, Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import numpy as np

from openannotate_server.alike.running import each
from openannotate_server.db import session
from openannotate_server.finding import beats, finder
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.media.files import Source, Unreachable, Unreadable
from openannotate_server.media.series import channels_in, names_in
from openannotate_server.models import Item, ModelConnection
from openannotate_server.protocol import Capability, PredictedLabel
from openannotate_server.queue import Permanent, Running, Temporary, handler
from openannotate_server.storage import UPLOADS

ID = uuid.UUID("00000000-0000-0000-0000-000000000e06")
NAME = "Heartbeat finder"
FIND = "task.beats"

# What a class is called, or has as a word for models, that stands for every beat. The first ones
# go first, because most beats are normal and people change the others.
_BEATS = (
    *("normal beat", "normal heartbeat", "normal sinus beat", "normal", "sinus beat"),
    *("heartbeat", "heart beat", "beat", "qrs complex", "qrs", "r peak", "r wave"),
)
# It is sure that something is a beat. What varies is whether it is like the others, and no beat may
# be left out for that.
_AT_LEAST = 0.5


def model() -> ModelConnection:
    """Return it in the form of a connected model."""
    able = Capability(
        task="detect",
        modalities=[Modality.SERIES],
        kinds=[Kind.SEGMENT],
        model="Steepness of the QRS complex, after Pan and Tompkins",
        license="Apache-2.0",
    )
    now = datetime.now(UTC)
    config = {"capabilities": [able.model_dump(mode="json")], "checked_at": now.isoformat()}
    return ModelConnection(
        id=ID, name=NAME, kind=finder.KIND, url="", config=config, created_at=now
    )


def _rank(names: str) -> int:
    """Return how well a class with these names stands for all beats. 0 is best."""
    given = [name.strip().casefold().replace("-", " ") for name in names.split(",")]
    return min((_BEATS.index(name) for name in given if name in _BEATS), default=len(_BEATS))


def knows(names: str) -> bool:
    """Return whether a class with these names, between commas, stands for all beats."""
    return _rank(names) < len(_BEATS)


def class_in(classes: Mapping[str, str]) -> str:
    """Return the id of the class that beats get, of several that it knows, with their names."""
    return min(classes, key=lambda id_: _rank(classes[id_]))


def class_for(schema: LabelSchema) -> str | None:
    """Return the id of the class of a project that beats get: one that marks moments."""
    moments = {c.id: ", ".join(c.words) or c.name for c in schema.classes if c.moments}
    known = {id_: names for id_, names in moments.items() if knows(names)}
    return class_in(known) if known else None


def _signals(copy: Path) -> Iterator[beats.Signal]:
    names = names_in(copy)
    wanted = [name for name in names if beats.is_ecg(name)] or names
    found = zip(channels_in(copy, set(wanted)), wanted, strict=True)
    return (beats.Signal(name, values, rate) for (values, rate), name in found)


async def in_recording(item: Item, class_id: str) -> list[PredictedLabel]:
    """Find the beats of a recording. Those that are least like the others come first.

    Args:
        item: The recording.
        class_id: The class that they get.

    Raises:
        Unreadable: If its copy cannot be read, whenever one tries.
        Unreachable: If it could not be fetched right now.
    """

    def find(copy: Path) -> beats.Beats:
        return beats.find(_signals(copy))

    with tempfile.TemporaryDirectory(prefix="oa-beats-", ignore_cleanup_errors=True) as folder:
        copy = await Source(f"{UPLOADS}{item.view_key}", None).on_disk(Path(folder))
        [found] = await each(find, [copy])
    order = np.argsort(found.sure, kind="stable")
    sure = _AT_LEAST + (1 - _AT_LEAST) * found.sure
    return [
        PredictedLabel(
            class_id=class_id,
            kind=Kind.SEGMENT,
            data={"start_ms": at, "end_ms": at},
            confidence=round(float(sure[i]), 3),
        )
        for i in order
        for at in [round(float(found.at[i]), 3)]
    ]


# --- The job behind the button -----------------------------------------------------------


def asked(item: Item, class_id: str | None) -> dict[str, Any]:
    """Return what a job is asked for. The same for two people means that one job is enough."""
    return {"item_id": str(item.id), "class_id": class_id}


@handler(FIND)
async def find(job: Running) -> dict[str, Any]:
    """Look for the heartbeats of one recording."""
    async with session() as db:
        item = await db.get(Item, uuid.UUID(job.payload["item_id"]))
    if item is None:
        raise Permanent("This recording was deleted")
    began = time.monotonic()
    try:
        labels = await in_recording(item, job.payload["class_id"])
    except Unreadable as exc:
        raise Permanent(str(exc)) from exc
    except Unreachable as exc:
        raise Temporary(str(exc)) from exc
    return {
        "labels": [label.model_dump(mode="json", exclude={"id", "model"}) for label in labels],
        "seconds": round(time.monotonic() - began, 2),
    }
