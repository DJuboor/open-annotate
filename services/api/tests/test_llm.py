"""Reading what language models write."""

import pytest

from openannotate_server import llm
from openannotate_server.labels import LabelSchema, Modality

SCHEMA = LabelSchema.model_validate(
    {
        "classes": [
            {
                "id": "person",
                "name": "Person",
                "color": "#112233",
                "kinds": ["span"],
                "attributes": [
                    {
                        "id": "role",
                        "name": "Role",
                        "type": "select",
                        "options": [{"id": "ceo", "name": "Chief executive"}],
                    }
                ],
            },
            {"id": "city", "name": "City", "color": "#112233", "kinds": ["span"]},
        ],
        "questions": [
            {"id": "tone", "title": "Tone", "type": "select", "options": [
                {"id": "pos", "name": "Positive"}, {"id": "neg", "name": "Negative"}]},
            {"id": "why", "title": "Why negative?", "type": "text",
             "show_if": {"field": "tone", "any_of": ["neg"]}},
            {"id": "stars", "title": "Stars", "type": "rating"},
        ],
    }
)  # fmt: skip
TEXT = "Ada 🙂 met Paris Hilton in Paris.\nAda’s “new”  car is in Paris too."  # noqa: RUF001


def _request(content=None, modality=Modality.TEXT):
    return llm.build(
        modality, content or {"text": TEXT}, questions=SCHEMA.questions, classes=SCHEMA.classes
    )


def _read(answer):
    import json

    return llm.read(_request(), json.dumps(answer), None)


@pytest.mark.parametrize(
    ("quote", "found"),
    [
        ("Paris", ["Paris", "Paris", "Paris"]),
        ("ada", ["Ada", "Ada"]),
        ('Ada\'s "new" car', ["Ada’s “new”  car"]),  # noqa: RUF001
        ("is", ["is"]),
        ("ari", ["ari", "ari", "ari"]),
        ("Berlin", []),
        ("  ", []),
    ],
)
def test_quotes_are_found_as_the_text_has_them(quote, found):
    """Given a quote with other case, spaces or quotation marks, its place is still found."""
    assert [TEXT[a:b] for a, b in llm.find_quote(TEXT, quote)] == found


def test_repeated_quotes_go_to_the_next_place():
    """Given pieces listed in order, each goes to the right one of several equal words."""
    labels = _read(
        {
            "answers": {},
            "labels": [
                {"class": "person", "text": "Paris Hilton", "attributes": {"role": "CEO"}},
                {"class": "city", "text": "Paris", "confidence": 3},
                {"class": "city", "text": "Paris"},
                {"class": "country", "text": "Paris"},
                {"class": "city", "text": "London"},
            ],
        }
    )
    second, third = TEXT.index("Paris."), TEXT.index("Paris too")
    assert [(x.class_id, x.data["start"]) for x in labels] == [
        ("person", TEXT.index("Paris Hilton")),
        ("city", second),
        ("city", third),
    ]
    assert labels[0].attributes == {"role": "ceo"}, "the name of an option means its id"
    assert labels[1].confidence == 1


def test_answers_are_repaired_or_dropped():
    """Given near misses, clear ones are repaired; answers to hidden questions are left out."""
    labels = _read(
        {
            "answers": {
                "tone": {"value": "positive", "confidence": 0.9},
                "why": {"value": "It is rude", "confidence": 0.5},
                "stars": "4",
            },
            "labels": [],
        }
    )
    assert {x.class_id: x.data["value"] for x in labels} == {"tone": "pos", "stars": 4}


@pytest.mark.parametrize(
    ("answer", "values"),
    [
        ({"answers": {"tone": "pos"}, "stars": 4}, {"tone": "pos", "stars": 4}),
        ({"Tone": "neg", "Why Negative?": "Rude"}, {"tone": "neg", "why": "Rude"}),
        ({"answers": {"tone": "pos"}, "tone": "neg", "score": 4}, {"tone": "pos"}),
    ],
)
def test_answers_beside_their_place_count(answer, values):
    """Given answers next to "answers", by id or title in any case, those that are meant count."""
    assert {x.class_id: x.data["value"] for x in _read(answer | {"labels": []})} == values


@pytest.mark.parametrize("answer", ["Sorry, I cannot.", '{"mood": "pos"}', '{"labels": ["Ada"]}'])
def test_nonsense_is_an_error(answer):
    """Given an answer that means nothing, it is an error instead of "no labels"."""
    with pytest.raises(llm.Unusable):
        llm.read(_request(), answer, None)


def test_json_is_found_between_other_words():
    """Given thoughts and a code fence around the JSON, only the JSON counts."""
    said = '<think>{"a": 0} or not?</think>Here you are {ok}:\n```json\n{"a": 1}\n```'
    assert llm.parse_json(said) == {"a": 1}


def test_the_model_sees_the_form_of_the_answer_and_no_schema():
    """Given questions and classes, the form after the item names the answers that are possible."""
    system, asked = _request().system, _request().text
    assert "properties" not in system + asked
    form = asked.partition(TEXT)[2].splitlines()[-1]
    assert '"tone": {"value": "pos" or "neg", "confidence": 0.0 to 1.0}' in form
    assert '"stars": {"value": 1 or 2 or 3 or 4 or 5,' in form
    assert '{"class": "person", "text": "words quoted from the item"' in form
    assert '"attributes": {"role": "ceo" or null}' in form


def test_the_form_is_strict():
    """Given the rules OpenAI has for strict schemas, every object follows them."""

    def walk(node):
        if isinstance(node, dict):
            if node.get("type") == "object":
                assert node["required"] == list(node["properties"])
                assert node["additionalProperties"] is False
            for value in node.values():
                walk(value)
        elif isinstance(node, list):
            for value in node:
                walk(value)

    chat = {
        "messages": [{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Yo"}],
        "responses": [{"id": "gpt", "content": "Hello"}],
    }
    for request in (_request(), _request(chat, Modality.CHAT)):
        walk(request.schema)
        assert "gpt" not in request.system + request.text
