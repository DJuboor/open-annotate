"""Gives the labels of a class or an option that is gone to another one.

A project moves to a version of its label schema that lacks a class, or an option of a question or
an attribute. Its labels can go to one that is left, which is how two classes are merged. That
changes every copy: finished work, drafts, suggestions and known answers. Tasks keep their state.
The history of a task keeps what was submitted then.
"""

import copy
import json
import uuid
from collections import defaultdict
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.errors import Problem
from openannotate_server.labels import Attribute, LabelSchema, ObjectClass, Option, Question
from openannotate_server.models import Task
from openannotate_server.schema_diff import fits_into

# By the path of what is gone, as in schema_diff.Change, the id of what gets its labels.
type Moves = Mapping[str, str]


def parse(moves: Sequence[str]) -> dict[str, str]:
    """Read what a request says: classes/donut:cake, or questions/topic/options/refund:billing."""
    return {path: to for path, _, to in (move.partition(":") for move in moves)}


async def takers(
    db: AsyncSession, project_ids: Collection[uuid.UUID], old: LabelSchema, new: LabelSchema
) -> dict[str, list[ObjectClass] | list[Option]]:
    """Return, for each class and option that is gone, those that all its labels would fit."""
    found: dict[str, list[ObjectClass] | list[Option]] = {}
    left = {c.id for c in new.classes}
    gone = [c for c in old.markable if c.id not in left]
    used = await _used(db, project_ids, [c.id for c in gone])
    for was in gone:
        kinds, attributes = used[was.id]
        reads = was.model_copy(
            update={
                "kinds": [k for k in was.kinds if k in kinds],
                "attributes": [a for a in was.attributes if a.id in attributes],
            }
        )
        found[f"classes/{was.id}"] = [
            c
            for c in new.markable
            if fits_into(reads, c) and _links(new, c.id) <= _links(old, was.id)
        ]
    for path, field in _fields(old).items():
        now = _fields(new).get(path)
        if now is None or now.type != field.type:
            continue
        ids = {o.id for o in now.options}
        # One that excludes the others would not fit where several were chosen.
        able = [o for o in now.options if field.type == "select" or not o.alone]
        found |= {f"{path}/options/{o.id}": able for o in field.options if o.id not in ids}
    return found


def _links(schema: LabelSchema, class_id: str) -> set[str]:
    """Return the relations that every label of a class needs."""
    return {r.id for r in schema.relations if r.required and class_id in (r.source or [class_id])}


async def _used(
    db: AsyncSession, project_ids: Collection[uuid.UUID], class_ids: Sequence[str]
) -> dict[str, tuple[set[str], set[str]]]:
    """Return how the labels of these classes are marked, and which attributes say something."""
    found: dict[str, tuple[set[str], set[str]]] = {i: (set(), set()) for i in class_ids}
    rows = await db.execute(
        text("""
            SELECT DISTINCT a.class_id, a.kind, said.key FROM annotations a
            LEFT JOIN LATERAL (
                SELECT key, value FROM jsonb_each(a.attributes)
                UNION ALL
                SELECT its.key, its.value FROM jsonb_array_elements(a.data->'keyframes') frame,
                    jsonb_each(frame->'attributes') its
            ) said ON said.value NOT IN ('null', 'false', '""', '[]')
            WHERE a.project_id = ANY(:project_ids) AND a.class_id = ANY(:class_ids)
        """),
        {"project_ids": list(project_ids), "class_ids": list(class_ids)},
    )
    for class_id, kind, attribute in rows:
        found[class_id][0].add(kind)
        found[class_id][1].add(attribute)
    return found


def _fields(schema: LabelSchema) -> dict[str, Attribute | Question]:
    """Return the questions and attributes with options, by their path."""
    fields: dict[str, Attribute | Question] = {f"questions/{q.id}": q for q in schema.questions}
    for c in schema.classes:
        fields |= {f"classes/{c.id}/attributes/{a.id}": a for a in c.attributes}
    return {path: f for path, f in fields.items() if f.type in ("select", "multiselect")}


def require_takers(able: Mapping[str, Sequence[ObjectClass | Option]], moves: Moves) -> None:
    """Refuse to give labels to something that they do not fit."""
    for path, to in moves.items():
        if to not in {thing.id for thing in able.get(path, [])}:
            raise Problem(
                422, "labels_cannot_move", f"“{to}” cannot take the labels of {path}. Choose again"
            )


def with_moved(old: LabelSchema, new: LabelSchema, moves: Moves) -> LabelSchema:
    """Return the new schema as if what gives its labels away were still there.

    What differs from the old one then affects only the labels that are not taken care of.
    """
    schema = copy.deepcopy(new)
    before, after = _fields(old), _fields(schema)
    for path, to in moves.items():
        owner, _, gone = path.rpartition("/")
        if owner == "classes":
            schema.classes += [c for c in old.classes if c.id == gone]
            for relation in schema.relations:
                for end in (relation.source, relation.target):
                    if to in end:
                        end.append(gone)
        else:
            owner = owner.removesuffix("/options")
            after[owner].options += [o for o in before[owner].options if o.id == gone]
    return schema


async def give(
    db: AsyncSession, project_id: uuid.UUID, moves: Moves, old: LabelSchema, new: LabelSchema
) -> int:
    """Give labels to other classes and options. Returns how many copies changed.

    Call require_takers before. The caller commits.
    """
    classes: dict[str, str] = {}
    options: defaultdict[str, dict[str, str]] = defaultdict(dict)
    for path, to in moves.items():
        owner, _, gone = path.rpartition("/")
        if owner == "classes":
            classes[gone] = to
        else:
            options[owner.removesuffix("/options")][gone] = to
    given = {"project_id": project_id}
    changed = 0
    # Options first: an attribute belongs to its class, which may be the next to go.
    for owner, chosen in options.items():
        part, class_id, *rest = owner.split("/")
        now = given | {"class_id": class_id, "moves": json.dumps(chosen), "gone": list(chosen)}
        if part == "questions":
            result = await db.execute(text(_ANSWERS), now)
        else:
            result = await db.execute(text(_ATTRIBUTES), now | {"attribute": rest[1]})
        changed += result.rowcount
    before, after = {c.id: c for c in old.classes}, {c.id: c for c in new.classes}
    unknown = {gone: _unknown(before[gone], after[to]) for gone, to in classes.items()}
    if classes:
        ways = [{"gone": g, "taker": to, "unknown": unknown[g]} for g, to in classes.items()]
        result = await db.execute(text(_CLASSES), given | {"moves": json.dumps(ways)})
        changed += result.rowcount
    await _give_known_answers(db, project_id, classes, options, unknown)
    return changed


def _unknown(was: ObjectClass, now: ObjectClass) -> list[str]:
    """Return the attributes that the other class lacks. No label says anything in them."""
    types = {a.id: a.type for a in now.attributes}
    return [a.id for a in was.attributes if types.get(a.id) != a.type]


_CLASSES = """
    UPDATE annotations SET class_id = move.taker, updated_at = now(),
        attributes = attributes - move.unknown,
        data = CASE WHEN data ? 'keyframes' THEN jsonb_set(data, '{keyframes}', (
            SELECT jsonb_agg(CASE WHEN frame ? 'attributes' THEN jsonb_set(
                frame, '{attributes}', (frame->'attributes') - move.unknown
            ) ELSE frame END ORDER BY at)
            FROM jsonb_array_elements(data->'keyframes') WITH ORDINALITY AS frames (frame, at)
        )) ELSE data END
    FROM jsonb_to_recordset(CAST(:moves AS jsonb)) AS move (gone text, taker text, unknown text[])
    WHERE project_id = :project_id AND class_id = move.gone
"""


def _moved(value: str) -> str:
    """Return SQL for one option or a list of them after the move, in which none comes twice."""
    return f"""
        CASE jsonb_typeof({value}) WHEN 'array' THEN (
            SELECT jsonb_agg(option ORDER BY place) FROM (
                SELECT coalesce(CAST(:moves AS jsonb)->>one, one) AS option, min(n) AS place
                FROM jsonb_array_elements_text({value}) WITH ORDINALITY AS chosen (one, n)
                GROUP BY option
            ) AS left_over
        ) ELSE coalesce(CAST(:moves AS jsonb)->({value}#>>'{{}}'), {value}) END
    """  # noqa: S608  # the value is one of the columns below


_ANSWERS = f"""
    UPDATE annotations SET updated_at = now(),
        data = jsonb_set(data, '{{value}}', {_moved("data->'value'")})
    WHERE project_id = :project_id AND class_id = :class_id AND kind = 'answer'
        AND data->'value' ?| :gone
"""  # noqa: S608  # both parts are written here

# An attribute that changes along a track is in its keyframes as well.
_ATTRIBUTES = f"""
    UPDATE annotations SET updated_at = now(),
        attributes = CASE WHEN attributes->its.id ?| :gone THEN jsonb_set(
            attributes, ARRAY[its.id], {_moved("attributes->its.id")}
        ) ELSE attributes END,
        data = CASE WHEN data ? 'keyframes' THEN jsonb_set(data, '{{keyframes}}', (
            SELECT jsonb_agg(CASE WHEN frame->'attributes'->its.id ?| :gone THEN jsonb_set(
                frame, ARRAY['attributes', its.id], {_moved("frame->'attributes'->its.id")}
            ) ELSE frame END ORDER BY at)
            FROM jsonb_array_elements(data->'keyframes') WITH ORDINALITY AS frames (frame, at)
        )) ELSE data END
    FROM (SELECT CAST(:attribute AS text) AS id) its
    WHERE project_id = :project_id AND class_id = :class_id AND (
        attributes->its.id ?| :gone OR EXISTS (
            SELECT FROM jsonb_array_elements(data->'keyframes') frame
            WHERE frame->'attributes'->its.id ?| :gone
        )
    )
"""  # noqa: S608  # all parts are written here


async def _give_known_answers(
    db: AsyncSession,
    project_id: uuid.UUID,
    classes: Mapping[str, str],
    options: Mapping[str, Mapping[str, str]],
    unknown: Mapping[str, Sequence[str]],
) -> None:
    """Do the same with the known answers of gold tasks, which are kept beside the labels."""

    def moved(value: Any, chosen: Mapping[str, str]) -> Any:
        if isinstance(value, list):
            return list(dict.fromkeys(chosen.get(v, v) for v in value))
        return chosen.get(value, value) if isinstance(value, str) else value

    def put(label: dict[str, Any]) -> dict[str, Any]:
        label = copy.deepcopy(label)
        class_id = label["class_id"]
        if chosen := options.get(f"questions/{class_id}"):
            label["data"]["value"] = moved(label["data"]["value"], chosen)
        frames = label["data"].get("keyframes", [])
        said = [x["attributes"] for x in (label, *frames) if x.get("attributes")]
        for owner, chosen in options.items():
            if not owner.startswith(f"classes/{class_id}/"):
                continue
            attribute = owner.rpartition("/")[2]
            for values in said:
                if attribute in values:
                    values[attribute] = moved(values[attribute], chosen)
        for values in said:
            for attribute in unknown.get(class_id, ()):
                values.pop(attribute, None)
        return label | {"class_id": classes.get(class_id, class_id)}

    known = await db.execute(
        select(Task.id, Task.gold).where(Task.project_id == project_id, Task.gold.is_not(None))
    )
    rows = [
        {"id": str(task_id), "gold": now}
        for task_id, gold in known
        if (now := [put(label) for label in gold]) != gold
    ]
    await db.execute(
        text("""
            UPDATE tasks SET gold = new.gold
            FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (id uuid, gold jsonb)
            WHERE tasks.id = new.id
        """),
        {"rows": json.dumps(rows)},
    )
