"""Documents as Markdown, HTML and JSON."""

import json
from itertools import pairwise
from pathlib import Path
from typing import Any

from openannotate_server.formats.base import describe
from openannotate_server.formats.documents import flow, runs
from tests.formats_help import label, record, write
from tests.test_page_reading import LAYOUT

# The web app shows a document with the same rules, so both are held to the same examples.
PARAGRAPHS = Path(__file__).parents[2] / "web/src/editor/document/paragraphs.json"


def block(class_id: str, text: str | None, page: int = 0, y: float = 0, **attributes: str) -> Any:
    said = {"text": text} if text else {}
    place = {"x": 10, "y": y, "w": 100, "h": 20, "page": page}
    return label("bbox", class_id, {"attributes": said | attributes}, **place)


def link(kind: str, source: Any, target: Any) -> Any:
    return label("relation", kind, source=str(source.id), target=str(target.id))


def chain(*blocks: Any) -> list[Any]:
    return [link("read_next", a, b) for a, b in pairwise(blocks)]


TABLE = (
    "<table><tr><th>Bird</th><th>Seen|heard</th></tr><tr><td>Swallow</td><td>7</td></tr></table>"
)


def paper() -> list[Any]:
    """A paper of two pages. A paragraph goes on over the page, and a note has no order."""
    header = block("page_header", "Journal of Birds")
    title = block("title", "On\nbirds", y=30)
    first = block("text", "They fly south in au-\ntumn and", y=300)
    rest = block("text", "come back.", 1, 30)
    heading = block("section_header", "Counting", 1, 60, level="2")
    items = [block("list_item", f"{n}. by ear", 1, 60 + 20 * n) for n in (1, 2)]
    caption = block("caption", "Table 1", 1, 200)
    table = block("table", TABLE, 1, 220)
    formula = block("formula", r"x = \frac{a}{b}", 1, 300)
    picture = block("picture", None, 1, 400)
    note = block("footnote", "5 * 5_000 costs $5 and $6", 0, 500)
    order = [title, first, rest, heading, *items, caption, table, formula, picture]
    links = [*chain(*order), link("goes_on", first, rest), link("describes", caption, table)]
    return [header, note, *order, *links]


def test_lines_become_paragraphs():
    """Given the examples that the web app shares, lines are joined the same way."""
    for lines, said in json.loads(PARAGRAPHS.read_text()):
        assert flow(lines) == said


def test_money_is_no_formula():
    """Given dollars, only those that stand around something like a formula make one."""
    assert list(runs("where $x$ costs $5 and $6")) == [
        ("where ", False),
        ("x", True),
        (" costs $5 and $6", False),
    ]


def test_a_document_as_markdown():
    """Given blocks with an order, they come out in it, and what has none stands at the end."""
    found = write("document_markdown", LAYOUT, record("document", *paper(), key="a/birds.pdf"))
    assert found.files == ["a/birds.md"]
    assert found.text("a/birds.md") == (
        "# On birds\n\n"
        "They fly south in autumn and come back.\n\n"
        "### Counting\n\n"
        "1. by ear\n2. by ear\n\n"
        "Table 1\n\n"
        "| Bird | Seen\\|heard |\n| --- | --- |\n| Swallow | 7 |\n\n"
        "$$\nx = \\frac{a}{b}\n$$\n\n"
        "*[Picture on page 2]*\n\n"
        "5 \\* 5\\_000 costs \\$5 and \\$6\n"
    )
    assert describe(found.warnings) == [
        "Put 1 block without a place in the order of reading at the end"
    ]


def test_headers_come_when_they_are_wanted():
    """Given the option for it, the header of a page stands before its first block."""
    found = write("document_markdown", LAYOUT, record("document", *paper()), page_edges=True)
    assert found.text("one.md").startswith("Journal of Birds\n\n# On birds")


def test_a_document_as_html():
    """Given the same blocks, browsers get elements for them, and signs of HTML are escaped."""
    said = [*paper(), block("text", "a < b", 1, 700)]
    page = write("document_html", LAYOUT, record("document", *said)).text("one.html")
    assert '<h1 data-page="1">On birds</h1>' in page
    assert '<h3 data-page="2">Counting</h3>' in page
    assert '<ol>\n<li value="1">by ear</li>\n<li value="2">by ear</li>\n</ol>' in page
    assert "<tr><th>Bird</th><th>Seen|heard</th></tr>" in page
    assert '<p class="math" data-page="2">\\[x = \\frac{a}{b}\\]</p>' in page
    assert "a &lt; b" in page and "Journal" not in page


def test_cells_over_several_columns_stay_html():
    """Given a table that Markdown has no signs for, it is written as HTML, without its styles."""
    wide = '<table style="x"><tr><td colspan="2">Birds</td></tr><tr><td>1</td><td>2</td></tr>'
    found = write("document_markdown", LAYOUT, record("document", block("table", wide)))
    assert found.text("one.md") == (
        '<table>\n<tr><td colspan="2">Birds</td></tr>\n<tr><td>1</td><td>2</td></tr>\n</table>\n'
    )


def test_every_block_as_json():
    """Given the same blocks, each has its box, page, order and text, and links join them."""
    said = json.loads(write("document_json", LAYOUT, record("document", *paper())).text("one.json"))
    blocks = {b["id"]: b for b in said["blocks"]}
    first, second = said["blocks"][1:3]
    assert (first["class"], first["page"], first["order"]) == ("text", 1, 2)
    assert (second["text"], second["box"], second["page"]) == ("come back.", [10, 30, 100, 20], 2)
    assert [b["order"] for b in said["blocks"]] == [*range(1, 11), None, None]
    [same] = [x for x in said["links"] if x["means"] == "same"]
    assert blocks[same["source"]] == first and blocks[same["target"]] == second


def test_coco_has_the_order():
    """Given blocks with an order, their boxes in COCO say their place in the document."""
    found = write("coco", LAYOUT, record("document", *paper(), page_count=2, width=400, height=600))
    boxes = json.loads(found.text("annotations/instances.json"))["annotations"]
    assert [b.get("order") for b in boxes] == [None, None, 1, 2, *range(3, 11)]


def test_what_loops_ends():
    """Given blocks that follow each other in a circle, each comes out once."""
    a, b = block("text", "a"), block("text", "b", y=50)
    loop = [*chain(a, b, a), link("goes_on", a, b), link("goes_on", b, a)]
    found = write("document_markdown", LAYOUT, record("document", a, b, *loop))
    assert found.text("one.md") == "a b\n"
