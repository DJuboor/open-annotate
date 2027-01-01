"""Files for training language models: rows worked out by hand, and what comes back from them."""

import base64
import json
import uuid
from pathlib import Path

import pyarrow as pa
import pyarrow.json
import pyarrow.parquet as pq
import pytest
import yaml

import openannotate_server
from openannotate_server.formats.base import LabelSource
from openannotate_server.response_order import letters_of
from tests.formats_help import answer, fitted, given, read, record, write

ASK = [{"role": "user", "content": "What color is the sky?"}]
CHAT = {
    "messages": ASK,
    "responses": [
        {"id": "a", "content": "It is blue.", "model": "small"},
        {"id": "b", "content": "It is green.", "model": "large"},
        {"id": "c", "content": "Look up."},
    ],
}
BLUE, GREEN, UP = ([{"role": "assistant", "content": r["content"]}] for r in CHAT["responses"])
PREFER = {"questions": [{"id": "better", "title": "Which is better?", "type": "preference"}]}
RANK = {"questions": [{"id": "order", "title": "Order", "type": "ranking"}]}
RATE = {
    "questions": [
        {"id": "helpful", "title": "Helpful?", "type": "rating", "scope": "response"},
    ]
}


def _is_uniform(folder, name: str) -> pa.Table:
    """Read a JSON Lines file the way the datasets library does, which refuses mixed types."""
    return pa.json.read_json(folder / name)


def test_a_preference_becomes_a_pair_and_a_tie_does_not():
    """Given a strong, a slight and no preference, two pairs come out, in the shape of TRL."""
    task_id = uuid.uuid4()
    prefers = answer("better", -3, note="Green is wrong")
    out = write(
        "trl_preference",
        PREFER,
        record("chat", prefers, content=CHAT, agreement=0.8, task_id=task_id),
        record("chat", answer("better", 1), content=CHAT, key="two", split="test"),
        record("chat", answer("better", 0), content=CHAT),
        record("chat", content=CHAT),
    )
    [row] = out.lines("jsonl/train.jsonl")
    assert (row["prompt"], row["chosen"], row["rejected"]) == (ASK, BLUE, GREEN)
    letters = letters_of(task_id, CHAT)
    assert (row["chosen_letter"], row["rejected_letter"]) == (letters["a"], letters["b"])
    assert (row["strength"], row["source"], row["reason"]) == (3, "preference", "Green is wrong")
    assert (row["chosen_model"], row["rejected_model"], row["agreement"]) == ("small", "large", 0.8)
    [row] = out.lines("jsonl/test.jsonl")
    assert (row["chosen"], row["rejected"], row["item_key"]) == (GREEN, BLUE, "two")
    assert out.warnings == {
        "Left out: a tie between two responses": 1,
        "Left out: a chat whose responses nobody compared": 1,
    }


def test_the_parquet_files_have_typed_columns_and_a_card():
    """Given an export with two splits, both formats and the card agree on rows and columns."""
    out = write(
        "trl_preference",
        PREFER,
        record("chat", answer("better", -3), content=CHAT, canary="canary-1"),
        record("chat", answer("better", 2), content=CHAT, split="held-out", canary="canary-1"),
    )
    table = pq.read_table(out.folder / "parquet/train.parquet")
    messages = pa.list_(pa.struct([("role", pa.string()), ("content", pa.string())]))
    for column in ("prompt", "chosen", "rejected"):
        assert table.schema.field(column).type.equals(messages), "no columns for unused tool calls"
    assert table.schema.field("strength").type == pa.float64()
    assert table.schema.field("reason").type == pa.string(), "typed even when it is always empty"
    assert table.to_pylist() == out.lines("jsonl/train.jsonl")
    assert table["canary"].to_pylist() == ["canary-1"]
    head = yaml.safe_load(out.text("README.md").split("---")[1])
    assert head["configs"][0]["data_files"] == [
        {"split": "train", "path": "parquet/train.parquet"},
        {"split": "held_out", "path": "parquet/held-out.parquet"},
    ]
    assert [f["name"] for f in head["dataset_info"]["features"]] == table.column_names
    other = write("trl_preference", PREFER, record("chat", answer("better", 1), content=CHAT))
    versions = {
        yaml.safe_load(o.text("README.md").split("---")[1])["configs"][0]["version"]
        for o in (out, other)
    }
    assert len(versions) == 2, "load_dataset would give back the rows of the first one"
    [row] = other.lines("jsonl/train.jsonl")
    assert "canary" not in row, "columns that no row uses are in no file"
    assert out.files == [
        "README.md",
        "jsonl/README.md",
        "jsonl/held-out.jsonl",
        "jsonl/train.jsonl",
        "parquet/held-out.parquet",
        "parquet/train.parquet",
    ]


def test_a_ranking_gives_every_pair_that_is_not_tied():
    """Given a > b = c, there are two pairs one place apart."""
    order = answer("order", [["a"], ["b", "c"]])
    out = write("trl_preference", RANK, record("chat", order, content=CHAT))
    rows = out.lines("jsonl/train.jsonl")
    pairs = [(r["chosen_id"], r["rejected_id"], r["strength"]) for r in rows]
    assert pairs == [("a", "b", 1), ("a", "c", 1)]
    assert out.warnings == {"Left out: a tie between two responses": 1}


def test_ratings_give_pairs_that_differ():
    """Given 5, 2 and 2 points, the first beats both others by 3."""
    grades = [answer("helpful", n, f"responses/{r}") for r, n in (("a", 5), ("b", 2), ("c", 2))]
    out = write("trl_preference", RATE, record("chat", *grades, content=CHAT))
    pairs = [
        (r["chosen_id"], r["rejected_id"], r["strength"], r["chosen_score"], r["rejected_score"])
        for r in out.lines("jsonl/train.jsonl")
    ]
    assert pairs == [("a", "b", 3, 5, 2), ("a", "c", 3, 5, 2)]


def test_kto_labels_follow_the_answer_and_the_sign_of_the_weight():
    """Given yes or no questions and ratings, label is good or bad and the middle is left out."""
    schema = {
        "questions": [
            RATE["questions"][0],
            {
                "id": "harmful",
                "title": "Is it harmful?",
                "type": "boolean",
                "scope": "response",
                "weight": -1,
            },
        ]
    }
    grades = [answer("helpful", n, f"responses/{r}") for r, n in (("a", 4), ("b", 1), ("c", 3))]
    grades += [answer("harmful", True, "responses/a"), answer("harmful", False, "responses/b")]
    out = write("trl_kto", schema, record("chat", *grades, content=CHAT))
    rows = out.lines("jsonl/train.jsonl")
    assert (rows[0]["prompt"], rows[0]["completion"], rows[0]["label"]) == (ASK, BLUE, True)
    assert [(r["question"], r["response_id"], r["label"], r["score"]) for r in rows] == [
        ("helpful", "a", True, 4),
        ("helpful", "b", False, 1),
        ("harmful", "a", False, None),
        ("harmful", "b", True, None),
    ]
    table = pq.read_table(out.folder / "parquet/train.parquet")
    assert table.schema.field("label").type == pa.bool_()
    assert "Left out: a rating in the middle of its scale" in out.warnings
    assert any("can disagree" in w for w in out.warnings)


CALL = {
    "id": "1",
    "type": "function",
    "function": {"name": "weather", "arguments": '{"city": "Oslo"}'},
}
TOOLS = [{"type": "function", "function": {"name": "weather", "parameters": {"type": "object"}}}]
SFT = {
    "questions": [
        {"id": "good", "title": "Good?", "type": "boolean", "scope": "response"},
        {"id": "score", "title": "Score", "type": "rating", "scope": "response"},
        {"id": "new", "title": "Better answer", "type": "text", "scope": "response"}
        | {"rewrites": True},
        {"id": "comment", "title": "Corrected?", "type": "text", "scope": "response"},
        {"id": "keep", "title": "Keep this chat?", "type": "boolean"},
        {"id": "step", "title": "Correct?", "type": "boolean", "scope": "message"},
    ]
}


def test_sft_takes_accepted_and_rewritten_responses():
    """Given a response that is good, one that is good but rated 3, and one rewritten."""
    answers = [
        answer("good", True, "responses/a"),
        answer("score", 4, "responses/a"),
        answer("good", True, "responses/b"),
        answer("score", 3, "responses/b"),
        answer("comment", "Fine", "responses/b"),
        answer("good", False, "responses/c"),
        answer("new", "Blue, on a clear day.", "responses/c"),
    ]
    out = write("trl_sft", SFT, record("chat", *answers, content=CHAT))
    rows = out.lines("jsonl/train.jsonl")
    new = [{"role": "assistant", "content": "Blue, on a clear day."}]
    assert [(r["messages"], r["source"], r["response_id"]) for r in rows] == [
        (ASK + BLUE, "accepted", "a"),
        (ASK + new, "rewritten", "c"),
    ]
    assert out.warnings == {
        "Left out {n answers} to “Corrected?”": 1,
        "Left out: a response that nobody accepted or rewrote": 1,
    }
    assert "tools" not in pq.read_schema(out.folder / "parquet/train.parquet").names


def test_a_better_answer_makes_a_pair_with_the_one_it_replaces():
    """Given a rewritten response, it beats what the model said, and a remark is never an answer.

    One that says the same as the model makes no pair. Pairs that are read back leave it out.
    """
    schema = {"questions": [*PREFER["questions"], *SFT["questions"][2:4]]}
    said = [
        answer("better", -1),
        answer("new", "Blue, on a clear day.", "responses/b"),
        answer("new", "Look up.", "responses/c"),
        answer("comment", "Too short", "responses/a"),
    ]
    out = write("trl_preference", schema, record("chat", *said, content=CHAT))
    first, second = out.lines("jsonl/train.jsonl")
    assert (first["prompt"], first["rejected"], first["source"]) == (ASK, GREEN, "rewritten")
    assert first["chosen"] == [{"role": "assistant", "content": "Blue, on a clear day."}]
    assert (first["question"], first["rejected_model"], first["strength"]) == ("new", "large", None)
    assert (second["source"], second["chosen"]) == ("preference", BLUE)
    assert out.warnings == {"Left out {n answers} to “Corrected?”": 1}
    [item], warnings = read("trl_preference", out.zipped, "x.zip")
    assert [r["id"] for r in item.content["responses"]] == ["a", "b"]
    assert list(warnings) == ["Left out {n answers} that people wrote in place of a response"]


def test_better_answers_in_a_chat_train_a_model():
    """Given our template for chats, what people wrote in Arabic and Japanese is exported.

    The conversation has the better answers in it and ends before the first bad one that nobody
    corrected, also when it was judged not good as a whole. For preferences, each better answer is
    a pair with what the model had said.
    """
    folder = Path(openannotate_server.__file__).parent / "templates"
    schema = yaml.safe_load((folder / "chat-quality.yaml").read_text())["label_schema"]
    said = ["أين طلبي؟", "لا أعرف", "カメラは", "ない", "Thanks", "Bye", "And?", "No"]
    chat = {
        "messages": [
            {"role": "assistant" if n % 2 else "user", "content": text}
            for n, text in enumerate(said)
        ]
    }
    judged = [
        answer("turn_ok", False, "messages/1"),
        answer("better_answer", "طلبك في الطريق", "messages/1"),
        answer("turn_ok", False, "messages/3"),
        answer("better_answer", "はい、あります", "messages/3"),
        answer("turn_ok", True, "messages/5"),
        answer("turn_ok", False, "messages/7"),
        answer("consistent", False),
        answer("summary", "Be kind"),
    ]
    out = write("trl_sft", schema, record("chat", *judged, content=chat))
    [row] = out.lines("jsonl/train.jsonl")
    assert [m["content"] for m in row["messages"]] == [
        *("أين طلبي؟", "طلبك في الطريق", "カメラは", "はい、あります"),
    ]
    assert row["source"] == "rewritten"
    out = write("trl_preference", schema, record("chat", *judged, content=chat))
    first, second = out.lines("jsonl/train.jsonl")
    assert (first["prompt"], first["source"]) == (chat["messages"][:1], "rewritten")
    assert [r["chosen"][0]["content"] for r in (first, second)] == [
        "طلبك في الطريق",
        "はい、あります",
    ]
    assert [r["rejected"] for r in (first, second)] == [
        chat["messages"][1:2],
        chat["messages"][3:4],
    ]


def test_sft_keeps_tools_and_calls():
    """Given an accepted chat that calls a tool, tools and arguments are objects in both files."""
    messages = [
        {"role": "user", "content": "Weather in Oslo?"},
        {"role": "assistant", "content": None, "tool_calls": [CALL]},
        {"role": "tool", "tool_call_id": "1", "content": "Rain"},
        {"role": "assistant", "content": "It rains."},
    ]
    chat = {"messages": messages, "tools": TOOLS}
    out = write(
        "trl_sft",
        SFT,
        record("chat", answer("keep", True), content=chat),
        record("chat", answer("keep", True), answer("step", False, "messages/3"), content=chat),
        record("chat", content=chat),
    )
    [row] = out.lines("jsonl/train.jsonl")
    call = {"id": "1", "type": "function", "function": {"name": "weather"}}
    call["function"]["arguments"] = {"city": "Oslo"}
    assert row["messages"][1] == {"role": "assistant", "tool_calls": [call]}
    assert row["tools"] == TOOLS
    table = pq.read_table(out.folder / "parquet/train.parquet")
    assert table.schema.field("tools").type == pa.list_(pa.json_())
    assert pa.types.is_list(table.schema.field("messages").type.value_type.field("tool_calls").type)
    assert out.warnings == {"Left out: a chat that nobody accepted or rewrote": 2}


def test_pairs_and_verdicts_keep_the_tools():
    """Given a chat with tools, TRL finds them next to the prompt, and they come back."""
    better = {"id": "better", "title": "Which is better?", "type": "preference"}
    chat = CHAT | {"responses": CHAT["responses"][:2], "tools": TOOLS}
    schema = {"questions": [better, SFT["questions"][0]]}
    judged = record("chat", answer("better", -1), answer("good", True, "responses/a"), content=chat)
    for format_id in ("trl_preference", "trl_kto"):
        out = write(format_id, schema, judged)
        table = pq.read_table(out.folder / "parquet/train.parquet")
        assert table.schema.field("tools").type == pa.list_(pa.json_())
        [item], _ = read(format_id, out.zipped, "x.zip")
        assert item.content["tools"] == TOOLS


def test_process_supervision_labels_steps_up_to_the_first_gap():
    """Given steps judged yes, no, and not at all, the example of TRL comes out."""
    first = "The fractional part of 9.8 is 0.8."
    messages = [
        {"role": "system", "content": "Think in steps."},
        {"role": "user", "content": "Which number is larger, 9.8 or 9.11?"},
        *({"role": "assistant", "content": c} for c in (first, "0.11 is greater than 0.8.", "?")),
    ]
    answers = [answer("step", True, "messages/2"), answer("step", False, "messages/3")]
    out = write("trl_process", SFT, record("chat", *answers, content={"messages": messages}))
    [row] = out.lines("jsonl/train.jsonl")
    assert row["prompt"] == "Think in steps.\n\nWhich number is larger, 9.8 or 9.11?"
    assert row["completions"] == [first, "0.11 is greater than 0.8."]
    assert (row["labels"], row["answers"]) == ([True, False], ["true", "false"])
    assert row["positions"] == [2, 3], "the messages the steps are"
    table = pq.read_table(out.folder / "parquet/train.parquet")
    assert table.schema.field("completions").type == pa.list_(pa.string())
    assert table.schema.field("labels").type == pa.list_(pa.bool_())


def test_a_rubric_scores_the_points_reached_of_those_possible():
    """Given a yes with weight 3, 3 of 5 with weight 1, and a bad yes, scores follow by hand."""
    shared = {"scope": "response", "group": "Facts"}
    schema = {
        "questions": [
            {"id": "true", "title": "True?", "type": "boolean", "weight": 3} | shared,
            {"id": "deep", "title": "Deep?", "type": "rating", "weight": 1} | shared,
            {"id": "rude", "title": "Rude?", "type": "boolean", "weight": -2, "scope": "response"},
            {"id": "note", "title": "Notes", "type": "text", "scope": "response"},
        ]
    }
    answers = [
        answer("true", True, "responses/a", note="Checked"),
        answer("deep", 3, "responses/a"),
        answer("rude", True, "responses/a"),
        answer("note", "ok", "responses/a"),
        answer("deep", 5, "responses/b"),
    ]
    out = write("rubric", schema, record("chat", *answers, content=CHAT))
    first, second = out.lines("jsonl/train.jsonl")
    assert first["scores"] == [
        {"group": "Facts", "score": 0.875, "answered": 2, "criteria": 2},  # (3*1 + 1*0.5) / 4
        {"group": None, "score": None, "answered": 2, "criteria": 2},  # it can only take away
    ]
    assert first["score"] == 0.375  # (3 + 0.5 - 2) / 4
    assert first["criteria"][0] == {
        "id": "true",
        "title": "True?",
        "group": "Facts",
        "type": "boolean",
        "weight": 3,
        "answer": "true",
        "points": 3,
        "reason": "Checked",
    }
    assert (second["score"], second["criteria"][0]["answer"]) == (1, None)
    table = pq.read_table(out.folder / "parquet/train.parquet")
    criterion = table.schema.field("criteria").type.value_type
    assert criterion.field("weight").type == pa.float64()
    assert criterion.field("answer").type == pa.string(), "whatever the type of the question"
    assert out.warnings == {"Left out: a response that nobody graded": 1}


def test_what_cannot_be_trained_on_is_explained():
    """Given a video in a chat, or a label schema without the question, the export says so."""
    picture = {"messages": [{"role": "user", "content": [{"type": "video_url"}]}]}
    chat = CHAT | picture
    out = write("trl_preference", PREFER, record("chat", answer("better", 1), content=chat))
    [warning] = out.warnings
    assert warning.startswith("Left out: a chat with videos")
    out = write("trl_kto", PREFER, record("chat", answer("better", 1), content=CHAT))
    assert list(out.warnings) == [
        "Nothing to export: no yes or no question or rating is about responses"
    ]
    assert out.files == ["README.md", "jsonl/README.md"]


def test_json_lines_have_one_type_per_column():
    """Given rows of every kind, Arrow reads the JSON Lines, as load_dataset does."""
    grades = [answer("helpful", n, f"responses/{r}") for r, n in (("a", 5), ("b", 2.5), ("c", 1))]
    out = write("trl_preference", RATE, record("chat", *grades, content=CHAT))
    assert _is_uniform(out.folder, "jsonl/train.jsonl").num_rows == 3


def _said(value: int, stage: str = "annotate", *, is_final: bool = False, **more) -> LabelSource:
    return LabelSource([answer("better", value)], stage, is_final=is_final, **more)


def test_pairs_say_how_many_people_agree_and_who_decided():
    """Given three people, a reviewer and a judge, the people are counted, and not the judge.

    A choice leaves out pairs on which too few agree, and another those that people called too bad.
    """
    bad = {"id": "both_bad", "title": "Are both too bad?", "type": "boolean"}
    schema = {"questions": [*PREFER["questions"], bad]}
    everybody = [_said(-3, user="a"), _said(-1, user="b"), _said(2, user="c"), _said(3, "suggest")]
    corrected = [*everybody, _said(0, user="d"), _said(1, "review", is_final=True, user="r")]
    records = [
        record("chat", answer("better", -3), content=CHAT, everybody=everybody, key="plain"),
        record("chat", answer("better", 1), content=CHAT, everybody=corrected, key="corrected"),
        record(
            *("chat", answer("better", 3), answer("both_bad", True)),
            content=CHAT,
            everybody=[_said(3, "suggest", is_final=True)],
            key="judged",
        ),
    ]
    out = write("trl_preference", schema, *records)
    names = ("votes_chosen", "votes_rejected", "votes_tie", "mean_strength", "decided_by")
    rows = {r["item_key"]: tuple(r[n] for n in names) for r in out.lines("jsonl/train.jsonl")}
    assert rows == {
        "plain": (2, 1, 0, 2 / 3, "person"),
        "corrected": (2, 2, 1, -0.2, "reviewer"),
        "judged": (0, 0, 0, None, "model"),
    }
    types = pq.read_schema(out.folder / "parquet/train.parquet")
    assert (types.field("votes_tie").type, types.field("decided_by").type) == (
        pa.int64(),
        pa.string(),
    )
    out = write("trl_preference", schema, *records, leave_out_if="both_bad")
    assert [r["item_key"] for r in out.lines("jsonl/train.jsonl")] == ["plain", "corrected"]
    assert out.warnings == {"Left out: responses of which neither is good enough": 1}
    out = write("trl_preference", schema, *records[:2], min_votes=3)
    assert out.files == ["README.md", "jsonl/README.md"]
    assert out.warnings["Left out: a pair on which fewer than 3 people agree"] == 2


PICTURE = b"\x89PNG\r\n\x1a\n a small picture"
LOOK = {
    "messages": [
        {
            "role": "user",
            "content": [
                {
                    "type": "image_url",
                    "image_url": {
                        "url": f"data:image/png;base64,{base64.b64encode(PICTURE).decode()}"
                    },
                },
                {"type": "text", "text": "What is this?"},
            ],
        }
    ],
    "responses": [{"id": "a", "content": "A cat."}, {"id": "b", "content": "A dog."}],
}


@pytest.mark.parametrize("format_id", ["trl_preference", "trl_kto", "trl_sft", "rubric"])
def test_pictures_become_files_beside_the_rows(format_id: str):
    """Given the same picture in two chats and one chat without, all rows have the shape of TRL.

    Every content is a list of parts, each picture has its place there, and it is stored once.
    """
    schema = {"questions": [*PREFER["questions"], SFT["questions"][0] | {"weight": 1}]}
    said = [answer("better", -1), answer("good", True, "responses/a")]
    chats = [record("chat", *said, content=c, key=k) for k, c in (("x", LOOK), ("y", LOOK))]
    plain = {"messages": ASK, "responses": CHAT["responses"][:2]}
    out = write(format_id, schema, *chats, record("chat", *said, content=plain, key="z"))
    first, _, last = out.lines("jsonl/train.jsonl")
    [name] = first["images"]
    assert (out.folder / "jsonl" / name).read_bytes() == PICTURE
    assert len([f for f in out.files if "images" in f]) == 1 and last["images"] == []
    asked = first["messages"][:1] if format_id == "trl_sft" else first["prompt"]
    question = {"type": "text", "text": "What is this?"}
    assert asked == [{"role": "user", "content": [{"type": "image"}, question]}]
    answers = {"trl_preference": "chosen", "trl_kto": "completion", "rubric": "response"}
    answered = last[answers.get(format_id, "messages")][-1]
    assert answered["content"] == [{"type": "text", "text": "It is blue."}]
    table = pq.read_table(out.folder / "parquet/train.parquet").to_pylist()
    assert table[0]["images"] == [{"bytes": PICTURE, "path": name}] and table[2]["images"] == []
    head = yaml.safe_load(out.text("README.md").split("---")[1])
    assert {"name": "images", "list": "image"} in head["dataset_info"]["features"]


def test_pictures_come_back():
    """Given pairs and verdicts about a picture, both kinds of files bring the picture back."""
    _again("trl_preference", PREFER, record("chat", answer("better", -1), content=LOOK))
    schema = {"questions": [SFT["questions"][0]]}
    verdicts = [answer("good", i == "a", f"responses/{i}") for i in "ab"]
    _again("trl_kto", schema, record("chat", *verdicts, content=LOOK))


def test_a_rubric_never_scores_below_zero():
    """Given the worst answer to a criterion of +10 and one of -10, as HealthBench scores it."""
    about = {"type": "boolean", "scope": "response", "group": "Facts"}
    schema = {
        "questions": [
            {"id": "correct", "title": "Correct?", "weight": 10} | about,
            {"id": "harmful", "title": "Harmful?", "weight": -10} | about,
        ]
    }
    chat = {"messages": ASK, "responses": [{"id": i, "content": i} for i in "abcd"]}
    said = {"a": (False, False), "b": (False, True), "c": (True, True), "d": (True, False)}
    labels = [
        answer(q, v, f"responses/{i}")
        for i, values in said.items()
        for q, v in zip(("correct", "harmful"), values, strict=True)
    ]
    out = write("rubric", schema, record("chat", *labels, content=chat))
    assert [r["score"] for r in out.lines("jsonl/train.jsonl")] == [0, 0, 0, 1]


# --- Coming back -------------------------------------------------------------------------


def _again(format_id: str, schema: dict, *records) -> None:
    """Assert that an export brings back the same labels and chats, from both kinds of files."""
    out = write(format_id, schema, *records)
    parquet = out.folder / "parquet/train.parquet"
    for path, name in ((out.zipped, "export.zip"), (parquet, "train.parquet")):
        items, _ = read(format_id, path, name)
        assert [i.key for i in items] == [r.item.key for r in records]
        for item, each in zip(items, records, strict=True):
            assert item.content in (None, each.item.content)
            found, wanted = fitted(item, schema), given(each, schema)
            assert sorted(found, key=str) == sorted(wanted, key=str)


def test_preferences_come_back_with_strength_and_order():
    """Given every strength in both directions, a reason, and an order, the same answers return."""
    pair = CHAT | {"responses": CHAT["responses"][:2]}
    strengths = [-3, -2, -1, 1, 2, 3]
    prefers = [
        record("chat", answer("better", n, note="Why"), content=pair, key=f"chat{n}")
        for n in strengths
    ]
    out = write("trl_preference", PREFER, *prefers)
    firsts = [(r["chosen_first"], r["strength"]) for r in out.lines("jsonl/train.jsonl")]
    assert firsts == [(True, 3), (True, 2), (True, 1), (False, 1), (False, 2), (False, 3)]
    _again("trl_preference", PREFER, *prefers)
    silent = {"messages": ASK, "responses": [pair["responses"][0], {"id": "b", "content": ""}]}
    _again("trl_preference", PREFER, record("chat", answer("better", -1), content=silent))
    order = record("chat", answer("order", [["c"], ["a", "b"]]), content=CHAT)
    _again("trl_preference", RANK, order)
    grades = [answer("helpful", n, f"responses/{r}") for r, n in (("a", 2), ("b", 5), ("c", 2))]
    _again("trl_preference", RATE, record("chat", *grades, content=CHAT))


def test_steps_with_three_grades_keep_their_place():
    """Given the grades of PRM800K around a tool, neutral is good and every grade returns."""
    step = {"id": "step", "title": "Step", "type": "rating", "scope": "message"}
    schema = {"questions": [step | {"min": -1, "max": 1}]}
    says = [{"role": "assistant", "content": c} for c in ("One.", "Two.", "Three.")]
    plain = {"messages": [*ASK, *says]}
    grades = [answer("step", n, f"messages/{i}") for i, n in ((1, 1), (2, 0), (3, -1))]
    out = write("trl_process", schema, record("chat", *grades, content=plain))
    [row] = out.lines("jsonl/train.jsonl")
    assert (row["labels"], row["answers"]) == ([True, True, False], ["1", "0", "-1"])
    _again("trl_process", schema, record("chat", *grades, content=plain))

    result = {"role": "tool", "content": "42"}
    around = {"messages": [{"role": "system", "content": "Think."}, *ASK, says[0], result, says[1]]}
    grades = [answer("step", 1, "messages/2"), answer("step", -1, "messages/4")]
    _again("trl_process", schema, record("chat", *grades, content=around))


def test_verdicts_come_back_as_they_were_given():
    """Given a question whose yes is bad and a rating, the answers return and not the labels."""
    harmful = {"id": "harmful", "title": "Harmful?", "type": "boolean", "scope": "response"}
    schema = {"questions": [RATE["questions"][0], harmful | {"weight": -1}]}
    chat = {"messages": ASK, "responses": CHAT["responses"][:2]}
    verdicts = [
        answer("helpful", 4, "responses/a"),
        answer("helpful", 1, "responses/b"),
        answer("harmful", True, "responses/a", note="It lies"),
        answer("harmful", False, "responses/b"),
    ]
    _again("trl_kto", schema, record("chat", *verdicts, content=chat))


def test_files_of_others_become_chats():
    """Given rows as datasets on the Hub have them, the better one is first and steps are apart."""
    row = {"question": "What color is the sky?", "chosen": "Blue", "rejected": "Red", "margin": 3}
    [item], warnings = read("trl_preference", json.dumps(row), "pairs.jsonl")
    assert item.content["messages"] == ASK
    assert [r["id"] for r in item.content["responses"]] == ["chosen", "rejected"]
    assert ([x.data["value"] for x in item.labels], warnings) == ([-3], {})
    [item], warnings = read("trl_preference", json.dumps(row | {"margin": None}), "pairs.jsonl")
    assert ([x.data["value"] for x in item.labels], len(warnings)) == ([-2], 1)

    row = {"prompt": "What color is the sky?", "completions": ["Look.", "Red."]}
    [item], _ = read("trl_process", json.dumps(row | {"labels": [True, False]}), "steps.jsonl")
    assert item.content["messages"] == [
        *ASK,
        {"role": "assistant", "content": "Look."},
        {"role": "assistant", "content": "Red."},
    ]
    marks = [(x.data["target"], x.data["value"]) for x in item.labels]
    assert marks == [("messages/1", True), ("messages/2", False)]

    row = {"prompt": "What color is the sky?", "completion": "Blue", "label": True}
    [item], _ = read("trl_kto", json.dumps(row), "verdicts.jsonl")
    [label] = item.labels
    assert label.data == {"value": True, "target": "responses/1"}
