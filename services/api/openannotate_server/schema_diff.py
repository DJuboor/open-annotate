"""Compares two label schemas by meaning, and counts the labels each difference affects.

Classes, attributes, options, questions, relations and skeleton points are matched by id, so a
new name for the same id is a rename and keeps the labels. A change is breaking when labels
that were complete before are not any more: checks.py would refuse them, or find something
required missing.
"""

import json
import uuid
from collections.abc import Callable, Collection, Iterator, Sequence
from dataclasses import dataclass
from itertools import batched
from typing import Any

from sqlalchemy import (
    UUID,
    ColumnElement,
    and_,
    cast,
    distinct,
    exists,
    func,
    literal,
    or_,
    select,
    true,
    tuple_,
)
from sqlalchemy.dialects.postgresql import JSONB, JSONPATH
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server.labels import (
    Attribute,
    Kind,
    LabelSchema,
    ObjectClass,
    Option,
    Question,
    RelationType,
    ShowIf,
    SkeletonPoint,
    title_of,
)
from openannotate_server.models import Annotation

# Looking inside labels means reading them, so it is done for this many labels and not more.
EXACT_LIMIT = 200_000

Condition = ColumnElement[bool]


@dataclass(frozen=True)
class Change:
    """One difference between two label schemas.

    Attributes:
        kind: What changed and how, such as "class.removed".
        path: The ids that lead to it, such as "classes/car/attributes/make/options/audi".
        message: The change in words.
        breaking: Whether labels that were fine before are invalid or incomplete now.
        labels_of: The class, question or relation whose labels are affected, if any are.
        only: Which of those labels are affected; None means all of them.
    """

    kind: str
    path: str
    message: str
    breaking: bool = False
    labels_of: str | None = None
    only: Condition | None = None


@dataclass(frozen=True)
class LabelCount:
    """How many labels a change affects; not exact means at most this many."""

    count: int
    exact: bool


def compare(old: LabelSchema, new: LabelSchema) -> list[Change]:
    """Return everything that differs between two label schemas. Equal ones give an empty list."""

    def relation(a: RelationType | None, b: RelationType, where: str) -> Iterator[Change]:
        yield from _relation_changes(a, b, where, new.markable)

    def object_class(a: ObjectClass | None, b: ObjectClass, where: str) -> Iterator[Change]:
        was, now = old.parts.get(b.id), new.parts.get(b.id)
        if a is not None and a.part_ms != b.part_ms and was != now:
            text = f"“{b.name}” is marked {_parts(now)}, and not {_parts(was)}"
            yield Change("class.part_changed", f"{where}/part_ms", text)
        yield from _class_changes(a, b, where)

    parts = []
    if old.part_ms != new.part_ms:
        text = f"Recordings are labeled {_parts(new.part_ms)}, and not {_parts(old.part_ms)}"
        kept = {c.id for c in old.classes} & {c.id for c in new.classes}
        if kept and all(old.parts.get(c) == new.parts.get(c) for c in kept):
            text = "Each class says for itself whether it is for whole parts of a recording"
        parts.append(Change("schema.part_changed", "part_ms", text))
    if old.lanes != new.lanes:
        names = ", ".join(lane.name for lane in new.lanes[:6]) + ", …" * (len(new.lanes) > 6)
        shown = f"these lines of a recording: {names}" if names else "every channel as it is"
        text = f"People see {shown}"
        parts.append(Change("schema.lanes_changed", "lanes", text))
    return [
        *_in_list("class", old.classes, new.classes, "classes", object_class),
        *_in_list("question", old.questions, new.questions, "questions", _question_changes),
        *_in_list("relation", old.relations, new.relations, "relations", relation),
        *parts,
    ]


def _parts(length: float | None) -> str:
    return f"in parts of {length / 1000:g} s" if length else "in stretches of any length"


def fits_into(was: ObjectClass, now: ObjectClass) -> bool:
    """Return whether all labels of one class are right and complete as labels of another."""
    if Kind.KEYPOINTS in was.kinds and not now.skeleton:
        return False
    return not any(c.breaking for c in _class_changes(was, now, ""))


async def count_labels(
    db: AsyncSession, changes: Sequence[Change], project_ids: Collection[uuid.UUID]
) -> list[LabelCount]:
    """Count the labels in these projects that each change affects.

    All copies of the labels of a class come from an index, and are the most it can be. Which of
    them are the same label, or have some attribute or option, is looked up in the labels, for the
    classes with the fewest first until EXACT_LIMIT.
    """
    ids = {c.labels_of for c in changes if c.labels_of}
    in_projects = Annotation.project_id.in_(project_ids)
    by_class = (
        select(Annotation.class_id, func.count())
        .where(in_projects, Annotation.class_id.in_(ids))
        .group_by(Annotation.class_id)
    )
    totals = dict((await db.execute(by_class)).all()) if ids and project_ids else {}

    readable, budget = set(), EXACT_LIMIT
    for class_id in sorted(totals, key=totals.__getitem__):
        budget -= totals[class_id]
        if budget < 0:
            break
        readable.add(class_id)

    exact: dict[int, int] = {}
    for some in batched([(i, c) for i, c in enumerate(changes) if c.labels_of in readable], 200):
        counts = [_LABELS.filter(_affected(c)) for _, c in some]
        classes = {c.labels_of for _, c in some}
        row = await db.execute(select(*counts).where(in_projects, Annotation.class_id.in_(classes)))
        exact |= dict(zip((i for i, _ in some), row.one(), strict=True))

    result = []
    for i, change in enumerate(changes):
        total = totals.get(change.labels_of, 0)
        result.append(LabelCount(exact.get(i, total), i in exact or total == 0))
    return result


# A label that a reviewer changed is there twice, with the same id in the same task.
_LABELS = func.count(distinct(tuple_(Annotation.task_id, Annotation.id)))


def _affected(change: Change) -> Condition:
    only = true() if change.only is None else change.only
    return and_(Annotation.class_id == change.labels_of, only)


async def count_misfits(
    db: AsyncSession, changes: Sequence[Change], project_ids: Collection[uuid.UUID]
) -> int:
    """Count the labels of these projects that are invalid or incomplete after these changes.

    A label that several changes affect counts once, and so does one that a reviewer changed,
    which exists twice with the same id. Labels of two tasks may have the same id too.
    """
    affected = [_affected(c) for c in changes if c.breaking and c.labels_of]
    if not affected:
        return 0
    query = select(_LABELS).where(Annotation.project_id.in_(project_ids), or_(*affected))
    return await db.scalar(query) or 0


# --- Finding the differences -------------------------------------------------------------


def _in_list[T: (ObjectClass, Attribute, Option, Question, RelationType, SkeletonPoint)](
    part: str,
    old: Sequence[T],
    new: Sequence[T],
    path: str,
    details: Callable[[T | None, T, str], Iterator[Change]],
    *,
    within: str = "",
    labels_of: str | None = None,
    uses: Callable[[str], Condition] | None = None,
) -> Iterator[Change]:
    """Match two lists by id: what is gone, new, renamed, different inside, or in another order.

    Args:
        part: What the lists hold, in words.
        old: The list before.
        new: The list now.
        path: The path of the list.
        details: Finds the differences inside one entry; the old one is None when it is new.
        within: What the list belongs to, in words.
        labels_of: The class or question the list belongs to; None when the entries are those.
        uses: Tells which of these labels use an entry.
    """
    before, after = {x.id: x for x in old}, {x.id: x for x in new}

    def change(verb: str, thing: T, message: str, breaking: bool = False) -> Change:
        only = uses(thing.id) if uses else None
        name = f"{part.capitalize()} “{title_of(thing)}”{within}"
        where = f"{path}/{thing.id}"
        owner = labels_of or thing.id
        return Change(f"{part}.{verb}", where, f"{name} {message}", breaking, owner, only)

    for thing in old:
        if thing.id not in after:
            yield change("removed", thing, "was removed", breaking=True)
    for thing in new:
        where = f"{path}/{thing.id}"
        was = before.get(thing.id)
        if was is None:
            name = f"{part.capitalize()} “{title_of(thing)}”{within}"
            yield Change(f"{part}.added", where, f"{name} was added")
        elif title_of(was) != title_of(thing):
            yield change("renamed", was, f"is now called “{title_of(thing)}”")
        yield from details(was, thing, where)
    if [i for i in before if i in after] != [i for i in after if i in before]:
        yield Change(f"{part}.reordered", path, f"The {_plural(part)}{within} are in another order")


def _plural(part: str) -> str:
    return "classes" if part == "class" else f"{part}s"


def _described(
    part: str, old: Any, new: Any, path: str, words: dict[str, str], labels_of: str
) -> Iterator[Change]:
    """Report fields that change what annotators see, but not which labels are valid."""
    names = [word for field, word in words.items() if getattr(old, field) != getattr(new, field)]
    if names:
        listed = " and ".join(filter(None, [", ".join(names[:-1]), names[-1]]))
        message = f"“{title_of(new)}”: the {listed} changed"
        yield Change(f"{part}.changed", path, message, False, labels_of)


def _class_changes(old: ObjectClass | None, new: ObjectClass, path: str) -> Iterator[Change]:
    if old is None:
        return
    words = {"color": "color", "description": "description", "parent": "parent class"}
    words |= {
        "interchangeable": "choice whether its classes can be numbered differently",
        "snaps": "choice whether boxes close in on words",
        "beyond_edges": "choice whether shapes may leave the picture",
        "moments": "choice whether it marks moments",
        "bands": "choice whether it is a box in time and frequency",
        "within": "class that it lies in",
        "fills": "choice whether it fills what it lies in",
    }
    if set(old.kinds) == set(new.kinds):
        words["kinds"] = "order of the ways to mark it"
    if (old.skeleton is None) != (new.skeleton is None):
        words["skeleton"] = "skeleton"
    yield from _described("class", old, new, path, words, new.id)
    if old.words != new.words:
        text = f"“{new.name}”: models look for other words"
        yield Change("class.words_changed", f"{path}/words", text)
    for kind in old.kinds:
        if kind not in new.kinds:
            text = f"“{new.name}” can no longer be marked with {_KIND_WORDS[kind]}"
            only = Annotation.kind == kind.value
            yield Change("class.kind_removed", f"{path}/kinds/{kind}", text, True, new.id, only)
    for kind in new.kinds:
        if kind not in old.kinds:
            text = f"“{new.name}” can also be marked with {_KIND_WORDS[kind]}"
            yield Change("class.kind_added", f"{path}/kinds/{kind}", text)

    def attribute(a: Attribute | None, b: Attribute, where: str) -> Iterator[Change]:
        yield from _attribute_changes(new, a, b, where)

    yield from _in_list(
        "attribute",
        old.attributes,
        new.attributes,
        f"{path}/attributes",
        attribute,
        within=f" of “{new.name}”",
        labels_of=new.id,
        uses=_has_attribute,
    )
    if old.skeleton and new.skeleton:
        yield from _skeleton_changes(old, new, f"{path}/skeleton")


_KIND_WORDS = {
    Kind.BBOX: "boxes",
    Kind.POLYGON: "polygons",
    Kind.POLYLINE: "lines",
    Kind.KEYPOINTS: "keypoints",
    Kind.MASK: "masks",
    Kind.CUBOID: "3D boxes",
    Kind.TABLE: "tables",
    Kind.SPAN: "text spans",
    Kind.SEGMENT: "time segments",
}


def _skeleton_changes(old: ObjectClass, new: ObjectClass, path: str) -> Iterator[Change]:
    assert old.skeleton and new.skeleton

    def point(a: SkeletonPoint | None, b: SkeletonPoint, where: str) -> Iterator[Change]:
        if a is not None:
            words = {"color": "color", "place": "place in the drawing"}
            yield from _described("point", a, b, where, words, new.id)

    yield from _in_list(
        "point",
        old.skeleton.points,
        new.skeleton.points,
        f"{path}/points",
        point,
        within=f" of “{new.name}”",
        labels_of=new.id,
        uses=_has_point,
    )
    if old.skeleton.edges != new.skeleton.edges:
        text = f"“{new.name}”: the lines between points changed"
        yield Change("skeleton.changed", f"{path}/edges", text, False, new.id)


def _attribute_changes(
    owner: ObjectClass, old: Attribute | None, new: Attribute, path: str
) -> Iterator[Change]:
    name = f"“{new.name}” of “{owner.name}”"
    if _asks_for_more(old, new):
        text = f"{name} is now required. Labels without it are incomplete"
        yield Change("attribute.required", path, text, True, owner.id, _lacks_attribute(new))
    if old is None:
        return
    if old.type != new.type:
        yield Change(
            "attribute.type_changed",
            path,
            f"{name} was {_TYPE_WORDS[old.type]} and is now {_TYPE_WORDS[new.type]}",
            (old.type, new.type) not in _SAFE_TYPES,
            owner.id,
            _has_attribute(new.id),
        )
    else:
        yield from _option_changes(
            old, new, path, owner.id, lambda option: _has_attribute_value(new.id, option), name
        )
    words = {"default": "default", "per_frame": "choice to vary along a track"}
    words |= {"second_text": "choice whether it is a second text of what is said"}
    words |= {"show_if": "condition for showing it"}
    yield from _described("attribute", old, new, path, words, owner.id)
    if old.required and not new.required:
        yield Change("attribute.optional", path, f"{name} is no longer required", False, owner.id)


def _option_changes(
    old: Attribute | Question,
    new: Attribute | Question,
    path: str,
    labels_of: str,
    uses: Callable[[str], Condition],
    owner_name: str,
) -> Iterator[Change]:
    values = (
        Annotation.data["value"] if isinstance(new, Question) else Annotation.attributes[new.id]
    )
    several = _path_exists(values, "$.size() ? (@ > 1)")

    def option(a: Option | None, b: Option, where: str) -> Iterator[Change]:
        words = {"color": "color", "description": "description"}
        if a is None:
            return
        yield from _described("option", a, b, where, words, labels_of)
        if b.alone and not a.alone:
            text = f"“{b.name}” of {owner_name} is no longer chosen together with others"
            yield Change("option.alone", where, text, True, labels_of, and_(uses(b.id), several))
        if a.alone and not b.alone:
            text = f"“{b.name}” of {owner_name} can be chosen together with others"
            yield Change("option.with_others", where, text, False, labels_of)

    yield from _in_list(
        "option",
        old.options,
        new.options,
        f"{path}/options",
        option,
        within=f" of {owner_name}",
        labels_of=labels_of,
        uses=uses,
    )


_TYPE_WORDS = {
    "select": "one choice",
    "multiselect": "several choices",
    "boolean": "yes or no",
    "rating": "a rating",
    "number": "a number",
    "text": "free text",
    "ranking": "a ranking",
    "preference": "a preference",
    "rubric": "criteria to write",
}
# Every value of the first type is also a value of the second, apart from its limits.
_SAFE_TYPES = {("select", "text"), ("rating", "number"), ("preference", "number")}


def _asks_for_more(old: Attribute | Question | None, new: Attribute | Question) -> bool:
    """Return whether a field is required where it was not before."""
    if not new.required:
        return False
    if old is None or not old.required:
        return True
    return not _covers(old.show_if, new.show_if)


def _covers(old: ShowIf | None, new: ShowIf | None) -> bool:
    """Return whether a field was already shown wherever it is shown now."""
    if old is None:
        return True
    return new is not None and old.field == new.field and set(new.any_of) <= set(old.any_of)


def _question_changes(old: Question | None, new: Question, path: str) -> Iterator[Change]:
    name = f"“{new.title}”"
    if _asks_for_more(old, new):
        # Nothing to count: what is incomplete is a task without this label.
        text = f"{name} is now required. Finished tasks need an answer when they are opened again"
        yield Change("question.required", path, text, True)
    if old is None:
        return
    if old.scope != new.scope:
        was, now = _SCOPE_WORDS[old.scope], _SCOPE_WORDS[new.scope]
        text = f"{name} was asked about {was} and is now asked about {now}"
        yield Change("question.scope_changed", path, text, True, new.id)
    safe = old.type == new.type or (old.type, new.type) in _SAFE_TYPES
    if old.type != new.type:
        text = f"{name} was {_TYPE_WORDS[old.type]} and is now {_TYPE_WORDS[new.type]}"
        yield Change("question.type_changed", path, text, not safe, new.id)
    else:
        yield from _option_changes(old, new, path, new.id, _has_answer, name)
    if safe:
        yield from _scale_changes(old, new, path)
    if old.type == new.type == "preference" and old.tie != new.tie:
        text = f"{name} can {'also' if new.tie else 'no longer'} say that both are equal"
        equal = Annotation.data["value"] == literal(0, JSONB)
        yield Change("question.tie_changed", path, text, not new.tie, new.id, equal)
    if new.explain and not old.explain:
        text = f"{name} now needs a reason. Answers without one are incomplete"
        no_reason = func.coalesce(Annotation.data["note"].astext, "") == ""
        yield Change("question.reason_required", path, text, True, new.id, no_reason)
    if old.explain and not new.explain:
        text = f"{name} no longer needs a reason"
        yield Change("question.reason_optional", path, text, False, new.id)
    if old.required and not new.required:
        yield Change("question.optional", path, f"{name} is no longer required", False, new.id)
    words = {"help": "help text", "group": "group", "weight": "weight"}
    words |= {"show_if": "condition for showing it", "stop_after": "answers it ends after"}
    words |= {"rewrites": "use for training models"}
    words |= {"show_points": "choice whether people see the points"}
    yield from _described("question", old, new, path, words, new.id)


_SCOPE_WORDS = {
    "item": "the whole item",
    "message": "each message",
    "response": "each response",
    "criterion": "each criterion",
    "context": "each context document",
}


def _scale_changes(old: Question, new: Question, path: str) -> Iterator[Change]:
    before, after = (old.min, old.max), (new.min, new.max)
    if before == after:
        return
    outside: list[tuple[str, float]] = []
    if after[0] is not None and (before[0] is None or after[0] > before[0]):
        outside.append(("<", after[0]))
    if after[1] is not None and (before[1] is None or after[1] < before[1]):
        outside.append((">", after[1]))
    text = f"The scale of “{new.title}” went from {_scale(before)} to {_scale(after)}"
    if not outside:
        yield Change("question.scale_widened", path, text, False, new.id)
        return
    too_far = " || ".join(f"@ {sign} {limit!r}" for sign, limit in outside)
    only = _path_exists(Annotation.data, f"$.value ? ({too_far})")
    yield Change("question.scale_narrowed", path, text, True, new.id, only)


def _scale(limits: tuple[float | None, float | None]) -> str:
    low, high = (None if x is None else f"{x:g}" for x in limits)
    if low is None and high is None:
        return "any number"
    if low is None:
        return f"at most {high}"
    return f"at least {low}" if high is None else f"{low} to {high}"


def _relation_changes(
    old: RelationType | None, new: RelationType, path: str, classes: Sequence[ObjectClass]
) -> Iterator[Change]:
    def needing(relation: RelationType | None) -> set[str]:
        if relation is None or not relation.required:
            return set()
        return set(relation.source) or {c.id for c in classes}

    for owner in classes:
        if owner.id in needing(new) - needing(old):
            text = f"Every “{owner.name}” now needs “{new.name}”"
            where = f"{path}/source/{owner.id}"
            yield Change("relation.required", where, text, True, owner.id, _lacks_relation(new.id))
    if old is None:
        return
    words = {"color": "color", "means": "meaning"}
    if old.required and not new.required:
        text = f"“{new.name}” is no longer required"
        yield Change("relation.optional", path, text, False, new.id)
    for end, verb in (("source", "start at"), ("target", "end at")):
        was, now = getattr(old, end), getattr(new, end)
        if now and (not was or not set(was) <= set(now)):
            text = f"“{new.name}” can {verb} fewer classes than before"
            only = _joins_another_class(end, now)
            yield Change("relation.narrowed", f"{path}/{end}", text, True, new.id, only)
        else:
            words[end] = f"classes it can {verb}"
    yield from _described("relation", old, new, path, words, new.id)


# --- Which labels a change affects -------------------------------------------------------


def _path_exists(column: Any, path: str) -> Condition:
    return func.jsonb_path_exists(column, cast(literal(path), JSONPATH))


def _keyframes_have(path: str) -> Condition:
    return _path_exists(Annotation.data, f"$.keyframes[*].{path}")


def _has_attribute(attribute_id: str) -> Condition:
    key = json.dumps(attribute_id)
    return or_(
        Annotation.attributes.has_key(attribute_id),
        _keyframes_have(f"attributes ? (exists (@.{key}))"),
    )


def _attribute_is(attribute_id: str, value: str | bool | float) -> Condition:
    """Match an attribute with this value, or a list that contains it."""
    return Annotation.attributes[attribute_id].contains(literal(value, JSONB))


def _has_attribute_value(attribute_id: str, option_id: str) -> Condition:
    key, value = json.dumps(attribute_id), json.dumps(option_id)
    return or_(
        _attribute_is(attribute_id, option_id),
        _keyframes_have(f"attributes.{key}[*] ? (@ == {value})"),
    )


def _lacks_attribute(attribute: Attribute) -> Condition:
    """Match labels that show this attribute and leave it empty, as checks.missing does."""
    value = func.coalesce(Annotation.attributes[attribute.id].astext, "")
    empty = value.in_(["", "[]"])
    if attribute.show_if is None:
        return empty
    shown = (_attribute_is(attribute.show_if.field, v) for v in attribute.show_if.any_of)
    return and_(empty, or_(*shown))


def _has_point(point_id: str) -> Condition:
    return or_(
        Annotation.data["points"].has_key(point_id),
        _keyframes_have(f"shape.points ? (exists (@.{json.dumps(point_id)}))"),
    )


def _has_answer(option_id: str) -> Condition:
    return Annotation.data["value"].contains(literal(option_id, JSONB))


def _lacks_relation(relation_id: str) -> Condition:
    link = aliased(Annotation)
    return ~exists().where(
        link.assignment_id == Annotation.assignment_id,
        link.class_id == relation_id,
        cast(link.data["source"].astext, UUID) == Annotation.id,
    )


def _joins_another_class(end: str, allowed: Sequence[str]) -> Condition:
    joined = aliased(Annotation)
    return exists().where(
        joined.assignment_id == Annotation.assignment_id,
        joined.id == cast(Annotation.data[end].astext, UUID),
        joined.class_id.not_in(allowed),
    )
