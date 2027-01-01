"""The models that come with the product and need no setting up: which there are, and for what."""

import uuid

from openannotate_server.finding import finder, heart
from openannotate_server.models import ModelConnection

NAMES = (finder.NAME, heart.NAME)


def models() -> list[ModelConnection]:
    """Return those that are installed, in the form of connected models."""
    found = finder.model()
    return [*([found] if found else []), heart.model()]


def model_of(model_id: uuid.UUID) -> ModelConnection | None:
    """Return the one with this id."""
    return next((m for m in models() if m.id == model_id), None)
