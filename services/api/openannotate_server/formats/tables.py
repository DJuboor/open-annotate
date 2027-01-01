"""Tables that load_dataset of Hugging Face opens: Parquet, and the same rows as JSON Lines.

The archive becomes a dataset folder. load_dataset("folder") reads the Parquet files, and
load_dataset("folder/jsonl") the text files. Each has a README.md that names the splits, so the
folder can also be uploaded to the Hub as it is.

Pictures are inside the Parquet files, and beside the text files in jsonl/images.
"""

import base64
import hashlib
import json
import zlib
from collections.abc import Iterator, Mapping
from itertools import islice
from typing import Any
from urllib.parse import unquote_to_bytes

import pyarrow as pa
import pyarrow.parquet as pq
import yaml

from openannotate_server.formats.base import Archive, Record, safe_name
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
# With pictures, what every message says is a list of texts and places of pictures.
_PARTS = pa.list_(pa.struct([("type", TEXT), ("text", TEXT)]))
# A picture as datasets stores it. The path is its name, or its address when it is elsewhere.
IMAGES = pa.list_(pa.struct([("bytes", pa.binary()), ("path", TEXT)]))
_ROWS_AT_ONCE = 5000
_ROWS_WITH_IMAGES = 50  # each can have several of up to a megabyte


class Table:
    """Rows on their way to files, one file for each split.

    Rows are kept as they come first. The columns of messages depend on whether any of them calls
    tools or has pictures, so the files are made from those rows at the end.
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
        self._optional = optional | {"canary", "turn", "images"}
        self._used: set[str] = {"role", "content"}
        self._splits: dict[str, int] = {}
        self._digest = 0
        self._images: dict[str, tuple[int, int]] = {}  # where each is among those that are kept

    def add(self, record: Record, row: dict[str, Any]) -> None:
        """Write a row about an item, whose key is added to it."""
        row |= {"item_key": record.item.key, "turn": record.turn, "agreement": record.agreement}
        if record.canary:
            row["canary"] = record.canary
        row["images"] = [self._keep(url) for url in row.get("images") or []] or None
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
        write_line(self._archive, f"rows/{split}", row)

    def _keep(self, url: str) -> str:
        """Write a picture that is inside a message into a file, once, and return its name."""
        if not url.startswith("data:"):
            self._archive.warn("Left {n pictures} where they are, and wrote their addresses")
            return url
        head, _, body = url.partition(",")
        data = base64.b64decode(body + "==") if "base64" in head else unquote_to_bytes(body)
        media_type = head.removeprefix("data:").partition(";")[0]
        name = f"images/{safe_name(hashlib.sha256(data).hexdigest()[:20], media_type)}"
        if name not in self._images:
            kept = self._archive.open("rows/images")
            self._images[name] = (kept.seek(0, 2), len(data))
            kept.write(data)
            self._archive.write(f"jsonl/{name}", data)
        return name

    def _image(self, name: str) -> dict[str, Any]:
        """Return a picture as datasets stores it."""
        if name not in self._images:
            return {"bytes": None, "path": name}
        kept, (start, size) = self._archive.open("rows/images"), self._images[name]
        kept.seek(start)
        return {"bytes": kept.read(size), "path": name}

    def finish(self) -> None:
        """Write the Parquet files and the descriptions."""
        has_images = "images" in self._used
        said = _MESSAGE | ({"content": _PARTS} if has_images else {})
        messages = pa.list_(pa.struct([(n, t) for n, t in said.items() if n in self._used]))
        schema = pa.schema(
            [
                (name, messages if kind == MESSAGES else kind)
                for name, kind in self._columns.items()
                if name not in self._optional or name in self._used
            ]
        )
        stored = pa.schema([(f.name, _as_text(f.type)) for f in schema])
        for split in self._splits:
            source = self._archive.open(f"rows/{split}")
            source.seek(0)
            target = self._archive.open(f"parquet/{split}.parquet")
            at_once = _ROWS_WITH_IMAGES if has_images else _ROWS_AT_ONCE
            with pq.ParquetWriter(target, schema, compression="zstd") as writer:
                while lines := list(islice(source, at_once)):
                    rows = [json.loads(line) for line in lines]
                    if has_images:
                        rows = [self._in_parts(row) for row in rows]
                    for row in rows:
                        write_line(self._archive, f"jsonl/{split}.jsonl", row)
                    if has_images:
                        rows = [r | {"images": [*map(self._image, r["images"])]} for r in rows]
                    rows = [_encode(row, schema) for row in rows]
                    writer.write_table(pa.Table.from_pylist(rows, schema=stored).cast(schema))
            self._archive.discard(f"rows/{split}")
        if self._images:
            self._archive.discard("rows/images")
        named = [f.with_type(pa.list_(TEXT)) if f.type == IMAGES else f for f in schema]
        self._archive.write("README.md", self._card("parquet/", "parquet", schema))
        self._archive.write("jsonl/README.md", self._card("", "jsonl", pa.schema(named)))

    def _in_parts(self, row: dict[str, Any]) -> dict[str, Any]:
        """Return a row whose messages are all lists of parts, as those with pictures have to be."""
        changed = {"images": row.get("images") or []}
        for name, messages in row.items():
            if self._columns[name] == MESSAGES:
                changed[name] = [
                    m | {"content": [{"type": "text", "text": m["content"]}]}
                    if isinstance(m.get("content"), str)
                    else m
                    for m in messages
                ]
        return row | changed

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
        if field.type == IMAGES:
            yield {"name": field.name, "list": "image"}
        elif pa.types.is_list(field.type):
            inner = field.type.value_type
            described = list(_features(inner)) if pa.types.is_struct(inner) else _dtype(inner)
            yield {"name": field.name, "list": described}
        elif pa.types.is_struct(field.type):
            yield {"name": field.name, "struct": list(_features(field.type))}
        else:
            yield {"name": field.name, "dtype": _dtype(field.type)}


def _dtype(kind: pa.DataType) -> str:
    names = {TEXT: "string", NUMBER: "float64", WHOLE: "int64", YES_NO: "bool", JSON: "json"}
    return names[kind]
