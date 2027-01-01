"""Documents as they would come out: Markdown, HTML, and JSON with every block.

The blocks of the pages are written in the order of reading, each by its role: headings, paragraphs,
lists, tables, formulas. What has no order yet stands at the end. Headers, footers and page numbers
are left out unless they are wanted. editor/document/outcome.ts in the web app shows the same while
people correct it, and follows the same rules.
"""

import html
import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from html.parser import HTMLParser
from itertools import groupby
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    Record,
    Writer,
    register,
)
from openannotate_server.formats.common import leave_out, short, stem
from openannotate_server.formats.html_tables import with_places
from openannotate_server.geometry import bounds_of
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.reading import ITEM, Role, roles_of, text_field

_AREAS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.TABLE})
_KINDS = _AREAS | {Kind.RELATION}


@dataclass
class Cell:
    """A cell of a table."""

    text: str
    wide: int = 1
    high: int = 1
    header: str | None = None  # "column" or "row", for what it is the header of


@dataclass
class Block:
    """A block of a page, and what is written in it."""

    label: ExportLabel
    role: Role
    level: int  # of a heading: 1 is the title of the document
    text: str
    rows: list[list[Cell]] | None = None  # of a table
    order: int | None = None  # from 1, through all pages
    joined: list["Block"] = field(default_factory=list)  # what it goes on with on later pages

    @property
    def page(self) -> int:
        """Its page, from 0."""
        return self.label.data.get("page") or 0

    @property
    def place(self) -> tuple[int, float, float]:
        """Where it begins, for blocks without an order: from top to bottom."""
        x, y, *_ = bounds_of(self.label.kind, self.label.data)
        return self.page, y, x


def order_of(labels: Sequence[ExportLabel], schema: LabelSchema) -> dict[str, int]:
    """Return the number of each label in the order of reading, from 1, by its id.

    Where there are several chains, those that begin earlier in the document come first.
    """
    types = {r.id for r in schema.relations if r.means == "order"}
    places = {
        str(x.id): (x.data.get("page") or 0, *bounds_of(x.kind, x.data)[1::-1])
        for x in labels
        if x.kind in _AREAS
    }
    following: dict[str, str] = {}
    for link in _links(labels, types):
        if link[0] in places and link[1] in places:
            following.setdefault(*link)
    inside = set(following.values())
    starts = [id_ for id_ in following if id_ not in inside]
    order: dict[str, int] = {}
    for start in [*sorted(starts, key=places.__getitem__), *following]:  # a circle has no start
        id_: str | None = start
        while id_ is not None and id_ not in order:
            order[id_] = len(order) + 1
            id_ = following.get(id_)
    return order


def _links(labels: Sequence[ExportLabel], types: set[str]) -> Iterator[tuple[str, str]]:
    for label in labels:
        if label.kind == Kind.RELATION and label.class_id in types:
            yield str(label.data["source"]), str(label.data["target"])


@dataclass
class Document:
    """What is in a document: in the order of reading, without an order, and beside the text."""

    ordered: list[Block]
    loose: list[Block]
    aside: list[Block]


def document_of(
    labels: Sequence[ExportLabel], schema: LabelSchema, kept: Mapping[str, str | None]
) -> Document:
    """Return the blocks of a document, with the parts of a paragraph put together."""
    roles, classes = roles_of(schema, kept), {c.id: c for c in schema.classes}
    order = order_of(labels, schema)
    blocks: dict[str, Block] = {}
    for label in labels:
        if label.class_id not in roles or label.kind not in _AREAS:
            continue
        owner = classes[label.class_id]
        text = str(label.attributes.get(text_field(owner) or "") or "")
        level = next((a for a in owner.attributes if a.id == "level"), None)
        steps = [o.id for o in level.options] if level else []
        chosen = label.attributes.get("level")
        role = roles[label.class_id]
        is_table = label.kind == Kind.TABLE
        blocks[str(label.id)] = Block(
            label=label,
            role=role,
            level=1 if role == "title" else 2 + (steps.index(chosen) if chosen in steps else 0),
            text=text,
            rows=rows_of(label.data) if is_table else table_in(text) if role == "table" else None,
            order=order.get(str(label.id)),
        )
    before: dict[str, str] = {}  # what a part goes on from
    for source, target in _links(labels, {r.id for r in schema.relations if r.means == "same"}):
        top: str | None = source
        while top is not None and top != target:
            top = before.get(top)
        # A part belongs to one paragraph, and those that go in a circle end where they began.
        if source in blocks and target in blocks and target not in before and top is None:
            before[target] = source
            blocks[source].joined.append(blocks[target])
    first = [b for id_, b in blocks.items() if id_ not in before]
    main = [b for b in first if b.role != "aside"]
    return Document(
        ordered=sorted((b for b in main if b.order), key=lambda b: b.order or 0),
        loose=sorted((b for b in main if not b.order), key=lambda b: b.place),
        aside=sorted((b for b in first if b.role == "aside"), key=lambda b: b.place),
    )


def with_aside(document: Document) -> Document:
    """Put headers before the blocks of their page, and footers after them."""
    ordered = list(document.ordered)
    for block in document.aside:
        here = [n for n, other in enumerate(ordered) if other.page == block.page]
        if not here:
            before = [n for n, other in enumerate(ordered) if other.page < block.page]
            ordered.insert(before[-1] + 1 if before else 0, block)
        elif block.place < min(ordered[n].place for n in here):
            ordered.insert(here[0], block)
        else:
            ordered.insert(here[-1] + 1, block)
    return Document(ordered, document.loose, [])


# --- Text ---------------------------------------------------------------------------------

_WITHOUT_SPACES = re.compile(r"[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]")  # Chinese, Japanese
# A dollar before a space or after one is money, as is one with a number behind it.
_FORMULA = re.compile(r"\$(?!\s)([^$\n]+?)(?<!\s)\$(?!\d)")


def flow(text: str) -> str:
    """Return the lines of a paragraph as one. A word that was divided is whole again."""
    found = ""
    for line in filter(None, map(str.strip, text.splitlines())):
        if not found:
            found = line
        elif re.search(r"\w[-\u00ad]$", found):
            found = (found[:-1] if line[0].islower() else found.rstrip("\u00ad")) + line
        elif _WITHOUT_SPACES.match(found[-1]) or _WITHOUT_SPACES.match(line[0]):
            found += line
        else:
            found += f" {line}"
    return found


def parts_of(block: Block) -> Iterator[Block]:
    """Yield a block, and what it goes on with."""
    yield block
    for part in block.joined:
        yield from parts_of(part)


def whole(block: Block) -> str:
    """Return the text of a paragraph, with its parts on later pages."""
    return flow("\n".join(part.text for part in parts_of(block)))


def items_in(block: Block) -> list[tuple[str, str]]:
    """Return the items of a list that one block holds: a number or nothing, and the text."""
    lines = "\n".join(part.text for part in parts_of(block)).splitlines()
    items: list[list[str]] = []
    for line in lines:
        if ITEM.match(line) or not items:
            items.append([])
        items[-1].append(line)
    found = []
    for item in items:
        text = flow("\n".join(item))
        mark = ITEM.match(text)
        number = re.match(r"\(?(\d+)[.)]", text)
        # Marks such as (a) say something that a bullet does not, so they stay.
        if mark and not mark[1].strip("()").isalpha():
            text = text[mark.end() :]
        found.append((number[1] if number else "", text))
    return found


def runs(text: str) -> Iterator[tuple[str, bool]]:
    """Yield the parts of a text, and whether each is a formula."""
    end = 0
    for formula in _FORMULA.finditer(text):
        if formula.start() > end:
            yield text[end : formula.start()], False
        yield formula[1], True
        end = formula.end()
    if end < len(text):
        yield text[end:], False


class _Table(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.rows: list[list[Cell]] = []
        self._cell: Cell | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        about = dict(attrs)
        if tag == "tr":
            self.rows.append([])
        elif tag in ("td", "th") and self.rows:
            wide, high = (_count(about.get(name)) for name in ("colspan", "rowspan"))
            scope = "row" if about.get("scope") == "row" else "column"
            self._cell = Cell("", wide, high, scope if tag == "th" else None)
            self.rows[-1].append(self._cell)
        elif tag == "br" and self._cell:
            self._cell.text += " "

    def handle_endtag(self, tag: str) -> None:
        if tag in ("td", "th"):
            self._cell = None

    def handle_data(self, data: str) -> None:
        if self._cell:
            self._cell.text += data


def _count(value: str | None) -> int:
    return min(max(int(value), 1), 1000) if value and value.isdecimal() else 1


def table_in(text: str) -> list[list[Cell]] | None:
    """Return the rows of a table that is written as HTML, or None when it is something else."""
    if "<table" not in text.lower():
        return None
    parser = _Table()
    parser.feed(text)
    return [row for row in parser.rows if row] or None


def rows_of(table: dict[str, Any]) -> list[list[Cell]] | None:
    """Return the rows of a table label, or None when nobody has divided or read it yet."""
    if len(table["cells"]) == 1 and not table["cells"][0].get("text"):
        return None
    rows: list[list[Cell]] = [[] for _ in range(len(table.get("row_lines") or ()) + 1)]
    for cell in sorted(table["cells"], key=lambda c: c["column"]):
        spans = cell.get("column_span", 1), cell.get("row_span", 1)
        rows[cell["row"]].append(Cell(cell.get("text") or "", *spans, cell.get("header")))
    return rows


# --- Markdown -----------------------------------------------------------------------------


def _markdown(text: str) -> str:
    """Write a line of text so that none of its signs means something else."""
    found = "".join(
        f"${part}$" if is_formula else re.sub(r"([\\`*_<\[\]$])", r"\\\1", part)
        for part, is_formula in runs(text)
    )
    found = re.sub(r"^(#{1,6}\s|>|[-+]\s|=+$)", r"\\\1", found)
    return re.sub(r"^(\d+)([.)]\s)", r"\1\\\2", found)


def _table_markdown(rows: list[list[Cell]]) -> str:
    """Write a table. Cells over several rows or columns need HTML, which Markdown allows.

    So do headers of several rows, because Markdown knows only one.
    """
    width = max(map(len, rows))
    is_wide = any(cell.wide > 1 or cell.high > 1 for row in rows for cell in row)
    if is_wide or any(cell.header == "column" for row in rows[1:] for cell in row):
        return _table_html(rows)
    lines = [
        "| " + " | ".join(_markdown(flow(c.text)).replace("|", "\\|") for c in row) + " |"
        for row in ([*row, *(Cell("") for _ in range(width - len(row)))] for row in rows)
    ]
    return "\n".join([lines[0], "|" + " --- |" * width, *lines[1:]])


def _block_markdown(block: Block) -> str:
    text = whole(block)
    match block.role:
        case "title" | "heading":
            return text and f"{'#' * min(block.level, 6)} {_markdown(text)}"
        case "table" if block.rows:
            return "\n\n".join(_table_markdown(p.rows) for p in parts_of(block) if p.rows)
        case "formula":
            return block.text and f"$$\n{block.text.strip().strip('$').strip()}\n$$"
        case "code":
            return block.text and f"```\n{block.text}\n```"
        case "picture":
            return f"*[Picture on page {block.page + 1}]*" + (f"\n\n{_markdown(text)}" * bool(text))
        case "list":
            return "\n".join(
                f"{f'{n}.' if n else '-'} {_markdown(item)}" for n, item in items_in(block)
            )
    return _markdown(text)


def to_markdown(document: Document) -> str:
    """Return a document as Markdown."""
    parts = []
    for role, blocks in groupby([*document.ordered, *document.loose], key=lambda b: b.role):
        found = filter(None, map(_block_markdown, blocks))
        parts += ["\n".join(found)] if role == "list" else found
    return "\n\n".join(filter(None, parts)) + "\n"


# --- HTML ---------------------------------------------------------------------------------


def _inline(text: str) -> str:
    return "".join(
        f'<span class="math">\\({html.escape(part)}\\)</span>'
        if is_formula
        else html.escape(part, quote=False)
        for part, is_formula in runs(text)
    )


def _table_html(rows: list[list[Cell]]) -> str:
    def cell(c: Cell) -> str:
        spans = f' colspan="{c.wide}"' if c.wide > 1 else ""
        spans += f' rowspan="{c.high}"' if c.high > 1 else ""
        spans += ' scope="row"' if c.header == "row" else ""
        name = "th" if c.header else "td"
        return f"<{name}{spans}>{_inline(flow(c.text))}</{name}>"

    lines = [f"<tr>{''.join(map(cell, row))}</tr>" for row in rows]
    return "<table>\n" + "\n".join(lines) + "\n</table>"


def _block_html(block: Block) -> str:
    text = _inline(whole(block))
    about = f' data-page="{block.page + 1}"'
    match block.role:
        case "title" | "heading":
            name = f"h{min(block.level, 6)}"
            return f"<{name}{about}>{text}</{name}>"
        case "table" if block.rows:
            return "\n".join(
                _table_html(part.rows).replace("<table>", f'<table data-page="{part.page + 1}">', 1)
                for part in parts_of(block)
                if part.rows
            )
        case "formula":
            latex = html.escape(block.text.strip().strip("$").strip())
            return f'<p class="math"{about}>\\[{latex}\\]</p>'
        case "code":
            return f"<pre{about}>{html.escape(block.text)}</pre>"
        case "picture":
            return (
                f'<figure{about}><p class="picture">Picture on page {block.page + 1}</p></figure>'
            )
        case "caption" | "footnote" | "aside":
            return f'<p class="{block.role}"{about}>{text}</p>'
    return f"<p{about}>{text}</p>" if text else ""


def _list_html(blocks: Sequence[Block]) -> str:
    """Write the items of a list, numbered by what stands before them."""
    lines = []
    items = [item for block in blocks for item in items_in(block)]
    for is_numbered, some in groupby(items, key=lambda item: bool(item[0])):
        rows = [
            f'<li value="{n}">{_inline(text)}</li>' if n else f"<li>{_inline(text)}</li>"
            for n, text in some
        ]
        name = "ol" if is_numbered else "ul"
        lines += [f"<{name}>", *rows, f"</{name}>"]
    return "\n".join(lines)


def to_html(document: Document, title: str) -> str:
    """Return a document as a page of HTML."""
    parts = []
    for role, blocks in groupby([*document.ordered, *document.loose], key=lambda b: b.role):
        some = list(blocks)
        parts += [_list_html(some)] if role == "list" else map(_block_html, some)
    body = "\n".join(filter(None, parts))
    head = f'<meta charset="utf-8">\n<title>{html.escape(title)}</title>'
    return f"<!doctype html>\n<html>\n<head>\n{head}\n</head>\n<body>\n{body}\n</body>\n</html>\n"


# --- The formats --------------------------------------------------------------------------


class _Writer:
    """Writes a file for each document."""

    ending = ""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._info = archive, info

    def add(self, record: Record) -> None:
        document = document_of(record.labels, self._info.schema, self._info.blocks)
        if self._info.page_edges:
            document = with_aside(document)
        for label in record.labels:
            if label.kind not in _KINDS:
                leave_out(self._archive, label.kind)
        for _ in document.loose:
            self._archive.warn("Put {n blocks} without a place in the order of reading at the end")
        folder = f"{record.split}/" if record.split else ""
        name = f"{folder}{stem(record.name)}.{self.ending}"
        self._archive.write(name, self._content(record, document))

    def _content(self, record: Record, document: Document) -> str | dict[str, Any]:
        raise NotImplementedError

    def finish(self) -> None:
        pass


class _Markdown(_Writer):
    ending = "md"

    def _content(self, record: Record, document: Document) -> str:
        mark = f"<!-- {record.canary} -->\n\n" if record.canary else ""
        return mark + to_markdown(document)


class _Html(_Writer):
    ending = "html"

    def _content(self, record: Record, document: Document) -> str:
        page = to_html(document, stem(record.name))
        return f"{page}<!-- {record.canary} -->\n" if record.canary else page


class _Json(_Writer):
    ending = "json"

    def _content(self, record: Record, document: Document) -> dict[str, Any]:
        meant = {r.id: r.means for r in self._info.schema.relations}
        # Here the parts of a paragraph stay apart, each with its own box.
        found = [*document.ordered, *document.loose, *document.aside]
        blocks = [part for block in found for part in parts_of(block)]
        links = [x for x in record.labels if x.kind == Kind.RELATION]
        about = {
            "document": record.name,
            "pages": record.item.page_count,
            "width": record.item.width,
            "height": record.item.height,
            "blocks": [
                _as_json(b)
                for b in sorted(blocks, key=lambda b: (b.order is None, b.order or 0, b.place))
            ],
            "links": [
                {
                    "type": x.class_id,
                    "means": meant.get(x.class_id, "link"),
                    "source": str(x.data["source"]),
                    "target": str(x.data["target"]),
                }
                for x in links
            ],
        }
        return about | ({"canary": record.canary} if record.canary else {})


def _as_json(block: Block) -> dict[str, Any]:
    label = block.label
    x0, y0, x1, y1 = bounds_of(label.kind, label.data)
    grid = with_places(label.data) if label.kind == Kind.TABLE else {}
    more = {k: v for k, v in label.attributes.items() if v not in (None, "", []) and k != "text"}
    return {
        "id": str(label.id),
        "class": label.class_id,
        "role": block.role,
        "page": block.page + 1,
        "box": [short(x0), short(y0), short(x1 - x0), short(y1 - y0)],
        "order": block.order,
        "text": block.text,
        **{name: grid[name] for name in ("rows", "columns", "cells") if grid},
    } | ({"attributes": more} if more else {})


def _register(id_: str, name: str, writer: type[_Writer], description: str, load: str) -> None:
    made: type[Writer] = writer
    register(
        Format(
            id=id_,
            name=name,
            description=description,
            modalities=frozenset({Modality.DOCUMENT}),
            kinds=_KINDS,
            writer=made,
            how_to_load=load,
        )
    )


_ORDER = (
    "Blocks are in the order of reading, and those without a place in it are at the end. A\n"
    "paragraph that goes on over the page is one where a relation says so.\n"
)
_register(
    "document_markdown",
    "Markdown, one file per document",
    _Markdown,
    "Each document as text: headings, paragraphs, lists and tables in the order of reading, and "
    "formulas as LaTeX.",
    f"{_ORDER}\nFormulas are LaTeX between dollar signs. Tables with cells over several rows or\n"
    "columns, or with headers of several rows, are HTML, which Markdown allows.",
)
_register(
    "document_html",
    "HTML, one file per document",
    _Html,
    "Each document as a page that browsers open, with its tables and headings.",
    f"{_ORDER}\nFormulas are LaTeX between \\( and \\), or \\[ and \\], as MathJax and KaTeX read "
    "them.\ndata-page is the page of the document that a block is from.",
)
_register(
    "document_json",
    "JSON with every block of a page",
    _Json,
    "Each block with its box, class, text and place in the order of reading, and the links "
    "between them.",
    "Boxes are [x, y, width, height] in points of 1/72 inch from the top left of the page, and\n"
    "those of cells in tables too. Tables have rows, columns and cells. Row and column of a cell\n"
    "count from 0.\n"
    "pages count from 1. order counts from 1 through the whole document, and is null for what\n"
    "has no place in it. links say which block belongs to which: means is order for the one that\n"
    "is read next, and same for a paragraph that goes on in another block.",
)
