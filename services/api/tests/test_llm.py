"""Reading what language models write."""

import json

import pytest

from openannotate_server import llm
from openannotate_server.labels import LabelSchema, Modality, Question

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
    [request] = llm.build(
        modality, content or {"text": TEXT}, questions=SCHEMA.questions, classes=SCHEMA.classes
    )
    return request


def _read(answer):
    request = _request()
    labels = llm.read(request, json.dumps(answer), None)
    return llm.join([(request, labels)], SCHEMA.questions)[0]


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


# --- As a judge --------------------------------------------------------------------------

PAIR = {
    "messages": [{"role": "user", "content": "Capital of France?"}],
    "responses": [{"id": "gpt", "content": "Paris"}, {"id": "llama", "content": "Lyon"}],
}


def _judge(question, *answers, content=None):
    """Ask one question, answer the requests with these, and return the answer and the orders."""
    asked = [Question.model_validate({"id": "q", "title": "Which is better?"} | question)]
    requests = llm.build(Modality.CHAT, content or PAIR, questions=asked, classes=[])
    assert len(requests) == len(answers)
    read = [
        (r, llm.read(r, json.dumps({"answers": {"q": answer}}), None))
        for r, answer in zip(requests, answers, strict=True)
    ]
    labels, orders = llm.join(read, asked)
    return labels[0].data if labels else None, labels and labels[0].confidence, orders


def _said(value, confidence=0.8):
    return {"value": value, "confidence": confidence}


def test_a_pair_is_asked_in_both_orders():
    """Given two responses, the second request has them exchanged and asks only which is better."""
    asked = [
        Question(id="q", title="Which is better?", type="preference"),
        Question(id="ok", title="Is it polite?", type="boolean"),
    ]
    first, second = llm.build(Modality.CHAT, PAIR, questions=asked, classes=[])
    assert list(first.questions) == ["q", "ok"] and list(second.questions) == ["q"]
    assert "<response_1>\nParis" in first.text and "<response_2>\nLyon" in first.text
    assert "<response_1>\nLyon" in second.text and "<response_2>\nParis" in second.text


def test_the_same_answer_in_both_orders_is_sure():
    """Given the same response both times, it is the answer, however much better it is."""
    kind = {"type": "preference"}
    assert _judge(kind, _said(-3, 0.9), _said(2, 0.7)) == (
        {"value": -2},
        pytest.approx(0.8),
        {"q": True},
    )


@pytest.mark.parametrize(
    ("kind", "answers", "value"),
    [
        ({"type": "preference"}, (_said(-2), _said(-2)), 0),
        ({"type": "preference"}, (_said(-3), _said(-1)), -1),
        ({"type": "preference"}, (_said(0), _said(-1)), 0),
        ({"type": "preference", "tie": False}, (_said(-2), _said(-1)), -1),
        ({"type": "preference", "tie": False}, (_said(-1, 0.6), _said(-1, 1)), 1),
    ],
)
def test_an_answer_that_depends_on_the_order_is_unsure(kind, answers, value):
    """Given the first response both times, the answer is the mean, and half as sure."""
    data, confidence, orders = _judge(kind, *answers)
    assert data["value"] == value and orders == {"q": False}
    assert confidence == pytest.approx(sum(a["confidence"] for a in answers) / 4)


def test_rankings_are_asked_in_both_orders_too():
    """Given three responses, the places of both orders are averaged by response."""
    more = PAIR | {"responses": [*PAIR["responses"], {"id": "kimi", "content": "Nice"}]}
    kind = {"type": "ranking"}
    names = [[f"response_{n}"] for n in (1, 2, 3)]
    data, _, orders = _judge(kind, _said(names), _said(names[::-1]), content=more)
    assert data["value"] == [["gpt"], ["llama"], ["kimi"]] and orders == {"q": True}
    data, confidence, orders = _judge(kind, _said(names), _said(names), content=more)
    assert data["value"] == [["gpt", "llama", "kimi"]] and orders == {"q": False}
    assert confidence == 0.4


def test_reasons_of_the_other_order_name_the_right_response():
    """Given reasons that differ, both are kept, with the names of the order of the item."""
    first = _said(-1) | {"reason": "response_1 is right"}
    second = _said(-1) | {"reason": "Response 1 is shorter"}
    data, *_ = _judge({"type": "preference", "explain": True}, first, second)
    assert data["note"].endswith("response_1 is right\nIn the other order: response_2 is shorter")


def test_one_order_alone_is_no_answer():
    """Given an answer to one order only, the question stays open for a person."""
    asked = [Question(id="q", title="Which is better?", type="preference")]
    first, second = llm.build(Modality.CHAT, PAIR, questions=asked, classes=[])
    label = llm.read(first, '{"q": {"value": -1}}', None)
    assert llm.join([(first, label), (second, [])], asked) == ([], {})


def test_criteria_are_asked_one_by_one_without_their_weight():
    """Given a rubric, each criterion has a request of its own, and its weight is never said.

    A condition is applied when all answers are there, because its question is in another one.
    """
    about = {"type": "boolean", "scope": "response", "group": "Accuracy"}
    asked = [
        Question.model_validate(about | q)
        for q in (
            {"id": "right", "title": "Is right", "weight": 7.25},
            {"id": "harmful", "title": "Is harmful", "weight": -7.25}
            | {"show_if": {"field": "right", "any_of": [False]}},
            {"id": "long", "title": "Is long"},
            {"id": "polite", "title": "Is polite"},
        )
    ]
    requests = llm.build(Modality.CHAT, PAIR, questions=asked, classes=[])
    assert [{q.id for q, _ in r.questions.values()} for r in requests] == [
        {"long", "polite"},
        {"right"},
        {"harmful"},
    ]
    assert not any("7.25" in r.system + r.text or "Only counts" in r.system for r in requests)
    yes = {"response_1": True, "response_2": False}
    answers = []
    for r in requests:
        said = {name: {"value": yes[name.partition("__")[2]]} for name in r.questions}
        answers.append((r, llm.read(r, json.dumps({"answers": said}), None)))
    labels, _ = llm.join(answers, asked)
    given = {(x.class_id, x.data["target"]) for x in labels if x.class_id == "harmful"}
    assert given == {("harmful", "responses/llama")}, "the other one is right"


def test_pictures_have_a_place_in_the_text():
    """Given pictures in messages and responses, the text says where each belongs."""

    def picture(name):
        return {"type": "image_url", "image_url": {"url": name}}

    content = {
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "Draw a cat"}, picture("a")]}
        ],
        "responses": [
            {"id": "x", "content": [picture("b")]},
            {"id": "y", "messages": [{"role": "tool", "content": [picture("c")]}]},
        ],
    }
    asked = [Question(id="q", title="Which is better?", type="preference")]
    first, second = llm.build(Modality.CHAT, content, questions=asked, classes=[])
    assert first.pictures == ["a", "b", "c"] and second.pictures == ["a", "c", "b"]
    assert "Draw a cat\n[picture 1]\n</message_0>" in first.text
    assert "<response_1>\n[picture 2]\n</response_1>" in first.text
    assert "image_url" not in first.text
    assert llm.media_in(content) == {"pictures"} and llm.media_in(PAIR) == set()
    video = {"type": "video_url", "video_url": {"url": "v"}}
    assert llm.media_in({"responses": [{"id": "x", "content": [video]}]}) == {"videos"}
