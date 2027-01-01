"""Lance tables: their rows as data to label, and labels as columns of the same rows.

Labels are written the way Lance adds columns: every fragment gets one more file that holds nothing
but them. The files with the media are neither read nor written.
"""

import json
from collections import Counter
from collections.abc import Iterator, Mapping
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from openannotate.data import MEDIA_COLUMNS, is_media

if TYPE_CHECKING:
    import pyarrow as pa
    from lance import LanceDataset

_IDS = ("id", "key", "item_id", "_id", "uid", "uuid")  # as the server knows them
# Next to one of these, a prompt is what a clip was made from and not the start of a conversation.
_RECORDED = {
    "video": ("video", "video_url", "video_path"),
    "audio": ("audio", "audio_url", "audio_path", "speech", "recording"),
    "document": ("pdf", "pdf_url"),
}
_FILES_AT_ONCE, _ROWS_AT_ONCE = 8, 1000  # a clip can have many megabytes
_VECTOR = 32  # longer lists of numbers are embeddings, and nothing to show to people
_ATTEMPTS = 10
_MARK = b"openannotate"  # on our columns: whose labels they are
_NEW, _OLD = "__new", "__old"


def table_in(things: Any) -> "LanceDataset | None":
    """Return the Lance table that this is or names, or None when it is something else."""
    named = isinstance(things, str | Path) and str(things).rstrip("/").endswith(".lance")
    if not named and hasattr(things, "to_lance"):  # a table of LanceDB
        things = things.to_lance()
    if not named and type(things).__name__ != "LanceDataset":
        return None
    try:
        import lance
    except ImportError as exc:
        raise ImportError(
            "Lance tables need one more package: pip install 'openannotate-sdk[lance]'"
        ) from exc
    return lance.dataset(str(things)) if named else things


# --- Rows as data ------------------------------------------------------------------------


def columns_of(table: "LanceDataset", chosen: Mapping[str, str]) -> dict[str, str]:
    """Return which column holds what, with the one that has the ids.

    Raises:
        ValueError: If no column has ids, because labels could not find their row again.
    """
    names = table.schema.names
    columns = dict(chosen)
    if missing := [c for c in columns.values() if c not in names]:
        raise ValueError(f"There is no column {missing[0]}. There are: {', '.join(names)}")
    if "id" not in columns:
        found = next((name for name in _IDS if name in names), None)
        if found is None:
            raise ValueError(
                "Labels find their row again by its id, and no column of this table is called id. "
                f"Say which one it is, as in columns={{'id': '{names[0]}'}}. "
                f"There are: {', '.join(names)}"
            )
        columns["id"] = found
    _check_ids(table, columns["id"])
    if not columns.keys() - {"id", "tags", "metadata"}:
        found = [(what, c) for what, known in _RECORDED.items() for c in known if c in names]
        columns |= dict(found[:1])
    return columns


def _check_ids(table: "LanceDataset", column: str) -> None:
    import pyarrow.types as types

    if column not in table.schema.names:
        names = ", ".join(table.schema.names)
        raise ValueError(f"There is no column {column}. There are: {names}")
    kind = table.schema.field(column).type
    if not (types.is_string(kind) or types.is_large_string(kind) or types.is_integer(kind)):
        raise ValueError(f"The ids in {column} have to be texts or whole numbers, not {kind}")


def rows(table: "LanceDataset", columns: dict[str, str], notes: list[str]) -> Iterator[Any]:
    """Yield the rows with their files and their ids as "key", a few at a time, without vectors."""
    media = {*columns.values(), *MEDIA_COLUMNS}
    wanted = []
    for field in table.schema:
        if _holds_bytes(field.type) and field.name not in media:
            notes.append(f"The column {field.name!r} holds files that were not added")
        elif not (_is_vector(field.type) or _MARK in (field.metadata or {})):
            wanted.append(field.name)
    has_files = any(_holds_bytes(table.schema.field(name).type) for name in wanted)
    batches = table.scanner(
        columns=wanted,
        batch_size=_FILES_AT_ONCE if has_files else _ROWS_AT_ONCE,
        batch_readahead=1,
        fragment_readahead=1,
        blob_handling="all_binary",
    ).to_batches()
    for batch in batches:
        for row in batch.to_pylist():
            row = {k: v for k, v in row.items() if v is not None and not _is_long(v)}
            if columns["id"] in row:
                yield row | {"key": str(row.pop(columns["id"]))}
            else:
                raise ValueError(f"A row has no {columns['id']}, so labels could not find it again")


def _holds_bytes(kind: "pa.DataType") -> bool:
    import pyarrow.types as types

    kind = getattr(kind, "storage_type", kind)
    if types.is_binary(kind) or types.is_large_binary(kind) or types.is_fixed_size_binary(kind):
        return True
    return any(_holds_bytes(kind.field(i).type) for i in range(kind.num_fields))


def _is_vector(kind: "pa.DataType") -> bool:
    import pyarrow.types as types

    kind = getattr(kind, "storage_type", kind)
    return types.is_fixed_size_list(kind) and kind.list_size > _VECTOR


def _is_long(value: Any) -> bool:
    return isinstance(value, list) and len(value) > _VECTOR and isinstance(value[0], int | float)


# --- Labels as columns -------------------------------------------------------------------


def label_columns(schema: dict[str, Any], modality: str, prefix: str) -> "pa.Schema":
    """Return the columns for a label schema. Their metadata say which question each one is.

    An answer is a text, number, bool or list of them; answers about parts are a list with their
    targets. Marks and relations have a column each for all classes.
    """
    import pyarrow as pa

    text, number, whole = pa.string(), pa.float64(), pa.int64()
    types = {
        "select": text,
        "text": text,
        "multiselect": pa.list_(text),
        "boolean": pa.bool_(),
        "number": number,
        "rating": whole,
        "preference": whole,
        "ranking": pa.list_(pa.list_(text)),
        "rubric": pa.list_(
            pa.struct(
                {"criterion": text, "description": text, "points": number, "tags": pa.list_(text)}
            )
        ),
    }
    found: list[tuple[str, str, pa.DataType]] = []
    for question in schema["questions"]:
        name, kind = question["id"], types[question["type"]]
        if question["scope"] != "item":
            part = {"target": text, "value": kind, "note": text}
            found.append((name, f"parts/{name}", pa.list_(pa.struct(part))))
            continue
        found.append((name, f"value/{name}", kind))
        if question["explain"]:
            found.append((f"{name}_note", f"note/{name}", text))
    if schema["classes"]:
        found.append(("marks", "marks", pa.list_(_mark_type(schema["classes"], modality, types))))
    if schema["relations"]:
        link = pa.struct({"relation": text, "source": whole, "target": whole})
        found.append(("relations", "relations", pa.list_(link)))
    found.append(("agreement", "agreement", number))
    found.append(("finished_at", "finished_at", pa.timestamp("us", "UTC")))
    taken: set[str] = set()
    fields = []
    for name, what, kind in found:
        name = prefix + _flat(name)
        while name.lower() in taken:
            name += "_"
        taken.add(name.lower())
        fields.append(pa.field(name, kind, metadata={b"holds": what.encode()}))
    return pa.schema(fields)


def _flat(name: str) -> str:
    """Return an id as part of a column name, where a dot would mean a field inside of it."""
    return name.replace(".", "_")


def _mark_type(classes: list[dict[str, Any]], modality: str, types: dict[str, Any]) -> "pa.Struct":
    """Return what a mark can hold: only what the classes of this project need."""
    import pyarrow as pa

    text, number, whole = pa.string(), pa.float64(), pa.int64()
    numbers = pa.list_(number)
    point = pa.struct({"id": text, "x": number, "y": number, "visibility": whole})
    covers = {"row": whole, "column": whole, "row_span": whole, "column_span": whole}
    cell = pa.struct(covers | {"header": text, "text": text})
    shapes = {
        "bbox": {"box": numbers, "angle": number},
        "polygon": {"rings": pa.list_(pa.list_(numbers))},
        "polyline": {"line": pa.list_(numbers)},
        "keypoints": {"keypoints": pa.list_(point)},
        "mask": {"mask_size": pa.list_(whole), "mask_counts": text},
        "table": {
            "box": numbers,
            "angle": number,
            "row_lines": numbers,
            "column_lines": numbers,
            "cells": pa.list_(cell),
        },
        "cuboid": {"center": numbers, "size": numbers, "rotation": numbers},
        "span": {"start": whole, "end": whole, "target": text},
        "segment": {"start_ms": whole, "end_ms": whole, "text": text},
    }
    if any(one.get("bands") for one in classes):
        in_time = {"start_ms": number, "end_ms": number, "text": text}
        shapes["segment"] = in_time | {"low_hz": number, "high_hz": number}
    kinds = {kind for one in classes for kind in one["kinds"]}
    shape = {k: v for kind in shapes if kind in kinds for k, v in shapes[kind].items()}
    followed = {k: v for k, v in shape.items() if k not in shapes["segment"]}
    attributes: dict[str, pa.DataType] = {}
    for one in (a for c in classes for a in c["attributes"]):
        kind = types[one["type"]]
        # The same name with another type in another class: both as JSON.
        same = attributes.setdefault(_flat(one["id"]), kind) == kind
        attributes[_flat(one["id"])] = kind if same else text
    more = {"attributes": pa.struct(attributes)} if attributes else {}
    if modality == "document":
        shape["page"] = whole
    if modality == "video" and followed:
        frame = {"frame": whole, "hidden": pa.bool_()} | followed | more
        shape |= {"keyframes": pa.list_(pa.struct(frame)), "end_frame": whole}
    return pa.struct({"class": text, "kind": text} | shape | more)


def _shape(kind: str, data: dict[str, Any]) -> dict[str, Any]:
    """Return a label the way training code reads it: boxes and points as lists of numbers."""
    page = {"page": data["page"]} if data.get("page") is not None else {}
    match kind:
        case "bbox":
            box = [data[k] for k in ("x", "y", "w", "h")]
            return {"box": box, "angle": data.get("r") or 0.0} | page
        case "table":
            box = [data[k] for k in ("x", "y", "w", "h")]
            grid = {k: data[k] for k in ("row_lines", "column_lines", "cells")}
            return {"box": box, "angle": data.get("r") or 0.0} | grid | page
        case "polyline":
            return {"line": data["points"]} | page
        case "mask":
            return {"mask_size": data["size"], "mask_counts": data["counts"]} | page
        case "keypoints":
            points = [
                {"id": name, "x": x, "y": y, "visibility": seen}
                for name, (x, y, seen) in data["points"].items()
            ]
            return {"keypoints": points} | page
    return data


def _mark(label: dict[str, Any], attributes: dict[str, Any]) -> dict[str, Any]:
    """Return a mark for the type of _mark_type."""

    def described(given: dict[str, Any]) -> dict[str, Any]:
        # Missing ones as None, because older files of Lance cannot leave out all of them.
        found = dict.fromkeys(attributes)
        for name, value in given.items():
            as_json = attributes.get(_flat(name)) and not isinstance(value, str)
            found[_flat(name)] = json.dumps(value) if as_json else value
        return {"attributes": found} if attributes else {}

    kind, data = label["kind"], label["data"]
    if frames := data.get("keyframes"):
        shape = {
            "keyframes": [
                {"frame": f["frame"], "hidden": bool(f.get("hidden"))}
                | _shape(kind, f["shape"])
                | described(f.get("attributes") or {})
                for f in frames
            ],
            "end_frame": data.get("end_frame"),
        }
    else:
        shape = _shape(kind, data)
    return {"class": label["class_id"], "kind": kind} | shape | described(label["attributes"])


def _attributes_in(schema: "pa.Schema") -> dict[str, bool]:
    """Return the names of attributes, and whether they are texts, which may hold JSON."""
    import pyarrow as pa

    for field in schema:
        if field.metadata[b"holds"] == b"marks":
            kinds = {f.name: f.type for f in field.type.value_type}
            if "attributes" in kinds:
                return {f.name: f.type == pa.string() for f in kinds["attributes"]}
    return {}


def row_of(task: dict[str, Any], schema: "pa.Schema", attributes: dict[str, bool]) -> list[Any]:
    """Return the values of the columns for a line of an export."""
    answers = [x for x in task["labels"] if x["kind"] == "answer"]
    links = [x for x in task["labels"] if x["kind"] == "relation"]
    marks = [x for x in task["labels"] if x["kind"] not in ("answer", "relation")]
    place = {x["id"]: n for n, x in enumerate(marks)}
    whole = {x["class_id"]: x["data"] for x in answers if not x["data"].get("target")}
    row: list[Any] = []
    for field in schema:
        what, _, name = field.metadata[b"holds"].decode().partition("/")
        match what:
            case "value" | "note":
                row.append(whole.get(name, {}).get(what))
            case "parts":
                keys = ("target", "value", "note")
                parts = [x["data"] for x in answers if x["class_id"] == name]
                row.append([{k: x.get(k) for k in keys} for x in parts])
            case "marks":
                row.append([_mark(x, attributes) for x in marks])
            case "relations":
                ends = ("source", "target")
                row.append(
                    [
                        {"relation": x["class_id"]} | {e: place[x["data"][e]] for e in ends}
                        for x in links
                    ]
                )
            case "agreement":
                row.append(task["agreement"])
            case _:
                when = task["completed_at"]
                row.append(datetime.fromisoformat(when.replace("Z", "+00:00")) if when else None)
    return row


class Labels:
    """The labels of a project, ready to be looked up by the ids of rows."""

    def __init__(self, tasks: Iterator[dict[str, Any]], schema: "pa.Schema") -> None:
        import pyarrow as pa

        self.schema = schema
        attributes = _attributes_in(schema)
        keys: list[str] = []
        batches = []
        rows: list[list[Any]] = []

        def flush() -> None:
            columns = zip(*rows, strict=True)
            arrays = [pa.array(c, f.type) for c, f in zip(columns, schema, strict=True)]
            batches.append(pa.RecordBatch.from_arrays(arrays, schema=schema))
            rows.clear()

        for task in tasks:
            keys.append(task["key"])
            rows.append(row_of(task, schema, attributes))
            if len(rows) == 10_000:
                flush()
        if rows:
            flush()
        self._table = pa.Table.from_batches(batches, schema)
        self.keys = pa.array(keys, pa.string())
        # A clip of the row 17 was added as 17.mp4.
        names = [str(Path(k).with_suffix("")) if is_media(k) else None for k in keys]
        self._names = pa.array(names, pa.string())
        # Two datasets of a project can use the same key for different things.
        self._unclear = {k for k, n in Counter(keys).items() if n > 1}
        self._unclear_names = {k for k, n in Counter(names).items() if n > 1 and k}

    def places(self, ids: "pa.Array") -> "pa.Array":
        """Return which label belongs to each row, null for those without one."""
        import pyarrow as pa
        import pyarrow.compute as pc

        ids = pc.cast(ids, pa.string())
        exact, by_name = pc.index_in(ids, self.keys), pc.index_in(ids, self._names)
        self._check(pc.filter(ids, pc.is_valid(exact)), self._unclear)
        only_name = pc.and_(pc.is_null(exact), pc.is_valid(by_name))
        self._check(pc.filter(ids, only_name), self._unclear_names)
        # A row without an id would be found under a key without a name.
        return pc.if_else(pc.is_valid(ids), pc.coalesce(exact, by_name), None)

    def _check(self, ids: "pa.Array", unclear: set[str]) -> None:
        import pyarrow as pa
        import pyarrow.compute as pc

        hits = pc.filter(ids, pc.is_in(ids, pa.array(unclear, pa.string())))
        if len(hits):
            raise ValueError(
                f"Several items of this project are called {hits[0]}, so their labels cannot be "
                "told apart. Use one project for each table"
            )

    def of(self, ids: "pa.Array", on: str, names: list[str], mark: bytes) -> "pa.Table":
        """Return the ids that have labels, with their labels in columns of these names."""
        import pyarrow as pa
        import pyarrow.compute as pc

        ids = pc.unique(ids)
        places = self.places(ids)
        has = pc.is_valid(places)
        ids, labels = pc.filter(ids, has), self._table.take(pc.filter(places, has))
        pairs = zip(names, self.schema, strict=True)
        fields = [pa.field(n, f.type, metadata={_MARK: mark}) for n, f in pairs]
        schema = pa.schema([pa.field(on, ids.type), *fields])
        return pa.Table.from_arrays([ids, *labels.columns], schema=schema)


def write(
    table: "LanceDataset", labels: Labels, on: str, owner: str, message: str
) -> tuple["LanceDataset", int]:
    """Put labels into columns of a table, in place of those that the same owner wrote before.

    New columns are written next to the old ones and take their names in a single commit, so readers
    see the old labels or the new ones, and an interrupted run leaves the old. What it leaves
    besides is removed by the next one.

    Returns the table with the labels, and how many rows have some.
    """
    _check_ids(table, on)
    mark, names = owner.encode(), labels.schema.names

    def ours() -> list[str]:
        return [f.name for f in table.schema if (f.metadata or {}).get(_MARK) == mark]

    table = _latest(table)
    if taken := [n for n in names if n in table.schema.names and n not in ours()]:
        raise ValueError(
            f"This table has a column {taken[0]} already, and this project did not write it. "
            "Choose another prefix"
        )
    if left := [n for n in ours() if n.endswith((_NEW, _OLD))]:
        table = _retried(table, lambda t: t.drop_columns(left))
    old = ours()
    new = [n + _NEW for n in names] if old else names
    table, matched = _add_columns(table, labels, on, new, mark, message)
    if old:
        renamed = [{"path": n, "name": n + _OLD} for n in old]
        renamed += [{"path": n, "name": m} for n, m in zip(new, names, strict=True)]
        table = _retried(table, lambda t: t.alter_columns(*renamed))
        table = _retried(table, lambda t: t.drop_columns([n + _OLD for n in old]))
    return table, matched


def _latest(table: "LanceDataset") -> "LanceDataset":
    table.checkout_latest()
    return table


def _retried(table: "LanceDataset", change: Any) -> "LanceDataset":
    """Change the latest version, again when somebody else was faster."""
    from lance.commit import CommitConflictError

    for left in reversed(range(_ATTEMPTS)):
        try:
            change(table)
            return table
        except CommitConflictError:
            if not left:
                raise
            _latest(table)
    raise AssertionError


def _add_columns(
    table: "LanceDataset", labels: Labels, on: str, names: list[str], mark: bytes, message: str
) -> tuple["LanceDataset", int]:
    """Write the columns, one file for each fragment that has labels, and commit them together.

    When somebody else changed the table meanwhile, the files of all fragments that are still the
    same are used again. So a table that others append to all the time does not hold this up.
    """
    import pyarrow.compute as pc
    from lance import LanceDataset, LanceOperation
    from lance.commit import CommitConflictError

    written: dict[int, tuple[Any, Any, int]] = {}
    schema = before = None
    for left in reversed(range(_ATTEMPTS)):
        now = (table.max_field_id, table.schema)
        if before != now:  # with other columns, ours would get other numbers
            written, before = {}, now
        fragments, matched = [], 0
        for fragment in table.get_fragments():
            same = written.get(fragment.fragment_id)
            if same is None or same[0] != fragment.metadata:
                ids = fragment.to_table(columns=[on])[on].combine_chunks()
                found = labels.of(ids, on, names, mark)
                changed = fragment.metadata
                if found.num_rows:
                    changed, schema = fragment.merge(found, on)
                count = pc.sum(pc.is_in(ids, found[on].combine_chunks())).as_py() or 0
                same = written[fragment.fragment_id] = (fragment.metadata, changed, count)
            fragments.append(same[1])
            matched += same[2]
        if not matched:
            ids = table.head(1, columns=[on])[on].to_pylist()
            raise ValueError(
                f"No row of this table has labels. Its {on} looks like {ids[0] if ids else 'none'}"
                f", and the finished items are called like {labels.keys[0]}"
            )
        change = LanceOperation.Merge(fragments, schema)
        try:
            made = LanceDataset.commit(
                table, change, read_version=table.version, commit_message=message
            )
            return made, matched
        except CommitConflictError:
            if not left:
                raise
            _latest(table)
    raise AssertionError
