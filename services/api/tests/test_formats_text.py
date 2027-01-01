"""Formats for labeled text and answers, and reading what other tools export."""

import csv
import io
import json
from datetime import datetime

import openpyxl
import pytest

from openannotate_server.formats import classification
from openannotate_server.formats.base import ImportLabel, LabelSource, describe
from openannotate_server.formats.names import NameIndex
from openannotate_server.formats.spans import tokenize
from openannotate_server.labels import Kind, LabelSchema
from tests.formats_help import answer, fitted, given, label, read, record, write
from tests.test_moving import packed

NEWS = {
    "classes": [
        {"id": "per", "name": "Person", "color": "#2563EB", "kinds": ["span"]},
        {"id": "org", "name": "Big company", "color": "#F97316", "kinds": ["span"]},
    ],
}
LINKED = NEWS | {"relations": [{"id": "works", "name": "works for"}]}
MOOD = {
    "questions": [
        {
            "id": "mood",
            "title": "Mood",
            "type": "select",
            "options": [{"id": "good", "name": "Very good"}, {"id": "bad", "name": "Bad"}],
        },
    ]
}
TEXT = "👋 Ann Lee joined Acme.\nShe left."  # the emoji is one code point and two UTF-16 units


def _news(*more, key: str = "one"):
    ann = label("span", "per", start=2, end=9)
    acme = label("span", "org", start=17, end=21)
    return record("text", ann, acme, *more, key=key, content={"text": TEXT})


def _linked():
    both = _news()
    source, target = (str(each.id) for each in both.labels)
    link = label("relation", "works", source=source, target=target)
    return record("text", *both.labels, link, content={"text": TEXT})


def test_text_labels_as_json_lines():
    """Given two entities and a relation, offsets count code points and find the text."""
    out = write("ner_jsonl", LINKED, _linked())
    [row] = out.lines("train.jsonl")
    assert row["entities"] == [
        {"start": 2, "end": 9, "label": "Person", "text": "Ann Lee"},
        {"start": 17, "end": 21, "label": "Big company", "text": "Acme"},
    ]
    assert row["relations"] == [{"source": 0, "target": 1, "label": "works for"}]
    assert all(TEXT[e["start"] : e["end"]] == e["text"] for e in row["entities"])


def test_labels_in_a_chat_belong_to_one_message():
    """Given a label in the second message, each message is a row with its own offsets."""
    chat = {"messages": [{"role": "user", "content": "Hi"}, {"role": "user", "content": "I am Bo"}]}
    span = label("span", "per", start=5, end=7, target="messages/1")
    lost = label("span", "per", start=5, end=99, target="messages/1")
    out = write("ner_jsonl", NEWS, record("chat", span, lost, content=chat))
    first, second = out.lines("train.jsonl")
    assert (first["id"], first["entities"]) == ("one#messages/0", [])
    assert [e["text"] for e in second["entities"]] == ["Bo"]
    assert out.warnings == {"Left out: a text label outside the text it belongs to": 1}


def test_conll_tags_words():
    """Given a name of two words, it gets B and I, and a line break ends the sentence."""
    out = write("conll", NEWS, _news())
    assert out.text("train.conll").splitlines() == [
        "# id = one",
        "👋\tO",
        "Ann\tB-Person",
        "Lee\tI-Person",
        "joined\tO",
        "Acme\tB-Big_company",
        ".\tO",
        "",
        "She\tO",
        "left\tO",
        ".\tO",
        "",
    ]
    assert not out.warnings


def test_conll_keeps_the_longest_of_overlapping_labels():
    """Given a label in another and one inside a word, one is left out and a word is cut."""
    spans = [label("span", c, start=a, end=b) for c, a, b in (("per", 0, 3), ("org", 0, 9))]
    spans.append(label("span", "per", start=10, end=13))
    out = write("conll", NEWS, record("text", *spans, content={"text": "New York xxunited"}))
    tags = [line.split("\t") for line in out.text("train.conll").splitlines()[1:-1]]
    assert tags == [
        ["New", "B-Big_company"],
        ["York", "I-Big_company"],
        ["x", "O"],
        ["xun", "B-Person"],
        ["ited", "O"],
    ]
    assert out.warnings == {
        "Left out: a text label that overlaps a longer one": 1,
        "A label starts or ends inside a word, so the word was cut there": 1,
    }


def test_the_tokenizer_does_what_it_says():
    """Given several scripts, words are cut as documented."""

    def words(text: str) -> list[str]:
        return [text[a:b] for a, b in tokenize(text)]

    assert words("Don't pay €5.20!") == ["Don", "'", "t", "pay", "€", "5", ".", "20", "!"]
    assert words("三体 II は") == ["三", "体", "II", "は"]
    assert words("नमस्ते दुनिया") == ["नमस्ते", "दुनिया"], "vowel signs stay with their word"
    assert words(" \n") == []


def test_spacy_can_put_the_text_together_again():
    """Given odd spaces, tokens and their spaces give the text, with BILUO tags on them."""
    text = "Ann  Lee\n joined  Acme "
    spans = [label("span", c, start=a, end=b) for c, a, b in (("per", 0, 8), ("org", 18, 22))]
    schema = NEWS | MOOD
    mood = answer("mood", "good")
    out = write("spacy", schema, record("text", *spans, mood, content={"text": text}))
    [doc] = json.loads(out.text("train.json"))
    [paragraph] = doc["paragraphs"]
    tokens = paragraph["sentences"][0]["tokens"]
    assert "".join(t["orth"] + t["space"] for t in tokens) == text == paragraph["raw"]
    assert [(t["orth"], t["ner"]) for t in tokens] == [
        ("Ann", "B-Person"),
        (" ", "I-Person"),
        ("Lee", "L-Person"),
        ("\n ", "O"),
        ("joined", "O"),
        (" ", "O"),
        ("Acme", "U-Big company"),
    ]
    assert paragraph["cats"] == [{"label": "Very good", "value": 1}, {"label": "Bad", "value": 0}]


def test_answers_become_a_table_per_question():
    """Given answers of several types, CSV and JSON Lines say the same in words."""
    schema = {
        "questions": [
            MOOD["questions"][0],
            {"id": "tags", "title": "Tags", "type": "multiselect"}
            | {"options": [{"id": "x", "name": "X, or not"}, {"id": "y", "name": "Y"}]},
            {"id": "ok", "title": "OK?", "type": "boolean"},
        ]
    }
    labels = [answer("mood", "good", note="It shows"), answer("tags", ["x", "y"])]
    labels.append(answer("ok", False))
    out = write("classification", schema, record("text", *labels, content={"text": 'He said "hi"'}))
    [row] = out.lines("mood/train.jsonl")
    assert (row["text"], row["answer"], row["reason"]) == ('He said "hi"', "Very good", "It shows")
    [row] = csv.DictReader(io.StringIO(out.text("tags/train.csv"), newline=""))
    assert (row["key"], row["text"], row["answer"]) == ("one", 'He said "hi"', "X, or not|Y")
    assert out.lines("tags/train.jsonl")[0]["answer"] == ["X, or not", "Y"]
    [row] = csv.DictReader(io.StringIO(out.text("ok/train.csv"), newline=""))
    assert row["answer"] == "false"


TOPICS = {
    "questions": [
        {"id": "topic", "title": "What is it about?", "type": "multiselect", "explain": True}
        | {"options": [{"id": "x", "name": "Bill, or refund"}, {"id": "y", "name": "App"}]},
        {"id": "urgent", "title": "Urgent?", "type": "boolean"},
        {"id": "stars", "title": "Stars", "type": "rating"},
    ]
}


def test_answers_become_one_table_for_people(monkeypatch):
    """Given answers and what the items came with, answers.xlsx has a row for each item.

    Answers are in words, dates are dates, numbers are numbers, also those of a CSV file, and ids
    and what looks like a formula or a link stay the text they were. What is longer than a cell
    is cut, which is said.
    """
    long = "x" * 40_000
    known = {"Date": "2026-11-01", "At": "2026-11-01T09:30:00", "Stars": 3, "Customer": "00123"}
    known |= {"Paid": "12.5", "Day": "24.11.2026"}
    labels = [answer("topic", ["x", "y"], note="Both"), answer("urgent", False), answer("stars", 4)]
    first = record(
        "text", *labels, key="007", content={"text": "=1+1"}, metadata=known, tags=["a", "b"]
    )
    second = record("text", key="2", content={"text": long}, metadata={"Site": "https://a.example"})
    monkeypatch.setattr(classification, "_MOST_ROWS", 2)
    out = write("classification", TOPICS, first, second)
    book = openpyxl.load_workbook(out.folder / "answers.xlsx")
    assert book.sheetnames == ["Answers", "Answers 2", "Columns"], "more rows than a sheet holds"
    assert book["Columns"].sheet_state == "hidden"
    names, row = book["Answers"].iter_rows()
    assert [c.value for c in names] == [
        *("Key", "Text", "What is it about?", "Reason: What is it about?", "Urgent?", "Stars"),
        *("Tags", "Date", "At", "Stars (came with the item)", "Customer"),
        *("Paid", "Day", "Site"),
    ]
    assert [c.value for c in row] == [
        *("007", "=1+1", "Bill, or refund, App", "Both", "No", 4, "a, b"),
        *(datetime(2026, 11, 1), datetime(2026, 11, 1, 9, 30), 3, "00123"),
        *(12.5, datetime(2026, 11, 24), None),
    ]
    assert row[1].data_type == "s", "not a formula"
    _, row = book["Answers 2"].iter_rows()
    assert (len(row[1].value), row[-1].value, row[-1].hyperlink) == (
        32_767,
        "https://a.example",
        None,
    )
    [warning] = describe(out.warnings)
    assert warning.startswith("Cut 1 text in answers.xlsx after 32,767 characters")


def _sheets(out) -> dict[str, list[tuple]]:
    book = openpyxl.load_workbook(out.folder / "answers.xlsx")
    return {sheet.title: list(sheet.iter_rows(values_only=True)) for sheet in book}


def test_the_values_on_invoices_become_columns_and_rows():
    """Given boxes with their text on a document, the first sheet has a column for each class.

    Several of one class are on lines of their own, as they stand on the page, and exactly as they
    were written. The second sheet has a row for each of them with its page and its other fields.
    A class without a field for text has nothing to say in a table, which is reported.
    """
    sure = {"id": "sure", "name": "Hard to read", "type": "boolean"}
    text = {"id": "text", "name": "Text", "type": "text"}
    remark = {"id": "remark", "name": "Remark", "type": "text"}
    made = {"color": "#000000", "kinds": ["bbox"]}
    schema = {
        "classes": [
            {"id": "total", "name": "Total", "attributes": [remark, text, sure]} | made,
            {"id": "line", "name": "Table line", "attributes": [remark]} | made,
            {"id": "stamp", "name": "Stamp"} | made,
        ],
        "questions": [{"id": "total2", "title": "Total", "type": "boolean"}],
    }

    def box(class_id, x, y, page=0, **attributes):
        place = {"x": x, "y": y, "w": 50, "h": 10, "page": page}
        return label("bbox", class_id, {"attributes": attributes}, **place)

    marks = [
        box("line", 0, 10, page=1, remark="Page two"),
        box("line", 200, 99, remark="right"),
        box("line", 0, 101, remark="left"),
        box("total", 0, 300, text="2.337,50 €", remark="Paid", sure=True),
        box("line", 0, 80, remark="1,200"),
        box("line", 0, 90),
        box("stamp", 0, 0),
    ]
    out = write("classification", schema, record("document", *marks, answer("total2", True)))
    sheets = _sheets(out)
    assert sheets["Answers"] == [
        ("Key", "Total", "Total (marked)", "Total: Remark", "Table line"),
        ("one", "Yes", "2.337,50 €", "Paid", "1,200\nleft\nright\nPage two"),
    ]
    assert sheets["Parts"] == [
        ("Key", "Where", "Class or question", "Value", "Other fields"),
        ("one", "Page 1", "Table line", "1,200", None),
        ("one", "Page 1", "Table line", None, None),
        ("one", "Page 1", "Table line", "left", None),
        ("one", "Page 1", "Table line", "right", None),
        ("one", "Page 1", "Total", "2.337,50 €", "Remark: Paid\nHard to read: Yes"),
        ("one", "Page 2", "Table line", "Page two", None),
    ]
    assert describe(out.warnings) == ["Left out 1 box, which this format has no place for"]


def test_answers_about_messages_and_marked_words_have_rows_of_their_own():
    """Given corrected answers in a chat and marked names, each has a row with its place."""
    better = {"id": "better", "title": "Better answer?", "type": "text", "scope": "message"}
    good = {"id": "good", "title": "Good?", "type": "boolean", "scope": "message", "explain": True}
    said = ["مرحبا", "نعم", "カメラは", "はい"]
    messages = [
        {"role": r, "content": s} for r, s in zip(("user", "assistant") * 2, said, strict=True)
    ]
    labels = [
        answer("better", "はい、あります", "messages/3"),
        answer("good", False, "messages/3", note="短い"),
        answer("good", True, "messages/1"),
        label("span", "per", start=0, end=3, target="messages/2"),
    ]
    schema = {"questions": [good, better], "classes": NEWS["classes"]}
    out = write("classification", schema, record("chat", *labels, content={"messages": messages}))
    assert out.warnings == {}
    assert _sheets(out)["Parts"] == [
        ("Key", "Where", "What is there", "Class or question", "Value", "Reason"),
        ("one", "Message 2", "نعم", "Good?", "Yes", None),
        ("one", "Message 3", "カメラ", "Person", None, None),
        ("one", "Message 4", "はい", "Good?", "No", "短い"),
        ("one", "Message 4", "はい", "Better answer?", "はい、あります", None),
    ]


def test_transcripts_have_rows_with_their_times():
    """Given what two people say in a recording, each part has a row, and each person a column."""
    language = {"id": "language", "name": "Language", "type": "text"}
    speaker = {"color": "#000000", "kinds": ["segment"], "attributes": [language]}
    schema = {"classes": [{"id": i, "name": n} | speaker for i, n in (("a", "Amal"), ("b", "Ben"))]}
    schema["classes"].append({"id": "c", "name": "Cleo"} | speaker)
    late = label("segment", "a", start_ms=3_723_400, end_ms=3_725_000, text="Bye")
    first = label("segment", "a", start_ms=0, end_ms=12_400, text="Hello")
    second = label(
        "segment", "b", {"attributes": {"language": "ar"}}, start_ms=12_400, end_ms=15_000
    )
    sheets = _sheets(write("classification", schema, record("audio", late, second, first)))
    assert sheets["Answers"] == [("Key", "Amal", "Ben: Language"), ("one", "Hello\nBye", "ar")]
    assert sheets["Parts"] == [
        ("Key", "Where", "Class or question", "Value", "Other fields"),
        ("one", "0:00.0 to 0:12.4", "Amal", "Hello", None),
        ("one", "0:12.4 to 0:15.0", "Ben", None, "Language: ar"),
        ("one", "1:02:03.4 to 1:02:05.0", "Amal", "Bye", None),
    ]


def test_the_table_says_what_is_not_decided_yet():
    """Given an export that is not only about finished items, each row says how far its item is.

    Answers to a choice between numbers are numbers, so that Excel can add them up.
    """
    options = [{"id": "low", "name": "1"}, {"id": "high", "name": "2"}]
    urgency = {"id": "urgency", "title": "Urgency", "type": "select", "options": options}
    said = [
        record("text", answer("urgency", "high"), key=state, state=state, content={"text": "Hi"})
        for state in ("done", "review", "gold")
    ]
    said.append(record("text", key="todo", state="todo", content={"text": "Hi"}))
    out = write("classification", {"questions": [urgency]}, *said)
    sheet = openpyxl.load_workbook(out.folder / "answers.xlsx")["Answers"]
    assert [r[2:] for r in sheet.iter_rows(values_only=True)] == [
        ("State", "Urgency"),
        ("Finished", 2),
        ("In review", 2),
        ("Known answer", 2),
        ("To label", None),
    ]
    first, second, _ = map(json.loads, out.text("urgency/train.jsonl").splitlines())
    assert (first["state"], second["state"]) == ("done", "review")


def test_answers_of_several_people_come_with_their_votes():
    """Given five people and a reviewer, the shares are those of the five people, by option.

    All five saw the tags, and three of them ticked none. That is an answer, unless the tags were
    added after they were done. A question that only one person answered has no table of votes.
    """
    schema = {
        "questions": [
            MOOD["questions"][0],
            {"id": "tags", "title": "Tags", "type": "multiselect"}
            | {"options": [{"id": "x", "name": "X"}, {"id": "y", "name": "Y"}]},
            {"id": "stars", "title": "Stars", "type": "rating", "max": 3},
            {"id": "why", "title": "Why?", "type": "text"},
        ]
    }

    def said(*labels, stage="annotate"):
        return LabelSource(labels=labels, stage=stage)

    everybody = [
        said(answer("mood", "good"), answer("tags", ["x", "y"]), answer("why", "It shines")),
        said(answer("mood", "good"), answer("tags", ["x"]), answer("why", "So nice")),
        said(answer("mood", "bad"), answer("tags", [])),
        said(answer("mood", "good"), answer("stars", 2)),
        said(answer("mood", "good")),
        said(answer("mood", "bad"), stage="review"),
    ]
    final = answer("mood", "bad")
    out = write("classification", schema, record("text", final, everybody=everybody))
    [row] = out.lines("mood/train_votes.jsonl")
    assert (row["people"], row["votes"]) == (5, {"Very good": 4, "Bad": 1})
    assert row["shares"] == {"Very good": 0.8, "Bad": 0.2}
    [row] = csv.DictReader(io.StringIO(out.text("tags/train_votes.csv"), newline=""))
    assert (row["people"], row["votes: X"], row["votes: Y"]) == ("5", "2", "1")
    assert (row["share: X"], row["share: Y"]) == ("0.4", "0.2")
    assert not any(f.startswith(("stars", "why")) for f in out.files)


# --- doccano -----------------------------------------------------------------------------


def test_doccano_round_trip_with_relations():
    """Given labels that are linked, writing and reading gives the same labels back."""
    before = _linked()
    out = write("doccano", LINKED, before)
    [row] = out.lines("train.jsonl")
    assert row["entities"][0] == {"id": 1, "label": "Person", "start_offset": 2, "end_offset": 9}
    assert row["relations"] == [{"id": 1, "from_id": 1, "to_id": 2, "type": "works for"}]
    [item], warnings = read("doccano", out.folder / "train.jsonl", "train.jsonl")
    assert (item.key, item.content, warnings) == ("one", {"text": TEXT}, {})
    *spans, link = fitted(item, LINKED)
    assert spans == given(before, LINKED)[:2]
    ids = [str(each.id) for each in item.labels[:2]]
    assert link == ("works", {"source": ids[0], "target": ids[1]}, {})


@pytest.mark.parametrize("schema", [NEWS, MOOD, NEWS | MOOD])
def test_doccano_round_trip_of_each_project_type(schema):
    """Given spans, a category or both, the labels survive writing and reading."""
    spans = list(_news().labels) if "classes" in schema else []
    answers = [answer("mood", "bad")] if "questions" in schema else []
    before = record("text", *spans, *answers, content={"text": TEXT})
    out = write("doccano", schema, before)
    [item], _ = read("doccano", out.folder / "train.jsonl", "train.jsonl")
    assert fitted(item, schema) == given(before, schema)


def test_doccano_gets_an_option_that_two_questions_share_once():
    """Given two questions with the same option, a text has it once, or doccano refuses the file."""
    [mood] = MOOD["questions"]
    schema = {"questions": [mood, mood | {"id": "service", "title": "Service"}]}
    answers = [answer("mood", "bad"), answer("service", "bad")]
    out = write("doccano", schema, record("text", *answers, content={"text": TEXT}))
    assert out.lines("train.jsonl")[0]["label"] == ["Bad"]


def test_doccano_says_what_it_leaves_out():
    """Given labels by number, as doccano 1.2 exports them, and a comment, both are named."""
    old = {"annotations": [{"label": 2, "start_offset": 0, "end_offset": 2, "user": 1}]}
    new = {"label": ["good"], "Comments": ["odd one"]}
    lines = "\n".join(json.dumps({"id": 1, "text": "Hi"} | row) for row in (old, new))
    (one, two), warnings = read("doccano", lines, "all.jsonl")
    assert (one.labels, one.metadata, len(two.labels)) == ([], {}, 1)
    left_out = describe(warnings)
    assert left_out[0].startswith("Left out 1 label, because the file has numbers")
    assert left_out[1] == "Left out 1 comment"


def test_doccano_reads_its_own_documentation():
    """Given the results in doccano's tutorial and import examples, all labels arrive."""
    book = {
        "doc_id": 33,
        "text": "The Hitchhiker's Guide to the Galaxy (sometimes referred to as HG2G, HHGTTGor "
        "H2G2) is a comedy science fiction series created by Douglas Adams.",
        "labels": [[0, 36, "Title"], [63, 67, "Title"], [130, 143, "Person"]],
        "username": "admin",
    }
    google = {
        "text": "Google was founded on September 4, 1998, by Larry Page and Sergey Brin.",
        "entities": [
            {"id": 0, "start_offset": 0, "end_offset": 6, "label": "ORG"},
            {"id": 1, "start_offset": 22, "end_offset": 39, "label": "DATE"},
        ],
        "relations": [{"from_id": 0, "to_id": 1, "type": "foundedAt"}],
    }
    classified = {"text": "exampleB", "labels": ["positive", "negative"], "meta": {"wikiPageID": 2}}
    lines = "\n".join(json.dumps(row) for row in (book, google, classified))
    (one, two, three), _ = read("doccano", lines, "all.jsonl")
    assert one.key == "33"
    found = [
        (s.class_name, one.content["text"][s.data["start"] : s.data["end"]]) for s in one.labels
    ]
    assert found == [
        ("Title", "The Hitchhiker's Guide to the Galaxy"),
        ("Title", "HG2G"),
        ("Person", "Douglas Adams"),
    ]
    organization, date, relation = two.labels
    assert relation.data == {"source": str(organization.id), "target": str(date.id)}
    assert three.labels[0].data == {"value": ["positive", "negative"]}


# --- Prodigy -----------------------------------------------------------------------------


def test_prodigy_round_trip():
    """Given spans, a relation and a choice, the task has tokens and gives the labels back."""
    schema = LINKED | MOOD
    before = _linked()
    before = record("text", *before.labels, answer("mood", "good"), content={"text": TEXT})
    out = write("prodigy", schema, before)
    [task] = out.lines("train.jsonl")
    assert task["tokens"][1] == {"text": "Ann", "start": 2, "end": 5, "id": 1, "ws": True}
    assert task["spans"][0] == {
        "start": 2,
        "end": 9,
        "token_start": 1,
        "token_end": 2,
        "label": "Person",
    }
    [link] = task["relations"]
    assert (link["head"], link["child"], link["label"]) == (2, 4, "works for")
    assert task["options"][0] == {"id": "good", "text": "Very good"}
    assert (task["accept"], task["answer"]) == (["good"], "accept")
    [item], _ = read("prodigy", out.folder / "train.jsonl", "train.jsonl")
    spans, mood = fitted(item, schema)[:2], fitted(item, schema)[3]
    assert [*spans, mood] == [*given(before, schema)[:2], given(before, schema)[3]]
    assert item.labels[2].data == {
        "source": str(item.labels[0].id),
        "target": str(item.labels[1].id),
    }


def test_prodigy_reads_its_own_documentation():
    """Given tasks from Prodigy's documentation, spans, sounds, shapes and choices arrive."""
    tasks = [
        {
            "text": "First look at the new MacBook Pro",
            "spans": [
                {"start": 22, "end": 33, "label": "PRODUCT", "token_start": 5, "token_end": 6}
            ],
            "answer": "accept",
        },
        {
            "audio": "https://example.com/audio.mp3",
            "audio_spans": [{"start": 1.89, "end": 2.83, "label": "SPEAKER_1"}],
        },
        {
            "image": "https://images.unsplash.com/photo-1434993568367-36f24aa04d2f?w=400",
            "width": 400,
            "height": 267,
            "spans": [
                {
                    "label": "SKATEBOARD",
                    "x": 47.5,
                    "y": 171.4,
                    "width": 109.1,
                    "height": 67.4,
                    "points": [[47.5, 171.4], [47.5, 238.8], [156.6, 238.8], [156.6, 171.4]],
                    "type": "rect",
                },
                {
                    "label": "PERSON",
                    "points": [[256, 39.5], [237, 78.5], [269, 116.5], [286, 67.5]],
                    "type": "polygon",
                },
            ],
        },
        {
            "text": "Pick the odd one out.",
            "options": [{"id": "BANANA", "text": "🍌 banana"}],
            "accept": ["BROCCOLI"],
            "answer": "accept",
        },
        {
            "text": "Is this right?",
            "options": [{"id": 3, "text": "Fully correct"}, {"id": 1, "text": "Wrong"}],
            "accept": [3],
            "answer": "accept",
        },
        {"text": "Not this one", "label": "SPAM", "answer": "reject"},
    ]
    (text, audio, image, choice, numbered), warnings = read("prodigy", json.dumps(tasks))
    assert text.labels[0].data == {"start": 22, "end": 33}
    assert (audio.key, audio.labels[0].data) == (
        "https://example.com/audio.mp3",
        {"start_ms": 1890, "end_ms": 2830},
    )
    assert [each.kind for each in image.labels] == [Kind.BBOX, Kind.POLYGON]
    assert (image.size, image.labels[0].data["w"]) == ((400, 267), 109.1)
    assert choice.labels[0].data == {"value": ["BROCCOLI"]}
    assert numbered.labels[0].data == {"value": ["Fully correct"]}
    assert warnings == {"Left out: a task that was rejected or ignored": 1}


def test_transcripts_of_prodigy_are_answers():
    """Given a task of the recipe audio.transcribe, its text is the transcript."""
    task = {"audio": "a.mp3", "path": "calls/a.mp3", "transcript": "Hello", "answer": "accept"}
    [item], _ = read("prodigy", json.dumps(task))
    assert item.key == "calls/a.mp3"
    assert [(s.class_name, s.data) for s in item.labels] == [("transcript", {"value": "Hello"})]


def test_typed_answers_of_prodigy_are_answers():
    """Given what somebody typed into a text_input block, it is an answer."""
    task = {"text": "Free text", "user_input": "hello", "answer": "accept"}
    [item], _ = read("prodigy", json.dumps(task))
    assert [(s.class_name, s.data) for s in item.labels] == [("user_input", {"value": "hello"})]


def test_prodigy_answers_of_different_people_are_not_mixed():
    """Given a text that two people labeled, the newest answer counts and both are kept.

    Given a text for which one person accepted two suggested labels in unnamed sessions, both do.
    """

    def task(n, person, at, label):
        spans = [{"start": 0, "end": 5, "label": label}]
        about = {"_input_hash": n, "_annotator_id": person, "_timestamp": at}
        return {"text": "Paris Hilton", "spans": spans, "answer": "accept"} | about

    tasks = [
        task(1, "news-lena", 20, "PERSON"),
        task(1, "news-rahul", 10, "CITY"),
        task(2, "2026-01-05_09-00-00", 30, "PERSON"),
        task(2, "2026-01-06_09-00-00", 40, "CITY"),
    ]
    items, warnings = read("prodigy", json.dumps(tasks))
    found = [(item.key, label.class_name) for item in items for label in item.labels]
    assert found == [("1", "PERSON"), ("2", "PERSON"), ("2", "CITY")]
    assert not warnings
    said = [(s.who, [x.class_name for x in s.labels]) for s in items[0].everybody]
    assert said == [("news-lena", ["PERSON"]), ("news-rahul", ["CITY"])]
    assert items[0].people == 2 and items[1].everybody == []


def test_doccano_files_of_each_person_belong_together():
    """Given the ZIP of a project where people label apart, a text has the labels of both.

    Given two parts of a dataset instead, their texts stay different items.
    """

    def file(*rows):
        return "".join(json.dumps({"id": i, "text": t, "label": [c]}) + "\n" for i, t, c in rows)

    apart = {"ann.jsonl": file((1, "Hi", "a"), (2, "Ho", "a")), "bo.jsonl": file((1, "Hi", "b"))}
    (one, two), _ = read("doccano", packed(apart), "export.zip")
    said = [(s.who, s.labels[0].data["value"]) for s in one.everybody]
    assert said == [("ann", ["a"]), ("bo", ["b"])]
    assert (two.key, two.people) == ("2", 1)
    parts = {"train.jsonl": file((1, "Hi", "a")), "test.jsonl": file((1, "Ho", "b"))}
    items, _ = read("doccano", packed(parts), "export.zip")
    assert [i.everybody for i in items] == [[], []]


# --- Files that are wrong, and names -----------------------------------------------------


def test_a_file_in_another_format_is_refused_with_a_reason():
    """Given JSON that is broken or something else, the message says what is wrong."""
    with pytest.raises(ValueError, match="row 1 has no text"):
        read("doccano", '[{"image": "a.jpg"}]')
    with pytest.raises(ValueError, match="not valid JSON after 1 objects"):
        read("doccano", '[{"text": "a"}, {"text": ')
    with pytest.raises(ValueError, match="not a list of JSON objects"):
        read("prodigy", '"hello"')


def test_large_files_are_read_in_pieces(monkeypatch):
    """Given objects that are larger than a chunk, every one arrives."""
    from openannotate_server.formats import language

    monkeypatch.setattr(language, "_CHUNK", 7)
    rows = [{"text": "é" * n, "label": []} for n in range(1, 60)]
    items, _ = read("doccano", json.dumps(rows, indent=1, ensure_ascii=False))
    assert [len(i.content["text"]) for i in items] == list(range(1, 60))


def test_names_find_ids():
    """Given names of classes, attributes and options in any case, ids come back."""
    schema = LabelSchema.model_validate(
        {
            "classes": [
                NEWS["classes"][0]
                | {
                    "attributes": [
                        {"id": "sure", "name": "Certain", "type": "boolean"},
                        {"id": "role", "name": "Role", "type": "select"}
                        | {"options": [{"id": "ceo", "name": "Chief Executive"}]},
                    ]
                },
                {"id": "p2", "name": "Twin", "color": "#000000", "kinds": ["span"]},
                {"id": "p3", "name": "Twin", "color": "#000000", "kinds": ["span"]}
                | {"parent": "per"},
            ],
            **MOOD,
        }
    )
    names = NameIndex(schema)
    attributes = {"Certain": ["yes"], "role": ["chief executive"]}
    found = names.resolve(ImportLabel("person", Kind.SPAN, {}, attributes))
    assert (found.class_name, found.attributes) == ("per", {"sure": True, "role": "ceo"})
    assert names.resolve(ImportLabel("Twin", Kind.SPAN, {})).class_name == "Twin", "ambiguous"
    assert names.resolve(ImportLabel("p3", Kind.SPAN, {})).class_name == "p3"
    unknown = ImportLabel("weather", Kind.ANSWER, {"value": ["Unknown"]})
    assert names.resolve(unknown).class_name == "weather", "nothing says which question it answers"
    found = names.resolve(ImportLabel("weather", Kind.ANSWER, {"value": ["Very good"]}))
    assert (found.class_name, found.data) == ("mood", {"value": "good"})
    found = names.resolve(unknown)
    assert (found.class_name, found.data) == ("mood", {"value": "Unknown"}), "for the checks"


def test_names_find_ids_in_shapes_but_never_the_wrong_class():
    """Given a track with named points and text for values, ids come back. A guess is no match."""
    points = [{"id": "p_nose", "name": "Nose"}, {"id": "p_tail", "name": "Tail"}]
    seen = {"id": "seen", "name": "Seen from", "type": "multiselect", "per_frame": True}
    seen["options"] = [{"id": "l", "name": "Left"}, {"id": "t", "name": "Top, high"}]
    dog = {"id": "dog", "name": "\u72d7", "color": "#000000", "kinds": ["keypoints"]}
    dog |= {"skeleton": {"points": points}, "attributes": [seen]}
    car = {"id": "car", "name": "Big car", "color": "#000000", "kinds": ["bbox"]}
    names = NameIndex(LabelSchema.model_validate({"classes": [dog, car]}))
    keyframes = [
        {"frame": 0, "shape": {"points": {"nose": [1, 1, 2]}}, "attributes": {"seen from": "left"}},
        {"frame": 5, "shape": {"points": {"1": [2, 2, 2]}}, "attributes": {"seen": "Top, high"}},
    ]
    found = names.resolve(ImportLabel("\u72d7", Kind.KEYPOINTS, {"keyframes": keyframes}))
    first, second = found.data["keyframes"]
    assert found.class_name == "dog"
    assert first["shape"] == {"points": {"p_nose": [1, 1, 2]}}
    assert second["shape"] == {"points": {"p_tail": [2, 2, 2]}}
    assert (first["attributes"], second["attributes"]) == ({"seen": ["l"]}, {"seen": ["t"]})
    assert names.id_of(ImportLabel("big_car", Kind.BBOX, {})) == "car"
    assert names.id_of(ImportLabel("\u732b", Kind.KEYPOINTS, {})) is None, "a cat is no dog"


_NEWS_2003 = """-DOCSTART- -X- -X- O

U.N. NNP I-NP I-ORG
official NN I-NP O
Rolf NNP I-NP I-PER
Ekeus NNP I-NP I-PER

Ann NNP I-NP I-PER
Bob NNP I-NP B-PER

-DOCSTART- -X- -X- O

# SYM I-NP O
"""


def test_conll_keeps_the_words_of_a_benchmark():
    """Given a file like that of CoNLL-2003, each document is a text, and goes out as it came."""
    [first, second], warnings = read("conll", _NEWS_2003, "eng.testa")
    assert first.content["text"] == "U.N. official Rolf Ekeus\nAnn Bob"
    assert second.content["text"] == "#", "a word, and no comment"
    said = [
        (x.class_name, first.content["text"][x.data["start"] : x.data["end"]]) for x in first.labels
    ]
    assert said == [("ORG", "U.N."), ("PER", "Rolf Ekeus"), ("PER", "Ann"), ("PER", "Bob")]
    assert warnings == {"Read only the words and the tags of names. Other columns were left out": 1}
    schema = {
        "classes": [
            {"id": c, "name": c, "color": "#2563EB", "kinds": ["span"]} for c in ("ORG", "PER")
        ]
    }
    labels = [label("span", x.class_name, **x.data) for x in first.labels]
    out = write("conll", schema, record("text", *labels, key=first.key, content=first.content))
    assert out.text("train.conll").splitlines()[1:-1] == [
        "U.N.\tB-ORG",
        "official\tO",
        "Rolf\tB-PER",
        "Ekeus\tI-PER",
        "",
        "Ann\tB-PER",
        "Bob\tB-PER",
    ]
    [again], _ = read("conll", out.zipped, "x.zip")
    assert (again.key, again.content) == (first.key, first.content)
    assert [x.data for x in again.labels] == [x.data for x in first.labels]


@pytest.mark.parametrize(
    ("lines", "found"),
    [
        (["A S-x", "b B-x", "c E-x", "d O"], ["x:A", "x:b c"]),
        (["A U-x", "b B-x", "c I-x", "d L-x", "e O"], ["x:A", "x:b c d"]),
        (["A x-y", "b x-y", "c x-z", "d O"], ["x-y:A b", "x-z:c"]),
        (["#\tsource\t[2010]\t", "1\tA\tB-x\tO", "2\tb\tI-x\tB-y"], ["x:A b", "y:b"]),
    ],
    ids=["BIOES", "BILOU", "no prefixes", "names in names"],
)
def test_conll_reads_the_other_ways_to_write_tags(lines, found):
    """Given a sentence, its labels are the same whatever way they were written."""
    [item], _ = read("conll", "\n".join(lines) + "\n", "dev.tsv")
    text = item.content["text"]
    assert [f"{x.class_name}:{text[x.data['start'] : x.data['end']]}" for x in item.labels] == found


def test_conll_of_a_chat_comes_back_to_its_messages():
    """Given labels in two messages, both belong to the same chat again."""
    chat = {
        "messages": [{"role": "user", "content": "Hi Al!"}, {"role": "user", "content": "I am Bo"}]
    }
    spans = [
        label("span", "per", start=3, end=5, target="messages/0"),
        label("span", "per", start=5, end=7, target="messages/1"),
    ]
    out = write("conll", NEWS, record("chat", *spans, content=chat))
    [item], _ = read("conll", out.zipped, "x.zip")
    assert item.key == "one"
    assert item.texts == {"messages/0": "Hi Al !", "messages/1": "I am Bo"}
    assert [x.data for x in item.labels] == [s.data for s in spans]


@pytest.mark.parametrize("format_id", ["conll", "spacy", "doccano", "prodigy"])
def test_text_formats_say_that_they_drop_attributes(format_id):
    """Given a label with an attribute, formats without a place for it say so.

    A yes-or-no attribute that is no, as on every label that nobody ticked, is nothing lost.
    """
    schema = {"classes": [NEWS["classes"][0] | {"attributes": [_SURE]}]}
    unticked, ticked = (
        label("span", "per", {"attributes": {"sure": value}}, start=0, end=2)
        for value in (False, True)
    )
    out = write(format_id, schema, record("text", unticked, content={"text": "Al left"}))
    assert out.warnings == {}
    out = write(format_id, schema, record("text", ticked, content={"text": "Al left"}))
    assert out.warnings == {'"Sure" was dropped from {n labels}': 1}


_SURE = {"id": "sure", "name": "Sure", "type": "boolean"}
