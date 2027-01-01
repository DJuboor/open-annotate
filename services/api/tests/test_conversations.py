"""Talking with models while labeling: turns, streams, failures, and who may see what."""

import asyncio
import io
import json
import uuid
import zipfile

import numpy as np
import pyarrow.parquet as pq
import pytest
from sqlalchemy import select, update

from openannotate_server import conversations, firstpass, preferred, reports, work
from openannotate_server.db import session
from openannotate_server.models import Assignment, DatasetMap, Item, Project, Task, Turn, new_id
from tests.servers import serve, talker
from tests.test_exports import do_task, download, make
from tests.test_moving import move
from tests.test_quality import suggest
from tests.world import World

ASKED = {
    "questions": [
        {"id": "better", "title": "Which is better?", "type": "preference", "required": True},
        {"id": "safe", "title": "Is it safe?", "type": "boolean", "scope": "response"},
        {"id": "natural", "title": "Were you natural?", "type": "boolean", "scope": "message"},
        {"id": "solved", "title": "Was it solved?", "type": "boolean", "required": True},
    ]
}


async def parrot(asked):
    """Say who answers, with the first instruction and the last message."""
    first, last = asked["messages"][0], asked["messages"][-1]
    yield f"{first['content'] if first['role'] == 'system' else 'Nobody'} "
    yield f"heard {last['content']}"


async def connect(owner, world, url, name="Parrot", **more):
    body = {"name": name, "kind": "openai", "url": url, "model": "parrot"} | more
    return (await owner.post(f"/orgs/{world.org.id}/models", body, expect=201))["id"]


async def talk_about(owner, world, topics, speakers, people=(), schema=ASKED, rules=(), **talk):
    """Make a project in which people talk about these topics with these models."""
    contents = [t if isinstance(t, dict) else {"topic": t} for t in topics]
    dataset = await world.dataset(*contents)
    body = {
        "name": "Talks",
        "modality": "chat",
        "label_schema": schema,
        "dataset_id": str(dataset.id),
        "workflow": {"talk": {"models": speakers} | talk, "review_percent": 0} | dict(rules),
        "members": [{"user_id": str(p.id)} for p in people],
    }
    project = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    return project


def events_in(response):
    assert response.status_code == 200, response.text
    lines = [x.removeprefix("data: ") for x in response.text.split("\n\n") if x[:5] == "data:"]
    assert lines[-1] == "[DONE]"
    return [json.loads(x) for x in lines[:-1]]


async def say(person, task_id, number, message, expect=200):
    """Write a message, wait for all answers and return them by id."""
    path = f"/api/v1/tasks/{task_id}/turns"
    response = await person.client.post(path, json={"number": number, "message": message})
    if expect != 200:
        assert response.status_code == expect, response.text
        return response.json()
    return {e["response"]["id"]: e["response"] for e in events_in(response) if "response" in e}


def answer(question, value, target=None):
    data = {"value": value} | ({"target": target} if target else {})
    return {"id": str(new_id()), "class_id": question, "kind": "answer", "data": data}


async def judge(person, task_id, *answers, stage="annotate"):
    space = await person.get(f"/tasks/{task_id}?stage={stage}")
    body = {"stage": stage, "base_version": space["work"]["version"], "upserts": [*answers]}
    return await person.put(f"/tasks/{task_id}/annotations", body)


async def finish(person, task_id, *answers):
    space = await person.get(f"/tasks/{task_id}?stage=annotate")
    body = {"base_version": space["work"]["version"], "upserts": [*answers]}
    return await person.post(f"/tasks/{task_id}/submit", body)


@pytest.fixture
async def talking_people(world: World):
    """An owner, somebody who labels, and a project with two versions of a model."""
    owner, ann = await world.person(), await world.person("annotator", "Ann")
    async with talker(parrot) as url:
        model = await connect(owner, world, url)
        speakers = [
            {"model_id": model, "name": "Old", "system": "OLD"},
            {"model_id": model, "name": "New", "system": "NEW", "temperature": 0.5},
        ]
        project = await talk_about(owner, world, ["Cancel a hotel"], speakers, [ann], min_turns=2)
        task = (await ann.post(f"/projects/{project['id']}/next"))["task"]["id"]
        yield owner, ann, project, task


async def test_a_conversation_from_the_first_message_to_the_end(talking_people):
    """Two models answer each message, and what follows starts from the better answer."""
    owner, ann, _, task = talking_people
    first = await say(ann, task, 0, "Hello")
    assert sorted(r["content"] for r in first.values()) == ["NEW heard Hello", "OLD heard Hello"]
    refused = await say(ann, task, 1, "And now?", expect=409)
    assert refused["code"] == "not_judged" and "Which is better?" in refused["message"]

    await judge(
        ann, task, answer("better", 2, "turns/0"), answer("safe", True, "turns/0/responses/a")
    )
    await say(ann, task, 1, "And now?")
    space = await ann.get(f"/tasks/{task}")
    assert [t["chosen"] for t in space["turns"]] == ["b", None]
    sent = conversations.messages_of(
        conversations.content_with(space["item"]["content"], await _turns(task))
    )
    assert [m["content"] for m in sent] == ["Hello", first["b"]["content"], "And now?"]

    left = await finish(ann, task)
    assert {p["field"] for p in left["problems"]} == {"turns/1", "better@turns/1", "solved"}
    better = {"chosen": "a", "rewritten": "Here is how."}
    await ann.put(f"/tasks/{task}/turns/1", better, expect=204)
    done = await finish(ann, task, answer("better", -1, "turns/1"), answer("solved", True))
    assert (done["state"], done["problems"]) == ("done", [])
    seen = await owner.get(f"/tasks/{task}")
    assert (seen["turns"][1]["rewritten"], seen["turns"][1]["chosen"]) == ("Here is how.", "a")


async def _turns(task):
    async with session() as db:
        held = select(Assignment).where(Assignment.task_id == uuid.UUID(task))
        return await conversations.turns_of(db, (await db.scalars(held)).first())


async def test_who_judges_never_learns_which_model_it_was(talking_people):
    """The people who label see no names, no numbers and no instructions. The owner does later."""
    owner, ann, project, task = talking_people
    path = f"/api/v1/tasks/{task}/turns"
    told = (await ann.client.post(path, json={"number": 0, "message": "Hi"})).text
    told += json.dumps(await ann.get(f"/tasks/{task}"))
    told += json.dumps(await ann.get(f"/projects/{project['id']}"))
    for secret in ('"Old"', '"New"', "parrot-0125", "temperature", '"OLD"'):
        assert secret not in told, secret
    [turn] = (await owner.get(f"/tasks/{task}"))["turns"]
    assert {r["model"] for r in turn["responses"]} == {"Old", "New"}
    assert turn["responses"][0]["version"] == "parrot-0125" and turn["responses"][0]["tokens"] == 7
    assert (await owner.get(f"/projects/{project['id']}"))["workflow"]["talk"]["models"]


async def test_the_last_message_can_be_taken_back(talking_people):
    """Its answers and judgments go with it, and the ones before stay."""
    _, ann, _, task = talking_people
    await say(ann, task, 0, "Hello")
    await judge(ann, task, answer("better", 0, "turns/0"))
    await say(ann, task, 1, "Oops")
    await judge(ann, task, answer("better", 1, "turns/1"), answer("natural", True, "turns/1"))
    assert (await ann.call("DELETE", f"/tasks/{task}/turns/0", 409))["code"]
    await ann.delete(f"/tasks/{task}/turns/1")
    space = await ann.get(f"/tasks/{task}")
    assert [t["message"] for t in space["turns"]] == ["Hello"]
    assert [a["data"]["target"] for a in space["annotations"]] == ["turns/0"]
    await ann.put(f"/tasks/{task}/turns/0", {"chosen": "b"}, expect=204)


async def test_a_model_that_breaks_off_can_be_asked_again_alone(world: World):
    """The other answer stays, the person reads what they can do, and the owner what happened."""
    owner, ann, calls = await world.person(), await world.person("annotator", "Ann"), []

    async def shaky(asked):
        calls.append(asked["messages"][0]["content"])
        yield "I will tell you"
        if calls[-1] == "SHAKY" and calls.count("SHAKY") == 1:
            raise ConnectionError
        yield " everything"

    async with talker(shaky) as url:
        model = await connect(owner, world, url)
        speakers = [{"model_id": model, "system": s} for s in ("SHAKY", "STEADY")]
        project = await talk_about(owner, world, ["Trains"], speakers, [ann])
        task = (await ann.post(f"/projects/{project['id']}/next"))["task"]["id"]
        said = await say(ann, task, 0, "When?")
        [bad] = [r for r in said.values() if r["state"] == "failed"]
        assert bad["problem"].startswith("This answer broke off") and bad["error"] is None
        shown = (await owner.get(f"/tasks/{task}"))["turns"][0]["responses"]
        assert any(r["error"] for r in shown)
        again = f"/api/v1/tasks/{task}/turns/0/responses/{bad['id']}/again"
        events = events_in(await ann.client.post(again))
        assert {e["response"]["content"] for e in events if "response" in e} == {
            "I will tell you everything"
        }
        assert sorted(calls) == ["SHAKY", "SHAKY", "STEADY"]
        names = {
            m["name"]
            for m in (await owner.get(f"/projects/{project['id']}"))["workflow"]["talk"]["models"]
        }
        assert names == {"Parrot", "Parrot (2)"}


@pytest.mark.parametrize("cuts", [1, 2])
async def test_an_answer_cut_off_after_thinking_is_asked_for_once_more(world: World, cuts: int):
    """Thoughts used up the length. The next try counts, and a second cut one cannot be judged."""
    owner, ann, asked = await world.person(), await world.person("annotator", "Ann"), []

    async def thinker(call):
        asked.append(call.json)
        is_cut = len(asked) <= cuts
        said = "<think>Hm.</think>Here is a" + ("" if is_cut else " plan.")
        choice = {"message": {"content": said}, "finish_reason": "length" if is_cut else "stop"}
        return 200, {"choices": [choice]}

    async with serve(thinker) as url:
        model = await connect(owner, world, url)
        project = await talk_about(owner, world, ["A"], [{"model_id": model}], [ann], answers=1)
        task = (await ann.post(f"/projects/{project['id']}/next"))["task"]["id"]
        asked.clear()
        said = (await say(ann, task, 0, "Plan my week"))["a"]
        [shown] = (await owner.get(f"/tasks/{task}"))["turns"][0]["responses"]
    assert len(asked) == 2
    if cuts == 1:
        assert (said["state"], said["content"], said["cut"]) == ("done", "Here is a plan.", False)
    else:
        assert said["state"] == "failed" and "used up the greatest length" in shown["error"]
        assert said["problem"] == "This answer broke off in the middle"


async def test_answers_are_finished_when_the_browser_goes_away(world: World):
    """Given a connection that ends early, the server keeps the whole answer, and sends no copy."""
    owner, gate, asked = await world.person(), asyncio.Event(), []

    async def slow(request):
        asked.append(request)
        yield "First"
        await gate.wait()
        yield " and last"

    async with talker(slow) as url:
        model = await connect(owner, world, url)
        talk = {"models": [{"model_id": model}], "answers": 1}
        project = await talk_about(owner, world, ["Ships"], talk["models"], answers=1)
        task = (await owner.post(f"/projects/{project['id']}/next"))["task"]["id"]
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.5):
                await say(owner, task, 0, "Go")
        space = await owner.get(f"/tasks/{task}?stage=annotate")
        assert space["turns"][0]["responses"][0]["state"] == "writing"
        assert (await say(owner, task, 1, "More", expect=409))["code"] == "still_writing"
        watching = asyncio.create_task(owner.client.get(f"/api/v1/tasks/{task}/turns/0"))
        await asyncio.sleep(0.1)
        gate.set()
        whole = [e["response"]["content"] for e in events_in(await watching) if "response" in e]
        assert whole == ["First and last"]
        assert (await say(owner, task, 0, "Go"))["a"]["content"] == "First and last"
        assert len(asked) == 1


async def test_an_answer_whose_server_died_can_be_asked_again(talking_people):
    """Nobody writes it any more, so it counts as failed, and asking again completes it."""
    _, ann, _, task = talking_people
    await say(ann, task, 0, "Hello")
    async with session() as db:
        turn = await db.scalar(select(Turn).join(Assignment).where(Assignment.task_id == task))
        left = {"id": "a", "state": "writing", "content": "Hel", "seen_at": 0}
        left |= {k: turn.responses[0][k] for k in ("model", "model_id")}
        await db.execute(
            update(Turn)
            .where(Turn.assignment_id == turn.assignment_id)
            .values(responses=[left, turn.responses[1]])
        )
        await db.commit()
    [a, b] = (await ann.get(f"/tasks/{task}"))["turns"][0]["responses"]
    assert (a["state"], b["state"]) == ("failed", "done") and "stopped" in a["problem"]
    events_in(await ann.client.post(f"/api/v1/tasks/{task}/turns/0/responses/a/again"))
    [a, _] = (await ann.get(f"/tasks/{task}"))["turns"][0]["responses"]
    assert a["state"] == "done" and a["content"].endswith("heard Hello")


async def test_the_models_answer_first_messages_right_away(world: World):
    """An item that ends with a question needs no message of the person first."""
    owner = await world.person()
    async with talker(parrot) as url:
        model = await connect(owner, world, url)
        started = {
            "messages": [
                {"role": "system", "content": "Be kind."},
                {"role": "user", "content": "Why?"},
            ]
        }
        speakers = [{"model_id": model, "system": "BOTH"}]
        project = await talk_about(owner, world, [started, {"topic": ""}], speakers, answers=1)
        first, free = (await owner.post(f"/projects/{project['id']}/next"))["task"]["id"], None
        assert (await say(owner, first, 0, None))["a"]["content"] == "BOTH\n\nBe kind. heard Why?"
        free = await owner.post(f"/projects/{project['id']}/next", {"skip_task_id": first})
        assert (await say(owner, free["task"]["id"], 0, None, expect=422))["code"] == "invalid"


async def test_a_conversation_draws_its_models_and_keeps_them(world: World):
    """With three models and one answer, every turn of a conversation is with the same model."""
    owner = await world.person()
    async with talker(parrot) as url:
        model = await connect(owner, world, url)
        speakers = [{"model_id": model, "name": n} for n in ("One", "Two", "Three")]
        project = await talk_about(owner, world, ["A"], speakers, answers=1, max_turns=4)
        task = (await owner.post(f"/projects/{project['id']}/next"))["task"]["id"]
        for number in range(4):
            await say(owner, task, number, f"Message {number}")
        assert len({t.responses[0]["model"] for t in await _turns(task)}) == 1
        assert (await say(owner, task, 4, "More", expect=409))["code"] == "conversation_full"


async def test_a_reviewer_corrects_judgments_and_the_person_goes_on(world: World):
    """Sent back, the conversation continues where it was. Reviewers do not talk to models."""
    owner, ann = await world.person(), await world.person("annotator", "Ann")
    rita = await world.person("reviewer", "Rita")
    async with talker(parrot) as url:
        model = await connect(owner, world, url)
        speakers = [{"model_id": model, "name": n} for n in ("One", "Two")]
        rules = {"review_percent": 100}
        project = await talk_about(owner, world, ["A"], speakers, [ann, rita], rules=rules)
        task = (await ann.post(f"/projects/{project['id']}/next"))["task"]["id"]
        await say(ann, task, 0, "Hello")
        judged = [answer("better", 1, "turns/0"), answer("solved", True)]
        assert (await finish(ann, task, *judged))["state"] == "review"

        space = await rita.post(f"/projects/{project['id']}/next", {"stage": "review"})
        assert [t["message"] for t in space["turns"]] == ["Hello"]
        assert space["turns"][0]["responses"][0]["model"] is None
        await judge(rita, task, answer("better", -1, "turns/0"), stage="review")
        await say(rita, task, 1, "Me too", expect=409)
        back = await rita.post(f"/tasks/{task}/return", {"comment": "Go on a little"})
        assert back["state"] == "todo"

        space = await ann.post(f"/projects/{project['id']}/next")
        assert space["returned_because"] == "Go on a little" and len(space["turns"]) == 1
        await say(ann, task, 1, "More")
        assert (await finish(ann, task, answer("better", 0, "turns/1")))["state"] == "review"
        space = await rita.post(f"/projects/{project['id']}/next", {"stage": "review"})
        assert len(space["turns"]) == 2
        body = {"stage": "review", "base_version": space["work"]["version"]}
        body["upserts"] = [answer("better", 3, "turns/1")]
        assert (await rita.post(f"/tasks/{task}/accept", body))["state"] == "done"
        seen = await owner.get(f"/tasks/{task}")
        assert len(seen["turns"]) == 2, "the final labels are the reviewer's, the words are Ann's"
        [row] = _rows(await _export(world, owner, project, "trl_sft"))
        preferred = seen["turns"][1]["responses"][1]["content"]
        assert row["messages"][-1]["content"] == preferred, "nothing follows from the other one"


async def test_rules_that_cannot_work_are_refused(world: World):
    """Such as a model that only finds boxes, or several people for one conversation."""
    owner = await world.person()

    async def detector(call):
        able = {"task": "detect", "modalities": ["image"], "kinds": ["bbox"], "model": "d"}
        return 200, {"capabilities": [able]}

    async with serve(detector) as url:
        body = {"name": "Boxes", "kind": "http", "url": url}
        boxes = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
        await owner.post(f"/models/{boxes['id']}/check")

        async def refused(speakers, code, rules=()):
            body = {
                "name": "Talks",
                "modality": "chat",
                "label_schema": ASKED,
                "workflow": {"talk": {"models": speakers, "answers": 1}} | dict(rules),
            }
            path = f"/orgs/{world.org.id}/projects"
            assert (await owner.post(path, body, expect=422))["code"] == code

        await refused([{"model_id": boxes["id"]}], "model_cannot_help")
        await refused([{"model_id": str(new_id())}], "unknown_model")
        await refused([], "one_conversation_each", {"labels_per_item": 3})


async def test_endpoints_that_speak_a_little_differently(world: World):
    """One refuses max_tokens and temperature, thinks aloud, and does not stream."""
    owner, bodies = await world.person(), []

    async def odd(call):
        body = call.json
        bodies.append(body)
        for name, instead in (("max_tokens", "Use 'max_completion_tokens'"), ("temperature", "")):
            if name in body:
                said = f"Unsupported parameter: '{name}'. {instead}"
                return 400, {"error": {"message": said}}
        message = {"role": "assistant", "content": "<think>Hm, 42?</think>\n\nIt is 42."}
        return 200, {"model": "odd-1", "choices": [{"message": message, "finish_reason": "stop"}]}

    async with serve(odd) as url:
        model = await connect(owner, world, url, name="Odd")
        speakers = [{"model_id": model, "temperature": 0.2}]
        project = await talk_about(owner, world, ["A"], speakers, answers=1, max_turns=2)
        task = (await owner.post(f"/projects/{project['id']}/next"))["task"]["id"]
        bodies.clear()
        assert (await say(owner, task, 0, "What?"))["a"]["content"] == "It is 42."
        assert len(bodies) == 3 and bodies[-1]["max_completion_tokens"] == 8192
        await say(owner, task, 1, "Sure?")
        assert len(bodies) == 4, "it remembers"


async def test_a_function_that_somebody_serves_answers(world: World):
    """It gets the messages, and what it raises in the middle is told to the owner."""
    owner = await world.person()
    heard = []

    async def served(call):
        if call.path == "/capabilities":
            able = {"task": "reply", "modalities": ["chat"], "model": "echo"}
            return 200, {"capabilities": [able]}
        heard.append(call.json)
        lines = [{"text": "You said "}, {"text": call.json["messages"][-1]["content"]}]
        lines.append({"done": True} if len(heard) == 1 else {"detail": "ValueError: too loud"})
        return 200, "\n".join(map(json.dumps, lines)).encode()

    async with serve(served) as url:
        body = {"name": "Echo", "kind": "http", "url": url}
        model = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
        assert (await owner.post(f"/models/{model['id']}/check"))["ok"]
        project = await talk_about(owner, world, ["A"], [{"model_id": model["id"]}], answers=1)
        task = (await owner.post(f"/projects/{project['id']}/next"))["task"]["id"]
        assert (await say(owner, task, 0, "Hi"))["a"]["content"] == "You said Hi"
        assert heard[0]["max_tokens"] == 8192
        assert (await say(owner, task, 1, "HI"))["a"]["state"] == "failed"
        shown = (await _turns(task))[1].responses[0]
        assert shown["error"] == "ValueError: too loud"


# --- What comes out ----------------------------------------------------------------------


async def _held(owner, ann, project, task):
    """Hold a conversation of two turns: one answer is better, the other gets rewritten."""
    first = await say(ann, task, 0, "Hello")
    await judge(
        ann,
        task,
        answer("better", 2, "turns/0"),
        answer("safe", True, "turns/0/responses/a"),
        answer("safe", False, "turns/0/responses/b"),
    )
    second = await say(ann, task, 1, "And now?")
    await judge(ann, task, answer("better", -1, "turns/1"), answer("solved", True))
    await ann.put(f"/tasks/{task}/turns/1", {"chosen": "a", "rewritten": "So."}, expect=204)
    assert (await finish(ann, task))["state"] == "done"
    return first, second


def _rows(archive):
    return pq.read_table(io.BytesIO(archive.read("parquet/train.parquet"))).to_pylist()


async def _export(world, owner, project, format_id, **options):
    async with session() as db:
        row = await db.get_one(Project, uuid.UUID(project["id"]))
    made = await make(world, owner, row, format_id, **options)
    return zipfile.ZipFile(io.BytesIO(await download(owner, made)))


async def test_conversations_become_rows_to_train_on(world, talking_people):
    """Every judged turn is a pair with what was said before it, and a better answer one more."""
    owner, ann, project, task = talking_people
    first, second = await _held(owner, ann, project, task)
    hello = {"role": "user", "content": "Hello"}
    went_on = {"role": "assistant", "content": first["b"]["content"]}
    before = [hello, went_on, {"role": "user", "content": "And now?"}]

    pairs = _rows(await _export(world, owner, project, "trl_preference"))
    said = [(r["turn"], r["prompt"], r["chosen"][0]["content"], r["strength"]) for r in pairs]
    assert said == [
        (0, [hello], first["b"]["content"], 2),
        (1, before, "So.", None),
        (1, before, second["a"]["content"], 1),
    ]
    assert [r["rejected"][0]["content"] for r in pairs] == [
        first["a"]["content"],
        second["a"]["content"],
        second["b"]["content"],
    ]
    assert {pairs[0]["chosen_model"], pairs[0]["rejected_model"]} == {"Old", "New"}
    assert (pairs[0]["chosen_letter"], pairs[1]["source"]) == ("B", "rewritten")

    [verdict, other] = _rows(await _export(world, owner, project, "trl_kto"))
    assert (verdict["prompt"], verdict["label"], other["label"]) == ([hello], True, False)

    # The answer that the first turn went on with was not safe, so nothing is left to learn.
    archive = await _export(world, owner, project, "trl_sft")
    assert not [name for name in archive.namelist() if name.endswith(".parquet")]


async def test_a_conversation_is_learned_as_it_went_on(world, talking_people):
    """The answers people chose or wrote follow each other. A bad one ends it."""
    owner, ann, project, task = talking_people
    first = await say(ann, task, 0, "Hello")
    good = answer("safe", True, "turns/0/responses/b")
    await judge(ann, task, answer("better", 2, "turns/0"), good)
    await say(ann, task, 1, "And now?")
    await judge(ann, task, answer("better", -1, "turns/1"), answer("solved", True))
    await ann.put(f"/tasks/{task}/turns/1", {"chosen": "a", "rewritten": "So."}, expect=204)
    await finish(ann, task)
    [row] = _rows(await _export(world, owner, project, "trl_sft"))
    assert [m["content"] for m in row["messages"]] == [
        "Hello",
        first["b"]["content"],
        "And now?",
        "So.",
    ]
    assert row["source"] == "rewritten"


async def test_answers_say_which_turn_they_are_about(world, talking_people):
    """The table of a question has what the person wrote, or what the model answered."""
    owner, ann, project, task = talking_people
    first, _ = await _held(owner, ann, project, task)
    archive = await _export(world, owner, project, "classification")
    rows = [json.loads(x) for x in archive.read("better/train.jsonl").splitlines()]
    assert [(r["target"], r["text"], r["answer"]) for r in rows] == [
        ("turns/0", "Hello", 2),
        ("turns/1", "And now?", -1),
    ]
    rows = [json.loads(x) for x in archive.read("safe/train.jsonl").splitlines()]
    assert {r["target"]: r["text"] for r in rows} == {
        f"turns/0/responses/{i}": first[i]["content"] for i in "ab"
    }
    body = {"name": "x", "format": "argilla"}
    refused = await owner.post(f"/projects/{project['id']}/exports", body, 422)
    assert refused["code"] == "bad_format"
    refused = await owner.put(f"/tasks/{task}/gold", {}, 422)
    assert refused["code"] == "is_conversation"


@pytest.mark.parametrize("all_labels", [False, True])
async def test_conversations_move_to_another_installation(world, talking_people, all_labels):
    """Everything that was said and judged comes along, but not where the models are."""
    owner, ann, project, task = talking_people
    await _held(owner, ann, project, task)
    archive = await _export(world, owner, project, "openannotate", all_labels=all_labels)
    files = {name: archive.read(name) for name in archive.namelist()}
    talk = json.loads(files["export.json"])["talk"]
    assert [set(m) for m in talk["models"]] == [{"name", "system", "temperature"}] * 2
    [old] = [json.loads(x) for x in files["labels.jsonl"].splitlines()]
    moved = await move(world, owner, files)
    there = {"id": moved["project_id"]}
    again = await _export(world, owner, there, "openannotate", all_labels=all_labels)
    [new] = [json.loads(x) for x in again.read("labels.jsonl").splitlines()]
    assert new["turns"] == old["turns"] and len(old["turns"]) == 2
    assert new["labels"] == old["labels"]
    made = await owner.get(f"/projects/{moved['project_id']}")
    assert (made["workflow"]["talk"]["models"], made["workflow"]["talk"]["min_turns"]) == ([], 2)
    assert any("who answers" in p for p in moved["problems"])


# --- Which model people prefer -----------------------------------------------------------

TEAM = [("owner", "Olga"), ("annotator", "Ann"), ("annotator", "Ben")]
JUDGE = "Judge · 2027-01-01 00:00:00 UTC"


async def test_the_owner_learns_which_model_people_prefer(world, talking_people):
    """Every judged turn counts, equals too, and nobody who judges may ask."""
    owner, ann, project, task = talking_people
    values, newer = (2, -1), []
    for n, value in enumerate(values):
        await say(ann, task, n, f"Question {n}")
        shown = (await owner.get(f"/tasks/{task}"))["turns"][n]["responses"]
        models = {r["id"]: r["model"] for r in shown}
        newer.append(value if models["b"] == "New" else -value)
        solved = [answer("solved", True)] if n else []
        await judge(ann, task, answer("better", value, f"turns/{n}"), *solved)
    await finish(ann, task)
    path = f"/projects/{project['id']}/preferred-models"
    [question] = (await owner.get(path))["questions"]
    assert (question["id"], question["compared"]) == ("better", 2)
    new = next(m for m in question["models"] if m["model"] == "New")
    [old] = new["against"]
    assert (old["model"], old["compared"]) == ("Old", 2)
    assert new["preferred"] == sum(v > 0 for v in newer) and new["is_better"] is None
    assert {s["by"]: s["count"] for s in old["steps"]} == {v: newer.count(v) for v in newer}
    assert [x["asked"] for x in old["lost"]] == [
        f"Question {n}" for n, v in enumerate(newer) if v < 0
    ]
    await ann.get(path, expect=403)


def test_turns_of_one_conversation_count_less_than_separate_ones():
    """Given 60 wins of 100, the range is wider when they come in ten conversations of ten."""

    def between(tasks: list[tuple[int, int]]) -> tuple[float, float]:
        answers = {(n, "Ann"): won for n, won in enumerate(tasks)}
        return firstpass.wilson(*preferred._worth(answers))

    separate = between([(1, 1)] * 60 + [(0, 1)] * 40)
    alike = between([(10, 10)] * 6 + [(0, 10)] * 4)
    mixed = between([(6, 10)] * 10)
    assert separate == pytest.approx((0.502, 0.691), abs=0.001) == mixed
    assert alike == pytest.approx((0.313, 0.832), abs=0.001)
    assert between([(4, 4)] * 5)[0] < 0.6  # five conversations, not twenty comparisons


@pytest.mark.parametrize(
    ("times", "of", "is_better"),
    [
        (4, 4, None),
        (5, 5, None),
        (6, 6, True),
        (0, 6, False),
        (7, 8, None),
        (8, 9, True),
        (0, 0, None),
    ],
)
def test_a_few_wins_in_a_row_are_chance(times, of, is_better):
    """Given few comparisons, a model is better where the exact test says so, as for 6 of 6."""
    assert preferred._is_better(times, of) is is_better


async def test_ordinary_comparisons_count_when_responses_name_their_model(world: World):
    """A ranking of three named responses says which model is preferred to each other one."""
    owner = await world.person()
    responses = [{"id": i, "content": f"Say {i}", "model": f"m-{i}"} for i in "xyz"]
    asked = {"messages": [{"role": "user", "content": "Say it"}], "responses": responses}
    schema = {"questions": [{"id": "order", "title": "Best first", "type": "ranking"}]}
    project = await world.project(owner, contents=(asked,), schema=schema, review_percent=0)
    await do_task(owner, project, answer("order", [["y"], ["x", "z"]]))
    [question] = (await owner.get(f"/projects/{project.id}/preferred-models"))["questions"]
    found = [(m["model"], m["preferred"], m["equal"]) for m in question["models"]]
    assert found[0] == ("m-y", 2, 0) and sorted(found[1:]) == [("m-x", 0, 1), ("m-z", 0, 1)]


async def test_judged_comparisons_that_are_not_final_are_counted_apart(world: World):
    """Two people prefer different answers to one question, and only one judged another."""
    owner, ann = await world.person(), await world.person("annotator", "Ann")
    responses = [{"id": i, "content": f"Say {i}", "model": f"m-{i}"} for i in "xy"]
    asked = {"messages": [{"role": "user", "content": "Say it"}], "responses": responses}
    schema = {"questions": [{"id": "better", "title": "Better?", "type": "preference"}]}
    rules = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await world.project(ann, contents=(asked, asked, asked), schema=schema, **rules)
    await do_task(owner, project, answer("better", -1))
    await do_task(owner, project, answer("better", 1))
    await do_task(ann, project, answer("better", 1))
    found = await owner.get(f"/projects/{project.id}/preferred-models")
    assert (found["in_review"], found["to_judge"]) == (1, 1)


async def test_everybody_who_compared_counts_and_no_model(world: World):
    """Given two people who disagree, a reviewer who decides, and a model that finished a task.

    The three people count, each once. What the model answered is only said to be there, also when
    a person compared the same. A reviewer who accepts what the model said is the first to say so.
    """
    owner, ann, ben = [await world.person(role, name) for role, name in TEAM]
    responses = [{"id": i, "content": f"Say {i}", "model": f"m-{i}"} for i in "xy"]
    asked = {"messages": [{"role": "user", "content": "Say it"}], "responses": responses}
    schema = {"questions": [{"id": "better", "title": "Better?", "type": "preference"}]}
    rules = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await world.project(ann, ben, contents=(asked, asked), schema=schema, **rules)
    path = f"/projects/{project.id}"
    await do_task(ann, project, answer("better", -2))
    await do_task(ben, project, answer("better", 1))
    review = await owner.post(f"{path}/next", {"stage": "review"})
    task = f"/tasks/{review['task']['id']}"
    body = {"base_version": 0, "upserts": [answer("better", -1)]}
    await owner.post(f"{task}/accept", body)
    async with session() as db:
        query = select(Task.id).where(Task.project_id == project.id, Task.state == "todo")
        [other] = await db.scalars(query)
    await suggest(project, other, answer("better", 2), origin=JUDGE)
    accepted = {"origin": JUDGE, "min_confidence": 0.5, "blind_percent": 0}
    await owner.post(f"{path}/suggestions/accept", accepted, expect=202)
    await world.run_jobs()

    [question] = (await owner.get(f"{path}/preferred-models"))["questions"]
    assert (question["compared"], question["people"], question["brought_in"]) == (3, 3, 0)
    assert question["by_models"] == [{"name": "Judge", "compared": 1}]
    found = [(m["model"], m["preferred"], m["compared"]) for m in question["models"]]
    assert found == [("m-x", 2, 3), ("m-y", 1, 3)]
    first, second = (m["strength"] for m in question["models"])
    assert first["share"] > 0.5 > second["share"] and first["low"] < second["high"]

    async with session() as db:
        await work.send_to_review(db, [await db.get_one(Task, other)], owner.id)
        await db.commit()
    await owner.post(f"{path}/next", {"stage": "review"})
    await owner.post(f"/tasks/{other}/accept", {"base_version": 0})
    await reports.outdate(project.id, preferred.KIND)
    [question] = (await owner.get(f"{path}/preferred-models"))["questions"]
    assert (question["compared"], question["people"], question["by_models"]) == (4, 3, [])


async def test_what_people_prefer_is_known_for_each_group_and_on_the_map(world: World):
    """Given two models in random places, groups, map and cards say which one was preferred.

    New is better at both prompts about code and at one of the two others. Who judges the answers
    sees no model, but only which response was better.
    """
    owner, rita = await world.person(), await world.person("reviewer", "Rita")
    contents = [
        {
            "messages": [{"role": "user", "content": str(i)}],
            "responses": [
                {"id": "a", "content": "Yes", "model": "Old" if i % 2 else "New"},
                {"id": "b", "content": "No", "model": "New" if i % 2 else "Old"},
            ],
        }
        for i in range(4)
    ]
    schema = {"questions": [{"id": "better", "title": "Which is better?", "type": "preference"}]}
    project = await world.project(
        owner, rita, contents=tuple(contents), schema=schema, review_percent=0
    )
    dataset = await world.dataset_of(project)
    made, _ = await world.map_of(dataset)
    regions = [
        {"name": name, "x": 0.5, "y": 0.5, "count": 2, "examples": []}
        for name in ("Programs", "Talk")
    ]
    async with session() as db:
        for i, item in enumerate((await world.items_of(dataset)).values()):
            kept = await db.get_one(Item, item.id)
            kept.meta = {"category": "code" if i < 2 else "talk"}
        on_map = await db.get_one(DatasetMap, made.id)
        on_map.regions = regions
        on_map.region_of = np.array([0, 0, 1, 1], "<u2").tobytes()
        await db.commit()
    for _ in contents:
        task = (await owner.post(f"/projects/{project.id}/next"))["task"]["id"]
        asked = (await owner.get(f"/tasks/{task}"))["item"]["content"]["messages"][0]["content"]
        first_is_better = int(asked) != 1
        await finish(owner, task, answer("better", -1 if first_is_better else 1))

    path = f"/projects/{project.id}/preferred-models"
    found = await owner.get(path)
    assert {s["name"] for s in found["splits"]} == {"Groups of the map", "category"}
    assert found["questions"][0]["groups"] == []
    for by, names in (("metadata:category", ("code", "talk")), ("region", ("Programs", "Talk"))):
        [question] = (await owner.get(path, params={"by": by}))["questions"]
        won = {
            g["name"]: {m["model"]: m["preferred"] for m in g["models"]} for g in question["groups"]
        }
        assert won == {names[0]: {"New": 2, "Old": 0}, names[1]: {"New": 1, "Old": 1}}

    async def on_the_map(person) -> tuple[dict[str, int], str]:
        about = {"map_id": str(made.id), "by": "answer:better"}
        layer = await person.get(f"/projects/{project.id}/map/layer", params=about)
        body = {"map_id": str(made.id), "points": [0]}
        [card] = await person.post(f"/projects/{project.id}/map/items", body)
        return {v["name"]: v["count"] for v in layer["values"]}, card["task"]["said"][0]["text"]

    assert await on_the_map(owner) == ({"New": 3, "Old": 1}, "New is slightly better")
    assert await on_the_map(rita) == (
        {"First is slightly better": 3, "Second is slightly better": 1},
        "First is slightly better",
    )


async def test_topics_become_the_dataset_of_a_new_project(world: World):
    """Given a template and topics, a project starts with a conversation for each, in order.

    An empty topic leaves it to the person. Topics for a project without models are refused.
    """
    owner, ann = await world.person(), await world.person("annotator")
    [template] = [t for t in await owner.get("/schema-templates") if t["id"] == "talk-improve"]
    body = {
        "name": "Calls",
        "modality": "chat",
        "label_schema": template["label_schema"],
        "instructions": template["instructions"],
        "topics": [*template["topics"], ""],
        "members": [{"user_id": str(ann.id)}],
    }
    refused = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=422)
    assert "talk" in refused["message"] + str(refused["fields"])
    async with talker(parrot) as url:
        model = await connect(owner, world, url)
        body["workflow"] = {"talk": template["talk"] | {"models": [{"model_id": model}]}}
        project = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
        await world.run_jobs()
        assert (await owner.get(f"/projects/{project['id']}"))["progress"]["total"] == 6
        space = (await ann.post(f"/projects/{project['id']}/next"))["task"]["id"]
        task = await ann.get(f"/tasks/{space}?stage=annotate")
        assert task["item"]["content"] == {"topic": template["topics"][0]}
    [dataset] = await owner.get(f"/orgs/{world.org.id}/datasets")
    assert (dataset["name"], dataset["item_count"]) == ("Calls", 6)


async def test_a_model_that_a_project_talks_with_cannot_be_disconnected(world: World):
    """Given projects that talk with a model, it stays until they are archived or deleted."""
    owner = await world.person()
    async with serve(talker(parrot)) as url:
        one, two = [await connect(owner, world, url, name) for name in ("One", "Two")]
        speakers = [{"model_id": one}, {"model_id": two}]
        projects = [await talk_about(owner, world, ["Cooking"], speakers) for _ in range(4)]
    refused = await owner.delete(f"/models/{one}", expect=409)
    assert refused["code"] == "model_in_use"
    assert "in “Talks”, “Talks”, “Talks” and 1 more. Choose another model" in refused["message"]
    for project in projects[:3]:
        await owner.patch(f"/projects/{project['id']}", {"archived": True})
    refused = await owner.delete(f"/models/{one}", expect=409)
    assert "in “Talks”. Choose" in refused["message"]
    await owner.delete(f"/projects/{projects[3]['id']}", params={"confirm": "Talks"})
    await owner.delete(f"/models/{one}")
