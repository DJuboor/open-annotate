"""Names in files, ids in the label schema, and how to get from one to the other.

Files are read by people and other programs, so they hold names. Names may change and repeat;
ids do not. Writers use unique_names, and importers use NameIndex to find the ids again.
"""

import re
import unicodedata
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Sequence
from dataclasses import replace
from typing import Any, NamedTuple

from openannotate_server.formats.base import ImportLabel
from openannotate_server.labels import CROWD, Attribute, Kind, LabelSchema, Question
from openannotate_server.rows import names_a_class

_YES = {"yes", "true", "1", "1.0", "y", "accept"}
_NO = {"no", "false", "0", "0.0", "n", "reject"}
_NO_CLASS = {"Object", "speech", "sound"}  # what readers write where a file names no class


class _Named(NamedTuple):
    id: str
    name: str


def slug(name: str, fallback: str = "id") -> str:
    """Return a name in the form ids have, "Très bon!" -> "Tres_bon"."""
    plain = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-zA-Z0-9.\-]+", "_", plain).strip("_.-")[:56] or fallback


def unique_slug(name: str, taken: set[str], fallback: str = "id") -> str:
    """Return an id made from a name that no other thing has, and add it to those taken."""
    wanted = slug(name, fallback)
    found, n = wanted, 2
    while found in taken:
        found, n = f"{wanted}_{n}", n + 1
    taken.add(found)
    return found


def unique_names(things: Iterable[Any]) -> dict[str, str]:
    """Return the name of each class, relation or option by id.

    One whose name another one has too, as name or as id, is called by its id. Names that differ
    only in case count as the same, as they do in the names of files.
    """
    things = list(things)
    count = Counter(word for t in things for word in {t.id.casefold(), t.name.casefold()})
    return {t.id: t.name if count[t.name.casefold()] == 1 else t.id for t in things}


def tier_names(schema: LabelSchema) -> dict[str, str]:
    """Return what the tier of each class is called, by id.

    Speakers can each have a class Words. As in many corpora, theirs are Words@Ann and Words@Bo.
    """
    names, by_id = unique_names(schema.classes), {c.id: c for c in schema.classes}
    count = Counter(c.name.casefold() for c in schema.classes)
    for c in schema.classes:
        if count[c.name.casefold()] > 1 and c.parent:
            names[c.id] = f"{c.name}@{by_id[c.parent].name}"
    return names


class AttributeNames:
    """Writes the attributes of labels the way people see them: names and options, not ids.

    own holds the ids that a format has a word of its own for, which stay as they are.
    """

    def __init__(self, schema: LabelSchema, own: Collection[str] = ()) -> None:
        self._names = {
            c.id: unique_names(_Named(a.id, a.id if a.id in own else a.name) for a in c.attributes)
            for c in schema.classes
        }
        self._options = {
            (c.id, a.id): self._of_options(a) for c in schema.classes for a in c.attributes
        }

    @staticmethod
    def _of_options(attribute: Attribute) -> dict[str, str]:
        names = unique_names(attribute.options)
        if attribute.type == "multiselect":  # files have commas between several
            return {id_: id_ if "," in name else name for id_, name in names.items()}
        return names

    def of(self, class_id: str, attributes: dict[str, Any]) -> dict[str, Any]:
        """Return the attributes of a label of this class with names in place of ids."""
        names = self._names.get(class_id, {})
        return {
            names.get(id_, id_): self.value(class_id, id_, value)
            for id_, value in attributes.items()
        }

    def value(self, class_id: str, attribute_id: str, value: Any) -> Any:
        """Return the value of an attribute, with the names of the options in it."""
        options = self._options.get((class_id, attribute_id))
        if not options:
            return value
        if isinstance(value, list):
            return [options.get(v, v) for v in value]
        return options.get(value, value)


def _loosely(name: str) -> str:
    """Return a name without what files often change: "Traffic light" and "traffic_light"."""
    return re.sub(r"[\W_]+", "_", name.casefold()).strip("_")


_SPELLINGS = (str, str.casefold, _loosely)  # the most exact first


def _index(things: Iterable[Any]) -> dict[str, str]:
    """Map everything that a file may call a thing to its id.

    What could mean several things is left out, so that nothing gets the label of another.
    """
    things = list(things)
    found = {t.id: t.id for t in things}
    for spelling in _SPELLINGS:
        meant: dict[str, set[str]] = defaultdict(set)
        for t in things:
            meant[spelling(t.id)].add(t.id)
            meant[spelling(t.name)].add(t.id)
        for name, ids in meant.items():
            if name and len(ids) == 1:
                found.setdefault(name, *ids)
    return found


def _look_up(index: dict[str, str], name: Any) -> Any:
    """Return the id a name stands for, or the name itself, which the checks then refuse."""
    for spelling in _SPELLINGS:
        if found := index.get(spelling(str(name).strip())):
            return found
    return name


def _apart(text: str, options: dict[str, str]) -> list[str]:
    """Return the options in a text with commas between them. Their names can have some too."""
    parts, found = text.split(","), []
    while parts:
        ends = range(len(parts), 1, -1)
        n = next((n for n in ends if _look_up(options, ",".join(parts[:n])) in options), 1)
        found.append(",".join(parts[:n]).strip())
        parts = parts[n:]
    return [name for name in found if name]


def _number_in(value: Any) -> Any:
    """Return the number that a text says, or what is there."""
    try:
        number = float(value) if isinstance(value, str) else None
    except ValueError:
        return value
    if number is None:
        return value
    return int(number) if number.is_integer() else number


class NameIndex:
    """Finds the classes, questions and options of a label schema by the names in a file."""

    def __init__(self, schema: LabelSchema) -> None:
        self._classes = _index(schema.classes)
        for id_, name in tier_names(schema).items():
            for spelling in _SPELLINGS:
                self._classes.setdefault(spelling(name), id_)
        self._relations = _index(schema.relations)
        self._questions = {q.id: q for q in schema.questions}
        self._question_ids = _index(_Named(q.id, q.title) for q in schema.questions)
        # The question that answers of a name went to, when that name says none.
        self.guessed: dict[str, str] = {}
        self._attributes = {c.id: {a.id: a for a in c.attributes} for c in schema.classes}
        self._attribute_ids = {
            c.id: _index(_Named(a.id, a.name) for a in c.attributes) for c in schema.classes
        }
        for index in self._attribute_ids.values():
            if crowd := next((index[name] for name in CROWD if name in index), None):
                for name in CROWD:
                    index.setdefault(name, crowd)
        self._points: dict[str, dict[str, str]] = {}
        for c in schema.classes:
            if c.skeleton is not None:
                counted = {str(n): p.id for n, p in enumerate(c.skeleton.points)}
                self._points[c.id] = counted | _index(c.skeleton.points)
        self._options = {
            id(field): _index(field.options)
            for field in (*schema.questions, *(a for c in schema.classes for a in c.attributes))
        }

    def id_of(self, label: ImportLabel) -> str | None:
        """Return the id of the class, relation or question of a label, if there is one."""
        if label.kind is Kind.ANSWER:
            question = self._questions.get(_look_up(self._question_ids, label.class_name))
            question = question or self._guess(label)
            return question.id if question else None
        if not self.names_it(label):
            has_one = label.class_name in _NO_CLASS and len(self._attributes) == 1
            return next(iter(self._attributes)) if has_one else None
        return _look_up(self._index_of(label), label.class_name)

    def names_it(self, label: ImportLabel) -> bool:
        """Return whether a label says of which class it is, or to which question an answer."""
        index = self._index_of(label)
        return _look_up(index, label.class_name) in index

    def _index_of(self, label: ImportLabel) -> dict[str, str]:
        own = {Kind.ANSWER: self._question_ids, Kind.RELATION: self._relations}
        return own.get(label.kind, self._classes)

    def option_of(self, field: Question | Attribute, value: Any) -> str | None:
        """Return the id of the option that a value stands for."""
        found = _look_up(self._options[id(field)], value)
        return found if found in self._ids(field) else None

    def resolve(self, label: ImportLabel) -> ImportLabel:
        """Return a label with ids in place of names. What is unknown stays as it is."""
        found = self.id_of(label)
        if found is None:
            return label
        if label.kind is Kind.RELATION:
            return replace(label, class_name=found)
        if label.kind is Kind.ANSWER:
            value = self._value(self._questions[found], label.data.get("value"))
            return replace(label, class_name=found, data=label.data | {"value": value})
        return replace(
            label,
            class_name=found,
            data=self._shape(found, label.data),
            attributes=self._values(found, label.attributes),
            also=[(kind, self._shape(found, data)) for kind, data in label.also],
        )

    def _shape(self, class_id: str, data: dict[str, Any]) -> dict[str, Any]:
        """Return a shape or track with ids for its named points and changing attributes."""
        if "keyframes" in data:
            return data | {"keyframes": [self._keyframe(class_id, k) for k in data["keyframes"]]}
        index = self._points.get(class_id)
        if index is None or not isinstance(data.get("points"), dict):
            return data
        return data | {"points": {_look_up(index, p): at for p, at in data["points"].items()}}

    def _keyframe(self, class_id: str, keyframe: dict[str, Any]) -> dict[str, Any]:
        found = keyframe | {"shape": self._shape(class_id, keyframe["shape"])}
        if values := keyframe.get("attributes"):
            found["attributes"] = self._values(class_id, values)
        return found

    def _values(self, class_id: str, attributes: dict[str, Any]) -> dict[str, Any]:
        known, ids = self._attributes[class_id], self._attribute_ids[class_id]
        found = {}
        for name, value in attributes.items():
            key = _look_up(ids, name)
            found[key] = self._value(known[key], value) if key in known else value
        return found

    def _guess(self, label: ImportLabel) -> Question | None:
        """Find the question of a tool that asks only one, and so does not name it.

        It is the only one that has all these options, or the one that others of this name went
        to, or else the only one answered in words. If there is only one at all, a label is about
        that, and people say which of its options the words or numbers in the file are.
        """
        value = label.data.get("value")
        if value is None:
            return None
        values: Sequence[Any] = value if isinstance(value, list) else [value]
        asked = [q for q in self._questions.values() if q.scope == "item"]
        choices = [
            q
            for q in asked
            if q.options and all(_look_up(self._options[id(q)], v) in self._ids(q) for v in values)
        ]
        name = label.class_name.casefold()
        if len(choices) == 1:
            self.guessed.setdefault(name, choices[0].id)
            return choices[0]
        if name in self.guessed:
            return self._questions[self.guessed[name]]
        found = choices or [q for q in asked if q.type == "text"]
        if not found and names_a_class(label.class_name):
            found = asked
        return found[0] if len(found) == 1 else None

    @staticmethod
    def _ids(field: Question | Attribute) -> set[str]:
        return {o.id for o in field.options}

    def _value(self, field: Question | Attribute, value: Any) -> Any:
        """Return a value in the form its question or attribute wants."""
        if value in (None, "") or field.type == "rubric":
            return value
        if field.type == "ranking":  # which people read as "a > b = c"
            groups = value.split(">") if isinstance(value, str) else None
            return [[v.strip() for v in g.split("=")] for g in groups] if groups else value
        if isinstance(field, Question) and field.type == "preference":
            said = {words.casefold(): n for n, words in field.comparisons().items()}
            return said.get(str(value).strip().casefold(), _number_in(value))
        options = self._options[id(field)]
        if field.type == "multiselect" and isinstance(value, str) and value not in options:
            value = _apart(value, options)
        values = value if isinstance(value, list) else [value]
        if field.type == "multiselect":
            found = [_look_up(options, v) for v in values]
            return [v for n, v in enumerate(found) if v not in found[:n]]
        if field.type == "text":
            return "\n".join(map(str, values))
        if len(values) != 1:
            return value
        only = values[0]
        if field.type == "select":
            return _look_up(options, only)
        if field.type == "boolean":
            word = str(only).strip().casefold()
            return True if word in _YES else False if word in _NO else only
        return _number_in(only)
