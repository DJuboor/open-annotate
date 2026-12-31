"""Turns the labeling configuration of a Label Studio project into a label schema.

The names the schema uses are the ones the reader in label_studio.py gives to labels, so labels
of the same project fit it.
"""

import re
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any
from xml.etree import ElementTree as ET

from PIL import ImageColor

from openannotate_server.colors import next_colors
from openannotate_server.formats.names import slug, unique_slug
from openannotate_server.labels import (
    Attribute,
    Kind,
    LabelSchema,
    Modality,
    ObjectClass,
    Option,
    Question,
    RelationType,
    ShowIf,
    Skeleton,
    SkeletonPoint,
)

_OBJECTS = {
    "image": Modality.IMAGE,
    "video": Modality.VIDEO,
    "audio": Modality.AUDIO,
    "audioplus": Modality.AUDIO,
    "text": Modality.TEXT,
    "hypertext": Modality.TEXT,
    "paragraphs": Modality.CHAT,
    "chat": Modality.CHAT,
    "pdf": Modality.DOCUMENT,
    "timeseries": Modality.SERIES,
}
# Controls that hold labels, and the kind of what they draw.
_LABELS = {
    "rectanglelabels": Kind.BBOX,
    "polygonlabels": Kind.POLYGON,
    "ellipselabels": Kind.POLYGON,
    "brushlabels": Kind.MASK,
    "bitmasklabels": Kind.MASK,
    "vectorlabels": Kind.POLYLINE,
    "hypertextlabels": Kind.SPAN,
    "paragraphlabels": Kind.SPAN,
    "timelinelabels": Kind.SEGMENT,
    "timeserieslabels": Kind.SEGMENT,
}
# Controls that draw without a label. A Labels control next to them names what they draw.
_SHAPES = {
    "rectangle": Kind.BBOX,
    "polygon": Kind.POLYGON,
    "ellipse": Kind.POLYGON,
    "brush": Kind.MASK,
    "bitmask": Kind.MASK,
    "vector": Kind.POLYLINE,
    "videorectangle": Kind.BBOX,
}
_QUESTIONS = {
    "choices",
    "taxonomy",
    "rating",
    "number",
    "textarea",
    "datetime",
    "pairwise",
    "ranker",
}
# Layout and helpers, which say nothing about labels.
_LAYOUT = {
    "view",
    "header",
    "style",
    "label",
    "choice",
    "relation",
    "collapse",
    "panel",
    "filter",
    "shortcut",
    "bucket",
    "list",
    "table",
    "markdown",
    "htmltag",
    "magicwand",
    "channel",
    "multichannel",
}
_PART = re.compile(r"__(response|context)_\d+$")


@dataclass
class ConvertedConfig:
    """A label schema, what it is for, and what could not be brought along."""

    label_schema: LabelSchema
    modality: Modality | None
    notes: list[str]
    instructions: str = ""  # what its headings say, as Markdown
    keys: str | None = None  # what became of the keys that choose a class, when they are others now


def schema_from_config(config: str) -> ConvertedConfig:
    """Return the label schema that matches a labeling configuration.

    Raises:
        ValueError: If the text is not a labeling configuration, with what is wrong with it.
    """
    if "<!DOCTYPE" in config or "<!ENTITY" in config:
        raise ValueError("a labeling configuration has no DOCTYPE and no entities")
    try:
        root = ET.fromstring(config.strip())  # noqa: S314  # entities are refused above
    except ET.ParseError as exc:
        raise ValueError(f"this is not valid XML: {exc}") from exc
    if root.tag.lower() != "view":
        raise ValueError(f"a labeling configuration starts with <View>, not with <{root.tag}>")
    return _Converter(root).convert()


@dataclass
class _Class:
    """An object class while its parts are collected."""

    name: str
    color: str | None
    kinds: list[Kind] = field(default_factory=list)
    attributes: list[Attribute] = field(default_factory=list)
    skeleton: Skeleton | None = None
    key: str | None = None  # that chose it in Label Studio


_DIGITS = 10  # classes that a key chooses here: 1 to 9, and then 0
_KEYS_SHOWN = 5


class _Converter:
    def __init__(self, root: ET.Element) -> None:
        self._root = root
        self._notes: dict[str, None] = {}
        self._classes: dict[str, _Class] = {}
        self._questions: list[Question] = []
        self._relations: list[RelationType] = []
        self._ids: set[str] = set()
        self._renamed: dict[str, str] = {}
        self._objects = {
            e.get("name", ""): _OBJECTS[e.tag.lower()]
            for e in root.iter()
            if e.tag.lower() in _OBJECTS
        }

    def convert(self) -> ConvertedConfig:
        titles = self._titles()
        questions = []
        for element in self._root.iter():
            tag = element.tag.lower()
            if tag.startswith("ellipse"):
                self._note(f"{element.get('name')!r} marks ellipses, which are outlines here")
            if tag in _QUESTIONS:
                questions.append(element)
            elif tag == "keypointlabels":
                self._add_skeleton(element)
            elif tag in _LABELS:
                self._add_classes(element, [_LABELS[tag]])
            elif tag == "labels":
                self._add_classes(element, self._kinds_for(element))
            elif tag in _SHAPES or tag == "keypoint":
                self._add_unlabeled(element)
            elif tag == "relations":
                self._relations = [
                    RelationType(id=unique_slug(name, self._ids), name=name)
                    for name in (r.get("value") for r in element)
                    if name
                ]
            elif tag not in _LAYOUT and tag not in _OBJECTS:
                self._note(f"<{element.tag}> has no counterpart and was left out")
        transcribed = False
        controls = {e.get("name", "") for e in questions}
        for element in questions:
            asked, _, is_reason = element.get("name", "").rpartition("__")
            if is_reason == "reason" and asked in controls:
                continue  # our own exports have a field for the reason of an answer
            is_text = element.tag.lower() == "textarea"
            timed = self._modality_of(element) in (Modality.AUDIO, Modality.VIDEO, Modality.SERIES)
            if is_text and timed and _is_on(element, "perRegion") and not transcribed:
                transcribed = True
                self._note(
                    f"<TextArea {element.get('name')}> became the transcript that every segment has"
                )
                continue
            self._add_question(element, titles[element])
        given = [hex_color(c.color) for c in self._classes.values()]
        fresh = iter(next_colors(given, given.count(None)))
        schema = LabelSchema(
            classes=[
                self._finished(id_, made, color or next(fresh))
                for (id_, made), color in zip(self._classes.items(), given, strict=True)
            ],
            questions=self._questions,
            relations=self._relations,
        )
        if not (schema.classes or schema.questions):
            raise ValueError("this configuration has no labels and no questions")
        used = [self._modality_of(e) for e in self._root.iter() if e.get("toName")]
        modality = next((m for m in (*used, *self._objects.values()) if m), None)
        if any(e.tag.lower() in ("pairwise", "ranker") for e in questions):
            modality = Modality.CHAT
        return ConvertedConfig(
            schema, modality, list(self._notes), self._instructions(schema), self._keys()
        )

    # Helpers

    def _note(self, message: str) -> None:
        self._notes[message] = None

    def _modality_of(self, element: ET.Element) -> Modality | None:
        names = element.get("toName", "").split(",")
        return self._objects.get(names[0].strip())

    def _titles(self) -> dict[ET.Element, str]:
        """Return the heading right before each control, or its name in words."""
        found = {}
        for parent in self._root.iter():
            heading = None
            for child in parent:
                if child.tag.lower() == "header":
                    heading = child.get("value") or (child.text or "").strip()
                    continue
                name = child.get("title") or child.get("name") or child.tag
                usable = heading if heading and not heading.startswith("$") else None
                found[child] = usable or name.replace("_", " ").replace("-", " ").capitalize()
                heading = None
        return found

    def _instructions(self, schema: LabelSchema) -> str:
        """Return what people read beside the tasks, without the titles of questions."""
        asked = {q.title for q in schema.questions}
        asked |= {a.name for c in schema.classes for a in c.attributes}
        said = [
            " ".join((e.get("value") or e.text or "").split())
            for e in self._root.iter()
            if e.tag.lower() == "header"
        ]
        told = [text for text in said if text and not text.startswith("$") and text not in asked]
        return "\n\n".join(dict.fromkeys(told))

    def _keys(self) -> str | None:
        """Say which keys choose classes here, when Label Studio had others for them."""
        now = {c.name: str((n + 1) % _DIGITS) for n, c in enumerate(self._classes.values())}
        was = {
            c.name: "+".join(part.capitalize() for part in c.key.split("+"))
            for c in self._classes.values()
            if c.key and c.key != now[c.name]
        }
        if not was:
            return None
        shown = list(was.items())[:_KEYS_SHOWN]
        more = f" and {len(was) - _KEYS_SHOWN} more" if len(was) > _KEYS_SHOWN else ""
        if len(now) > _DIGITS:
            listed = ", ".join(f"{name} ({key})" for name, key in shown)
            return f"Keys: the digits choose the classes that are used first, not {listed}{more}"
        (first, key), *others = shown
        listed = "".join(f", {name} {now[name]} ({key})" for name, key in others)
        return f"Keys: {first} is {now[first]} here (it was {key}){listed}{more}"

    # Classes

    def _kinds_for(self, element: ET.Element) -> list[Kind]:
        """Return what a Labels control names: text, sound, or what the shapes beside it draw."""
        modality = self._modality_of(element)
        if modality in (Modality.TEXT, Modality.CHAT):
            return [Kind.SPAN]
        if modality in (Modality.AUDIO, Modality.SERIES):
            return [Kind.SEGMENT]
        drawn = [
            _SHAPES[e.tag.lower()]
            for e in self._root.iter()
            if e.tag.lower() in _SHAPES and e.get("toName") == element.get("toName")
        ]
        return list(dict.fromkeys(drawn)) or (
            [Kind.SEGMENT] if modality is Modality.VIDEO else [Kind.BBOX]
        )

    def _add_classes(self, element: ET.Element, kinds: Iterable[Kind]) -> None:
        if element.get("value"):
            self._note(
                f"<{element.tag} {element.get('name')}> takes its labels from the data. Add them"
            )
        for label in element.iter():
            if label.tag.lower() != "label":
                continue
            name = label.get("alias") or label.get("value")
            if name and not name.startswith("$"):
                found = self._class(name, label.get("background"), kinds)
                found.key = found.key or label.get("hotkey")

    def _class(self, name: str, color: str | None, kinds: Iterable[Kind]) -> _Class:
        """Return the class with a name. The same label in two controls is one class."""
        found = next((c for c in self._classes.values() if c.name == name), None)
        if found is None:
            found = _Class(name, color)
            self._classes[unique_slug(name, self._ids, "class")] = found
        found.kinds += [k for k in kinds if k not in found.kinds]
        return found

    def _add_unlabeled(self, element: ET.Element) -> None:
        """Make a class for shapes that have no label, named after their control."""
        names_it = any(
            e.tag.lower() == "labels" and e.get("toName") == element.get("toName")
            for e in self._root.iter()
        )
        if names_it:
            return
        name = element.get("name") or element.tag
        if element.tag.lower() == "keypoint":
            point = Skeleton(points=[SkeletonPoint(id="point", name="Point")])
            self._class(name, element.get("strokeColor"), [Kind.KEYPOINTS]).skeleton = point
        else:
            self._class(name, element.get("strokeColor"), [_SHAPES[element.tag.lower()]])

    def _add_skeleton(self, element: ET.Element) -> None:
        """Make one class whose skeleton has the labels of a control as points."""
        points: list[SkeletonPoint] = []
        used: set[str] = set()
        for n, label in enumerate((e for e in element.iter() if e.tag.lower() == "label"), 1):
            name = label.get("alias") or label.get("value") or f"Point {n}"
            point_id = unique_slug(name, used, f"point_{n}")
            points.append(
                SkeletonPoint(id=point_id, name=name, color=hex_color(label.get("background")))
            )
        name = (element.get("name") or "keypoints").removeprefix("keypoints__")
        if points:
            self._class(name, None, [Kind.KEYPOINTS]).skeleton = Skeleton(points=points)
            self._note(f"The key points of {name!r} became one skeleton. Add its edges by hand")

    def _finished(self, class_id: str, made: _Class, color: str) -> ObjectClass:
        return ObjectClass(
            id=class_id,
            name=made.name,
            color=color,
            kinds=made.kinds,
            attributes=made.attributes,
            skeleton=made.skeleton,
        )

    # Questions

    def _add_question(self, element: ET.Element, title: str) -> None:
        control = element.get("name") or element.tag
        shape = self._answer_shape(element)
        if shape is None:
            return
        required = _is_on(element, "required")
        if _is_on(element, "perRegion"):
            self._add_attribute(element, control.rpartition("__")[2], title, shape, required)
            return
        scope = "message" if _is_on(element, "perItem") else "item"
        if part := _PART.search(control):
            # Our own exports have one field for each response or source.
            scope, name = part[1], control[: part.start()]
            if name in self._renamed:
                self._renamed[control] = self._renamed[name]
                return
        else:
            name = control
        question_id = unique_slug(name, self._ids, "question")
        self._renamed[control] = self._renamed[name] = question_id
        condition = self._condition(element)
        self._questions.append(
            Question(
                id=question_id,
                title=title,
                scope="item" if shape["type"] in ("ranking", "preference") else scope,
                required=required,
                show_if=condition,
                **shape,
            )
        )

    def _add_attribute(
        self, element: ET.Element, control: str, title: str, shape: dict[str, Any], required: bool
    ) -> None:
        """Add a question about regions to the classes it is asked for."""
        kind = "number" if shape["type"] == "rating" else shape["type"]
        attribute = Attribute(
            id=slug(control, "attribute"),
            name=title,
            type=kind,
            options=shape.get("options", []),
            required=required,
        )
        wanted = {n.strip() for n in (element.get("whenLabelValue") or "").split(",") if n.strip()}
        for made in self._classes.values():
            if (not wanted or made.name in wanted) and all(
                a.id != attribute.id for a in made.attributes
            ):
                made.attributes.append(attribute)

    def _condition(self, element: ET.Element) -> ShowIf | None:
        """Return when a question is shown, if it depends on the answer to an earlier one."""
        when, values = element.get("whenTagName"), element.get("whenChoiceValue")
        if not when:
            return None
        asked = next((q for q in self._questions if q.id == self._renamed.get(when)), None)
        if asked is None or not values or not (asked.options or asked.type == "boolean"):
            self._note(f"{element.get('name')!r} is always shown: its condition could not be kept")
            return None
        wanted = {v.strip() for v in values.split(",")} | {values}
        chosen: list[str | bool | float] = [o.id for o in asked.options if o.name in wanted]
        if asked.type == "boolean":
            chosen = [v.lower() == "yes" for v in sorted(wanted) if v.lower() in ("yes", "no")]
        return ShowIf(field=asked.id, any_of=chosen) if chosen else None

    def _answer_shape(self, element: ET.Element) -> dict[str, Any] | None:
        """Return the type of a question with its options or limits."""
        tag, name = element.tag.lower(), element.get("name")
        if tag in ("choices", "taxonomy"):
            options = _options(element, whole_path=tag == "taxonomy")
            if not options:
                self._note(
                    f"{name!r} takes its options from the data or an address; add them by hand"
                )
                return None
            several = tag == "taxonomy" or element.get("choice", "").startswith("multiple")
            if element.get("maxUsages") == "1":
                several = False
            if not several and {o.name.lower() for o in options} == {"yes", "no"}:
                return {"type": "boolean"}
            return {"type": "multiselect" if several else "select", "options": options}
        if tag == "rating":
            stars = float(element.get("maxRating") or 5)
            if 2 <= stars <= 11:
                return {"type": "rating", "min": 1, "max": stars}
            return {"type": "number", "min": 0, "max": stars}
        if tag == "number":
            limits = {k: float(element.get(k, "")) for k in ("min", "max") if element.get(k)}
            return {"type": "number", **limits}
        if tag == "datetime":
            self._note(f"{name!r} asks for a date, which is written as text here")
        kinds = {"pairwise": "preference", "ranker": "ranking"}
        return {"type": kinds.get(tag, "text")}


def _options(element: ET.Element, *, whole_path: bool) -> list[Option]:
    """Return the choices of a control. Those of a taxonomy are named with everything above them.

    A choice that is there twice is one: answers only say its name.
    """
    found: list[Option] = []
    used: set[str] = set()

    def walk(parent: ET.Element, above: tuple[str, ...]) -> Iterator[tuple[str, str | None]]:
        for child in parent:
            name = child.get("alias") or child.get("value")
            if child.tag.lower() != "choice" or not name or name.startswith("$"):
                continue
            path = (*above, name)
            yield " / ".join(path) if whole_path else name, child.get("background")
            yield from walk(child, path)

    choices: dict[str, str | None] = {}
    for name, color in walk(element, ()):
        choices.setdefault(name, color)
    for n, (name, color) in enumerate(choices.items(), 1):
        option_id = unique_slug(name, used, f"option_{n}")
        found.append(Option(id=option_id, name=name, color=hex_color(color)))
    return found


def _is_on(element: ET.Element, name: str) -> bool:
    return element.get(name, "").lower() == "true"


def hex_color(color: str | None) -> str | None:
    """Return a CSS color as "#rrggbb", or None when it is none."""
    if not color:
        return None
    if parts := re.match(r"rgba?\((\s*\d+\s*,\s*\d+\s*,\s*\d+)", color):
        color = f"rgb({parts[1]})"  # without the opacity
    try:
        return "#{:02X}{:02X}{:02X}".format(*ImageColor.getrgb(color)[:3])
    except ValueError:
        return None
