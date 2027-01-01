"""Names in texts: where words and pieces of a text end, and the way from a request to a label."""

from itertools import pairwise

import pytest
from test_app import ask

from openannotate_ml import entities
from openannotate_ml.entities import Mention, pieces_of, surest, words_in


def text_of(text):
    return {"id": "1", "modality": "text", "media_type": "text/plain", "content": {"text": text}}


def classes(*names):
    return [{"id": name.lower(), "name": name, "kinds": ["span"]} for name in names]


@pytest.mark.parametrize(
    ("text", "words"),
    [
        ("Zoë met\n👩‍👧 Åsa-Maria.", ["Zoë", "met", "👩", "\u200d", "👧", "Åsa-Maria", "."]),
        ("苹果公司CEO库克", ["苹", "果", "公", "司", "CEO", "库", "克"]),
        ("เขาไปกรุงเทพฯ วันที่ 3", ["เขาไปกรุงเทพฯ", "วันที่", "3"]),
        ("التقى الرئيس", ["التقى", "الرئيس"]),
    ],
)
def test_names_can_begin_at_words_or_at_letters_where_no_spaces_are_written(text, words):
    """Given a text, its words are where they stand in code points."""
    found = list(words_in(text, lower=False))
    assert [word for word, _, _ in found] == words
    assert all(text[start:end] == word for word, start, end in found)


def test_long_texts_are_read_in_pieces_that_end_with_a_sentence(monkeypatch):
    """Given sentences and then a list without any, all is read, and what is at borders twice."""
    monkeypatch.setattr(entities, "_MOST_WORDS", 32)
    monkeypatch.setattr(entities, "_OVERLAP", 8)
    text = "One two three four. " * 20 + "word " * 100 + "end"
    pieces = list(pieces_of(text))
    assert pieces[0][0] == 0 and pieces[-1][1] == len(text)
    assert all(a < start <= end for (a, end), (start, _) in pairwise(pieces))
    assert text[slice(*pieces[0])].endswith("four.") and text[pieces[1][0] :].startswith("One")
    assert list(pieces_of(" \n")) == []
    long = ("ก" * 150 + " ") * 9
    assert all(end - start <= entities._MOST_LETTERS for start, end in pieces_of(long * 9))


def test_a_name_counts_once():
    """Given a name that two pieces read and one inside another, the surest of a class are left."""
    whole, half, inside = Mention(0, 4, 20, 0.9), Mention(0, 4, 9, 0.8), Mention(1, 4, 9, 0.5)
    after = Mention(0, 20, 25, 0.3)
    assert surest([half, after, whole, inside, whole]) == [whole, inside, after]


def test_names_become_spans_of_the_part_they_stand_in(start, contract):
    """Given a chat, each message and answer is read by itself, and labels say which it was."""
    chat = {
        "messages": [{"role": "user", "content": "Is 👩‍👧 Zoë in 北京?"}, {"role": "tool"}],
        "responses": [{"id": "a", "content": "Yes, she is."}],
        "context": [{"text": "Beijing"}],
    }
    item = {"id": "1", "modality": "chat", "media_type": "application/json", "content": chat}
    wanted = classes("Person", "Place")
    answer = ask(start(), "detect", item, classes=wanted, min_confidence=0)
    texts = {
        "messages/0": "Is 👩‍👧 Zoë in 北京?",
        "responses/a": "Yes, she is.",
        "context/0": "Beijing",
    }
    assert {label["data"]["target"] for label in answer["labels"]} == set(texts)
    for label in answer["labels"]:
        span = contract.parse_payload(contract.Kind.SPAN, label["data"])
        assert label["class_id"] in ("person", "place")
        assert 0 <= span.start < span.end <= len(texts[span.target])


def test_200000_characters_are_read_to_the_end(start):
    """Given a whole book, something is found in its last piece too."""
    text = "Zoë lives in Oslo, and Siemens is there as well. " * 4200
    answer = ask(start(), "detect", text_of(text), classes=classes("Person"), min_confidence=0)
    places = [(label["data"]["start"], label["data"]["end"]) for label in answer["labels"]]
    assert len(text) > 200_000 and places == sorted(places) and len(set(places)) == len(places)
    assert places[-1][0] > len(text) - 2000
