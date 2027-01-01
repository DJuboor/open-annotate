"""The label contract: what can be labeled, and what a label is.

Everything that reads or writes labels goes through these models: the API, importers,
exporters, agreement metrics, model backends, the SDK and, through the generated OpenAPI
types, every editor.

Conventions:
    - Spatial coordinates are floats in pixels of the original image, origin at the top left.
      The image is the way browsers show it, so after applying its EXIF orientation.
    - Pages of documents are measured in points, 1/72 inch, from the top left of the page.
    - Angles are degrees, clockwise, around the center of the shape.
    - Text offsets count Unicode code points and exclude the end, like Python slices.
      Browsers count UTF-16 units, so editors convert at the boundary.
    - Times are integer milliseconds. Those in time series count from the start of the recording
      and may have three decimals, so they are exact to a microsecond. So may those of a sound with
      a lowest and a highest frequency: the call of a bat takes 3 milliseconds. Video positions are
      zero-based frame numbers, and so are the scans of a drive.
    - Frequencies are hertz.
    - A medical image is a stack of slices, a loop over time, or a single picture. In the first two
      every shape is a track, as in a video, and a frame is a zero-based slice. In a single picture
      shapes are plain, as in an image. Coordinates are pixels of a slice as it is shown, whatever
      the size of a pixel is on the body. voxels.py leads from there to the patient and to the file.
"""

import math
import uuid
from collections import Counter
from collections.abc import Callable, Iterator, Mapping, Sequence
from enum import StrEnum
from itertools import pairwise
from typing import Annotated, Any, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
    TypeAdapter,
    ValidationError,
    WrapValidator,
    model_validator,
)
from pydantic_core import InitErrorDetails, PydanticCustomError

from openannotate_server.colors import next_colors


def _or_say(message: str) -> WrapValidator:
    """Replace what pydantic says about a wrong value with words for the person who typed it."""

    def check(value: Any, validate: Callable[[Any], Any]) -> Any:
        try:
            return validate(value)
        except ValidationError:
            # Other things than text are no unfinished schema but something else, see problems_in.
            kind = "value_error" if isinstance(value, str) else "string_type"
            raise PydanticCustomError(kind, message) from None

    return WrapValidator(check)


def _not_empty(message: str) -> BeforeValidator:
    """Say what to add to a list that needs something in it."""

    def check(value: Any) -> Any:
        if value == []:
            raise PydanticCustomError("value_error", message)
        return value

    return BeforeValidator(check)


Slug = Annotated[
    str,
    StringConstraints(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.\-]{0,63}$"),
    _or_say(
        "An id has 1 to 64 letters, digits, dots, dashes or underscores, "
        "and starts with a letter or digit"
    ),
]
Color = Annotated[
    str,
    StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$"),
    _or_say("Write the color as # and six digits, such as #2563EB"),
]
Title = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1), _or_say("Fill in a name")
]


def _finite(value: float) -> float:
    if not math.isfinite(value):
        raise ValueError("must be a finite number")
    return value


def _to_thousandths(value: float) -> float:
    """Round milliseconds or hertz to three decimals, and write whole ones without any."""
    value = round(_finite(value), 3)
    return int(value) if value == int(value) else value


Number = Annotated[float, AfterValidator(_finite)]
Milliseconds = Annotated[float, AfterValidator(_to_thousandths)]
Hertz = Annotated[float, AfterValidator(_to_thousandths)]
Point = tuple[Number, Number]


class Strict(BaseModel):
    """Base for contract models: unknown fields are errors, not silently dropped data."""

    model_config = ConfigDict(extra="forbid")


# --- What can be labeled -----------------------------------------------------------------


class Kind(StrEnum):
    """The shape of a label. Each kind has exactly one payload model below."""

    BBOX = "bbox"
    POLYGON = "polygon"
    POLYLINE = "polyline"
    KEYPOINTS = "keypoints"
    MASK = "mask"
    CUBOID = "cuboid"
    TABLE = "table"
    SPAN = "span"
    SEGMENT = "segment"
    RELATION = "relation"
    ANSWER = "answer"


class Modality(StrEnum):
    """What an item is, which decides the editor that opens it."""

    IMAGE = "image"
    VIDEO = "video"
    AUDIO = "audio"
    TEXT = "text"
    DOCUMENT = "document"
    CHAT = "chat"
    POINTCLOUD = "pointcloud"
    SERIES = "series"
    VOLUME = "volume"


# What several items are called in messages.
PLURAL = {
    Modality.IMAGE: "pictures",
    Modality.VIDEO: "videos",
    Modality.AUDIO: "recordings",
    Modality.TEXT: "texts",
    Modality.DOCUMENT: "documents",
    Modality.CHAT: "chats",
    Modality.POINTCLOUD: "point clouds",
    Modality.SERIES: "time series",
    Modality.VOLUME: "medical images",
}

# What the editor of each kind of data can mark. KINDS_OF in services/web/src/pages/schemas/edits.ts
# says the same.
_SHAPES = [Kind.BBOX, Kind.POLYGON, Kind.MASK, Kind.POLYLINE, Kind.KEYPOINTS]
KINDS_OF = {
    Modality.IMAGE: [*_SHAPES, Kind.TABLE],
    Modality.VIDEO: [*_SHAPES, Kind.SEGMENT],
    Modality.AUDIO: [Kind.SEGMENT],
    Modality.TEXT: [Kind.SPAN],
    Modality.DOCUMENT: [Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.TABLE],
    Modality.CHAT: [Kind.SPAN],
    Modality.POINTCLOUD: [Kind.CUBOID],
    Modality.SERIES: [Kind.SEGMENT],
    Modality.VOLUME: _SHAPES,
}


Wrong = tuple[tuple[str | int, ...], str]  # the path of a field, and what is wrong with it


def _raise_if_wrong(title: str, found: Sequence[Wrong]) -> None:
    """Report problems at the fields they are about, so that an editor can show them there."""
    if found:
        raise ValidationError.from_exception_data(
            title,
            [
                InitErrorDetails(
                    type=PydanticCustomError("value_error", text), loc=path, input=None
                )
                for path, text in found
            ],
        )


def _repeated_ids(things: Sequence[Any], *path: str | int) -> Iterator[Wrong]:
    seen = set()
    for i, thing in enumerate(things):
        if thing.id in seen:
            yield (*path, i, "id"), f"The id “{thing.id}” is already taken; every id is used once"
        seen.add(thing.id)


def _repeated_names(things: Sequence[Any], *path: str | int) -> Iterator[Wrong]:
    """Find names that are there twice. Under different headings a name can be used again."""
    seen = set()
    for i, thing in enumerate(things):
        name = (getattr(thing, "parent", None), thing.name)
        if name in seen:
            yield (*path, i, "name"), f"“{thing.name}” is there twice; nobody could tell them apart"
        seen.add(name)


class Option(Strict):
    """One choice of a select attribute or question."""

    id: Slug
    name: Title
    color: Color | None = None
    description: str | None = None
    alone: bool = Field(
        False, description='Never chosen together with others, such as "None of these"'
    )


class ShowIf(Strict):
    """Show a field only while another field in the same list has one of these values."""

    field: Slug
    any_of: list[str | bool | float]


class Attribute(Strict):
    """A property of a labeled object, such as "occluded" or "vehicle make"."""

    id: Slug
    name: Title
    type: Literal["select", "multiselect", "boolean", "number", "text"]
    options: list[Option] = []
    required: bool = False
    default: Any = None
    per_frame: bool = Field(False, description="May change along a video track")
    second_text: bool = Field(
        False,
        description="Of a stretch of speech: what it says in another way, such as with punctuation "
        "and numbers as digits. It stands below the transcript and is exported with it",
    )
    show_if: ShowIf | None = None

    @model_validator(mode="after")
    def _is_consistent(self) -> Self:
        if self.type not in ("select", "multiselect"):
            self.options = []
        found = list(_wrong_options(self))
        if self.second_text and self.type != "text":
            found.append(
                (("second_text",), f"A second text has to be text, and “{self.name}” is not")
            )
        if not found and self.default is not None and not self._default_fits():
            found.append((("default",), f"The default of “{self.name}” is not a possible value"))
        _raise_if_wrong("Attribute", found)
        return self

    def _default_fits(self) -> bool:
        options = {o.id for o in self.options}
        match self.type:
            case "select":
                return isinstance(self.default, str) and self.default in options
            case "multiselect":
                return isinstance(self.default, list) and all(v in options for v in self.default)
            case "boolean":
                return isinstance(self.default, bool)
            case "number":
                return isinstance(self.default, int | float) and not isinstance(self.default, bool)
            case "text":
                return isinstance(self.default, str)


class SkeletonPoint(Strict):
    """A named joint of a skeleton.

    x and y say where it lies when the skeleton is drawn by itself, from 0 at the top left to 1.
    """

    id: Slug
    name: Title
    color: Color | None = None
    x: Number | None = Field(None, ge=0, le=1)
    y: Number | None = Field(None, ge=0, le=1)

    @property
    def place(self) -> tuple[float | None, float | None]:
        """Where it lies."""
        return self.x, self.y


class Skeleton(Strict):
    """A keypoint template: named points and the edges drawn between them."""

    points: Annotated[
        list[SkeletonPoint], Field(min_length=1), _not_empty("Add at least one point")
    ]
    edges: list[tuple[Slug, Slug]] = []

    @model_validator(mode="after")
    def _is_consistent(self) -> Self:
        ids = {p.id for p in self.points}
        found = list(_repeated_ids(self.points, "points"))
        for i, edge in enumerate(self.edges):
            if missing := [point for point in edge if point not in ids]:
                found.append(
                    (("edges", i), f"This line joins “{missing[0]}”, which is not a point")
                )
        _raise_if_wrong("Skeleton", found)
        return self


# What a model is told to look for.
Words = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=100),
    _or_say("Words for models have 1 to 100 letters"),
]
MOST_WORDS = 5
# Questions that people answer in words of their own. No two people write the same.
OWN_WORDS = ("text", "rubric")


_SECOND_TEXTS = ("as_written", "as_printed", "written", "printed")


class ObjectClass(Strict):
    """Something an annotator marks: a car, a person's name, a cough.

    One that others belong to can be a heading for them, which nothing is marked with.
    """

    id: Slug
    name: Title
    color: Color
    kinds: list[Kind] = Field(description="Ways to mark it; none makes it a heading")
    parent: Slug | None = None
    interchangeable: bool = Field(
        False,
        description="The classes below this heading only tell things apart, such as Speaker 1 and "
        "Speaker 2, so two people can number them differently and still agree",
    )
    snaps: bool = Field(True, description="On documents, boxes close in on the words inside them")
    beyond_edges: bool = Field(
        False, description="Shapes may leave the picture, for things that are only partly in it"
    )
    moments: bool = Field(
        False,
        description="In time series and recordings of sound, a click marks one moment, such as a "
        "heartbeat or a tone. Other classes mark stretches of time",
    )
    within: Slug | None = Field(
        None,
        description="The class whose stretches hold those of this one, as sentences hold words. "
        "Words without a sentence can be saved, and not submitted",
    )
    fills: bool = Field(
        False,
        description="The stretches of this class fill those that they lie in from end to end, as "
        "sounds fill a word. Otherwise there can be gaps",
    )
    part_ms: Number | None = Field(
        None,
        ge=100,
        description="This class is for whole parts of a recording, each so long, such as 30000 for "
        "the half minutes of a night. Without it, what the label schema says for all classes holds",
    )
    bands: bool = Field(
        False,
        description="In recordings, a box in time and frequency on the spectrogram, such as the "
        "call of a bird. Other classes mark stretches of time",
    )
    description: str | None = None
    words: list[Words] = Field(
        [],
        max_length=MOST_WORDS,
        description="What models look for in place of the name, such as car, van and pickup truck "
        "for the class Vehicle. What any of them finds belongs to the class",
    )
    attributes: list[Attribute] = []
    skeleton: Skeleton | None = None

    @model_validator(mode="after")
    def _is_consistent(self) -> Self:
        found: list[Wrong] = []
        if other := {Kind.RELATION, Kind.ANSWER} & set(self.kinds):
            text = f"“{self.name}” is something to mark, so “{min(other)}” does not apply to it"
            found.append((("kinds",), text))
        if len(set(self.kinds)) != len(self.kinds):
            found.append((("kinds",), f"“{self.name}” lists a way to mark it twice"))
        if Kind.KEYPOINTS in self.kinds and self.skeleton is None:
            found.append((("skeleton",), f"Add the points of “{self.name}”, or remove keypoints"))
        if self.kinds:
            self.interchangeable = False
        if self.within is None or self.moments:
            self.fills = False
        if len({w.casefold() for w in self.words}) < len(self.words):
            found.append((("words",), f"“{self.name}” has the same words for models twice"))
        if sum(a.second_text for a in self.attributes) > 1:
            found.append((("attributes",), f"“{self.name}” can have one second text"))
        found += _repeated_ids(self.attributes, "attributes")
        found += _wrong_conditions(self.attributes, "attributes")
        _raise_if_wrong("ObjectClass", found)
        return self

    @property
    def second_text(self) -> Attribute | None:
        """The attribute that holds what is said in another way. Older schemas name it by its id."""
        texts = [a for a in self.attributes if a.type == "text"]
        return next((a for a in texts if a.second_text), None) or next(
            (a for id_ in _SECOND_TEXTS for a in texts if a.id == id_), None
        )


# How much better a response can be, for a preference with this many steps.
_BETTER = {
    1: ["better"],
    2: ["slightly better", "clearly better"],
    3: ["slightly better", "better", "much better"],
}


class Question(Strict):
    """Something an annotator answers, about the item or about each part of it.

    Scope decides how often the question is asked: once per item, or once for every message,
    response or context document of a chat item. With "criterion" it is asked for every criterion in
    the rubric of the item, about each of its responses, or about the whole item when it has none.

    The type "rubric" asks somebody to write such a rubric.
    """

    id: Slug
    title: Title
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
    ]
    scope: Literal["item", "message", "response", "context", "criterion"] = "item"
    options: list[Option] = []
    min: Number | None = None
    max: Number | None = Field(
        None,
        description="The highest answer. For a preference, how much better a response can be, in 1 "
        "to 3 steps, and min is the same below zero",
    )
    tie: bool = Field(True, description="A preference can say that both are equal")
    stop_after: list[str | bool | float] = Field(
        [],
        description="Answers about a message after which the messages that follow need none, such "
        "as the first mistake of a solution",
    )
    required: bool = False
    help: str | None = None
    group: str | None = Field(None, description="Heading that groups questions, e.g. a rubric")
    weight: Number | None = Field(None, description="Weight in the rubric score of its group")
    explain: bool = Field(False, description="Ask for a written reason with the answer")
    rewrites: bool = Field(
        False,
        description="What people write is a better answer than that of the model, to train models "
        "with, and not a remark about it",
    )
    show_points: bool = Field(
        False,
        description="Say what each criterion of the item counts, and the score so far. Without it "
        "people only see which ones count against a response, so that points do not steer them",
    )
    show_if: ShowIf | None = None

    @model_validator(mode="after")
    def _is_consistent(self) -> Self:
        if self.type not in ("select", "multiselect"):
            self.options = []
        if self.type != "text" or self.scope in ("context", "criterion"):
            self.rewrites = False
        if self.type not in ("rating", "number", "preference"):
            self.min = self.max = None
        if self.scope != "message":
            self.stop_after = []
        if self.scope == "criterion":
            self.weight = None  # each of them has points of its own
        else:
            self.show_points = False
        found = list(_wrong_options(self))
        if self.type in ("ranking", "preference") and self.scope != "item":
            text = f"“{self.title}” compares responses, so ask it once about the whole item"
            found.append((("scope",), text))
        if self.type == "rubric" and self.scope != "item":
            text = f"“{self.title}” writes the criteria of an item, so ask it once about the item"
            found.append((("scope",), text))
        if self.type == "rating":
            low = self.min if self.min is not None else 1
            high = self.max if self.max is not None else 5
            if not (float(low).is_integer() and float(high).is_integer() and 1 <= high - low <= 10):
                text = f"“{self.title}” needs a scale of 2 to 11 whole numbers, such as 1 to 5"
                found.append((("max",), text))
            self.min, self.max = low, high
        elif self.type == "preference":
            self.max = 3 if self.max is None else self.max
            self.min = -self.max
            if self.max not in (1, 2, 3):
                text = f"In “{self.title}”, a response can be better in 1, 2 or 3 steps"
                found.append((("max",), text))
        elif self.min is not None and self.max is not None and self.min > self.max:
            text = f"The highest answer to “{self.title}” is below the lowest"
            found.append((("max",), text))
        if gone := [value for value in self.stop_after if not _possible(self, value)]:
            text = f"“{self.title}” ends after “{gone[0]}”, which is no answer to it"
            found.append((("stop_after",), text))
        _raise_if_wrong("Question", found)
        return self

    def comparisons(self, first: str = "First", second: str = "Second") -> dict[int, str]:
        """Return what each answer to a preference says, from the best for the first response on."""
        better = _BETTER[int(self.max or 3)]
        words = {-n: f"{first} is {word}" for n, word in reversed([*enumerate(better, 1)])}
        if self.tie:
            words[0] = "Equally good"
        return words | {n: f"{second} is {word}" for n, word in enumerate(better, 1)}


def _wrong_options(field: Attribute | Question) -> Iterator[Wrong]:
    if field.type in ("select", "multiselect") and not field.options:
        yield ("options",), f"Add at least one option to “{title_of(field)}”"
    yield from _repeated_ids(field.options, "options")
    yield from _repeated_names(field.options, "options")


def _wrong_conditions(fields: Sequence[Attribute | Question], *path: str) -> Iterator[Wrong]:
    """Find conditions that can never be met, which would hide a field for good."""
    by_id = {f.id: f for f in fields}
    for i, field in enumerate(fields):
        if field.show_if is None:
            continue
        here = (*path, i, "show_if")
        name, wanted = title_of(field), field.show_if.any_of
        other = by_id.get(field.show_if.field)
        if other is None:
            yield (*here, "field"), f"“{name}” depends on “{field.show_if.field}”, which is gone"
        elif _depends_on_itself(field, by_id):
            yield (*here, "field"), f"“{name}” depends on itself, so it would never be shown"
        elif not _asked_together(field, other):
            text = f"“{name}” can only depend on a question about the whole item or the same part"
            yield (*here, "field"), text
        elif not wanted:
            text = f"Choose the answers to “{title_of(other)}” that show “{name}”"
            yield (*here, "any_of"), text
        elif gone := [value for value in wanted if not _possible(other, value)]:
            text = f"“{name}” waits for “{gone[0]}”, which “{title_of(other)}” cannot be"
            yield (*here, "any_of"), text


def title_of(thing: Any) -> str:
    """Return what people call a class, attribute, option, question or relation."""
    return thing.title if isinstance(thing, Question) else thing.name


def _depends_on_itself(field: Attribute | Question, by_id: dict[str, Any]) -> bool:
    seen: set[str] = set()
    current: Attribute | Question | None = field
    while current is not None and current.show_if is not None:
        if current.id in seen:
            return True
        seen.add(current.id)
        current = by_id.get(current.show_if.field)
    return False


def _inside(title: str) -> str:
    """Write a question as the end of a sentence. Names and other titles keep their capital."""
    return title[0].lower() + title[1:] if title[1:2].islower() and title[-1] == "?" else title


def _asked_together(field: Attribute | Question, other: Attribute | Question) -> bool:
    if isinstance(field, Attribute) or isinstance(other, Attribute):
        return True
    return other.scope in ("item", field.scope)


def _possible(field: Attribute | Question, value: str | bool | float) -> bool:
    if field.type in ("select", "multiselect"):
        return value in {o.id for o in field.options}
    return isinstance(value, bool) == (field.type == "boolean")


class RelationType(Strict):
    """A typed, directed link between two labeled objects."""

    id: Slug
    name: Title
    color: Color | None = None
    means: Literal["link", "order", "same"] = Field(
        "link",
        description="order: the target comes right after the source, such as in the order of "
        "reading. same: both are the same thing, such as a name and the pronoun for it",
    )
    required: bool = Field(False, description="Every label it can start at needs one")
    source: list[Slug] = Field([], description="Allowed source classes; empty allows any")
    target: list[Slug] = Field([], description="Allowed target classes; empty allows any")


class LaneSource(Strict):
    """A channel of a recording, or what one channel measured minus others."""

    channel: Title
    minus: list[Title] = Field(
        [],
        max_length=256,
        description="What is taken away: one channel, or the mean of several. One or two must be "
        "in the recording. Of more, such as all electrodes, those that are there count",
    )


class Lane(Strict):
    """A line below the others in a recording over time, and how the signal in it is shown.

    Channels are found by name. Case, spaces, the kind of signal in front (EEG F4), a common
    reference behind (F4-Ref) and old names of electrodes (A1 for M1) make no difference.
    """

    name: Title
    shows: Literal["line", "change", "power", "spectrogram", "rate"] = Field(
        "line",
        description="line: the signal. change: how fast it changes, in a second. power: how strong "
        "the frequencies of band are over time. spectrogram: how strong each frequency of band is. "
        "rate: beats a minute, between the moments that are labeled",
    )
    sources: list[LaneSource] = Field(
        [], description="The first that the recording has is shown. Of a rate there is none"
    )
    high_pass: Number | None = Field(None, gt=0, description="Hz. What is slower is taken out")
    low_pass: Number | None = Field(None, gt=0, description="Hz. What is faster is taken out")
    notch: Literal[50, 60] | None = Field(None, description="Hz. Hum of the mains, taken out")
    band: tuple[Number, Number] | None = Field(
        None, description="Hz, from and to, for power and a spectrogram"
    )
    unit: str | None = Field(
        None, description="What scale counts. Signals in V, mV or µV are brought to it"
    )
    scale: Number | tuple[Number, Number] | None = Field(
        None,
        description="How much two thin lines in the lane lie apart, such as 75 for 75 µV, when its "
        "height is twice as much around zero. Or the values at its lower and its upper edge",
    )
    color: Color | None = None
    size: Number = Field(1, gt=0, le=10, description="How high it is, compared to the others")
    classes: list[Slug] = Field(
        [], description="For a rate, the classes whose moments are beats. Empty for all moments"
    )

    @model_validator(mode="after")
    def _is_consistent(self) -> Self:
        found: list[Wrong] = []
        if self.shows == "rate":
            self.sources = []
        elif not self.sources:
            found.append((("sources",), f"Choose the channel that “{self.name}” shows"))
        if self.shows != "rate":
            self.classes = []
        if self.shows not in ("power", "spectrogram"):
            self.band = None
        if self.high_pass and self.low_pass and self.high_pass >= self.low_pass:
            text = f"In “{self.name}” nothing is left between {self.high_pass:g} and {{:g}} Hz"
            found.append((("low_pass",), text.format(self.low_pass)))
        if self.band and not 0 <= self.band[0] < self.band[1]:
            found.append((("band",), f"The band of “{self.name}” ends before it begins"))
        if isinstance(self.scale, tuple) and self.scale[0] >= self.scale[1]:
            found.append((("scale",), f"The scale of “{self.name}” ends before it begins"))
        if isinstance(self.scale, int | float) and self.scale <= 0:
            found.append((("scale",), f"The scale of “{self.name}” has to be more than zero"))
        _raise_if_wrong("Lane", found)
        return self


class LabelSchema(Strict):
    """Everything an annotator can label in a project. Published versions never change."""

    classes: list[ObjectClass] = []
    questions: list[Question] = []
    relations: list[RelationType] = []
    part_ms: Number | None = Field(
        None,
        ge=100,
        description="How long a part is where recordings are labeled in parts of the same length, "
        "such as 30000 for the half minutes of a night. Parts next to each other with the same "
        "class are one segment. It holds for every class that says nothing else",
    )
    lanes: list[Lane] = Field(
        [],
        max_length=256,
        description="What people see of a recording over time, from top to bottom, and with which "
        "filters. Empty for every channel as it is. Labels name the channels of the recording",
    )

    @model_validator(mode="before")
    @classmethod
    def _every_class_has_a_color(cls, data: Any) -> Any:
        """Give the classes without a color one that differs from the others."""
        classes = data.get("classes") if isinstance(data, dict) else None
        if not isinstance(classes, list) or not all(isinstance(c, dict) for c in classes):
            return data
        given = [c.get("color") for c in classes]
        if None not in given:  # as in every schema that is stored
            return data
        fresh = iter(next_colors([c for c in given if isinstance(c, str)], given.count(None)))
        filled = [c if c.get("color") is not None else c | {"color": next(fresh)} for c in classes]
        return data | {"classes": filled}

    @model_validator(mode="after")
    def _references_resolve(self) -> Self:
        found = list(self._wrong_ids())
        found += _repeated_names(self.classes, "classes")
        found += self._wrong_parents()
        above = {c.parent for c in self.classes}
        for i, c in enumerate(self.classes):
            if not c.kinds and c.id not in above:
                found.append((("classes", i, "kinds"), "Choose at least one way to mark it"))
        found += _wrong_conditions(self.questions, "questions")
        classes = {c.id for c in self.classes}
        for i, relation in enumerate(self.relations):
            for end in ("source", "target"):
                if unknown := [c for c in getattr(relation, end) if c not in classes]:
                    text = f"“{relation.name}” joins the class “{unknown[0]}”, which does not exist"
                    found.append((("relations", i, end), text))
        found += self._wrong_parts()
        found += self._wrong_layers()
        found += _repeated_names(self.lanes, "lanes")
        for i, lane in enumerate(self.lanes):
            if unknown := [c for c in lane.classes if c not in classes]:
                text = f"“{lane.name}” counts the class “{unknown[0]}”, which does not exist"
                found.append((("lanes", i, "classes"), text))
        _raise_if_wrong("LabelSchema", found)
        return self

    @property
    def parts(self) -> dict[str, float]:
        """How long a part is, for each class that is for whole parts of a recording."""
        return {
            c.id: length
            for c in self.markable
            if Kind.SEGMENT in c.kinds
            and not c.moments
            and (length := c.part_ms or self.part_ms) is not None
        }

    def _wrong_parts(self) -> Iterator[Wrong]:
        """Find parts of different lengths, of which people could not label one after the other."""
        parts = self.parts
        first = next(iter(parts), None)
        for i, c in enumerate(self.classes):
            if first and parts.get(c.id, parts[first]) != parts[first]:
                text = (
                    f"Parts of “{c.name}” are {parts[c.id] / 1000:g} s long and others "
                    f"{parts[first] / 1000:g} s. All parts in a project have the same length"
                )
                yield ("classes", i, "part_ms"), text

    def _wrong_layers(self) -> Iterator[Wrong]:
        """Find classes that lie in something which cannot hold them."""
        by_id = {c.id: c for c in self.classes}
        parts = self.parts
        for i, c in enumerate(self.classes):
            if c.within is None:
                continue
            upper, text = by_id.get(c.within), None
            seen, above = {c.id}, upper
            while above is not None and above.id not in seen:
                seen.add(above.id)
                above = by_id.get(above.within or "")
            if upper is None:
                text = f"“{c.name}” lies in the class “{c.within}”, which does not exist"
            elif above is not None and above.id == c.id:
                text = f"“{c.name}” cannot lie in itself"
            elif other := next((x for x in (c, upper) if not _is_stretch(x, parts)), None):
                text = (
                    f"“{c.name}” cannot lie in “{upper.name}”, because “{other.name}” does not "
                    "mark stretches of time of any length"
                )
            elif upper.moments:
                text = f"“{upper.name}” marks moments, in which nothing can lie"
            if text:
                yield ("classes", i, "within"), text

    @property
    def layers(self) -> list[tuple[ObjectClass, int]]:
        """The classes that mark time and how deep each lies, every one above those in it."""
        timed = [c for c in self.classes if Kind.SEGMENT in c.kinds]
        found: list[tuple[ObjectClass, int]] = []

        def add(upper: str | None, depth: int) -> None:
            for c in timed:
                if c.within == upper:
                    found.append((c, depth))
                    add(c.id, depth + 1)

        add(None, 0)
        return found

    @property
    def markable(self) -> list[ObjectClass]:
        """The classes that something can be marked with, so without the headings."""
        return [c for c in self.classes if c.kinds]

    @property
    def numbered(self) -> dict[str, str]:
        """The heading of every class that only tells things apart, such as Speaker 1."""
        by_id = {c.id: c for c in self.classes}
        found = {}
        for one in self.markable:
            above = by_id.get(one.parent or "")
            while above is not None and above.kinds:
                above = by_id.get(above.parent or "")
            if above is not None and above.interchangeable:
                found[one.id] = above.id
        return found

    @property
    def titles(self) -> dict[str, str]:
        """What to call each question on its own: “Helpful: why?” where several ask “Why?”."""
        times = Counter(q.title for q in self.questions)
        return {
            q.id: f"{q.group}: {_inside(q.title)}" if q.group and times[q.title] > 1 else q.title
            for q in self.questions
        }

    def _wrong_ids(self) -> Iterator[Wrong]:
        """Find repeated ids. Labels name a class or a question by id alone, so all differ."""
        seen: set[str] = set()
        for part in ("classes", "questions", "relations"):
            for i, thing in enumerate(getattr(self, part)):
                if thing.id in seen:
                    text = (
                        f"The id “{thing.id}” is already taken; "
                        "classes, questions and relations each need their own"
                    )
                    yield (part, i, "id"), text
                seen.add(thing.id)

    def _wrong_parents(self) -> Iterator[Wrong]:
        parents = {c.id: c.parent for c in self.classes}
        for i, c in enumerate(self.classes):
            seen, parent = {c.id}, c.parent
            while parent in parents and parent not in seen:
                seen.add(parent)
                parent = parents[parent]
            if c.parent is not None and c.parent not in parents:
                text = f"“{c.name}” belongs to the class “{c.parent}”, which does not exist"
                yield ("classes", i, "parent"), text
            elif parent == c.id:
                yield ("classes", i, "parent"), f"“{c.name}” cannot belong to itself"


def _is_stretch(c: ObjectClass, parts: dict[str, float]) -> bool:
    return Kind.SEGMENT in c.kinds and not c.bands and c.id not in parts


def problems_in(schema: Any) -> list[Wrong]:
    """Return what is unfinished in a label schema that somebody is still working on.

    Raises:
        pydantic.ValidationError: When it is no label schema at all, with unknown fields or values
            of the wrong type.
    """
    try:
        LabelSchema.model_validate(schema)
    except ValidationError as exc:
        found = exc.errors()
        if any(e["type"] != "value_error" for e in found):
            raise
        return [(e["loc"], e["msg"].removeprefix("Value error, ")) for e in found]
    return []


# --- What a label is ---------------------------------------------------------------------


class _Spatial(Strict):
    page: int | None = Field(None, ge=0, description="Zero-based page of a document")


class BBox(_Spatial):
    """A rectangle, optionally rotated by r degrees around its center."""

    x: Number
    y: Number
    w: Number = Field(gt=0)
    h: Number = Field(gt=0)
    r: Number = 0


class Polygon(_Spatial):
    """Closed rings filled with the even-odd rule: nested rings are holes, others are parts."""

    rings: list[Annotated[list[Point], Field(min_length=3)]] = Field(min_length=1)


class Polyline(_Spatial):
    """An open path."""

    points: list[Point] = Field(min_length=2)


class Keypoints(_Spatial):
    """Skeleton points by id as [x, y, visibility]; visibility 1 is occluded, 2 is visible."""

    points: dict[Slug, tuple[Number, Number, Literal[1, 2]]] = Field(min_length=1)


class Mask(_Spatial):
    """A bitmap in COCO compressed run-length encoding, size is [height, width]."""

    size: tuple[int, int]
    counts: str = Field(min_length=1)


class Cuboid(Strict):
    """A box in meters in the sensor frame, where x is forward, y is left and z is up.

    size is measured along x, y and z before the box is turned. rotation is roll, pitch and yaw in
    degrees around x, y and z, applied in that order; a positive yaw turns x toward y.
    """

    center: tuple[Number, Number, Number]
    size: tuple[Number, Number, Number]
    rotation: tuple[Number, Number, Number] = (0, 0, 0)

    @model_validator(mode="after")
    def _has_volume(self) -> Self:
        if min(self.size) <= 0:
            raise ValueError("the length, width or height of the cuboid is 0 or less")
        return self


class TableCell(Strict):
    """A cell of a table: where it begins, how many rows and columns it covers, and what it says."""

    row: int = Field(ge=0, description="Zero-based")
    column: int = Field(ge=0, description="Zero-based")
    row_span: int = Field(1, ge=1)
    column_span: int = Field(1, ge=1)
    header: Literal["column", "row"] | None = Field(
        None,
        description="column: it says what is below it. row: it says what is beside it, such as the "
        "first cell of a row, or a line between two parts of a table",
    )
    text: str | None = None


MOST_PLACES = 5_000  # rows times columns


class Table(BBox):
    """A table: its box, the lines between its rows and columns, and its cells.

    Lines are distances from the top and the left edge of the box before it is turned, so a box that
    moves takes them along. The edges of the box are not among them: two lines make three columns.
    Lines are straight and go through the whole table. Where a cell covers more than one row or
    column, they are not seen. Every place belongs to exactly one cell, also the empty ones.
    """

    row_lines: list[Number] = []
    column_lines: list[Number] = []
    cells: list[TableCell]

    @model_validator(mode="after")
    def _is_complete(self) -> Self:
        for name, lines, size in (
            ("rows", self.row_lines, self.h),
            ("columns", self.column_lines, self.w),
        ):
            edges = [0, *lines, size]
            if any(b <= a for a, b in pairwise(edges)):
                raise ValueError(f"the lines between its {name} are not in order inside the box")
        rows, columns = len(self.row_lines) + 1, len(self.column_lines) + 1
        if rows * columns > MOST_PLACES:
            raise ValueError(f"a table has at most {MOST_PLACES:,} cells")
        taken: set[tuple[int, int]] = set()
        for cell in self.cells:
            called = f"the cell at row {cell.row + 1}, column {cell.column + 1}"
            if cell.row + cell.row_span > rows or cell.column + cell.column_span > columns:
                raise ValueError(f"{called} goes beyond the table of {rows} by {columns}")
            places = {
                (cell.row + i, cell.column + j)
                for i in range(cell.row_span)
                for j in range(cell.column_span)
            }
            if places & taken:
                raise ValueError(f"{called} lies over another one")
            taken |= places
            cell.text = cell.text or None
        if len(taken) < rows * columns:
            row, column = next(
                (i, j) for i in range(rows) for j in range(columns) if (i, j) not in taken
            )
            raise ValueError(f"no cell covers row {row + 1}, column {column + 1}")
        self.cells.sort(key=lambda c: (c.row, c.column))
        return self


class Span(Strict):
    """A range of text. target names the part of a chat item the offsets refer to."""

    start: int = Field(ge=0)
    end: int
    target: str | None = None

    @model_validator(mode="after")
    def _not_empty(self) -> Self:
        if self.end <= self.start:
            raise ValueError("the end is not after the start")
        return self


class Word(Strict):
    """A word of a transcript and when it is said, as it is written there, with its punctuation."""

    start_ms: int = Field(ge=0)
    end_ms: int
    text: str = Field(min_length=1)
    confidence: float | None = Field(None, ge=0, le=1, description="How sure a model is of it")


class Segment(Strict):
    """A range of time in audio, video or a time series, with its transcript when there is one.

    In a time series both ends may be the same, which marks a moment, and so they may in a recording
    of sound for a class that marks moments. In a time series, channels names those that the label
    is about. Without channels it is about all of them. In a recording of sound, low_hz and high_hz
    make it a box in time and frequency.

    words says when each word of the transcript is said. They are in order, lie inside the range,
    and together say the same as text. When they do not, such as after a change by a program that
    does not know them, they are left out.

    voice is the number that a model gave to whoever speaks, the same for all that one person says
    in a recording. It helps to say who that is for all of them at once. Until somebody does, and
    nothing else tells, the class of a label in sound is empty, see checks.py.
    """

    start_ms: Milliseconds = Field(ge=0)
    end_ms: Milliseconds
    text: str | None = None
    channels: list[str] | None = Field(None, min_length=1)
    words: list[Word] | None = None
    voice: int | None = Field(None, ge=1)
    low_hz: Hertz | None = Field(None, ge=0, description="The lowest frequency of a sound")
    high_hz: Hertz | None = Field(None, description="The highest frequency of it")

    @model_validator(mode="after")
    def _is_in_order(self) -> Self:
        if self.end_ms < self.start_ms:
            raise ValueError("the end is before the start")
        if (self.low_hz is None) != (self.high_hz is None):
            raise ValueError("low_hz and high_hz belong together")
        if self.low_hz is not None and self.high_hz is not None and self.high_hz <= self.low_hz:
            raise ValueError("the highest frequency is not above the lowest")
        if self.channels and len(set(self.channels)) < len(self.channels):
            raise ValueError("channels names one twice")
        if self.words is not None and not self._do_words_fit(self.words):
            self.words = None
        return self

    def _do_words_fit(self, words: list[Word]) -> bool:
        edges = [self.start_ms, *(ms for w in words for ms in (w.start_ms, w.end_ms)), self.end_ms]
        said = "".join("".join(w.text.split()) for w in words)
        return bool(words) and edges == sorted(edges) and said == "".join((self.text or "").split())

    def check_for_media(self, *, can_be_moment: bool = False) -> None:
        """Raise ValueError for what only a time series can have."""
        if self.end_ms <= self.start_ms and not can_be_moment:
            raise ValueError("the end is not after the start")
        is_exact = isinstance(self.start_ms, float) or isinstance(self.end_ms, float)
        if is_exact and self.low_hz is None:
            raise ValueError("start_ms and end_ms must be whole milliseconds")
        if self.channels:
            raise ValueError("only labels of time series have channels")


class Relation(Strict):
    """A link from one annotation to another in the same task."""

    source: uuid.UUID
    target: uuid.UUID


class Answer(Strict):
    """The answer to a question.

    target is the part the answer is about, "messages/2", "responses/a" or "context/0", and is
    absent for questions about the whole item. "responses/a/criteria/c3" is a response and a
    criterion of the rubric that came with the item, and "criteria/c3" the criterion for an item
    without responses. In a conversation that somebody held with models while labeling, "turns/0" is
    its first turn, for a comparison of the answers in it and for questions about what the person
    wrote, and "turns/0/responses/a" is one of those answers. The value depends on the question
    type: an option id, a list of option ids, a boolean, a number or text; for a ranking, groups of
    response ids from best to worst where a group holds ties; for a preference, a number that is
    below zero when the first response is better and above when the second is, up to 3 for much
    better; for a rubric, a list of WrittenCriterion.
    """

    value: Any
    target: str | None = None
    note: str | None = Field(None, description="The reason, when the question asks for one")


class Keyframe(Strict):
    """One authored position of a track. Positions in between are interpolated."""

    frame: int = Field(ge=0)
    shape: BBox | Polygon | Polyline | Keypoints | Mask | Cuboid
    hidden: bool = Field(False, description="Out of view from here to the next keyframe")
    attributes: dict[Slug, Any] = {}
    computed: Literal["filled", "followed", "model"] | None = Field(
        None,
        description="Nobody drew this one. In a scan it was filled in between two slices that "
        "somebody drew, or followed from one of them, or a model made it. In a video the object "
        "was followed from a keyframe that somebody drew. It counts like the others",
    )


class Track(Strict):
    """An object followed through a video or a drive: keyframes in frame order, all of one kind.

    A cuboid has the same size in every keyframe. Each lies in the coordinates of the sensor at the
    time of its scan. Where a drive knows how its sensor moved, the cuboid moves evenly through the
    world in between, so a parked car needs one keyframe; otherwise its numbers change evenly.
    """

    keyframes: list[Keyframe] = Field(min_length=1)
    end_frame: int | None = Field(None, description="Last frame of the track, inclusive")

    @model_validator(mode="after")
    def _ordered_and_uniform(self) -> Self:
        frames = [k.frame for k in self.keyframes]
        if frames != sorted(set(frames)):
            raise ValueError("keyframes must be in frame order without repeats")
        if len({type(k.shape) for k in self.keyframes}) > 1:
            raise ValueError("keyframes of a track must all have the same kind")
        if len({k.shape.size for k in self.keyframes if isinstance(k.shape, Cuboid)}) > 1:
            raise ValueError("a cuboid must have the same size in all keyframes")
        if self.end_frame is not None and self.end_frame < frames[-1]:
            raise ValueError("end_frame is before the last keyframe")
        return self


Geometry = BBox | Polygon | Polyline | Keypoints | Mask

PAYLOADS: dict[Kind, type[BaseModel]] = {
    Kind.BBOX: BBox,
    Kind.POLYGON: Polygon,
    Kind.POLYLINE: Polyline,
    Kind.KEYPOINTS: Keypoints,
    Kind.MASK: Mask,
    Kind.CUBOID: Cuboid,
    Kind.TABLE: Table,
    Kind.SPAN: Span,
    Kind.SEGMENT: Segment,
    Kind.RELATION: Relation,
    Kind.ANSWER: Answer,
}
# What a yes-or-no attribute is called that marks a group of objects nobody separated, such as a
# crowd behind the players. Templates use the first; COCO, and teams that come from it, the others.
# Such a label is no single object: whoever finds the objects in it, or does not, is not wrong.
CROWD = ("crowd", "iscrowd", "is_crowd")


def is_crowd(attributes: Mapping[str, Any]) -> bool:
    """Return whether the attributes of a label say that it is a group and not one object."""
    return any(attributes.get(name) is True for name in CROWD)


# Two questions about the classes themselves, as in LVIS, where nobody checks every class in every
# picture: which were looked for and are not there, and of which not every object is marked. Their
# options are classes.
ABSENT, NOT_EXHAUSTIVE = "absent", "not_exhaustive"


def class_lists(schema: LabelSchema) -> dict[str, dict[str, str]]:
    """Return the questions above that a schema has, each with the class of every option."""
    by_name = {c.name.casefold(): c.id for c in schema.markable} | {
        c.id: c.id for c in schema.markable
    }
    found = {}
    for question in schema.questions:
        if question.id in (ABSENT, NOT_EXHAUSTIVE) and question.type == "multiselect":
            options = {
                o.id: by_name.get(o.id) or by_name.get(o.name.casefold()) for o in question.options
            }
            if question.scope == "item" and all(options.values()):
                found[question.id] = {k: v for k, v in options.items() if v}
    return found


TRACKABLE = {Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.KEYPOINTS, Kind.MASK, Kind.CUBOID}
_track = TypeAdapter(Track)


def parse_payload(kind: Kind, data: dict[str, Any]) -> BaseModel:
    """Validate the payload of an annotation against its kind.

    Raises:
        pydantic.ValidationError: If the payload does not have the shape the kind requires.
    """
    if "keyframes" in data and kind in TRACKABLE:
        track = _track.validate_python(data)
        if not isinstance(track.keyframes[0].shape, PAYLOADS[kind]):
            raise ValueError(f"keyframes hold a different shape than {kind.value}")
        return track
    return PAYLOADS[kind].model_validate(data)


def reason(exc: ValueError) -> str:
    """Return why a label was refused, in one sentence that names the field."""
    if not isinstance(exc, ValidationError):
        return str(exc)
    errors = exc.errors()
    # The shape of a keyframe can be of any kind, so what the other kinds need comes along.
    others = {e["loc"][:4] for e in errors if e["type"] in ("missing", "extra_forbidden")}
    first = next((e for e in errors if e["loc"][:4] not in others), errors[0])
    path = [str(p) for p in first["loc"] if not isinstance(p, int)]
    if path[:2] == ["keyframes", "shape"]:
        path = path[3:]
    if message := _in_words(first, path):
        return message
    message = first["msg"].removeprefix("Value error, ")
    return f"{'.'.join(path)}: {message}" if path else message


# What people call the fields of labels.
_CALLED = {
    "w": "the width of the box",
    "h": "the height of the box",
    "r": "the rotation of the box",
    "rings": "a place in the outline",
    "points": "a place on the line",
    "start": "the start",
    "start_ms": "the start",
    "end": "the end",
    "end_ms": "the end",
}


def _in_words(error: Mapping[str, Any], path: list[str]) -> str | None:
    """Say what files and programs get wrong most often, or return None for the rest."""
    what, field = error["type"], path[-1] if path else ""
    if what == "greater_than" and field in ("w", "h"):
        return f"{_CALLED[field]} is 0 or less"
    if what == "too_short" and field in ("rings", "points"):
        least = error["ctx"]["min_length"]
        shape = {3: "an outline", 2: "a line"}.get(least)
        return f"{shape} needs at least {least} points" if shape else "it has no points"
    no_numbers = ("float_type", "float_parsing", "int_type", "int_parsing")
    if what in no_numbers or "finite number" in error["msg"]:
        is_joint = path[-2:-1] == ["points"]
        called = f"the place of {field}" if is_joint else _CALLED.get(field, field)
        return f"{called} is not a number"
    return None


# --- What an item contains when it is structured data instead of a file ------------------


class ToolCall(BaseModel):
    """A tool invocation inside an assistant message, in the OpenAI shape."""

    model_config = ConfigDict(extra="allow")

    id: str | None = None
    type: str = "function"
    function: dict[str, Any] = {}


class Message(BaseModel):
    """One turn of a conversation or one step of an agent trajectory."""

    model_config = ConfigDict(extra="allow")

    role: Literal["system", "developer", "user", "assistant", "tool"]
    content: str | list[dict[str, Any]] | None = None
    tool_calls: list[ToolCall] | None = None
    tool_call_id: str | None = None
    name: str | None = None


class Response(BaseModel):
    """A candidate output to grade or compare: text, a video, or messages for a trajectory."""

    model_config = ConfigDict(extra="allow")

    id: Slug
    content: str | list[dict[str, Any]] | None = Field(
        None, description="Text, or pieces in the OpenAI shape: text, image_url and video_url"
    )
    messages: list[Message] | None = None
    model: str | None = Field(None, description="Never shown to annotators, to avoid bias")


class ContextDocument(BaseModel):
    """A source shown next to a chat, for grounding and retrieval relevance."""

    model_config = ConfigDict(extra="allow")

    title: str | None = None
    text: str
    url: str | None = None


class Criterion(BaseModel):
    """One thing that a good response to this item does, or that a bad one does."""

    model_config = ConfigDict(extra="allow")

    id: Slug
    criterion: str = Field(min_length=1, description="What a response has to do to meet it")
    description: str | None = None
    points: Number = Field(
        1, description="What a response gets for meeting it. Below zero, it loses them"
    )
    tags: list[str] = Field(
        [],
        description="Those with the same first tag stand together, or with the same axis, as "
        "HealthBench calls it",
    )


class WrittenCriterion(Criterion):
    """A criterion that somebody writes as the answer to a question of the type rubric."""

    criterion: str = Field("", description="Empty while somebody writes it, and not when finished")
    met_by: list[str] | None = Field(
        None,
        description="The ids of the responses that meet it, as a model sees it. Absent when no "
        "model was asked since its words changed",
    )
    suggested: bool = Field(
        False,
        description="A model wrote it, and nobody took it yet while they worked on the others",
    )


class TurnResponse(BaseModel):
    """What a model answered in a conversation that somebody held with it."""

    model_config = ConfigDict(extra="allow")

    id: Slug
    content: str = ""
    model: str | None = Field(None, description="Never shown to those who label or review")
    version: str | None = Field(None, description="What the model calls itself")
    problem: str | None = Field(None, description="Why there is no answer, or only half of one")
    cut: bool = Field(False, description="It ended because it reached the greatest length")
    tokens: int | None = None
    ms: int | None = Field(None, description="From the question to the last word")


class Turn(BaseModel):
    """What somebody wrote to models while labeling, what they answered, and how it went on."""

    message: str | None = Field(
        None, description="Absent when the models answer the last message of the item"
    )
    responses: list[TurnResponse] = Field([], description="In the order people saw them")
    chosen: str | None = Field(None, description="The response that the conversation goes on with")
    rewritten: str | None = Field(
        None, description="The better answer that the person wrote in place of the chosen one"
    )


class ChatContent(BaseModel):
    """The data of a chat item. The parts that are present decide what the editor shows."""

    model_config = ConfigDict(extra="allow")

    topic: str | None = Field(
        None,
        description="What to talk about with a model. An empty one leaves it to the person",
    )
    messages: list[Message] = []
    responses: list[Response] = []
    context: list[ContextDocument] = []
    reference: str | None = None
    rubric: list[Criterion] = Field([], description="By what the responses to it are judged")

    @model_validator(mode="after")
    def _has_something_to_label(self) -> Self:
        if not (self.messages or self.responses or self.context) and self.topic is None:
            raise ValueError("a chat item needs a topic, messages, responses or context")
        for name, parts in (("response", self.responses), ("criterion", self.rubric)):
            ids = [part.id for part in parts]
            if len(set(ids)) != len(ids):
                raise ValueError(f"{name} ids must be unique")
        return self
