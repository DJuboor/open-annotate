"""The list of the items of a dataset as a CSV file, for somebody who has only a spreadsheet."""

import csv
import io
import json
import re
from collections.abc import AsyncIterator, Iterable, Sequence
from typing import Any

from sqlalchemy import func, select

from openannotate_server.batches import resolve, unpack
from openannotate_server.db import session
from openannotate_server.items import NUMBER, Selection, selected
from openannotate_server.models import Dataset, Item
from openannotate_server.stats import safe_cell

_TOGETHER = 5000
_COLUMNS = ("Name", "Tags", "Width", "Height", "Size in bytes", "Added (UTC)")


async def items_csv(dataset: Dataset, selection: Selection) -> AsyncIterator[str]:
    """Yield the selected items by name, a few thousand at a time, with a column for each field.

    Which items these are is settled at the start, so what is added meanwhile is not among them.
    """
    ids = await resolve(selected(dataset.id, selection).order_by(Item.key, Item.id))
    async with session() as db:
        name = func.jsonb_object_keys(Item.meta).label("name")
        names = selected(dataset.id, selection).with_only_columns(name).distinct().subquery()
        fields = list(await db.scalars(select(names.c.name).order_by(names.c.name)))
    own = [f"{f} (metadata)" if f in _COLUMNS else f for f in fields]
    # Excel reads the file as UTF-8 only when it begins with this mark.
    yield "\ufeff" + _lines([[*_COLUMNS, *map(safe_cell, own)]])
    columns = (Item.key, Item.tags, Item.width, Item.height, Item.size_bytes, Item.created_at)
    for start in range(0, len(ids), _TOGETHER * 16):
        part = unpack(ids[start : start + _TOGETHER * 16])
        async with session() as db:
            rows = await db.execute(select(Item.id, *columns, Item.meta).where(Item.id.in_(part)))
            found = {row.id: row for row in rows}
        yield _lines(
            [
                _cell(row.key),
                _cell(row.tags),
                *(row.width, row.height, row.size_bytes),
                f"{row.created_at:%Y-%m-%d %H:%M:%S}",
                *(_cell(row.meta.get(f)) for f in fields),
            ]
            for row in map(found.get, part)
            if row
        )


def _cell(value: Any) -> Any:
    """Return a value as a spreadsheet shows it best. No text is run as a formula."""
    if isinstance(value, list) and not any(isinstance(v, list | dict) for v in value):
        value = ", ".join(map(str, value))
    elif isinstance(value, list | dict):
        value = json.dumps(value, ensure_ascii=False)
    if isinstance(value, str) and not re.fullmatch(NUMBER, value):
        return safe_cell(value)
    return value


def _lines(rows: Iterable[Sequence[Any]]) -> str:
    text = io.StringIO()
    csv.writer(text).writerows(rows)
    return text.getvalue()
