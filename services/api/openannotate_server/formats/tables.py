"""Tables that load_dataset of Hugging Face opens: Parquet, and the same rows as JSON Lines.

The archive becomes a dataset folder. load_dataset("folder") reads the Parquet files, and
load_dataset("folder/jsonl") the text files. Each has a README.md that names the splits, so the
folder can also be uploaded to the Hub as it is.
"""

import json
import zlib
from collections.abc import Iterator, Mapping
from itertools import islice
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import yaml

from openannotate_server.formats.base import Archive, Record
from openannotate_server.formats.language import split_of, write_line

TEXT, NUMBER, WHOLE, YES_NO = pa.string(), pa.float64(), pa.int64(), pa.bool_()
JSON = pa.json_()  # objects of any shape, which datasets gives back as dicts
# What a message may say, in the order of the columns. The last ones appear only when used.
_MESSAGE = {
    "role": TEXT,
    "content": TEXT,
    "thinking": TEXT,
    "reasoning_content": TEXT,
    "tool_calls": pa.list_(JSON),
    "tool_call_id": TEXT,
    "name": TEXT,
}
MESSAGES = pa.list_(pa.struct(list(_MESSAGE.items())))
_ROWS_AT_ONCE = 5000


class Table:
    """Rows on their way to files, one file for each split.

    Rows are written as JSON Lines first. Parquet needs to know the columns of messages, which
    depend on whether any of them calls tools, so it is made from those files at the end.
    """

    def __init__(
        self,
        archive: Archive,
        title: str,
        columns: Mapping[str, pa.DataType],
        notes: str,
        optional: frozenset[str] = frozenset(),
    ) -> None:
        self._archive, self._title, self._notes = archive, title, notes
        self._columns = dict(columns) | {"item_key": TEXT, "turn": WHOLE}
        self._columns |= {"agreement": NUMBER, "canary": TEXT}
        self._optional = optional | {"canary", "turn"}
        self._used: set[str] = {"role", "content"}
        self._splits: dict[str, int] = {}
        self._digest = 0

    def add(self, record: Record, row: dict[str, Any]) -> None:
        """Write a row about an item, whose key is added to it."""
        row |= {"item_key": record.item.key, "turn": record.turn, "agreement": record.agreement}
        if record.canary:
            row["canary"] = record.canary
        self._used.update(name for name in self._optional if row.get(name) is not None)
        # A column that no row uses is not in the README, and load_dataset refuses it.
        row = {n: v for n, v in row.items() if v is not None or n not in self._optional}
        for name, value in row.items():
            if self._columns[name] == MESSAGES:
                for message in value:
                    self._used.update(message)
        split = split_of(record)
        self._splits[split] = self._splits.get(split, 0) + 1
        self._digest = zlib.crc32(repr(row).encode(errors="replace"), self._digest)
        write_line(self._archive, f"jsonl/{split}.jsonl", row)

    def finish(self) -> None:
        """Write the Parquet files and the descriptions."""
        messages = pa.list_(pa.struct([(n, t) for n, t in _MESSAGE.items() if n in self._used]))
        schema = pa.schema(
            [
                (name, messages if kind == MESSAGES else kind)
                for name, kind in self._columns.items()
                if name not in self._optional or name in self._used
            ]
        )
        for split in self._splits:
            source = self._archive.open(f"jsonl/{split}.jsonl")
            source.seek(0)
            stored = pa.schema([(f.name, _as_text(f.type)) for f in schema])
            target = self._archive.open(f"parquet/{split}.parquet")
            with pq.ParquetWriter(target, schema, compression="zstd") as writer:
                while lines := list(islice(source, _ROWS_AT_ONCE)):
                    rows = [_encode(json.loads(line), schema) for line in lines]
                    writer.write_table(pa.Table.from_pylist(rows, schema=stored).cast(schema))
        self._archive.write("README.md", self._card("parquet/", "parquet", schema))
        self._archive.write("jsonl/README.md", self._card("", "jsonl", schema))

    def _card(self, folder: str, suffix: str, schema: pa.Schema) -> str:
        """Return the description of a dataset, starting with what load_dataset needs to know."""
        files = [
            {"split": split.replace("-", "_"), "path": f"{folder}{split}.{suffix}"}
            for split in self._splits
        ]
        head: dict[str, Any] = {"pretty_name": self._title}
        if files:
            # load_dataset keeps what it has read by the names in here. Without a version of its
            # own, a newer export would silently give back the rows of an older one.
            version = f"1.0.{self._digest}"
            config = {"config_name": "default", "version": version, "data_files": files}
            head["configs"] = [config]
        head["dataset_info"] = {"features": list(_features(schema))}
        text = yaml.safe_dump(head, sort_keys=False, allow_unicode=True)
        rows = "".join(f"- `{split}`: {count:,} rows\n" for split, count in self._splits.items())
        body = rows or "No item had what this format needs.\n"
        return f"---\n{text}---\n\n# {self._title}\n\n{body}\n{self._notes.strip()}\n"


def _as_text(kind: pa.DataType) -> pa.DataType:
    """Return a type with text in place of JSON, which Arrow cannot build from Python values."""
    if kind == JSON:
        return TEXT
    if pa.types.is_list(kind):
        return pa.list_(_as_text(kind.value_type))
    if pa.types.is_struct(kind):
        return pa.struct([(f.name, _as_text(f.type)) for f in kind])
    return kind


def _encode(value: Any, kind: pa.DataType | pa.Schema) -> Any:
    """Turn the parts of a value whose type is JSON into text."""
    if value is None:
        return None
    if isinstance(kind, pa.Schema) or pa.types.is_struct(kind):
        return {f.name: _encode(value.get(f.name), f.type) for f in kind}
    if pa.types.is_list(kind):
        return [_encode(v, kind.value_type) for v in value]
    return json.dumps(value, ensure_ascii=False) if kind == JSON else value


def _features(fields: pa.Schema | pa.StructType) -> Iterator[dict[str, Any]]:
    """Describe columns the way dataset cards do."""
    for field in fields:
        if pa.types.is_list(field.type):
            inner = field.type.value_type
            described = list(_features(inner)) if pa.types.is_struct(inner) else _dtype(inner)
            yield {"name": field.name, "list": described}
        else:
            yield {"name": field.name, "dtype": _dtype(field.type)}


def _dtype(kind: pa.DataType) -> str:
    names = {TEXT: "string", NUMBER: "float64", WHOLE: "int64", YES_NO: "bool", JSON: "json"}
    return names[kind]
