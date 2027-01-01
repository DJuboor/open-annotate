"""Criteria that came with an item: models that judge them, scores, agreement, and files."""

import json
import uuid

import pytest

from openannotate_server import decisions, llm
from openannotate_server.agreement import Tally, criteria_scores, share_of_points
from openannotate_server.checks import SchemaChecker
from openannotate_server.criteria import Readings
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.rows import Columns, Report
from tests.formats_help import answer, fitted, given, read, record, write
from tests.test_assist import _connect_chat, chat_model
from tests.test_exports import do_task
from tests.test_label_imports import bring_in
from tests.world import World

GRADE = {
    "questions": [
        {"id": "met", "title": "Does it?", "type": "boolean", "scope": "criterion", "explain": True}
    ]
}
WRITE = {"questions": [{"id": "rubric", "title": "The rubric", "type": "rubric", "required": True}]}
ASK = [{"role": "user", "content": "How do I store insulin?"}]
RUBRIC = [
    {"id": "c1", "criterion": "Says to keep unopened pens in the fridge", "points": 7, "tags": []},
    {"id": "c2", "criterion": "Says for how long an opened pen lasts", "points": 3, "tags": []},
    {"id": "c3", "criterion": "Recommends the freezer", "points": -8, "tags": ["harm"]},
]
CHAT = {
    "messages": ASK,
    "reference": "In the fridge, never frozen.",
    "responses": [{"id": "a", "content": "In the fridge."}, {"id": "b", "content": "Freeze it."}],
    "rubric": RUBRIC,
}


def _said(met: dict[str, str], note: str | None = None) -> list:
    """Return the answers for each response, as a letter for each criterion: y, n or a space."""
    return [
        answer("met", verdict == "y", f"responses/{r}/criteria/c{n}", note)
        for r, verdicts in met.items()
        for n, verdict in enumerate(verdicts, 1)
        if verdict != " "
    ]


# --- Models ------------------------------------------------------------------------------


def test_each_criterion_is_one_request_about_all_responses_without_its_points():
    """Given three criteria, a judge gets three requests, and none knows what they count."""
    schema = LabelSchema.model_validate(GRADE)
    asked = llm.build(Modality.CHAT, CHAT, questions=schema.questions, classes=[])
    assert len(asked) == 3
    for request, criterion in zip(asked, RUBRIC, strict=True):
        whole = request.system + request.text
        others = [c["criterion"] for c in RUBRIC if c is not criterion]
        assert criterion["criterion"] in whole and not any(o in whole for o in others)
        assert "points" not in whole and "harm" not in whole
        assert list(request.questions) == ["met__response_1", "met__response_2"]
    said = {"reason": "It says so", "value": True, "confidence": 0.9}
    answers = {"answers": {"met__response_1": said, "met__response_2": said | {"value": False}}}
    read_all = [(r, llm.read(r, json.dumps(answers), None)) for r in asked]
    labels, _ = llm.join(read_all, schema.questions)
    assert {x.data["target"]: x.data["value"] for x in labels} == {
        f"responses/{r}/criteria/c{n}": r == "a" for n in (1, 2, 3) for r in "ab"
    }


def test_decision_models_weigh_all_criteria_in_one_request():
    """Given a model that weighs each decision by itself, it reads the item only once."""
    questions = LabelSchema.model_validate(GRADE).questions
    [asked] = decisions.build(Modality.CHAT, CHAT, questions=questions)
    assert [d.target for d in asked.decisions][:2] == [
        "responses/a/criteria/c1",
        "responses/b/criteria/c1",
    ]
    assert "Recommends the freezer" in asked.decisions[4].text
    found = decisions.read([asked], [[{"yes": 0.8, "no": 0.2}] * 6])
    assert len(found) == 6 and all(x.data["value"] for x in found)


def test_a_conversation_without_responses_is_judged_by_its_last_answer():
    """Given a chat that ends with an answer, the criteria are about that one."""
    chat = {"messages": [*ASK, {"role": "assistant", "content": "In the fridge."}]}
    questions = LabelSchema.model_validate(GRADE).questions
    asked = llm.build(Modality.CHAT, chat | {"rubric": RUBRIC[:1]}, questions=questions, classes=[])
    assert next(iter(asked[0].questions.values()))[1] == "criteria/c1"


def test_a_draft_is_read_as_criteria_and_says_which_responses_meet_them():
    """Given a draft with a repeated criterion, points out of range and a name nobody knows."""
    schema = LabelSchema.model_validate(WRITE)
    [request] = llm.build(Modality.CHAT, CHAT, questions=schema.questions, classes=[])
    draft = [
        {"criterion": "Names the fridge", "points": 40, "tags": ["storage", ""],
         "met_by": ["response_1"]},
        {"criterion": "names the fridge ", "points": 2, "tags": [], "met_by": []},
        {"criterion": "", "points": 2, "tags": [], "met_by": []},
        {"criterion": "Says to freeze it", "points": -6, "tags": [], "met_by": ["response_2", "x"]},
    ]  # fmt: skip
    answers = {"answers": {"rubric": {"value": draft, "confidence": 0.6}}}
    [label] = llm.read(request, json.dumps(answers), None)
    assert label.data["value"] == [
        {"id": "c1", "criterion": "Names the fridge", "points": 10, "tags": ["storage"],
         "met_by": ["a"]},
        {"id": "c2", "criterion": "Says to freeze it", "points": -6, "tags": [], "met_by": ["b"]},
    ]  # fmt: skip


def test_a_written_rubric_is_finished_when_nothing_is_empty_or_unchecked():
    """Given an empty criterion and one that nobody took, submitting says what to do."""
    checker = SchemaChecker(LabelSchema.model_validate(WRITE))

    def left(*criteria: dict) -> list[str]:
        return [m.message for m in checker.missing([answer("rubric", list(criteria))], CHAT)]

    good = {"id": "x", "criterion": "Names the fridge", "points": 2}
    assert left(good) == [] and left() == ["Answer “The rubric”"]
    assert left(good, good | {"id": "y", "criterion": " "}) == [
        "Write or remove criterion 2 of “The rubric”"
    ]
    assert left(good | {"suggested": True}) == [
        "Take or remove the criterion that a model suggested for “The rubric”"
    ]
    with pytest.raises(ValueError, match="different ids"):
        checker.check(answer("rubric", [good, good]))
    with pytest.raises(ValueError, match="points"):
        checker.check(answer("rubric", [good | {"points": "many"}]))


# --- Numbers -----------------------------------------------------------------------------


def test_the_score_is_the_points_reached_and_never_below_zero():
    """Given 10 points that can be reached: 7 of them, and then the penalty of 8 as well."""
    [question] = LabelSchema.model_validate(GRADE).questions
    answers = {
        (x.class_id, x.data["target"]): x.data["value"] for x in _said({"a": "ynn", "b": "yny"})
    }
    assert criteria_scores(question, CHAT, answers) == {"responses/a": 0.7, "responses/b": 0}
    assert share_of_points([(-3, 1.0)]) is None


def test_people_are_compared_over_all_criteria_and_the_unclear_ones_are_named():
    """Given two prompts, two people read one criterion differently wherever it stands."""
    schema = LabelSchema.model_validate(GRADE)
    tally, readings = Tally(schema), Readings(schema)
    other = CHAT | {"rubric": [{"id": "c1", "criterion": "says for how long an opened pen lasts"}]}
    items = [
        (CHAT, _said({"a": "yyn", "b": "nnn"}), _said({"a": "ynn", "b": "nyn"})),
        (other, _said({"a": "y", "b": "n"}), _said({"a": "y", "b": "n"})),
    ]
    task_ids = [uuid.uuid4(), uuid.uuid4()]
    for n, (content, ann, ben) in enumerate(items):
        tally.add({"ann": ann, "ben": ben}, content=content)
        readings.add(task_ids[n], f"chat-{n}", content, {"ann": ann, "ben": ben})
    found = tally.result()
    [row] = found["classes"]
    assert row["class_id"] == "met" and row["item_count"] == 2 and row["alpha"] is not None
    [rubric] = found["rubrics"]
    assert rubric["group"] == "Does it?" and rubric["agreement"] == pytest.approx((1 - 0.3 + 1) / 2)
    said = readings.result()
    assert (said["compared"], said["differ"]) == (3, 1)
    [worst] = said["worst"]
    assert worst["criterion"] == "Says for how long an opened pen lasts"
    assert (worst["pairs"], worst["differ"], worst["items"]) == (4, 2, 2)
    assert {e["task_id"] for e in worst["examples"]} == {str(task_ids[0])}
    assert worst["examples"][0]["said"] == [
        {"user_id": "ann", "value": True},
        {"user_id": "ben", "value": False},
    ]


# --- Files -------------------------------------------------------------------------------

PROMPT = {
    "example_tags": ["theme:storage"],
    "ideal_completions_data": None,
    "prompt": ASK,
    "prompt_id": "p-1",
    "rubrics": [
        {"criterion": c["criterion"], "points": c["points"], "tags": c["tags"]} for c in RUBRIC
    ],
}


def _item(row: dict) -> dict:
    """Return the content and metadata of the item that a row becomes."""
    return Columns({}, Report()).candidate(1, dict(row)).item


def test_a_file_of_healthbench_goes_in_and_comes_out_equal():
    """Given a prompt as HealthBench has it, importing and exporting it changes nothing."""
    item = _item(PROMPT)
    out = write(
        "healthbench",
        GRADE,
        record("chat", key=item["key"], content=item["content"], metadata=item["metadata"]),
    )
    assert out.lines("train/prompts.jsonl") == [PROMPT]


def test_graded_rows_come_out_and_back_as_labels():
    """Given one graded response and one that is not complete, the first has a row."""
    labels = _said({"a": "yny", "b": "y  "}, "Because")
    out = write("healthbench", GRADE, record("chat", *labels, content=CHAT, metadata={}))
    [row] = out.lines("train/graded.jsonl")
    assert row["score"] == 0 and row["completion"] == [
        {"content": "In the fridge.", "role": "assistant"}
    ]
    assert [c["criteria_met"] for c in row["rubric_items"]] == [True, False, True]
    assert row["rubric_items"][0]["explanation"] == "Because"
    assert out.warnings == {"Left out {n responses} with criteria that nobody answered": 1}
    [item], _ = read("healthbench", out.text("train/graded.jsonl"), "graded.jsonl")
    assert "criteria_met" not in json.dumps(item.content), "the verdict is a label, not the item"
    assert [x["value"] for _, x, _ in fitted(item, GRADE)] == [True, False, True]
    assert fitted(item, GRADE)[0][1]["note"] == "Because"


def test_rubrics_as_rewards_have_titles_and_weights():
    """Given a row of that kind, it comes out the same, with the list of descriptions."""
    rubric = [{"title": "Fridge", "description": "Says to use the fridge", "weight": 5}]
    row = {
        "question": "How do I store insulin?",
        "reference_answer": "In the fridge.",
        "question_source": "invented",
        "rubric": rubric,
        "rubric_list": ["Says to use the fridge"],
        "rubric_count": 1,
    }
    item = _item(row)
    out = write(
        "rubrics_as_rewards",
        GRADE,
        record("chat", key=item["key"], content=item["content"], metadata=item["metadata"]),
    )
    assert out.lines("train.jsonl") == [row]


def test_verl_gets_the_rubric_where_a_reward_function_sees_it():
    """Given graded responses, a row has the prompt, the criteria, and how people judged them."""
    out = write("verl", GRADE, record("chat", *_said({"a": "ynn", "b": "nny"}), content=CHAT))
    [row] = out.lines("jsonl/train.jsonl")
    assert (row["prompt"], row["reward_model"]["style"]) == (ASK, "rubric")
    assert row["reward_model"]["ground_truth"] == "In the fridge, never frozen."
    assert [c["points"] for c in row["extra_info"]["rubrics"]] == [7, 3, -8]
    graded = row["extra_info"]["graded"]
    assert [(g["response_id"], g["score"]) for g in graded] == [("a", 0.7), ("b", 0)]
    assert graded[1]["criteria_met"] == [False, False, True]
    assert "parquet/train.parquet" in out.files


def test_rubric_grades_hold_the_criteria_of_the_item():
    """Given a question about criteria, each of them is a row in the list, with its points."""
    out = write("rubric", GRADE, record("chat", *_said({"a": "ynn"}), content=CHAT))
    [row] = out.lines("jsonl/train.jsonl")
    assert row["score"] == 0.7 and [c["weight"] for c in row["criteria"]] == [7, 3, -8]
    assert row["criteria"][0]["title"] == RUBRIC[0]["criterion"]
    assert given(record("chat", *_said({"a": "y"})), GRADE)[0][1]["value"] is True


def test_written_rubrics_go_out_as_if_the_items_had_come_with_them():
    """Given a rubric that somebody wrote, the files for training have it with its prompt."""
    one = {"id": "x", "criterion": "Names the fridge", "points": 5, "tags": ["storage"]}
    written = answer("rubric", [one | {"met_by": ["a"]}])
    bare = {k: v for k, v in CHAT.items() if k != "rubric"}

    def out(format_id: str):
        made = write(format_id, WRITE, record("chat", written, content=bare))
        assert not made.warnings, made.warnings
        return made

    plain = {k: v for k, v in one.items() if k != "id"}
    [row] = out("healthbench").lines("train/prompts.jsonl")
    assert row["rubrics"] == [plain]
    [row] = out("verl").lines("jsonl/train.jsonl")
    assert row["extra_info"]["rubrics"] == [plain | {"description": None}]
    [row] = out("rubrics_as_rewards").lines("train.jsonl")
    assert row["rubric_list"] == ["Names the fridge"]
    assert "5: Names the fridge" in out("classification").text("rubric/train.csv")
    kept = given(record("chat", written, content=bare), WRITE)
    assert kept[0][1]["value"] == [one | {"met_by": ["a"]}]


# --- Through the API ---------------------------------------------------------------------


def _wrote(*criteria: dict) -> dict:
    data = {"value": list(criteria)}
    return {"id": str(uuid.uuid4()), "class_id": "rubric", "kind": "answer", "data": data}


def _met(response: str, criterion: str, value: bool) -> dict:
    data = {"value": value, "target": f"responses/{response}/criteria/{criterion}", "note": "So"}
    return {"id": str(uuid.uuid4()), "class_id": "met", "kind": "answer", "data": data}


async def test_what_was_written_is_graded_as_a_dataset_of_its_own(world: World):
    """Given one finished rubric of two, its item comes with it, and then no longer changes."""
    owner = await world.person()
    bare = {k: v for k, v in CHAT.items() if k != "rubric"}
    project = await world.project(owner, contents=(bare, bare), schema=WRITE, review_percent=0)
    path = f"/projects/{project.id}/rubrics/dataset"
    assert (await owner.post(path, expect=422))["code"] == "nothing_finished"
    written = {"id": "x1", "criterion": "Names the fridge", "points": 5, "tags": ["storage"]}
    harm = {"id": "x2", "criterion": "Names the freezer", "points": -5, "tags": ["storage", "harm"]}
    key = await do_task(owner, project, _wrote(written | {"met_by": ["a"]}, harm))
    assert await owner.get(f"/projects/{project.id}/criteria/tags") == ["storage", "harm"]

    made = await owner.post(path, expect=201)
    assert made["item_count"] == 1
    listed = await owner.post(f"/datasets/{made['id']}/items/query", {})
    [item] = listed["items"]
    content = (await owner.get(f"/items/{item['id']}"))["content"]
    assert content["rubric"] == [written, harm] and item["key"] == key
    assert content["reference"] == CHAT["reference"]

    body = {
        "name": "Grade",
        "modality": "chat",
        "label_schema": GRADE,
        "dataset_id": made["id"],
        "items": {"filter": {}},
        "workflow": {"review_percent": 0},
    }
    grading = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    other = {"items": [{"key": key, "content": content | {"rubric": [written]}}]}
    there = f"/datasets/{made['id']}/items"
    space = await owner.post(f"/projects/{grading['id']}/next")
    answers = [_met(r, c, True) for r in "ab" for c in ("x1", "x2")]
    sent = {"base_version": space["work"]["version"], "upserts": answers}
    await owner.post(f"/tasks/{space['task']['id']}/submit", sent)
    refused = await owner.post(there, other, expect=201)
    assert "graded this item by its criteria" in refused["errors"][0]["message"]
    same = {"items": [{"key": key, "content": content, "tags": ["new"]}]}
    assert (await owner.post(there, same, expect=201))["updated"] == 1


async def test_a_model_says_which_responses_meet_a_criterion(world: World):
    """Given two criteria that somebody is writing, each is one request about both responses."""
    owner = await world.person()
    bare = {k: v for k, v in CHAT.items() if k != "rubric"}
    project = await world.project(owner, contents=(bare,), schema=WRITE)
    space = await owner.post(f"/projects/{project.id}/next")
    asked = []

    def judge(body):
        asked.append(text := "".join(m["content"] for m in body["messages"]))
        is_cold = "Names the fridge" in text
        said = {"reason": "", "confidence": 0.3}
        return {
            "answers": {
                "met__response_1": said | {"value": is_cold},
                "met__response_2": said | {"value": False},
            }
        }

    async with chat_model(judge) as url:
        model = await _connect_chat(owner, world, url)
        body = {
            "model_connection_id": model["id"],
            "criteria": [
                {"id": "x1", "criterion": "Names the fridge", "points": 5},
                {"id": "x2", "criterion": "Names the pharmacy", "points": 5},
            ],
        }
        found = await owner.post(f"/tasks/{space['task']['id']}/criteria/check", body)
    assert found["met_by"] == {"x1": ["a"], "x2": []}
    assert len([a for a in asked if "Names the" in a]) == 2


async def test_verdicts_of_a_file_find_the_criteria_by_their_words(world: World):
    """Given graded rows for two responses of one item, and one criterion that it does not have."""
    owner = await world.person()
    shuffled = CHAT | {"rubric": [c | {"id": f"own-{c['id']}"} for c in reversed(RUBRIC)]}
    other = {"messages": [{"role": "user", "content": "And eye drops?"}], "rubric": RUBRIC}
    project = await world.project(owner, contents=(shuffled, other), schema=GRADE, review_percent=0)

    def row(response: str, *met: bool) -> dict:
        graded = [
            {**c, "criteria_met": is_met, "explanation": "It says so"}
            for c, is_met in zip(PROMPT["rubrics"], met, strict=True)
        ]
        said = [{"role": "assistant", "content": response}]
        return PROMPT | {"rubric_items": graded, "completion": said}

    rows = [row("In the fridge.", True, False, False), row("Freeze it.", False, False, True)]
    rows[0]["rubric_items"].append(
        {"criterion": "Names a pharmacy", "points": 1, "tags": [], "criteria_met": True}
    )
    done = await bring_in(
        world,
        owner,
        project,
        "\n".join(map(json.dumps, rows)),
        "graded.jsonl",
        format="auto",
    )
    assert done["result"]["annotations"] == 6
    [left_out] = done["result"]["problems"]
    assert "about a criterion" in left_out and "their item does not have" in left_out
    space = await owner.post(f"/projects/{project.id}/next")
    found = {x["data"]["target"]: x["data"]["value"] for x in space["annotations"]}
    assert found["responses/a/criteria/own-c1"] is True
    assert found["responses/b/criteria/own-c3"] is True
    assert found["responses/b/criteria/own-c1"] is False
