"""Answers in tables: what spreadsheets, scripts, models and contests write about each item."""

import csv
import io
import json

import openpyxl
import pytest

from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import Source
from tests.formats_help import answer, fitted, given, read, record, write
from tests.test_moving import packed


def table(*rows: str, sign: str = ",") -> str:
    """Return a table of rows whose cells have a | between them here."""
    out = io.StringIO()
    csv.writer(out, delimiter=sign, lineterminator="\n").writerows(r.split("|") for r in rows)
    return out.getvalue()


def lines(*rows: dict) -> str:
    return "".join(json.dumps(row) + "\n" for row in rows)


def said(content: str | bytes, name: str = "labels.csv") -> dict[str, dict]:
    """Return the answers of each item by the name of the question."""
    items, _ = read("classification", content, name)
    return {i.key: {x.class_name: x.data["value"] for x in i.labels} for i in items}


CASES = {
    "a class for each file": (
        table("file_name|label", "1.jpg|cat", "2.jpg|"),
        {"1.jpg": {"label": "cat"}, "2.jpg": {}},
    ),
    "ids without an ending, as in contests": (
        table("id|breed", "0a1|pug", "0b2|collie"),
        {"0a1": {"breed": "pug"}, "0b2": {"breed": "collie"}},
    ),
    "a column for each class": (
        table("image_id|rust|scab", "T_0|1|0", "T_1|0|1", "T_2|1.0|0.0"),
        {"T_0": {"label": "rust"}, "T_1": {"label": "scab"}, "T_2": {"label": "rust"}},
    ),
    "several classes at once, and none": (
        table("image|Bald|Smiling", "1.jpg|1|1", "2.jpg|-1|1", "3.jpg|-1|-1"),
        {"1.jpg": {"label": ["Bald", "Smiling"]}, "2.jpg": {"label": "Smiling"}, "3.jpg": {}},
    ),
    "several names in one cell": (
        table("Image Index|Finding Labels|View", "1.png|Mass (left);Hernia|PA", "2.png|Hernia|AP"),
        {
            "1.png": {"Finding Labels": ["Mass (left)", "Hernia"]},
            "2.png": {"Finding Labels": "Hernia"},
        },
    ),
    "names with spaces between them, which come again": (
        table("image_name|tags", *(f"t{n}|{x}" for n, x in enumerate(("a b", "a b c", "c", "b")))),
        {
            "t0": {"tags": ["a", "b"]},
            "t1": {"tags": ["a", "b", "c"]},
            "t2": {"tags": "c"},
            "t3": {"tags": "b"},
        },
    ),
    "a row for each class, of which 0 says that it is not there": (
        table("ImageID|LabelName|Confidence", "f1|/m/01|1", "f1|/m/02|1", "f2|/m/01|0"),
        {"f1": {"LabelName": ["/m/01", "/m/02"]}, "f2": {}},
    ),
    "a number and its name": (
        table("filename|target|category", "1.wav|0|dog", "2.wav|1|rain", "3.wav|0|dog"),
        {"1.wav": {"category": "dog"}, "2.wav": {"category": "rain"}, "3.wav": {"category": "dog"}},
    ),
    "what was measured": (
        table("file|age", "1.jpg|31", "2.jpg|47.5"),
        {"1.jpg": {"age": 31}, "2.jpg": {"age": 47.5}},
    ),
    "yes and no": (
        table("file|is_blurry|is_dark", "1.jpg|yes|no", "2.jpg|no|no"),
        {
            "1.jpg": {"is_blurry": True, "is_dark": False},
            "2.jpg": dict.fromkeys(("is_blurry", "is_dark"), False),
        },
    ),
    "captions, two of which are the same": (
        table("image|caption", "1.jpg|A dog , wet", "1.jpg|It runs", "1.jpg|A dog , wet", "2.jpg|A")
        + table("1.jpg|Two dogs"),
        {"1.jpg": {"caption": ["A dog , wet", "It runs", "Two dogs"]}, "2.jpg": {"caption": "A"}},
    ),
    "what nobody named is not asked": (
        table("photo|split|sensor", *(f"{n}.jpg|train|{'ab'[n % 2]}" for n in range(4))),
        {f"{n}.jpg": {"sensor": "ab"[n % 2]} for n in range(4)},
    ),
    "a table that begins with data": (
        "1.jpg,cat\n2.jpg,dog\n3.jpg,cat\n",
        {"1.jpg": {"label": "cat"}, "2.jpg": {"label": "dog"}, "3.jpg": {"label": "cat"}},
    ),
}


@pytest.mark.parametrize("name", CASES)
def test_tables_as_people_have_them(name):
    """Given a table about files or ids, its answers are found by the names and values in it."""
    content, expected = CASES[name]
    assert said(content) == expected


def test_other_files_with_answers():
    """Given a list with spaces, JSON, JSON lines and Excel, they are read like a table."""
    book = openpyxl.Workbook()
    for row in (["Part no", "Photo", "Result"], ["P-1", "1.jpg", "OK"], ["P-2", "2.jpg", "NOK"]):
        book.active.append(row)
    book.save(out := io.BytesIO())
    assert said(out.getvalue(), "checks.xlsx") == {
        "1.jpg": {"Result": "OK"},
        "2.jpg": {"Result": "NOK"},
    }
    assert said("a/1.JPEG 65\na/2.JPEG 970,65\n", "val.txt") == {
        "a/1.JPEG": {"label": "65"},
        "a/2.JPEG": {"label": ["970", "65"]},
    }
    assert said('{"a/1.jpg": "cat", "a/2.jpg": ["dog", "cat"]}', "labels.json") == {
        "a/1.jpg": {"label": "cat"},
        "a/2.jpg": {"label": ["dog", "cat"]},
    }
    rows = [{"id": "x1", "label": 1.0}, {"id": "x2", "label": None}]
    assert said(lines(*rows), "labels.jsonl") == {"x1": {"label": "1"}, "x2": {}}


@pytest.mark.parametrize(
    "names",
    [
        {"map.json": '{"0": "cat", "1": "dog"}'},
        {"class_to_idx.json": '{"cat": 0, "dog": 1}'},
        {"classes.txt": "cat\ndog\n"},
    ],
)
def test_numbers_get_the_names_that_lie_beside(names):
    """Given a file that says what the numbers of classes mean, answers have the names."""
    files = {"train.csv": table("image_id|label", "1.jpg|1", "2.jpg|0"), **names}
    files["sample_submission.csv"] = table("image_id|label", "9.jpg|0")
    expected = {"1.jpg": {"label": "dog"}, "2.jpg": {"label": "cat"}}
    assert said(packed(files), "data.zip") == expected


@pytest.mark.parametrize(
    ("content", "expected"),
    [
        (
            table("file|prediction|score", "1.jpg|cat|0.91", "2.jpg|dog|1.0"),
            {"1.jpg": ("cat", 0.91), "2.jpg": ("dog", 1.0)},
        ),
        (
            table("file|cat|dog", "1.jpg|0.7|0.3", "2.jpg|0.2|0.8"),
            {"1.jpg": ("cat", 0.7), "2.jpg": ("dog", 0.8)},
        ),
        (
            table("file|label|score", "1.jpg|cat|0.9", "1.jpg|dog|0.1", "2.jpg|dog|0.4"),
            {"1.jpg": ("cat", 0.9), "2.jpg": ("dog", 0.4)},
        ),
        (
            lines(
                {"file": "1.jpg", "prediction": {"cat": 0.6, "dog": 0.4}},
                {"file": "2.jpg", "prediction": {"dog": 0.9, "cat": 0.1}},
            ),
            {"1.jpg": ("cat", 0.6), "2.jpg": ("dog", 0.9)},
        ),
    ],
)
def test_what_a_model_says_is_a_suggestion(content, expected):
    """Given shares below 1, answers are suggestions with the confidence of the model."""
    items, _ = read("classification", content, "out.jsonl" if content[0] == "{" else "out.csv")
    assert all(i.is_suggested for i in items)
    assert {i.key: (i.labels[0].data["value"], i.labels[0].confidence) for i in items} == expected


def test_people_count_more_than_a_model():
    """Given the truth beside what a model said, only the truth is read, and that is said."""
    content = table("file|label|prediction|score", "1.jpg|cat|dog|0.9", "2.jpg|dog|dog|0.8")
    items, warnings = read("classification", content, "test.csv")
    assert [(x.class_name, x.data["value"], x.confidence) for i in items for x in i.labels] == [
        ("label", "cat", None),
        ("label", "dog", None),
    ]
    assert not any(i.is_suggested for i in items)
    assert list(warnings) == ["Left out what a model says (“prediction”), as “label” is there"]


def test_the_answers_of_several_people_stay_apart():
    """Given a row for each worker of a crowd, everybody's answers and the most common are kept."""
    head = "HITId|WorkerId|Input.image_url|Answer.animal.label"
    rows = [
        f"h{n // 3}|w{n % 3}|https://a.example/{n // 3}.jpg|{x}" for n, x in enumerate("ababbb")
    ]
    first, second = read("classification", table(head, *rows), "Batch_1_results.csv")[0]
    assert (first.key, first.uri) == ("https://a.example/0.jpg", "https://a.example/0.jpg")
    assert [(s.who, s.labels[0].data["value"]) for s in first.everybody] == [
        *(("w0", "a"), ("w1", "b"), ("w2", "a"))
    ]
    assert [i.labels[0].data["value"] for i in (first, second)] == ["a", "b"]


def test_answers_about_texts_and_chats():
    """Given texts, prompts with a response, or ids beside a long text, the rest is asked."""
    texts = table("id|comment_text|toxic|threat", *(f"{n}|This is a comment|{n}|0" for n in (0, 1)))
    first, second = read("classification", texts, "train.csv")[0]
    assert (first.key, first.content) == ("0", {"text": "This is a comment"})
    assert (first.labels, first.is_checked, second.labels[0].data["value"]) == ([], True, "toxic")
    judged = {"prompt": "2 + 2?", "response": "4", "verdict": "right", "reason": "It adds up"}
    [chat] = read("classification", lines(judged), "judge.jsonl")[0]
    assert chat.content["responses"][0]["content"] == "4"
    assert chat.labels[0].data == {"value": "right", "note": "It adds up"}


@pytest.mark.parametrize(
    "content",
    [
        table("file|width|height", "1.jpg|640|480", "2.jpg|640|480"),
        table("filename|xmin|ymin|xmax|ymax|class", "1.jpg|1|1|5|5|cat"),
        table("time|sensor_id|value|label", *(f"{n}|s1|{n}.5|idle" for n in range(20))),
        lines({"image": "1.jpg", "annotations": [{"label": "cat", "coordinates": {"x": 1}}]}),
        lines({"image": "1.jpg", "question": "How many?", "answer": "3"}),
        table("key|target|answer", "a|messages/0|Good", "a|messages/1|Bad"),
    ],
)
def test_tables_without_answers_are_refused(content):
    """Given a table of sizes, boxes, times or questions about pictures, nothing is guessed."""
    source = Source(io.BytesIO(content.encode()), "a.jsonl" if content[0] == "{" else "a.csv")
    with pytest.raises(ValueError, match="a column with answers"):
        list(FORMATS["classification"].reader(source))


OURS = {
    "questions": [
        {
            "id": "topic",
            "title": "What is it about?",
            "type": "multiselect",
            "explain": True,
            "options": [
                {"id": "x", "name": "Bill, or refund"},
                {"id": "y", "name": "App"},
                {"id": "z", "name": "5"},
            ],
        },
        {"id": "urgent", "title": "Urgent?", "type": "boolean"},
        {"id": "stars", "title": "Stars", "type": "rating"},
        {"id": "better", "title": "Which is better?", "type": "preference"},
        {"id": "order", "title": "Order", "type": "ranking"},
        {"id": "why", "title": "Why", "type": "text"},
    ]
}


@pytest.mark.parametrize("content", [{"text": "=1+1"}, None])
def test_our_own_workbook_comes_back(content):
    """Given a workbook that was exported here, its answers fit the questions they came from."""
    first = record(
        "text" if content else "image",
        answer("topic", ["x", "y"], note="Both"),
        answer("urgent", False),
        answer("stars", 4),
        answer("better", -2),
        answer("order", [["b"], ["a", "c"]]),
        answer("why", "Because\nit is 3"),
        key="007",
        content=content,
        metadata={"label": "a column that is no answer"},
    )
    second = record("text", answer("topic", ["z"]), key="8", content=content)
    out = write("classification", OURS, first, second)
    items, _ = read("classification", out.zipped, "export.zip")
    assert [i.key for i in items] == ["007", "8"]
    for item, was in zip(items, (first, second), strict=True):
        assert fitted(item, OURS) == given(was, OURS)
