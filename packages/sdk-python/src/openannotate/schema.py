"""Label schemas: what can be labeled in a project. Ids are filled in from the names.

>>> schema = oa.Schema(
...     classes=[oa.Class("Product name", "span")],
...     questions=[oa.Question("Topic", ["Billing", "Delivery", "Something else"])],
... )
>>> schema.questions[0].options[2].id
'something_else'
"""

import hashlib
import json
import re
import unicodedata
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict


def slug(name: str) -> str:
    """Return an id made from a name.

    >>> slug("Où est-ce ?"), slug("車") == slug("車")
    ('ou_est-ce', True)
    """
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    found = re.sub(r"[^a-z0-9.\-]+", "_", plain).strip("_.-")[:64]
    return found or "id-" + hashlib.sha256(name.encode()).hexdigest()[:8]


class _Part(BaseModel):
    # What a newer server knows about is kept, so a schema can be read, changed and sent back.
    model_config = ConfigDict(extra="allow")


class Option(_Part):
    """One answer to choose."""

    id: str = ""
    name: str
    color: str | None = None
    description: str | None = None

    def __init__(self, name: str, **more: Any) -> None:
        super().__init__(name=name, **{"id": slug(name)} | more)


def _options(options: Sequence["str | Option | dict[str, Any]"]) -> list[Option]:
    return [
        o if isinstance(o, Option) else Option(**o) if isinstance(o, dict) else Option(o)
        for o in options
    ]


class Attribute(_Part):
    """A property of labeled objects: one of some options, or with type anything else.

    >>> oa.Attribute("Occluded", type="boolean").id
    'occluded'
    """

    id: str = ""
    name: str
    type: Literal["select", "multiselect", "boolean", "number", "text"] = "select"
    options: list[Option] = []
    required: bool = False

    def __init__(
        self, name: str, options: Sequence[str | Option | dict[str, Any]] = (), **more: Any
    ) -> None:
        super().__init__(name=name, options=_options(options), **{"id": slug(name)} | more)


class Class(_Part):
    """Something to mark, and how.

    The kinds are bbox, polygon, polyline, keypoints, mask, cuboid, table, span and segment.

    >>> oa.Class("Traffic light", "bbox", attributes=[oa.Attribute("State", ["Red", "Green"])]).id
    'traffic_light'
    """

    id: str = ""
    name: str
    kinds: list[str]
    color: str | None = None
    description: str | None = None
    attributes: list[Attribute] = []

    def __init__(self, name: str, kinds: str | Sequence[str], **more: Any) -> None:
        kinds = [kinds] if isinstance(kinds, str) else list(kinds)
        more["attributes"] = [
            Attribute(**a) if isinstance(a, dict) else a for a in more.get("attributes", ())
        ]
        super().__init__(name=name, kinds=kinds, **{"id": slug(name)} | more)


class Question(_Part):
    """Something to answer about an item. With options people choose one of them.

    Set type for other answers: multiselect, boolean, rating, number, text, ranking, preference,
    rubric. With rubric, people write criteria with points for a conversation.
    Set scope to "message", "response" or "context" to ask about each part of a chat, or to
    "criterion" to ask about each criterion that came with it.

    >>> oa.Question("Is it urgent?", type="boolean", required=False).type
    'boolean'
    """

    id: str = ""
    title: str
    type: Literal[
        "select",
        "multiselect",
        "boolean",
        "rating",
        "number",
        "text",
        "ranking",
        "preference",
        "rubric",
    ] = "select"
    scope: Literal["item", "message", "response", "context", "criterion"] = "item"
    options: list[Option] = []
    required: bool = True
    help: str | None = None

    def __init__(
        self, title: str, options: Sequence[str | Option | dict[str, Any]] = (), **more: Any
    ) -> None:
        super().__init__(title=title, options=_options(options), **{"id": slug(title)} | more)


class Relation(_Part):
    """A link between two marked objects. source and target name the classes it may join.

    >>> oa.Relation("Works for", source=["person"], target=["company"]).id
    'works_for'
    """

    id: str = ""
    name: str
    color: str | None = None
    source: list[str] = []
    target: list[str] = []

    def __init__(self, name: str, **more: Any) -> None:
        super().__init__(name=name, **{"id": slug(name)} | more)


class Schema(_Part):
    """Everything that can be labeled in a project.

    With part_ms, recordings are labeled in parts of that length, such as 30000 for a night's sleep.
    A class can have a part_ms of its own. lanes say which channels people see, with which filters.
    """

    classes: list[Class] = []
    questions: list[Question] = []
    relations: list[Relation] = []
    part_ms: float | None = None
    lanes: list[dict[str, Any]] | None = None

    @classmethod
    def read(cls, data: dict[str, Any]) -> "Schema":
        """Return a schema as the API writes it."""
        return cls(
            classes=[Class(**c) for c in data.get("classes", ())],
            questions=[Question(**q) for q in data.get("questions", ())],
            relations=[Relation(**r) for r in data.get("relations", ())],
            part_ms=data.get("part_ms"),
            lanes=data.get("lanes") or None,
        )

    @classmethod
    def load(cls, path: str | Path) -> "Schema":
        """Return the schema in a file that save wrote."""
        return cls.read(json.loads(Path(path).read_text(encoding="utf-8")))

    def save(self, path: str | Path) -> None:
        """Write the schema as JSON, to keep it under version control beside your code.

        >>> project.schema.save("topics.json")
        >>> oa.Schema.load("topics.json").questions[0].title
        'Topic'
        """
        text = json.dumps(self.dump(), indent=2, ensure_ascii=False) + "\n"
        Path(path).write_text(text, encoding="utf-8")

    def dump(self) -> dict[str, Any]:
        """Return the schema as the API reads it. Classes without a color get one each there."""
        return self.model_dump(mode="json", exclude_none=True)
