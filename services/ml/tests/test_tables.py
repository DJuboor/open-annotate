"""Where the rows and columns of a table lie: what a model wrote, laid over the words of a page."""

import numpy as np
import pytest

from openannotate_ml.tables import Drawn, Placed, grid_in, placed

HIGH = 10  # of a line of text
WIDE = 5  # of a letter
SIZE = (200, 100)


def page(*lines):
    """Return the words of lines. Each line is its height and its texts with where they begin."""
    return [
        Placed(text, x, y, x + WIDE * len(text), y + HIGH)
        for y, words in lines
        for x, text in words.items()
    ]


def table(said, words, lines=(), *, texts=False):
    """Lay a table over a page. Lines are drawn from x0, y0 to x1, y1."""
    picture = np.full((SIZE[1] * 2, SIZE[0] * 2), 250, np.uint8)
    for x0, y0, x1, y1 in lines:
        picture[y0 * 2 : y1 * 2 + 1, x0 * 2 : x1 * 2 + 1] = 0
    return placed(grid_in(said), words, SIZE, Drawn(picture, 2), texts)


def spans(found):
    return {(c["row"], c["column"]): (c["row_span"], c["column_span"]) for c in found["cells"]}


def headers(found):
    return {(c["row"], c["column"]): c["header"] for c in found["cells"] if c["header"]}


def test_lines_lie_between_the_words_they_separate():
    """Given columns of different width and a cell of two lines, lines are in the middle of gaps."""
    said = "<fcel>Bird<fcel>Seen<nl><fcel>Swallow of the barn<fcel>7<nl><fcel>Crow<fcel>12<nl>"
    words = page(
        (0, {0: "Bird", 100: "Seen"}),
        (20, {0: "Swallow", 40: "of", 55: "the", 110: "7"}),
        (32, {0: "barn"}),
        (62, {0: "Crow", 105: "12"}),
    )
    found = table(said, words)
    assert found["row_lines"] == [15, 52]
    assert found["column_lines"] == [85]


def test_words_that_were_read_wrong_change_nothing():
    """Given words with wrong letters, rows are found, and the text of the model stays."""
    said = "<fcel>Blackbird<fcel>10.5<nl><fcel>Woodpecker<fcel>11.5<nl><fcel>Nuthatch<fcel>12.5<nl>"
    words = page(
        (0, {0: "B1ackbird", 100: "1O.5"}),
        (20, {0: "Woodpccker", 100: "11.5"}),
        (40, {0: "Nuthatcb", 100: "l2.5"}),
    )
    found = table(said, words)
    assert (found["row_lines"], found["column_lines"]) == ([15, 35], [75])
    assert found["cells"][0]["text"] == "Blackbird"
    assert table(said, words, texts=True)["cells"][0]["text"] == "B1ackbird"


def test_cells_say_what_the_file_says_unless_it_has_the_wrong_signs():
    """Given a file that holds other characters for signs, those the model read are taken."""
    told = {
        "20.25": "-0.25",  # the file shows a minus and holds a 2
        "3.660.1b": r"$3.6 \pm 0.1^{b}$",
        "PvuII": "Pvull",
        "46 birds": "6 birds",
        "1,5 \u00b5m": r"1.5 $\mu m$",
        "": "yes",
    }
    said = "".join(f"<fcel>{read}<nl>" for read in told.values())
    words = page(*((15 * n, {0: there}) for n, there in enumerate(told) if there))
    cells = table(said, words, texts=True)["cells"]
    assert [cell["text"] for cell in cells] == [
        *("-0.25", r"$3.6 \pm 0.1^{b}$", "PvuII", "46 birds", "1,5 \u00b5m", "yes")
    ]


def test_what_has_no_words_shares_the_space():
    """Given an empty column, it gets a part of the gap. Without any word all parts are equal."""
    said = "<fcel>a1<ecel><fcel>c1<nl><fcel>a2<ecel><fcel>c2<nl>"
    words = page((0, {0: "a1", 100: "c1"}), (20, {0: "a2", 100: "c2"}))
    assert table(said, words)["column_lines"] == [40, 70]
    assert table(said, []) == table(said, []) | {
        "row_lines": [50],
        "column_lines": [pytest.approx(66.67), pytest.approx(133.33)],
    }


def test_a_line_does_not_go_through_a_title_below_a_high_word():
    """Given a word with an exponent that reaches into the row above, the line cuts neither much."""
    said = "<fcel>a1<fcel>b1<nl><fcel>Birds<lcel><nl><fcel>a3<fcel>b3<nl>"
    words = page((0, {0: "a1", 100: "b1"}), (16, {0: "Birds"}), (28, {0: "a3"}))
    words.append(Placed("b3", 100, 24, 110, 38))
    assert table(said, words)["row_lines"] == [13, 25]


def test_a_drawn_line_is_taken():
    """Given lines that are drawn beside the middle of a gap, the lines of the table are on them."""
    said = "<fcel>a1<fcel>b1<nl><fcel>a2<fcel>b2<nl><fcel>a3<fcel>b3<nl>"
    words = page(*((20 * n, {0: f"a{n + 1}", 100: f"b{n + 1}"}) for n in range(3)))
    found = table(said, words, [(0, 18, 199, 18), (92, 0, 92, 99)])
    assert found["row_lines"] == [pytest.approx(18, abs=0.5), 35]
    assert found["column_lines"] == [pytest.approx(92, abs=0.5)]


def test_titles_of_several_columns_make_headers_of_two_rows():
    """Given a title over two columns, the row below it is a header too, and names go down to it."""
    said = "<fcel>Bird<fcel>Seen<lcel><nl><ecel><fcel>May<fcel>June<nl><fcel>Crow<fcel>1<fcel>2<nl>"
    words = page(
        (0, {0: "Bird", 110: "Seen"}),
        (20, {90: "May", 140: "June"}),
        (40, {0: "Crow", 90: "1", 140: "2"}),
    )
    found = table(said, words)
    assert spans(found)[0, 0] == (2, 1) and spans(found)[0, 1] == (1, 2)
    assert headers(found) == dict.fromkeys([(0, 0), (0, 1), (1, 1), (1, 2)], "column")
    assert found["column_lines"] == [55, pytest.approx(122.5)]


def test_a_title_between_rows_goes_through_the_table():
    """Given a text alone in its row, it is the title of the rows below, whatever is drawn there."""
    said = "<fcel>Bird<fcel>Seen<nl><fcel>Forest<ecel><nl><fcel>Crow<fcel>1<nl><fcel>Jay<fcel>2<nl>"
    words = page(
        (0, {0: "Bird", 100: "Seen"}),
        (20, {0: "Forest"}),
        (40, {0: "Crow", 100: "1"}),
        (60, {0: "Jay", 100: "2"}),
    )
    found = table(said, words, [(0, 35, 199, 35)])
    assert spans(found)[1, 0] == (1, 2)
    assert headers(found) == {(0, 0): "column", (0, 1): "column", (1, 0): "row"}


def test_headers_end_at_a_line_from_side_to_side():
    """Given a line below the second row only, both rows above it are headers."""
    said = (
        "<fcel>Bird<fcel>Seen<nl><fcel>name<fcel>times<nl><fcel>Crow<fcel>1<nl><fcel>Jay<fcel>2<nl>"
    )
    words = page(
        *(
            (20 * n, {0: a, 100: b})
            for n, (a, b) in enumerate(
                [("Bird", "Seen"), ("name", "times"), ("Crow", "1"), ("Jay", "2")]
            )
        )
    )
    assert len(headers(table(said, words, [(0, 35, 199, 35)]))) == 4
    assert len(headers(table(said, words))) == 2


def test_marks_that_do_not_fit_together_still_make_a_table():
    """Given a short row and a mark with nothing to belong to, every place has one cell."""
    found = grid_in("<fcel>a<fcel>b<lcel><nl><fcel>c<nl><xcel><ucel><fcel>d<nl>")
    places = [
        (cell.row + i, cell.column + j)
        for cell in found.cells
        for i in range(cell.row_span)
        for j in range(cell.column_span)
    ]
    assert sorted(places) == [(r, c) for r in range(3) for c in range(3)]
    assert grid_in("no table") is None
