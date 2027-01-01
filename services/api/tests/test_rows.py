"""Tables as people have them: what stands between the cells, and what the columns hold."""

import io
from typing import Any

import openpyxl
import pytest

from openannotate_server.rows import BadFile, Columns, Report, candidates, read_csv, read_excel


def rows_of(content: str, **how: Any) -> tuple[list[dict], Report]:
    """Return the rows of a CSV file, and what was said about it."""
    report = Report()
    found = read_csv(io.BytesIO(content.encode()), report, **how)
    return [row for _, row in found], report


def items_of(*rows: dict, columns: dict[str, str] | None = None) -> list[dict]:
    """Return the items that rows become, where people say no more than this about their columns."""
    report = Report()
    found = Columns(columns or {}, report)
    return [c.item for c in candidates(enumerate(rows, 1), found, report)]


@pytest.mark.parametrize(
    ("content", "last"),
    [
        ("text\tlabel\nOne, two, three\tspam\nNo\tham\n", {"text": "No", "label": "ham"}),
        (
            "id|said|read\n1|Printing, in a sense, is|P\n2|To us, it|T\n",
            {"id": "2", "said": "To us, it", "read": "T"},
        ),
        (
            "Kommentar;Preis, netto\nGut;3,50\nAlt;4,20\n",
            {"Kommentar": "Alt", "Preis, netto": "4,20"},
        ),
        ('text,label\n"a; b; c; d",x\n"e; f",y\n', {"text": "e; f", "label": "y"}),
        # Quotes that only begin or end a text are part of it, and do not hold the next lines.
        (
            'label\ttext\nham\t"Sorry\nham\tHi "you"\nspam\t"No"\n',
            {"label": "spam", "text": '"No"'},
        ),
        ('text\n"So" she said, and\nfine\n', {"text": "fine"}),
        ('text\tlabel\n"two\nlines"\tspam\n', {"text": "two\nlines", "label": "spam"}),
        ('text\n"two\nlines, and more"\n', {"text": "two\nlines, and more"}),
        ("Comment,Comment\ngood,bad\n", {"Comment": "good", "Comment (2)": "bad"}),
    ],
)
def test_what_stands_between_the_cells(content, last):
    """Given signs that also stand in the texts, the one that cuts all of the rows alike counts."""
    assert rows_of(content)[0][-1] == last


@pytest.mark.parametrize(
    ("content", "is_named"),
    [
        ("tweet,sentiment\nGreat,positive\nBad,negative\nFine,positive\n", True),
        ("Kommentar;Sterne\nSehr gut;5\nNaja;3\n", True),
        (",0,1\n0,First text,3\n1,Second text,4\n", True),  # what pandas calls its columns
        ("What could we do better?\nMore light\nNothing\n", True),
        ("Say in your own words\n" + "A long answer to the question of the survey\n" * 3, True),
        ("Stocks fall as oil climbs\nThe mayor opens a bridge\nRain, wind and snow\n", False),
        ("spam,text\nspam,Win a prize\nham,See you\n", True),  # a name that says enough
        ("ham\tGo until, crazy\nham\tOk lar\nspam\tFree entry\n", False),
        ('3,"Wall St. Bears","Short-sellers"\n4,"Oil","Up again"\n', False),
        ("LJ001-0001|Printing, in|Printing\nLJ001-0002|in being|in being\n", False),
        ("cat.jpg,cat\nmy dog.jpg,dog\n", False),
        ("https://example.com/1,One\nhttps://example.com/234,Two\n", False),
    ],
)
def test_the_first_row_names_the_columns_or_is_one_of_the_rows(content, is_named):
    """Given a table, its first row is data when it is like those below it, unless people say it."""
    rows, report = rows_of(content)
    lines = content.count("\n")
    assert (report.first_row, len(rows)) == (("names", lines - 1) if is_named else ("data", lines))
    assert is_named or next(iter(rows[0])) == "Column 1"
    other, _ = rows_of(content, first_row="data" if is_named else "names")
    assert len(other) == (lines if is_named else lines - 1)


def test_a_sheet_without_names():
    """Given a workbook that begins with a row of data, none is lost, and rows keep their number."""
    book = openpyxl.Workbook()
    for row in (["Great hotel", 5], ["Bad service", 1]):
        book.active.append(row)
    file = io.BytesIO()
    book.save(file)
    report = Report()
    rows = list(read_excel(io.BytesIO(file.getvalue()), report))
    assert rows[0] == (1, {"Column 1": "Great hotel", "Column 2": 5})
    assert rows[1][0] == 2 and report.first_row == "data"


@pytest.mark.parametrize(
    ("row", "content"),
    [
        ({"id": "7", "title": "On maps", "abstract": "We show a new way to draw."}, "abstract"),
        ({"nr": "1", "レビュー": "とても良い商品です"}, "レビュー"),
        ({"Bemerkung": "gut"}, "Bemerkung"),
        ({"Kommentar": "Sehr gut", "Sterne": "5", "Kategorie": None}, "Kommentar"),
        ({"sku": "A1", "picture_link": "https://example.com/a.jpg"}, "picture_link"),
    ],
)
def test_columns_with_names_of_their_own(row, content):
    """Given no name that is known, addresses of files or the most words are what people label."""
    (item,) = items_of(row)
    assert (item.get("content") or {}).get("text", item.get("uri")) == row[content]


def test_a_document_is_no_table():
    """Given JSON with lists inside, no name in it is taken for a text."""
    with pytest.raises(BadFile, match="None of the columns"):
        items_of({"version": "v2.0", "data": [{"title": "Oxygen"}]})


@pytest.mark.parametrize(
    ("rows", "tags"),
    [
        ([{"text": "a", "label": "spam"}, {"text": "b", "label": "ham"}], [["spam"], ["ham"]]),
        ([{"text": "a", "label": 1, "label_text": "World, Asia"}], [["World, Asia"]]),
        ([{"text": "a", "labels": ["joy", "love"]}], [["joy", "love"]]),
        ([{"text": "a", "Airline Sentiment": "neutral"}], [["neutral"]]),
        ([{"text": "a", "sentiment": "0.34"}], [[]]),
        ([{"text": "a", "labels": [0, 0, 3]}], [[]]),  # one for each word
        ([{"text": f"{n}", "category": f"c{n}"} for n in range(30)], [[]] * 30),
        ([{"text": "a", "label": "x", "tags": "b, c"}], [["b", "c"]]),
    ],
)
def test_the_class_of_a_row_becomes_a_tag(rows, tags):
    """Given a column with a class for each row, items are tagged with it, and keep the column."""
    items = items_of(*rows)
    assert [i["tags"] for i in items] == tags
    column = next(c for c in rows[0] if c not in ("text", "tags"))
    assert items[0]["metadata"][column] == rows[0][column]


TURNS = [
    {
        "dialogueId": 1,
        "Speaker": "Kim",
        "message": "My order is late",
        "at": "9:00",
        "shop": "Lyon",
    },
    {"dialogueId": 1, "Speaker": "agent", "message": "Let me look", "at": "9:01", "shop": "Lyon"},
    {"dialogueId": 2, "Speaker": "assistant", "message": "Hello", "at": "9:01", "shop": "Oslo"},
    {"dialogueId": 1, "Speaker": "Kim", "message": "Thanks", "at": "9:02", "shop": "Lyon"},
]


@pytest.mark.parametrize("is_sorted", [True, False])
def test_messages_of_one_conversation_are_one_chat(is_sorted):
    """Given a row for each message, conversations are items, also when their rows are mixed."""
    rows = sorted(TURNS, key=lambda r: r["dialogueId"]) if is_sorted else TURNS
    first, second = items_of(*rows)
    assert (first["key"], first["metadata"]) == ("1", {"shop": "Lyon"})
    said = [(m["role"], m.get("name"), m["content"]) for m in first["content"]["messages"]]
    assert said == [
        ("user", "Kim", "My order is late"),
        ("assistant", "agent", "Let me look"),
        ("user", "Kim", "Thanks"),
    ]
    assert first["content"]["messages"][1]["metadata"] == {"at": "9:01"}
    assert second["content"]["messages"][0]["role"] == "assistant"
    apart = items_of(*rows, columns={"conversation": ""})
    assert len(apart) == 4 and apart[0]["content"] == {"text": "My order is late"}


@pytest.mark.parametrize(
    ("column", "cell", "rubric"),
    [
        # As in HealthBench.
        (
            "rubrics",
            [
                {"criterion": "Says to call for help", "points": 10, "tags": ["axis:accuracy"]},
                {"criterion": "Names a wrong dose", "points": -8, "tags": []},
            ],
            [
                {
                    "id": "c1",
                    "criterion": "Says to call for help",
                    "points": 10,
                    "tags": ["axis:accuracy"],
                },
                {"id": "c2", "criterion": "Names a wrong dose", "points": -8},
            ],
        ),
        # As in Rubrics as Rewards, in a cell of a table.
        (
            "rubric",
            '[{"title": "First test", "description": "Names an ultrasound", "weight": 5}]',
            [
                {
                    "id": "c1",
                    "criterion": "First test",
                    "description": "Names an ultrasound",
                    "points": 5,
                }
            ],
        ),
        ("criteria", ["Is polite"], [{"id": "c1", "criterion": "Is polite"}]),
    ],
)
def test_the_criteria_for_a_prompt_come_with_it(column, cell, rubric):
    """Given a prompt with what answers to it are judged by, the chat has these criteria."""
    [item] = items_of({"prompt": "My baby has a fever", column: cell})
    assert item["content"]["rubric"] == rubric
    assert column not in item["metadata"]


def test_a_rubric_in_words_stays_a_fact_about_the_item():
    """Given a rubric that is one text, nobody can answer its criteria one by one."""
    [item] = items_of({"prompt": "Why is the sky blue?", "rubric": "5 for a full answer, else 1"})
    assert "rubric" not in item["content"]
    assert item["metadata"] == {"rubric": "5 for a full answer, else 1"}
