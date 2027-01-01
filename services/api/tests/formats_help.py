"""Runs format writers and readers in tests, without a database."""

import json
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from openannotate_server.checks import SchemaChecker
from openannotate_server.config import data_dir
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportItem,
    ExportLabel,
    ImportItem,
    LabelSource,
    Record,
    Source,
)
from openannotate_server.formats.names import NameIndex
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.models import new_id


def label(kind: str, class_id: str, more: dict[str, Any] | None = None, **data: Any) -> ExportLabel:
    """Return a label with this payload. more holds other fields, such as attributes."""
    return ExportLabel(id=new_id(), class_id=class_id, kind=Kind(kind), data=data, **(more or {}))


def answer(question: str, value: Any, target: str | None = None, note: str | None = None):
    """Return an answer to a question."""
    data = {"value": value, "target": target, "note": note}
    return label("answer", question, **{k: v for k, v in data.items() if v is not None})


def record(modality: str, *labels: ExportLabel, key: str = "one", **more: Any) -> Record:
    """Return an item with labels. more goes to the item, or to the record where it has it."""
    about = {k: more.pop(k) for k in list(more) if k in Record.__dataclass_fields__}
    everybody: list[LabelSource] = about.pop("everybody", [])
    item = ExportItem(id=new_id(), key=key, modality=Modality(modality), media_type="", **more)
    return Record(item=item, labels=labels, everybody=everybody, **about)


def _folder() -> Path:
    """Return a new folder, which goes away with the other files of the tests."""
    return Path(tempfile.mkdtemp(dir=data_dir()))


class Written:
    """The files a format wrote, unpacked."""

    def __init__(self, folder: Path, zipped: Path, warnings: dict[str, int]) -> None:
        self.folder, self.zipped, self.warnings = folder, zipped, warnings
        files = (p for p in folder.rglob("*") if p.is_file())
        self.files = sorted(str(p.relative_to(folder)) for p in files)

    def text(self, name: str) -> str:
        return (self.folder / name).read_text("utf-8")

    def lines(self, name: str) -> list[dict[str, Any]]:
        return [json.loads(line) for line in self.text(name).splitlines()]


def write(format_id: str, schema: dict[str, Any], *records: Record, **options: Any) -> Written:
    """Export records and return what is in the archive. options go into ExportInfo."""
    folder = _folder()
    archive = Archive(folder / "export.zip", LabelSchema.model_validate(schema))
    info = ExportInfo(
        project="Tests",
        name="Export 1",
        created_at="2026-01-01T00:00:00Z",
        schema=LabelSchema.model_validate(schema),
        schema_version=1,
        **options,
    )
    writer = FORMATS[format_id].writer(archive, info)
    for each in records:
        writer.add(each)
    writer.finish()
    archive.close()
    with zipfile.ZipFile(folder / "export.zip") as z:
        z.extractall(folder / "files")
    return Written(folder / "files", folder / "export.zip", archive.warnings)


def read(
    format_id: str, content: str | bytes | Path, name: str = "labels.json"
) -> tuple[list[ImportItem], dict[str, int]]:
    """Import a file, given as its content or path, and return its items and the warnings."""
    if not isinstance(content, Path):
        path = _folder() / name
        path.write_bytes(content.encode() if isinstance(content, str) else content)
        content = path
    source = Source(content, name)
    return list(FORMATS[format_id].reader(source)), source.warnings


def fitted(item: ImportItem, schema: dict[str, Any]) -> list[tuple[str, dict, dict]]:
    """Return imported labels with the ids of a schema, after checking that they fit it."""
    parsed = LabelSchema.model_validate(schema)
    names, checker = NameIndex(parsed), SchemaChecker(parsed)
    found = []
    for each in item.labels:
        ready = names.resolve(each)
        wanted = ExportLabel(ready.id, ready.class_name, ready.kind, ready.data, ready.attributes)
        found.append((ready.class_name, checker.check(wanted), ready.attributes))
    return found


def given(each: Record, schema: dict[str, Any]) -> list[tuple[str, dict, dict]]:
    """Return the labels of a record in the form that fitted has, to compare a round trip."""
    checker = SchemaChecker(LabelSchema.model_validate(schema))
    return [(a.class_id, checker.check(a), a.attributes) for a in each.labels]
