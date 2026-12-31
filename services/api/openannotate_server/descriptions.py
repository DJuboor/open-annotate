"""Tables about items that a dataset has already: where a photo was taken, or what is on it.

One column calls the items by name, as their key or as the name of their file. The others become
their metadata, and the class of an item becomes its tag.
"""

import uuid
from collections import defaultdict
from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.datasets import ItemChange
from openannotate_server.file_names import FileNames
from openannotate_server.items import storable
from openannotate_server.models import Dataset, Item
from openannotate_server.rows import Columns, Record

_MOST_NAMES = 2_000_000  # items whose names fit into memory. In larger datasets only keys count


def _name_in(cell: Any) -> str | None:
    """Return what a cell can call an item. Numbers in Excel are often 12.0."""
    if isinstance(cell, bool) or not isinstance(cell, str | int | float):
        return None
    whole = int(cell) if isinstance(cell, float) and cell.is_integer() else cell
    name = storable(str(whole)).strip()
    return name if name and len(name) <= 1024 and "\n" not in name else None


class Finder:
    """Finds the items of a dataset by what tables call them."""

    def __init__(self, dataset: Dataset) -> None:
        self._dataset = dataset
        self._names: FileNames | None = None

    async def find(
        self, db: AsyncSession, names: Collection[str], folder: str = ""
    ) -> dict[str, uuid.UUID]:
        """Return the item that each name means. One that can mean several is left out.

        Args:
            db: Where to look.
            names: Paths, file names or ids.
            folder: Where the table is, as the keys of the items beside it begin.
        """
        paths = {n: folder + n.replace("\\", "/").removeprefix("./") for n in names}
        by_key = text(
            "SELECT key, id FROM items WHERE dataset_id = :dataset_id AND key = ANY(:keys)"
        )
        values = {"dataset_id": self._dataset.id, "keys": [*names, *paths.values()]}
        keys = dict((await db.execute(by_key, values)).tuples().all())
        found = {n: keys[k] for n, path in paths.items() for k in (n, path) if k in keys}
        if len(found) == len(paths) or self._dataset.item_count > _MOST_NAMES:
            return found
        if self._names is None:
            self._names = FileNames()
            every = select(Item.key, Item.id).where(Item.dataset_id == self._dataset.id)
            async for key, item_id in await db.stream(every.execution_options(yield_per=5000)):
                self._names.add(key, item_id)
        for name in paths.keys() - found.keys():
            if len(items := self._names.find(paths[name])) == 1:
                found[name] = items[0]
        return found


@dataclass
class Description:
    """How a table says something about items."""

    naming: str  # the column that calls them by name
    columns: Columns
    finder: Finder
    folder: str = ""
    differing: list[str] = field(default_factory=list)  # columns about parts of an item

    @property
    def notes(self) -> list[str]:
        """Say what is left out."""
        if not self.differing:
            return []
        names = ", ".join(self.differing[:10])
        return [f"Several rows are about the same item. What differs is left out: {names}"]

    async def read(
        self, db: AsyncSession, rows: Sequence[Any]
    ) -> tuple[list[ItemChange], list[str]]:
        """Return what rows say about each item, and the names of those that are not here."""
        said = [(n, r) for r in rows if (n := _name_in(self._cells(r).get(self.naming)))]
        found = await self.finder.find(db, {n for n, _ in said}, self.folder)
        changes: dict[uuid.UUID, ItemChange] = {}
        for name, row in said:
            if (item_id := found.get(name)) is None:
                continue
            others = {k: v for k, v in self._cells(row).items() if k != self.naming}
            tags, metadata = self.columns.about(others)
            now = {k: v for k, v in storable(metadata).items() if v is not None}
            before = changes.get(item_id) or ItemChange(id=item_id)
            changes[item_id] = ItemChange(
                id=item_id,
                add_tags=[*before.add_tags, *tags],
                metadata=before.metadata | {k: now[k] for k in now if k not in self.differing},
            )
        return list(changes.values()), [n for n, _ in said if n not in found]

    @staticmethod
    def _cells(row: Any) -> Record:
        return row if isinstance(row, dict) else {}


async def recognize(
    db: AsyncSession,
    finder: Finder,
    rows: Sequence[Any],
    columns: Columns,
    *,
    naming: str | None = None,
    folder: str = "",
) -> Description | None:
    """Find out how the first rows of a table call items, or return None if they call none.

    Args:
        db: Where the items are.
        finder: Finds them by name.
        rows: The first rows.
        columns: New ones, which learn from the rows what has the class of an item.
        naming: The column with the names, when somebody has said it.
        folder: Where the table is, as the keys of the items beside it begin.
    """
    cells: dict[str, list[str]] = defaultdict(list)
    records = [row for row in rows if isinstance(row, dict)]
    for row in records:
        for column, cell in row.items():
            if (naming is None or column == naming) and (name := _name_in(cell)):
                cells[column].append(name)
    found = await finder.find(db, {n for names in cells.values() for n in names}, folder)
    named: dict[str, int] = {}
    for column, names in cells.items():
        hits = [n for n in names if n in found]
        # Counts and codes can be names of files too, but most of them are not.
        if any(not n.isdecimal() for n in hits) or 2 * len(hits) > len(names):
            named[column] = len({found[n] for n in hits})
    if not named:
        return None
    naming = max(named, key=lambda c: named[c])
    columns.learn_about([{k: v for k, v in row.items() if k != naming} for row in records])
    return Description(naming, columns, finder, folder, _differing(records, naming))


def _differing(rows: Iterable[Record], naming: str) -> list[str]:
    """Return the columns that say more than one thing about an item, as those of a box do."""
    first: dict[str, Record] = {}
    differing: dict[str, None] = {}
    for row in rows:
        if name := _name_in(row.get(naming)):
            before = first.setdefault(name, row)
            differing |= {k: None for k in row if row[k] != before.get(k)}
    return list(differing)
