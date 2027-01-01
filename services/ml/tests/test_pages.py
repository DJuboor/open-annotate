"""Reading pages: their blocks, what belongs together, and the text inside them."""

import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from itertools import pairwise

import pypdfium2
import pypdfium2.raw as pdfium
import pytest
from PIL import Image

from openannotate_ml import app, media
from openannotate_ml.layout import Block
from openannotate_ml.ocr import Line, Word, _words_in
from openannotate_ml.reading import Crop, Read, RemoteReader, as_text, read_as, sureness_of

LINE = 20  # points from one line to the next


def pdf_of(path, *pages, turned=0):
    """Write a PDF with lines of text, the first at 100 points from the top, at 50 from the left."""
    document = pypdfium2.PdfDocument.new()
    for lines in pages:
        page = document.new_page(400, 600)
        for n, text in enumerate(lines):
            letters = pdfium.FPDFPageObj_NewTextObj(document, b"Helvetica", 12)
            wide = (pdfium.FPDF_WCHAR * (len(text) + 1))(*map(ord, text), 0)
            pdfium.FPDFText_SetText(letters, wide)
            pdfium.FPDFPageObj_Transform(letters, 1, 0, 0, 1, 50, 600 - 100 - n * LINE)
            pdfium.FPDFPage_InsertObject(page, letters)
        pdfium.FPDFPage_GenerateContent(page)
        page.set_rotation(turned)
    document.save(path)


@pytest.fixture
def paper(files):
    """A paper of two pages as an item. Its second paragraph goes on over the page."""
    pdf_of(
        files.folder / "a.pdf",
        ["On birds", "Birds fly south in autumn and", "return in spring. They", "Figure 1", "7"],
        ["build nests in trees.", "x = 2"],
    )
    url = files.url("a.pdf")
    return {"id": "a", "modality": "document", "media_type": "application/pdf", "url": url}


PAGES = [
    [
        ("doc_title", 0, 1),
        ("text", 1, 2),
        ("figure_title", 3, 1),
        ("image", 4, 3),
        ("number", 4, 1),
    ],
    [("text", 0, 1), ("display_formula", 1, 1)],
]


@pytest.fixture
def server(start, monkeypatch):
    """The model server with a layout model that knows the paper, and a reader that says hello."""
    pages = iter(PAGES * 2)

    class Layout:
        def __init__(self, *_):
            pass

        def __call__(self, image, min_confidence):
            scale = image.width / 400
            return [
                Block(
                    name, (40 * scale, (88 + n * LINE) * scale, 250 * scale, high * 16 * scale), 0.9
                )
                for name, n, high in next(pages)
            ]

    class Reader:
        def __init__(self, *_):
            pass

        def __call__(self, crops):
            return [Read(f"{crop.what} {crop.image.width}", 0.5) for crop in crops]

    monkeypatch.setattr(app, "Layout", Layout)
    monkeypatch.setattr(app, "LocalReader", Reader)
    return start


def ask(client, **request):
    response = client.post("/predict", json=request)
    assert response.status_code == 200, response.text
    return response.json()


def test_blocks_come_in_order_with_the_text_of_the_file(server, paper):
    """Given a PDF with text, each block has it, and relations say how the blocks follow."""
    found = ask(server(), task="layout", item=paper)
    texts = {label["id"]: label["attributes"].get("text") for label in found["labels"]}
    assert texts == {
        "0-0": "On birds",
        "0-1": "Birds fly south in autumn and\nreturn in spring. They",
        "0-2": "Figure 1",
        "0-3": None,
        "0-4": "7",
        "1-0": "build nests in trees.",
        "1-1": None,  # a formula is read, because the file has only its letters
    }
    place = found["labels"][0]["data"]
    assert place == pytest.approx({"x": 40, "y": 88, "w": 250, "h": 16, "page": 0}, abs=0.3)
    links = {(r["means"], r["source"], r["target"]) for r in found["relations"]}
    chain = ["0-0", "0-1", "0-2", "0-3", "1-0", "1-1"]  # the page number is not part of it
    assert links == {("order", a, b) for a, b in pairwise(chain)} | {("describes", "0-2", "0-3")}


def test_text_is_found_on_a_page_that_lies_on_its_side(tmp_path):
    """Given a page that is shown turned, places are those of the page as it is shown."""
    pdf_of(tmp_path / "a.pdf", ["sideways"], turned=90)
    # Turned clockwise, what was 100 points from the top is 100 from the right.
    assert media.text_in(tmp_path / "a.pdf", 0, [(480, 40, 40, 200), (0, 0, 200, 400)]) == [
        "sideways",
        "",
    ]


def block(id_, n, **more):
    return {"id": id_, "x": 40, "y": 88 + n * LINE, "w": 250, "h": 16, "page": 0, **more}


def test_blocks_are_read_by_the_model_for_that(server, paper):
    """Given a server with a reader, each block comes back with its id and what is written in it."""
    client = server(models={"read": "paddleocr-vl-1.8"})
    able = {c["task"]: c for c in client.get("/capabilities").json()["capabilities"]}
    assert able["read"]["model"] == "paddleocr-vl-1.8"
    assert {"id": "doc_title", "name": "Title"}.items() <= able["layout"]["classes"][0].items()
    blocks = [block("a", 1), block("b", 2, holds="table")]
    found = ask(client, task="read", item=paper, prompt={"blocks": blocks})["labels"]
    said = [(x["id"], x["attributes"]["text"].split()[0], x["confidence"]) for x in found]
    assert said == [("a", "text", 0.5), ("b", "table", 0.5)]


def test_a_table_is_read_with_its_lines(server, paper, monkeypatch):
    """Given a table to read as a label of its kind, its lines lie between the words of the file."""

    class Reader:
        def __init__(self, *_):
            pass

        def __call__(self, crops):
            said = "<fcel>On birds<lcel><nl><fcel>Birds<fcel>fly south in autumn and<nl>"
            return [read_as(said, crop.what, 0.5) for crop in crops]

    monkeypatch.setattr(app, "LocalReader", Reader)
    client = server(models={"read": "paddleocr-vl-1.8"})
    blocks = [{**block("a", 0, holds="table", kind="table"), "h": 36}, block("b", 3)]
    [table, other] = ask(client, task="read", item=paper, prompt={"blocks": blocks})["labels"]
    assert (table["id"], table["kind"], other["kind"]) == ("a", "table", "bbox")
    data = table["data"]
    assert {k: data[k] for k in ("x", "y", "w", "h", "page")} == {
        **{"x": 40, "y": 88, "w": 250, "h": 36, "page": 0}
    }
    assert [(c["row"], c["column"], c["text"]) for c in data["cells"]] == [
        (0, 0, "On birds"),
        (1, 0, "Birds"),
        (1, 1, "fly south in autumn and"),
    ]
    # The second line begins 20 points below the first, and "Birds" is about 27 points wide.
    assert data["row_lines"] == [pytest.approx(18, abs=3)]
    assert data["column_lines"] == [pytest.approx(38, abs=3)]


def test_without_a_reader_lines_are_read_and_tables_are_not(server, paper):
    """Given a server without one, the text recognition reads what is no table."""
    client = server()
    able = {c["task"]: c for c in client.get("/capabilities").json()["capabilities"]}
    assert able["read"]["model"] == "pp-ocr"
    blocks = [block("a", 0), block("b", 1, holds="table")]
    found = ask(client, task="read", item=paper, prompt={"blocks": blocks})["labels"]
    assert [(x["id"], x["attributes"]["text"]) for x in found] == [("a", "On birds")]


def test_words_have_places_of_their_own(server, paper):
    """Given a request for words, text recognition returns each with the box around it."""
    prompt = {"words": True, "page": 0}
    found = ask(server(), task="ocr", item=paper, prompt=prompt)["labels"]
    first, second = found[:2]
    assert [x["attributes"] for x in (first, second)] == [{"text": "On"}, {"text": "birds"}]
    assert first["data"]["x"] + first["data"]["w"] <= second["data"]["x"]
    assert first["data"]["page"] == 0


def test_letters_of_chinese_are_words_that_follow_without_a_space():
    """Given a line of two scripts, words end at spaces, and each Chinese letter is one."""
    letters = [(c, 0.9, [[n, 0], [n + 1, 0], [n + 1, 1], [n, 1]]) for n, c in enumerate("ab中文cd")]
    found = list(_words_in("ab 中文cd", letters))
    assert [(w.text, w.is_joined) for w in found] == [
        ("ab", False),
        ("中", False),
        ("文", True),
        ("cd", True),
    ]
    assert isinstance(found[0], Word) and isinstance(found[0], Line)


def test_a_table_becomes_html():
    """Given the marks of a model for cells, those that span others say so, and text is escaped."""
    said = "<fcel>Year<fcel>Birds<lcel><nl><ucel><fcel>a<b<ecel><nl>"
    assert read_as(said, "table", 1).text == (
        '<table>\n<tr><td rowspan="2">Year</td><td colspan="2">Birds</td></tr>\n'
        "<tr><td>a&lt;b</td><td></td></tr>\n</table>"
    )


def test_formulas_lose_their_marks():
    """Given LaTeX in the marks of a model, a formula is bare, and in a sentence in dollars."""
    assert as_text(r"\[ x^2 \]", "formula") == "x^2"
    assert as_text(r"where \( x \) is", "text") == "where $x$ is"


def test_one_unsure_word_makes_a_text_unsure():
    """Given the log-probabilities of a text, the worst part of it counts."""
    assert sureness_of([0.0] * 50) == 1
    assert sureness_of([0.0] * 50 + [-4.0] + [0.0] * 50) < 0.4


def test_a_reader_on_another_server(paper):
    """Given a server with the OpenAI chat API, it is asked with the picture of each block."""
    asked = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self._say({"data": [{"id": "reader"}]})

        def do_POST(self):
            asked.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
            tokens = [{"token": "hi", "logprob": 0.0}]
            self._say(
                {"choices": [{"message": {"content": "hi"}, "logprobs": {"content": tokens}}]}
            )

        def _say(self, answer):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(answer).encode())

        def log_message(self, *_):
            pass

    web = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=web.serve_forever, daemon=True).start()
    reader = RemoteReader(f"http://127.0.0.1:{web.server_port}/v1")
    assert reader([Crop(Image.new("RGB", (40, 20)), "table")]) == [Read("hi", 1)]
    web.shutdown()
    [request] = asked
    picture, question = request["messages"][0]["content"]
    assert request["model"] == "reader" and question["text"] == "Table Recognition:"
    assert picture["image_url"]["url"].startswith("data:image/png;base64,")
