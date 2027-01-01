"""Tables in documents: what a table is, how alike two are, and the files that hold them."""

import csv
import io
import json

import openpyxl
import pytest

from openannotate_server.agreement import compare
from openannotate_server.formats.base import Source
from openannotate_server.formats.recognize import recognize
from openannotate_server.labels import Kind, LabelSchema, parse_payload, reason
from tests.formats_help import fitted, given, label, read, record, write

SCHEMA = {
    "classes": [{"id": "items", "name": "Line items", "color": "#000000", "kinds": ["table"]}],
    "relations": [
        {"id": "goes_on", "name": "Goes on in", "source": ["items"], "target": ["items"]}
    ],
}


def cell(row, column, text=None, header=None, down=1, across=1):
    about = {"row": row, "column": column, "row_span": down, "column_span": across}
    return about | {k: v for k, v in {"header": header, "text": text}.items() if v is not None}


# 2026 over two columns, a line that is a heading of the rows below it, and an empty cell.
CELLS = [
    cell(0, 0, "Part & kind", "column", down=2),
    cell(0, 1, "2026", "column", across=2),
    cell(1, 1, "May", "column"),
    cell(1, 2, "June", "column"),
    cell(2, 0, "Screws", "row", across=3),
    cell(3, 0, "M4 <10 mm>\nzinc"),
    cell(3, 1, "1,250.00"),
    cell(3, 2),
]
TABLE = {
    "page": 1,
    "x": 50,
    "y": 100,
    "w": 300,
    "h": 80,
    "row_lines": [20, 40, 60],
    "column_lines": [120, 200],
    "cells": CELLS,
}


def grid(*rows, **more):
    """Return a table without merged cells that says these texts."""
    cells = [cell(i, j, text) for i, row in enumerate(rows) for j, text in enumerate(row)]
    lines = [10 * i for i in range(1, len(rows))], [10 * i for i in range(1, len(rows[0]))]
    place = {"x": 0, "y": 0, "w": 10 * len(rows[0]), "h": 10 * len(rows)}
    return place | {"row_lines": lines[0], "column_lines": lines[1], "cells": cells} | more


@pytest.mark.parametrize(
    ("change", "problem"),
    [
        ({"cells": CELLS[:-1]}, "no cell covers row 4, column 3"),
        ({"cells": [*CELLS, cell(1, 2)]}, "the cell at row 2, column 3 lies over another one"),
        ({"cells": [*CELLS, cell(4, 0)]}, "the cell at row 5, column 1 goes beyond the table"),
        ({"row_lines": [20, 60, 40]}, "the lines between its rows are not in order"),
        ({"column_lines": [120, 300]}, "the lines between its columns are not in order"),
    ],
)
def test_every_place_of_a_table_belongs_to_one_cell(change, problem):
    """Given a table, it is taken, and one with a hole, an overlap or a line outside is refused."""
    parse_payload(Kind.TABLE, TABLE)
    with pytest.raises(ValueError) as caught:
        parse_payload(Kind.TABLE, TABLE | change)
    assert problem in reason(caught.value)


def test_tables_agree_in_structure_and_in_texts():
    """Given a table of 2 by 2, somebody who forgot its last row, and who misread one of four.

    Without a row, 2 * 2 of 4 + 2 places are alike in both. A text that is half the same costs an
    eighth of the texts, which count for half. A table elsewhere on the page is another one.
    """
    schema = LabelSchema.model_validate(SCHEMA)

    def score(a, b):
        sets = [[{"id": "1", "class_id": "items", "kind": "table", "data": d}] for d in (a, b)]
        return compare(*sets, schema)

    whole = grid(["a", "b"], ["cd", "e"])
    assert score(whole, whole) == 1
    assert score(whole, grid(["a", "b"])) == pytest.approx(2 / 3)
    assert score(whole, grid(["a", "b"], ["cx", "e"])) == pytest.approx((1 + 3.5 / 4) / 2)
    assert score(whole, grid([None, None], [None, None])) == 1  # a model that finds only lines
    assert score(whole, whole | {"x": 15}) == score(whole, whole | {"page": 3}) == 0


def both():
    """Return a document with a turned table that goes on in an upright one, and a picture."""
    turned = TABLE | {"page": 0, "r": 90}
    first, second = label("table", "items", **turned), label("table", "items", **TABLE)
    joins = label("relation", "goes_on", source=str(first.id), target=str(second.id))
    about = {"width": 612, "height": 792}
    return (
        record("document", first, second, joins, key="a/invoice.pdf", page_count=2, **about),
        record("image", label("table", "items", **grid(["1", "2"])), key="scan.png", **about),
    )


def test_tables_go_out_as_html_csv_and_json_and_come_back_equal():
    """Given tables with merged cells, headers, a turn and signs of HTML, the HTML reads back the
    same. CSV has the text of a merged cell once, and JSON where each cell is on the page."""
    document, picture = both()
    out = write("html_tables", SCHEMA, document, picture)
    page = out.text("html/a/invoice.pdf.html")
    assert '<th colspan="2" scope="col">2026</th>' in page
    assert '<th colspan="3" scope="row">Screws</th>' in page
    rows = list(csv.reader(io.StringIO(out.text("csv/a/invoice.pdf-2.csv"))))
    assert rows == [
        ["Part & kind", "2026", ""],
        ["", "May", "June"],
        ["Screws", "", ""],
        ["M4 <10 mm>\nzinc", "1,250.00", ""],
    ]
    first, second, _ = out.lines("tables.jsonl")
    assert first["joins"] == [{"relation": "goes_on", "table": second["table"]}]
    assert second["cells"][1]["box"] == [170, 100, 180, 20]
    # Turned by a quarter around (200, 140), what was the top left is the top right.
    assert first["cells"][0]["corners"][0] == [240, -10]
    assert recognize(Source(out.zipped, "export.zip")).id == "html_tables"
    back = {item.key: item for item in read("html_tables", out.zipped, "export.zip")[0]}
    assert fitted(back["a/invoice.pdf"], SCHEMA) == given(document, SCHEMA)[:2]
    assert fitted(back["scan.png"], SCHEMA) == given(picture, SCHEMA)


def test_html_from_elsewhere_gets_a_place_to_start_from():
    """Given a table as people write HTML, with a cell down to the end, a row that is too short and
    a table in a cell, every place has a cell, and its lines are shares of the picture."""
    html = """<table><thead><tr><th>Name<th colspan=2>Size</thead>
      <tr><td rowspan=0>Bolt<td>4<td>5<tr><td>6<br>7 <table><tr><td>x</table></table>"""
    [item], warnings = read("html_tables", html, "one.html")
    data = item.labels[0].data
    assert (item.key, item.relative) == ("one", True)
    assert data["column_lines"] == pytest.approx([1 / 3, 2 / 3])
    found = [[c.get(k) for k in ("row", "column", "text", "header")] for c in data["cells"]]
    assert found == [
        [0, 0, "Name", "column"],
        [0, 1, "Size", "column"],
        [1, 0, "Bolt", None],
        [1, 1, "4", None],
        [1, 2, "5", None],
        [2, 1, "6\n7 x", None],
        [2, 2, None, None],
    ]
    assert [c["row_span"] for c in data["cells"][:3]] == [1, 1, 2]
    assert list(warnings) == [
        "The file has no place for {n tables}. Such a table covers the whole picture or the first "
        "page, to be pulled to where it is"
    ]


def test_the_parts_of_tables_come_back_from_coco():
    """Given a table, its rows, columns, header, heading and merged cells are boxes in the classes
    of PubTables-1M, and it reads back the same but for the texts and where a turned one was."""
    document, _ = both()
    out = write("pubtables", SCHEMA, document)
    content = json.loads(out.text("annotations/instances.json"))
    names = {c["id"]: c["name"] for c in content["categories"]}
    boxes = [(names[a["category_id"]], a["bbox"]) for a in content["annotations"]]
    assert [name for name, _ in boxes].count("table row") == 4
    assert ("table column header", [50, 100, 300, 40]) in boxes
    assert ("table projected row header", [50, 140, 300, 20]) in boxes
    assert ("table spanning cell", [170, 100, 180, 20]) in boxes
    assert recognize(Source(out.zipped, "export.zip")).id == "pubtables"
    [item], _ = read("pubtables", out.zipped, "export.zip")
    silent = TABLE | {"cells": [{k: v for k, v in c.items() if k != "text"} for c in CELLS]}
    expected = record("document", label("table", "items", **silent))
    assert fitted(item, SCHEMA) == given(expected, SCHEMA)
    assert set(out.warnings) >= {
        "Left out {n relations}, which this format has no place for",
        "Left out {n tables} that are turned, as boxes are not",
        "The texts of {n tables} are not in this format",
    }


def test_pubtables_is_read_as_it_is_published():
    """Given a picture of a table in Pascal VOC and an article in JSON, both become tables."""
    parts = [
        ("table", 5, 5, 105, 45),
        ("table row", 5, 5, 105, 19),
        ("table row", 5, 21, 105, 45),
        ("table column", 5, 5, 50, 45),
        ("table column", 50, 5, 105, 45),
        ("table column header", 5, 5, 105, 19),
        ("table spanning cell", 5, 5, 105, 19),
    ]
    sides = ("xmin", "ymin", "xmax", "ymax")
    objects = "".join(
        f"<object><name>{name}</name><bndbox>"
        + "".join(f"<{k}>{v}</{k}>" for k, v in zip(sides, box, strict=True))
        + "</bndbox></object>"
        for name, *box in parts
    )
    xml = f"<annotation><filename>PMC1_table_0.jpg</filename>{objects}</annotation>"
    [item], _ = read("pubtables", xml, "PMC1_table_0.xml")
    data = item.labels[0].data
    assert (item.key, data["row_lines"], data["column_lines"]) == ("PMC1_table_0.jpg", [15], [45])
    assert [(c["row"], c["column"], c.get("header")) for c in data["cells"]] == [
        (0, 0, "column"),
        (1, 0, None),
        (1, 1, None),
    ]
    table = {
        "pdf_file_name": "one.pdf",
        "pdf_page_index": 3,
        "pdf_table_bbox": [5, 5, 105, 45],
        "rows": [{"pdf_row_bbox": [5, 5, 105, 19]}, {"pdf_row_bbox": [5, 21, 105, 45]}],
        "columns": [{"pdf_column_bbox": [5, 5, 105, 45]}],
        "cells": [
            {
                "row_nums": [0],
                "column_nums": [0],
                "pdf_text_content": "Age ",
                "is_column_header": 1,
            },
            {"row_nums": [1], "column_nums": [0], "pdf_text_content": "7"},
        ],
    }
    [item], _ = read("pubtables", json.dumps([table]), "PMC1_tables.json")
    data = item.labels[0].data
    assert (item.key, data["page"]) == ("one.pdf", 3)
    assert [(c.get("text"), c.get("header")) for c in data["cells"]] == [
        ("Age", "column"),
        ("7", None),
    ]


def test_a_workbook_has_a_sheet_with_the_rows_of_tables():
    """Given an invoice with a table, its rows are in a sheet of answers.xlsx, and formats for boxes
    keep the box around it and say so."""
    document, _ = both()
    out = write("classification", SCHEMA, document)
    sheet = openpyxl.load_workbook(out.folder / "answers.xlsx")["Tables"]
    rows = [[c for c in row if c is not None] for row in sheet.iter_rows(values_only=True)]
    assert rows[0][:2] == ["Key", "Where"]
    assert rows[1] == ["a/invoice.pdf", "Page 1", "Line items", 1, "Yes", "Part & kind", 2026]
    assert rows[8][1:] == ["Page 2", "Line items", 4, "M4 <10 mm>\nzinc", "1,250.00"]
    for name in ("coco", "csv"):
        out = write(name, SCHEMA, document)
        assert any("the box around {n tables}" in w for w in out.warnings), name
