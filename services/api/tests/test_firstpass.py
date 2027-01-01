"""Decision models, measuring them against people, and letting them finish what they are sure of."""

import asyncio
import json
import re
import time
import uuid
from collections import Counter
from datetime import UTC, datetime
from itertools import pairwise

import pytest
from PIL import Image
from sqlalchemy import insert, select, update

from openannotate_server import firstpass, reports, suggestions
from openannotate_server.db import session
from openannotate_server.labels import LabelSchema
from openannotate_server.models import (
    Annotation,
    Assignment,
    ModelConnection,
    Project,
    Submission,
    Task,
    WebhookDelivery,
    new_id,
)
from tests.servers import serve
from tests.world import CARS, World, connected, uid

MAIL = {
    "questions": [
        {"id": "spam", "title": "Is it spam?", "type": "boolean", "required": True},
        {
            "id": "topic",
            "title": "What is it about?",
            "type": "select",
            "options": [
                {"id": "billing", "name": "Billing", "description": "Payments and refunds"},
                {"id": "shipping", "name": "Shipping"},
            ],
        },
        {
            "id": "tone",
            "title": "Which tones does it have?",
            "type": "multiselect",
            "options": [{"id": "angry", "name": "Angry"}, {"id": "happy", "name": "Happy"}],
        },
        {"id": "stars", "title": "How polite is it?", "type": "rating", "min": 1, "max": 5},
        {
            "id": "refund",
            "title": "Do they want a refund?",
            "type": "boolean",
            "show_if": {"field": "topic", "any_of": ["billing"]},
        },
        {"id": "why", "title": "Why?", "type": "text"},
    ]
}
SPAM = {"questions": MAIL["questions"][:1]}
PAIR = {
    "questions": [{"id": "better", "title": "Which is better?", "type": "preference"}],
}


@pytest.fixture(autouse=True)
def impatient(monkeypatch):
    monkeypatch.setattr(suggestions, "RETRY_SECONDS", [0.01, 0.01])


# --- Decision APIs, as each company documents them ---------------------------------------


def _ask_all(questions, evidence, picture, think):
    """Let think weigh the options of every question. It returns a number for yes or no."""
    for name, q in questions.items():
        yield name, q, think(q["text"], q["options"], evidence, picture)


def _spread(options, likely):
    """Give the options that were not mentioned what is left."""
    rest = (1 - sum(likely.values())) / max(len(options) - len(likely), 1)
    return {o: likely.get(o, rest) for o in options}


def systemone(think, *, pictures="parts", key="k-1", seen=None):
    async def answer(call):
        body = call.json
        if call.path != "/v1/systemone":
            return 404, {"detail": "Not found"}
        if call.headers.get("authorization") != f"Bearer {key}":
            return 401, {"detail": "Invalid API key"}
        assert body.keys() <= {"model", "state", "questions", "assets"}
        if seen is not None:
            seen.append(call)
        state, picture = body["state"], None
        if isinstance(state, list):
            if pictures != "parts":
                return 400, {"detail": "state: image parts are not supported"}
            text, image = state
            assert text["type"] == "text" and image["type"] == "image_url"
            state, picture = text["text"], image["image_url"]["url"]
        if assets := body.get("assets"):
            if pictures != "assets":
                return 422, {"detail": [{"loc": ["body", "assets"], "msg": "Extra inputs"}]}
            assert call.headers["typesafe-danger-zone-images"] == "true"
            [(name, image)] = assets.items()
            assert name in state and image["type"] == "image" and image["format"] == "jpeg"
            picture = image["data_base64"]
        questions = {}
        for name, q in body["questions"].items():
            criteria = q.get("criteria")
            if q["type"] == "noul":
                assert criteria is None
            elif q["type"] == "choice":
                assert 2 <= len(criteria) <= 255 and isinstance(criteria, dict)
            else:
                assert q["type"] == "score" and 2 <= len(criteria) <= 10
                criteria = {str(i): c for i, c in enumerate(criteria)}
            questions[name] = {"type": q["type"], "text": q["instructions"], "options": criteria}
        answers = {}
        for name, q, found in _ask_all(questions, state, picture, think):
            if found is None:
                answers[name] = {"type": "refusal"}
            elif q["type"] == "noul":
                answers[name] = {"type": "noul", "noul": found}
            else:
                shares = _spread(q["options"], found)
                answers[name] = {"type": q["type"], "confidence": 0.123, "probabilities": shares}
        return 200, {"model": "jev-1.16.0", "answers": answers, "usage": {"input_tokens": 100}}

    return serve(answer)


def gemini(think, *, key="k-1", seen=None):
    async def answer(call):
        body = call.json
        if call.path != "/v1beta/decisions":
            return 404, {"error": {"message": "Not found"}}
        assert "authorization" not in call.headers, "Google takes that for another kind of login"
        if call.headers.get("x-goog-api-key") != key:
            return 403, {"error": {"message": "API key not valid"}}
        assert body.keys() == {"model", "input", "questions"}
        if seen is not None:
            seen.append(call)
        evidence, picture = body["input"], None
        if isinstance(evidence, list):
            text, image = evidence
            assert image["type"] == "image" and image["mime_type"] == "image/jpeg"
            evidence, picture = text["text"], image["data"]
        questions = {}
        for name, q in body["questions"].items():
            options = q.get("criteria")
            if q["type"] == "score":
                options = {str(i): c for i, c in enumerate(options)}
            questions[name] = {"type": q["type"], "text": q["instructions"], "options": options}
        answers = {}
        for name, q, found in _ask_all(questions, evidence, picture, think):
            if q["type"] == "noul":
                answers[name] = {"type": "noul", "noul": found, "confidence": 0.123}
            else:
                shares = _spread(q["options"], found)
                answers[name] = {"type": q["type"], "probabilities": shares, "confidence": 0.123}
        return 200, {"answers": answers, "usage": {"total_input_tokens": 100}}

    return serve(answer)


def openai(think, *, key="k-1", seen=None):
    async def answer(call):
        body = call.json
        if call.path != "/v1/decisions":
            return 404, {"error": {"message": "Not found"}}
        if call.headers.get("authorization") != f"Bearer {key}":
            return 401, {"error": {"message": "Incorrect API key"}}
        if not isinstance(body.get("questions"), list) or "input" not in body:
            return 400, {"error": {"message": "questions: expected an array"}}
        if seen is not None:
            seen.append(call)
        [message] = body["input"]
        text, *images = message["content"]
        assert message["role"] == "user" and text["type"] == "input_text"
        assert all(i["type"] == "input_image" for i in images)
        questions = {}
        for q in body["questions"]:
            listed = q.get("choices") or q.get("levels")
            options = listed and {str(c.get("value", i)): c for i, c in enumerate(listed)}
            questions[q["name"]] = {"type": q["type"], "text": q["instructions"]}
            questions[q["name"]]["options"] = options
        answers = []
        picture = images[0]["image_url"] if images else None
        for name, q, found in _ask_all(questions, text["text"], picture, think):
            if q["type"] == "predicate":
                answers.append({"type": "predicate", "name": name, "probability": found})
            else:
                shares = _spread(q["options"], found)
                listed = [{"value": o, "probability": p} for o, p in shares.items()]
                answers.append({"type": q["type"], "name": name, "probabilities": listed})
        return 200, {"answers": answers, "usage": {"input_tokens": 100}}

    return serve(answer)


def about_mail(text, options, evidence, picture):
    """Answer the questions of MAIL, and those the check asks."""
    if "What color" in text:
        return {"green" if "left" in text else "yellow": 0.9} if picture else {"red": 0.5}
    if "Which animal" in text:
        return {"dog": 0.99}
    if "spam" in text:
        return 0.03
    if "about" in text:
        return {"billing": 0.8}
    if "tones" in text:
        return 0.9 if "Angry" in text else 0.2
    if "polite" in text:
        return {"3": 0.6}
    return 0.75


# --- Helpers -----------------------------------------------------------------------------


async def _connect(owner, world, url, **more):
    body = {"name": "Jev", "kind": "decision", "url": url, "model": "jev-1.16.0", "api_key": "k-1"}
    return await owner.post(f"/orgs/{world.org.id}/models", body | more, expect=201)


async def _suggest(owner, world, project, model, expect_state="succeeded", **more):
    body = {"model_connection_id": model["id"]} | more
    job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
    await world.run_jobs()
    job = await owner.get(f"/jobs/{job['id']}")
    assert job["state"] == expect_state, job["error"]
    return job["result"]


async def _tasks(project):
    async with session() as db:
        query = select(Task).where(Task.project_id == project.id).order_by(Task.id)
        return list(await db.scalars(query))


async def _said(project, stage="suggest"):
    """Return answers and their confidence, by task and question."""
    query = (
        select(Assignment.task_id, Annotation)
        .join(Annotation, Annotation.assignment_id == Assignment.id)
        .where(Assignment.project_id == project.id, Assignment.stage == stage)
    )
    found = {t.id: {} for t in await _tasks(project)}
    async with session() as db:
        for task_id, a in await db.execute(query):
            place = (a.class_id, a.data["target"]) if "target" in a.data else a.class_id
            found[task_id][place] = (a.data["value"], round(a.confidence or 0, 3))
    return list(found.values())


async def _answers(project, stage, rows, *, origin=None, done=False, based_on=None, by=None):
    """Save one answer to "spam" for tasks: rows holds the task id, the answer, the confidence."""
    shared = {"project_id": project.id, "stage": stage, "state": "submitted", "version": 1}
    shared["user_id"] = by
    made = {task_id: new_id() for task_id, _, _ in rows}
    async with session() as db:
        await db.execute(
            insert(Assignment),
            [
                shared
                | {"id": made[t], "task_id": t, "origin": origin, "submitted_at": datetime.now(UTC)}
                | {"based_on": (based_on or {}).get(t)}
                for t, _, _ in rows
            ],
        )
        await db.execute(
            insert(Annotation),
            [
                {"assignment_id": made[t], "id": new_id(), "project_id": project.id, "task_id": t}
                | {"class_id": "spam", "kind": "answer", "data": {"value": value}}
                | {"confidence": sure, "source": "model" if stage == "suggest" else "human"}
                for t, value, sure in rows
            ],
        )
        if done:
            await db.execute(
                update(Task),
                [
                    {"id": t, "state": "done", "open_slots": 0, "final_assignment_id": a}
                    for t, a in made.items()
                ],
            )
        await db.commit()
    return made


async def _next(person, project):
    """Open the next task, or return None when there is none."""
    found = await person.client.post(f"/api/v1/projects/{project.id}/next", json={})
    return found.json() if found.status_code == 200 else None


def mails(count):
    return tuple({"text": f"Mail {i}"} for i in range(count))


# --- Asking ------------------------------------------------------------------------------


@pytest.mark.parametrize("company", [systemone, gemini, openai])
async def test_each_company_is_asked_in_its_own_way(world: World, company):
    """Given an API as documented, the check finds out how to ask it, and answers become labels."""
    owner, seen = await world.person(), []
    project = await world.project(owner, contents=mails(2), schema=MAIL)
    async with session() as db:
        instructions = {"instructions": "Newsletters are not spam."}
        await db.execute(update(Project).where(Project.id == project.id).values(**instructions))
        await db.commit()
    async with company(about_mail, seen=seen) as url:
        model = await _connect(owner, world, url)
        checked = await owner.post(f"/models/{model['id']}/check")
        assert checked["ok"], checked["error"]
        [can] = checked["capabilities"]
        assert can["task"] == "classify" and can["modalities"] == ["text", "chat", "image"]
        seen.clear()
        result = await _suggest(owner, world, project, model)
        refused = await _connect(owner, world, url, name="Other", api_key="wrong")
        refused = await owner.post(f"/models/{refused['id']}/check")
    assert not refused["ok"] and "API key" in refused["error"]
    assert result["labeled"] == 2 and result["tokens"] == 200 and len(seen) == 2
    assert "Newsletters are not spam." in seen[0].body.decode()
    for said in await _said(project):
        assert said == {
            "spam": (False, 0.97),
            "topic": ("billing", 0.8),
            "tone": (["angry"], 0.72),
            "stars": (4, 0.6),
            "refund": (True, 0.75),
        }


async def test_the_address_may_be_only_the_beginning(world: World):
    """Given any part of the address of an API, the rest is found."""
    owner = await world.person()
    async with systemone(about_mail) as url:
        for tail in ("", "/", "/v1", "/v1/systemone"):
            model = await _connect(owner, world, url + tail, name=f"at {tail}")
            assert (await owner.post(f"/models/{model['id']}/check"))["ok"], tail
    async with serve(lambda call: asyncio.sleep(0, (404, {"detail": "nothing here"}))) as url:
        model = await _connect(owner, world, url)
        checked = await owner.post(f"/models/{model['id']}/check")
    assert not checked["ok"] and "nothing here" in checked["error"]


@pytest.mark.parametrize("pictures", ["parts", "assets", None])
async def test_pictures_are_only_sent_to_models_that_see(world: World, pictures):
    """Given a picture of two colors, the check finds out if and how a model takes pictures."""
    owner, seen = await world.person(), []
    schema = {"questions": [{"id": "blurry", "title": "Is it blurry?", "type": "boolean"}]}
    project = await world.project(owner, images=1, schema=schema)
    [task] = await _tasks(project)
    await world.picture(task.item_id, Image.new("RGB", (3000, 2000), "gray"))
    async with systemone(about_mail, pictures=pictures, seen=seen) as url:
        model = await _connect(owner, world, url)
        checked = await owner.post(f"/models/{model['id']}/check")
        assert ("image" in checked["capabilities"][0]["modalities"]) == (pictures is not None)
        if pictures is None:
            body = {"model_connection_id": model["id"]}
            path = f"/projects/{project.id}/suggestions"
            assert (await owner.post(path, body, expect=422))["code"] == "model_cannot_help"
            return
        await _suggest(owner, world, project, model)
    assert await _said(project) == [{"blurry": (True, 0.75)}]
    assert len(seen[-1].body) < 200_000, "large pictures are made smaller first"


async def test_what_a_model_leaves_open_is_for_people(world: World):
    """Given "none of these" and a refusal, those questions stay open, and what depends on them."""
    owner, options = await world.person(), {}
    project = await world.project(owner, contents=mails(1), schema=MAIL)

    def think(text, given, *_):
        if "What is it about" in text:
            options.update(given)
            return {"none_of_these": 0.7}
        return None if "polite" in text else about_mail(text, given, *_)

    async with systemone(think) as url:
        await _suggest(owner, world, project, await _connect(owner, world, url))
    [said] = await _said(project)
    assert said.keys() == {"spam", "tone"}, "topic, stars and refund are open"
    assert options["billing"] == "Billing. Payments and refunds"

    other = {"id": "other", "name": "Something else"}
    schema = {"questions": [MAIL["questions"][1] | {"options": [other, {"id": "a", "name": "A"}]}]}
    project = await world.project(owner, contents=mails(1), schema=schema)
    options.clear()
    async with systemone(think) as url:
        await _suggest(owner, world, project, await _connect(owner, world, url, name="Two"))
    assert options.keys() == {"other", "a"}, "a question with such an option gets no second one"


async def test_responses_are_compared_in_both_orders(world: World):
    """Given a model that favors what it reads first, only a real difference counts."""
    owner = await world.person()
    pair = {
        "messages": [{"role": "user", "content": "Hi"}],
        "responses": [
            {"id": "a", "content": "Hello there", "model": "gpt"},
            {"id": "b", "content": "Go away", "model": "claude"},
        ],
    }
    project = await world.project(owner, contents=(pair,), schema=PAIR)
    is_fair = False

    def think(text, options, evidence, _):
        if "Which animal" in text:
            return {"dog": 1}
        if "color" in text:
            return {"red": 1}
        assert "gpt" not in evidence and "claude" not in evidence
        good_first = evidence.index("Hello") < evidence.index("Go away")
        if is_fair:
            return {"0": 0.5, "1": 0.4} if good_first else {"6": 0.5, "5": 0.4}
        return {"1": 0.6, "3": 0.1, "5": 0.3}

    async with systemone(think) as url:
        model = await _connect(owner, world, url)
        await _suggest(owner, world, project, model)
        [said] = await _said(project)
        assert said["better"][1] == 0.45, "half of what it likes first, half of the other side"
        is_fair = True
        await _suggest(owner, world, project, model)
    [said] = await _said(project)
    assert said["better"][0] == -3 and said["better"][1] > 0.9


async def test_a_model_may_ask_for_a_break(world: World):
    """Given a limit on requests that says how long it lasts, the run waits that long."""
    owner, times = await world.person(), []
    project = await world.project(owner, contents=mails(1), schema=SPAM)
    async with systemone(about_mail) as url:
        model = await _connect(owner, world, url)
        await owner.post(f"/models/{model['id']}/check")

    async def busy_once(call):
        times.append(time.monotonic())
        if len(times) == 1:
            return 429, {"detail": "slow down"}, {"retry-after": "1"}
        return 200, {"answers": {"q0": {"type": "noul", "noul": 0.9}}}

    async with serve(busy_once) as url:
        async with session() as db:
            stored = await db.get_one(ModelConnection, uid(model["id"]))
            style = stored.config["style"] | {"address": f"{url}/v1/systemone"}
            stored.config = stored.config | {"style": style}
            await db.commit()
        result = await _suggest(owner, world, project, model)
    assert result["labeled"] == 1 and times[1] - times[0] >= 1


# --- Trials ------------------------------------------------------------------------------


async def test_a_trial_is_random_and_the_next_run_goes_on(world: World):
    """Given a trial on some items, resuming does the rest under the same name, asking once each."""
    owner, seen = await world.person(), []
    project = await world.project(owner, contents=mails(40), schema=SPAM)
    async with systemone(about_mail, seen=seen) as url:
        model = await _connect(owner, world, url)
        await owner.post(f"/models/{model['id']}/check")
        seen.clear()
        first = await _suggest(owner, world, project, model, limit=8)
        tried = [i for i, said in enumerate(await _said(project)) if said]
        assert first["labeled"] == len(tried) == 8 and tried != list(range(8))
        rest = await _suggest(owner, world, project, model, resume=True)
    assert rest["origin"] == first["origin"] and rest["labeled"] == 32
    assert max(Counter(json.loads(c.body)["state"] for c in seen).values()) == 1
    assert all(await _said(project))


async def test_a_model_can_be_tried_on_finished_work(world: World):
    """Given tasks people finished before, a model is measured with them and changes nothing."""
    owner = await world.person()
    project = await world.project(owner, contents=mails(6), schema=SPAM)
    tasks = [t.id for t in await _tasks(project)]
    earlier = await _answers(project, "suggest", [(tasks[0], True, 0.6)], origin="Old · 1")
    rows = [(t, n > 2, None) for n, t in enumerate(tasks[:5])]
    await _answers(project, "annotate", rows, done=True, based_on=earlier)
    before = [(t.state, t.final_assignment_id, t.priority) for t in await _tasks(project)]
    async with systemone(about_mail) as url:
        model = await _connect(owner, world, url)
        result = await _suggest(owner, world, project, model, finished=True, prioritize=True)
    assert result["labeled"] == 4, "not the one somebody started from a suggestion, nor open ones"
    assert before == [(t.state, t.final_assignment_id, t.priority) for t in await _tasks(project)]
    path = f"/projects/{project.id}/first-pass?origin={result['origin']}"
    found = await owner.get(path)
    assert (found["suggested"], found["open"], found["compared"]) == (4, 0, 4)
    [question] = found["questions"]
    assert (question["compared"], question["agreed"]) == (4, 2)
    [mistake] = found["mistakes"]
    assert (mistake["model"], mistake["people"], mistake["count"]) == ("No", "Yes", 2)
    assert found["best"] is None
    said = [
        (e["is_right"], a["model"], a["people"]) for e in found["examples"] for a in e["answers"]
    ]
    assert Counter(said) == {(True, "No", "No"): 2, (False, "No", "Yes"): 2}


# --- Measuring ---------------------------------------------------------------------------


def test_intervals_say_what_a_sample_can_prove():
    """Given shares from samples, the interval is that of Wilson, and never leaves 0 to 1."""
    low, high = firstpass.wilson(95, 100)
    assert (round(low, 3), round(high, 3)) == (0.888, 0.978)
    assert firstpass.wilson(20, 20)[0] < 0.85 and firstpass.wilson(20, 20)[1] == pytest.approx(1)
    assert firstpass.wilson(0, 20)[0] == 0
    assert firstpass.wilson(73, 73)[0] > 0.95 > firstpass.wilson(72, 72)[0]


def test_the_lowest_good_threshold_is_proposed():
    """Given a model that is right as often as it says, the goal decides how much it may finish."""
    compared = [(0.5 + i / 2000, i % 1000 > 500 * (1 - i / 1000)) for i in range(1000)]
    points = firstpass.curve(compared, [0.5 + i / 2000 for i in range(1000)])
    assert len(points) <= 61 and points[0]["compared"] >= 20 and points[-1]["compared"] == 1000
    thresholds = [p["threshold"] for p in points]
    assert thresholds == sorted(thresholds, reverse=True)
    assert all(abs(p["share"] - p["compared"] / 1000) < 1e-9 for p in points)
    loose, strict = firstpass.propose(points, 0.8), firstpass.propose(points, 0.97)
    assert loose and strict and loose["share"] > strict["share"]
    assert loose["low"] >= 0.8 and loose["compared"] >= firstpass.NEEDED
    assert firstpass.propose(points[:3], 0.5) is None, "too few items were compared"


def test_items_the_model_is_equally_sure_of_stay_together():
    """Given many items at the same probability, a threshold takes all of them or none."""
    points = firstpass.curve([(0.99, True)] * 60 + [(0.7, False)] * 60 + [(0.0, True)], [0.99, 0.7])
    assert [(p["threshold"], p["compared"], p["agreed"], p["share"]) for p in points] == [
        (0.99, 60, 60, 0.5),
        (0.7, 120, 60, 1.0),
    ]


def test_examples_are_spread_over_all_thresholds():
    """Given many items, the examples of both kinds go from the surest to the least sure one."""
    found = firstpass.Comparison(LabelSchema.model_validate(SPAM))
    for i in range(1, 1001):
        found.add(str(i), i / 1000, {("spam", None): i % 5 > 0}, {("spam", None): True})
    examples = found.examples()
    assert Counter(e["is_right"] for e in examples) == {True: 40, False: 40}
    sure = [e["sureness"] for e in examples]
    assert sure == sorted(sure, reverse=True)
    wrong = [e["sureness"] for e in examples if not e["is_right"]]
    assert (wrong[0], wrong[-1]) == (1.0, 0.005)
    assert max(a - b for a, b in pairwise(wrong)) < 0.04


async def test_only_people_who_did_not_see_the_answers_count(world: World):
    """Given work that started from suggestions, and work a model finished, neither is counted."""
    owner = await world.person()
    project = await world.project(owner, contents=mails(180), schema=SPAM)
    tasks = [t.id for t in await _tasks(project)]
    origin = "Jev · 2026-12-26 10:00:00 UTC"
    sure = {t: 0.99 if n % 2 else 0.6 for n, t in enumerate(tasks)}
    rows = [(t, True, sure[t]) for t in tasks]
    made = await _answers(project, "suggest", rows, origin=origin)
    blind = [(t, sure[t] > 0.9 or n % 4 > 0, None) for n, t in enumerate(tasks[:120])]
    await _answers(project, "annotate", blind, done=True)
    seen = [(t, True, None) for t in tasks[120:140]]
    await _answers(project, "annotate", seen, done=True, based_on=made)
    async with session() as db:
        by_model = [
            {"id": t, "state": "done", "open_slots": 0, "final_assignment_id": made[t]}
            for t in tasks[140:150]
        ]
        await db.execute(update(Task), by_model)
        await db.commit()

    path = f"/projects/{project.id}/first-pass"
    found = await owner.get(f"{path}?origin={origin}&goal=0.9")
    assert (found["suggested"], found["open"], found["compared"]) == (180, 30, 120)
    points = {p["threshold"]: p for p in found["points"]}
    assert points[0.99]["agreed"] == points[0.99]["compared"] == 60
    assert points[0.6]["compared"] == 120 and points[0.6]["agreed"] == 90
    assert points[0.99]["share"] == 0.5 and found["best"] is None, "60 are not enough"
    assert found["needed"] == 100
    assert (await owner.get(f"{path}?origin={origin}&goal=0.6"))["best"]["threshold"] == 0.6
    await owner.get(f"{path}?origin=nobody", expect=404)
    evaluated = await owner.get(f"/projects/{project.id}/evaluation?origin={origin}")
    assert evaluated["total_tasks"] == 140, "what a model finished is not the truth"

    async with session() as db:  # two of those who did not see the answers, and three who did
        waiting = update(Task).where(Task.id.in_(tasks[118:123]))
        await db.execute(waiting.values(state="review", final_assignment_id=None))
        await db.commit()
    await reports.outdate(project.id, "first_pass")
    found = await owner.get(f"{path}?origin={origin}&goal=0.9")
    assert (found["compared"], found["in_review"]) == (118, 2), "the others will not count either"


async def test_a_share_is_corrected_by_items_chosen_at_random(world: World):
    """Given a trial, and items people got because the model was unsure, only the trial counts.

    The model calls half of all mail spam. In the trial, three people call half of that spam. They
    call everything spam that it was unsure about, which says nothing about all mail.
    """
    owner = await world.person()
    people = [await world.person("annotator", name) for name in ("Ann", "Bo", "Cy")]
    project = await world.project(owner, contents=mails(160), schema=SPAM, labels_per_item=3)
    tasks = [t.id for t in await _tasks(project)]

    def think(text, options, evidence, picture):
        found = re.search(r"Mail (\d+)", evidence)
        if not found:
            return about_mail(text, options, evidence, picture)
        return 0.9 if int(found[1]) % 2 else 0.1

    async with systemone(think) as url:
        model = await _connect(owner, world, url)
        await _suggest(owner, world, project, model, limit=80, compare=True)
        tried = {t: x["spam"][0] for t, x in zip(tasks, await _said(project), strict=True) if x}
        rest = await _suggest(owner, world, project, model, resume=True, prioritize=True)
    called = [t for t, is_spam in tried.items() if is_spam]
    spam = {t: t in called[::2] for t in tried}
    unsure = [t for t in tasks if t not in spam][:40]
    for person in people:  # Cy is the one who calls everything spam
        rows = [(t, spam[t] or person is people[2], None) for t in tried]
        rows += [(t, True, None) for t in unsure]
        made = await _answers(project, "annotate", rows, done=person is people[0], by=person.id)
        assert len(made) == 120
    async with session() as db:
        done = update(Task).where(Task.project_id == project.id, Task.state == "done")
        await db.execute(done.values(completed_at=datetime.now(UTC)))
        await db.commit()

    found = await owner.get(f"/projects/{project.id}/first-pass?origin={rest['origin']}")
    assert found["compared"] == 120
    [question] = found["judged"]["questions"]
    assert (question["random"], question["pool"]) == (80, "open")
    [rate] = question["rates"]
    share = len(called[::2]) / len(called) / 2
    assert rate["says"] == 0.5 and rate["corrected"] == pytest.approx(share)
    assert rate["low"] < share < rate["high"] < 0.5
    assert question["more"] > 80
    assert question["several"] == 120 and question["tested"] == 3
    assert question["people"]["high"] > question["people"]["share"] > question["model"]["share"]


# --- Accepting ---------------------------------------------------------------------------


async def test_the_model_finishes_what_it_is_sure_of(world: World):
    """Given a threshold, sure items are done, some are kept to check, people get the rest."""
    owner, ann = await world.person(), await world.person("annotator", "Ann")
    project = await world.project(ann, contents=mails(60), schema=SPAM, labels_per_item=2)
    tasks = [t.id for t in await _tasks(project)]
    origin = "Jev · 2026-12-26 10:00:00 UTC"
    space = await ann.post(f"/projects/{project.id}/next")
    taken = uid(space["task"]["id"])
    rows = [(t, True, 0.98 if n < 40 else 0.7) for n, t in enumerate(tasks)]
    await _answers(project, "suggest", rows, origin=origin)
    hook = {"url": "https://example.com/hook", "events": ["task.completed"]}
    hook = await owner.post(f"/orgs/{world.org.id}/webhooks", hook, expect=201)

    path = f"/projects/{project.id}/suggestions/accept"
    body = {"origin": origin, "min_confidence": 0.95, "blind_percent": 20}
    await ann.post(path, body, expect=403)
    job = await owner.post(path, body, expect=202)
    await world.run_jobs()
    result = (await owner.get(f"/jobs/{job['id']}"))["result"]
    assert sum(result.values()) == 59, "all but the one Ann has open"
    assert result["for_checking"] > 0 and result["for_people"] > 0

    settings = (await owner.get(f"/projects/{project.id}"))["workflow"]
    assert settings["blind_percent"] == 20
    done = {t.id for t in await _tasks(project) if t.state == "done"}
    assert len(done) == result["finished"] and done <= set(tasks[:40]) - {taken}
    assert await world.wrong_slots(project.id) == []
    query = {"filter": {"finished_by_model": True}, "limit": 100}
    listed = (await owner.post(f"/projects/{project.id}/tasks/query", query))["items"]
    assert {uid(t["id"]) for t in listed} == done
    assert {t["finished_by"] for t in listed} == {origin}
    assert {t["annotation_count"] for t in listed} == {1}
    async with session() as db:
        told = select(WebhookDelivery).where(WebhookDelivery.webhook_id == uid(hook["id"]))
        assert {uid(d.payload["task_id"]) for d in await db.scalars(told)} == done
        history = select(Submission).where(Submission.project_id == project.id)
        logged = [(s.action, s.user_id) for s in await db.scalars(history)]
        assert logged == [("accept_model", owner.id)] * len(done)

    # Whoever gets one of the others starts from the suggestion, unless it is there to check.
    starts = Counter()
    while space := await _next(ann, project):
        [answer] = space["annotations"] or [None]
        is_other = uid(space["task"]["id"]) != taken  # she had that one open before the run
        starts["with an answer" if answer else "empty"] += is_other
        value = {"id": str(uuid.uuid4()), "class_id": "spam", "kind": "answer"}
        upserts = [] if answer else [value | {"data": {"value": False}}]
        body = {"base_version": space["work"]["version"], "upserts": upserts}
        await ann.post(f"/tasks/{space['task']['id']}/submit", body)
    assert starts["with an answer"] == result["for_people"]
    assert starts["empty"] == result["for_checking"]

    undo = {"filter": {"finished_by_model": True}, "action": "reopen", "reason": "Read all of it"}
    await owner.post(f"/projects/{project.id}/tasks/edit", undo)
    again = [t for t in await _tasks(project) if t.id in done]
    assert all(t.state == "todo" and t.round == 1 and t.open_slots == 2 for t in again)
    assert await world.wrong_slots(project.id) == []
    assert (await _next(ann, project))["returned_because"] == "Read all of it"


async def test_a_reviewer_can_look_at_what_a_model_finished(world: World):
    """Given an item a model finished, sending it to review shows the model's answers."""
    owner = await world.person()
    project = await world.project(owner, contents=mails(1), schema=SPAM)
    [task] = await _tasks(project)
    origin = "Jev · 2026-12-26 10:00:00 UTC"
    await _answers(project, "suggest", [(task.id, True, 0.98)], origin=origin)
    body = {"origin": origin, "min_confidence": 0.9, "blind_percent": 0}
    await owner.post(f"/projects/{project.id}/suggestions/accept", body, expect=202)
    await world.run_jobs()
    edit = {"task_ids": [str(task.id)], "action": "send_to_review"}
    await owner.post(f"/projects/{project.id}/tasks/edit", edit)
    space = await owner.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert [a["data"]["value"] for a in space["annotations"]] == [True]
    await owner.post(f"/tasks/{task.id}/accept", {"stage": "review", "base_version": 0})
    [task] = await _tasks(project)
    assert task.state == "done"


async def test_required_answers_must_all_be_there(world: World):
    """Given a sure answer to an optional question only, the item still needs a person."""
    owner = await world.person()
    also = {"id": "ok", "title": "Is it in English?", "type": "boolean", "required": True}
    schema = {"questions": [*SPAM["questions"], also]}
    project = await world.project(owner, contents=mails(1), schema=schema)
    [task] = await _tasks(project)
    await _answers(project, "suggest", [(task.id, True, 0.99)], origin="M · 1")
    body = {"origin": "M · 1", "min_confidence": 0.5}
    job = await owner.post(f"/projects/{project.id}/suggestions/accept", body, expect=202)
    await world.run_jobs()
    result = (await owner.get(f"/jobs/{job['id']}"))["result"]
    assert result["finished"] == 0


async def test_questions_without_an_answer_are_counted(world: World):
    """Given a model that answers one of the required questions, the others are named.

    One of them depends on another that is open, so it was never asked and has no answer either.
    """
    owner = await world.person()
    also = {"id": "ok", "title": "Is it in English?", "type": "boolean", "required": True}
    then = {"id": "good", "title": "Is it good English?", "type": "boolean", "required": True}
    then |= {"show_if": {"field": "ok", "any_of": [True]}}
    schema = {"questions": [*SPAM["questions"], also, then]}
    project = await world.project(owner, contents=mails(3), schema=schema)
    rows = [(task.id, True, 0.9) for task in await _tasks(project)]
    await _answers(project, "suggest", rows, origin="M · 1")
    found = await owner.get(f"/projects/{project.id}/first-pass?origin=M · 1")
    assert found["lacking"] == [
        {"class_id": "ok", "name": "Is it in English?", "count": 3},
        {"class_id": "good", "name": "Is it good English?", "count": 3},
    ]


async def test_projects_with_objects_always_need_people(world: World):
    """Given boxes to draw, no model can say that it found all, so accepting is refused."""
    owner = await world.person()
    project = await world.project(owner, images=1, schema=CARS)
    body = {"origin": "M · 1", "min_confidence": 0.5}
    path = f"/projects/{project.id}/suggestions/accept"
    assert (await owner.post(path, body, expect=422))["code"] == "needs_people"
    project = await world.project(owner, contents=mails(1), schema=SPAM)
    path = f"/projects/{project.id}/suggestions/accept"
    assert (await owner.post(path, body, expect=422))["code"] == "no_tasks"


async def test_nothing_is_called_right_where_things_are_marked(world: World):
    """Given boxes that people drew elsewhere, the model is not right about these items, not even
    where it answered the question as they did, and nothing says that it could finish some."""
    owner = await world.person()
    project = await world.project(owner, images=30, schema={"classes": CARS["classes"], **SPAM})
    tasks = [t.id for t in await _tasks(project)]
    answers = [(t, True, 0.9) for t in tasks]
    await _answers(project, "suggest", answers, origin="M")
    await _answers(project, "annotate", answers, done=True)
    found = await owner.get(f"/projects/{project.id}/first-pass?origin=M&goal=0.5")
    assert found["compared"] == found["questions"][0]["agreed"] == 30
    assert found["points"] == found["examples"] == [] and found["more"] is None


# --- What the page asks for --------------------------------------------------------------


async def test_what_models_can_do_here(world: World):
    """Given connected models, a project says what each one can do, and how much it would read."""
    owner = await world.person()
    texts = tuple({"text": "word " * 80} for _ in range(3))
    project = await world.project(owner, contents=texts, schema=MAIL)
    path = f"/projects/{project.id}/models"
    async with systemone(about_mail) as url:
        model = await _connect(owner, world, url)
        [found] = (await owner.get(path))["models"]
        assert "not been checked" in found["problem"]
        await owner.post(f"/models/{model['id']}/check")
        found = await owner.get(path)
        assert found["job"] is None
        assert await owner.get(f"{path}/items") == {
            **{"open": 3, "finished": 0},
            **{f"{which}_media": {"pictures": 0, "others": 0} for which in ("open", "finished")},
        }
        [found] = found["models"]
        assert found["left"] == ["Why?"] and "Is it spam?" in found["does"]
        assert found["problem"] is None and found["needs_people"] is None
        assert 200 < found["tokens_per_item"] < 1500 and not found["measured"]
        await _suggest(owner, world, project, model, limit=1)
        found = await owner.get(path)
        assert found["models"][0]["tokens_per_item"] == 100 and found["models"][0]["measured"]
        assert found["job"]["result"]["labeled"] == 1
        required = {"questions": [*SPAM["questions"], MAIL["questions"][5] | {"required": True}]}
        other = await world.project(owner, contents=texts, schema=required)
        [found] = (await owner.get(f"/projects/{other.id}/models"))["models"]
        assert "“Why?”" in found["needs_people"]
        cars = await world.project(owner, images=1, schema={"classes": CARS["classes"]})
        [found] = connected((await owner.get(f"/projects/{cars.id}/models"))["models"])
        assert "only answers questions" in found["problem"] and found["left"] == ["Car", "Person"]


async def test_a_check_is_remembered(world: World):
    """Given a model that stops answering, the list says since when and why."""
    owner = await world.person()
    async with systemone(about_mail) as url:
        model = await _connect(owner, world, url)
        assert model["checked_at"] is None
        await owner.post(f"/models/{model['id']}/check")
        [good] = connected(await owner.get(f"/orgs/{world.org.id}/models"))
        assert good["checked_at"] and good["problem"] is None
    await owner.post(f"/models/{model['id']}/check")
    [bad] = connected(await owner.get(f"/orgs/{world.org.id}/models"))
    assert bad["problem"] and bad["checked_at"] > good["checked_at"]
    assert bad["capabilities"] == good["capabilities"], "what it can do is still known"


async def test_who_only_uses_models_does_not_learn_where_they_are(world: World):
    """Given a connected model, a manager sees its address, prompt and problem.

    A labeler and a customer get its name and what it can do.
    """
    config = {"model": "small", "prompt": "Be strict", "problem": "10.0.0.7 did not answer"}
    where = {"url": "http://10.0.0.7/v1", "config": config}
    await world.add(ModelConnection(org_id=world.org.id, name="Ours", kind="openai", **where))
    path = f"/orgs/{world.org.id}/models"
    [known] = connected(await (await world.person("manager")).get(path))
    assert (known["url"], known["prompt"]) == ("http://10.0.0.7/v1", "Be strict")
    hidden = {"url": "", "model": None, "prompt": None, "problem": None}
    for role in ("annotator", "guest"):
        [found] = connected(await (await world.person(role)).get(path))
        assert found == known | hidden


async def test_a_trial_comes_first_and_shows_nothing(world: World):
    """Given a trial to compare, people get its items next, without the model's answers."""
    owner = await world.person()
    project = await world.project(owner, contents=mails(12), schema=SPAM)
    first = (await _tasks(project))[0]
    edit = {"task_ids": [str(first.id)], "action": "prioritize", "priority": 7}
    await owner.post(f"/projects/{project.id}/tasks/edit", edit)
    async with systemone(about_mail) as url:
        model = await _connect(owner, world, url)
        result = await _suggest(owner, world, project, model, limit=3, compare=True)
    tried = {t.id for t in await _tasks(project) if t.priority == 8}
    assert len(tried) == 3
    space = await _next(owner, project)
    assert uid(space["task"]["id"]) in tried and space["annotations"] == []
    assert (await owner.get(f"/projects/{project.id}"))["workflow"]["blind_percent"] == 100

    path = f"/projects/{project.id}/suggestions/compare"
    again = await owner.post(path, {"origin": result["origin"], "limit": 1})
    assert again == {"items": 1}
    assert sorted(t.priority for t in await _tasks(project))[-1] == 9
    await owner.post(path, {"origin": "nobody"}, expect=422)


def test_how_many_more_to_compare():
    """Given what people said so far, the outlook is what the interval will need."""
    point = {"compared": 100, "agreed": 98}
    more = firstpass.outlook([point], 200, 0.9)
    assert more is None or more >= 1
    n = 200 + firstpass.outlook([point], 200, 0.95)
    share = 99 / 102
    assert firstpass.wilson(share * n / 2, n / 2)[0] == pytest.approx(0.95, abs=0.001)
    assert firstpass.outlook([{"compared": 100, "agreed": 90}], 100, 0.95) is None
    assert firstpass.outlook([], 0, 0.95) is None


async def test_the_check_notices_when_a_model_gets_worse(world: World):
    """Given items a model finished, only sure items people answered since then are the check."""
    owner = await world.person()
    project = await world.project(owner, contents=mails(400), schema=SPAM)
    tasks = [t.id for t in await _tasks(project)]
    origin = "Jev · 2026-12-26 10:00:00 UTC"
    await _answers(project, "suggest", [(t, True, 0.98) for t in tasks], origin=origin)
    await _answers(project, "annotate", [(t, True, None) for t in tasks[:120]], done=True)
    path = f"/projects/{project.id}/first-pass?origin={origin}"
    before = await owner.get(path)
    assert before["best"]["open"] == 280 and before["more"] is None and before["check"] is None
    body = {"origin": origin, "min_confidence": 0.98, "blind_percent": 20, "goal": 0.95}
    await owner.post(f"/projects/{project.id}/suggestions/accept", body, expect=202)
    wanted = await owner.get(f"{path}&blind_percent=20")
    assert wanted["best"]["finishes"] < before["best"]["finishes"] < 280
    await world.run_jobs()
    kept = [t.id for t in await _tasks(project) if t.state == "todo"]
    found = await owner.get(path)
    assert found["finished"] == 280 - len(kept) == wanted["best"]["finishes"]
    found = await owner.get(f"{path}&blind_percent=20")
    assert found["best"]["open"] == len(kept) and found["best"]["finishes"] == 0
    assert found["check"]["waiting"] == len(kept) and found["check"]["compared"] == 0
    await _answers(project, "annotate", [(t, n % 2 > 0, None) for n, t in enumerate(kept)])
    async with session() as db:
        finals = select(Assignment).where(
            Assignment.task_id.in_(kept), Assignment.stage == "annotate"
        )
        done = [
            {"id": a.task_id, "state": "done", "open_slots": 0, "final_assignment_id": a.id}
            | {"completed_at": datetime.now(UTC)}
            for a in await db.scalars(finals)
        ]
        await db.execute(update(Task), done)
        await db.commit()
    await reports.outdate(project.id, "first_pass")
    check = (await owner.get(path))["check"]
    assert (check["compared"], check["waiting"]) == (len(kept), 0)
    assert check["agreed"] == len(kept) // 2 and check["high"] < check["goal"] == 0.95
    assert check["misses"] and not firstpass.misses(8, 10, 0.95) and firstpass.misses(6, 10, 0.95)
    undo = {"filter": {"finished_by_model": True, "origin": "Other"}, "action": "reopen"}
    edited = await owner.post(f"/projects/{project.id}/tasks/edit", undo)
    assert edited["matched"] == 0
    undo["filter"]["origin"] = origin
    edited = await owner.post(f"/projects/{project.id}/tasks/edit", undo)
    assert edited["matched"] == 280 - len(kept)
    await world.run_jobs()
    after = await owner.get(path)
    assert after["finished"] == 0 and after["open"] == 280 - len(kept)


async def test_items_kept_to_check_come_up_all_the_time(world: World):
    """Given sure and unsure items, people do not get the sure ones they check at the very end."""
    owner = await world.person()
    project = await world.project(owner, contents=mails(400), schema=SPAM)
    tasks = [t.id for t in await _tasks(project)]
    origin = "Jev · 2026-12-26 10:00:00 UTC"
    sure, unsure = tasks[:200], tasks[200:]
    await _answers(project, "suggest", [(t, True, 0.99) for t in sure], origin=origin)
    await _answers(project, "suggest", [(t, True, 0.6) for t in unsure], origin=origin)
    async with session() as db:
        await db.execute(update(Task), [{"id": t, "priority": 0.01} for t in sure])
        doubts = [{"id": t, "priority": 0.4 + n / 1000} for n, t in enumerate(unsure)]
        await db.execute(update(Task), doubts)
        await db.commit()
    body = {"origin": origin, "min_confidence": 0.9, "blind_percent": 20}
    await owner.post(f"/projects/{project.id}/suggestions/accept", body, expect=202)
    await world.run_jobs()
    left = sorted(
        (t for t in await _tasks(project) if t.state == "todo"), key=lambda t: -t.priority
    )
    kept = [n for n, t in enumerate(left) if t.id in set(sure)]
    assert len(kept) > 20 and len(left) == len(kept) + 200
    assert min(kept) < len(left) / 4 and max(kept) > len(left) / 2


async def test_a_run_that_ended_early_can_be_finished(world: World):
    """Given a trial that a model gave up on, going on asks for the rest of it and no more."""
    owner, asked = await world.person(), []
    project = await world.project(owner, contents=mails(40), schema=SPAM)
    path = f"/projects/{project.id}/models"

    async def breaks(call):
        asked.append(call)
        if 3 < len(asked) < 1000:
            return 401, {"detail": "This key has expired"}
        return 200, {"answers": {"q0": {"type": "noul", "noul": 0.9}}}

    async with systemone(about_mail) as url:
        model = await _connect(owner, world, url)
        await owner.post(f"/models/{model['id']}/check")
    async with serve(breaks) as url:
        async with session() as db:
            stored = await db.get_one(ModelConnection, uid(model["id"]))
            style = stored.config["style"] | {"address": f"{url}/v1/systemone"}
            stored.config = stored.config | {"style": style}
            await db.commit()
        body = {"model_connection_id": model["id"], "limit": 12, "compare": True}
        await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
        await world.run_jobs()
        rest = (await owner.get(path))["rest"]
        answered = len([s for s in await _said(project) if s])
        assert rest["limit"] == 12 - answered > 0 and rest["compare"]
        asked += [None] * 1000
        await owner.post(f"/projects/{project.id}/suggestions", rest, expect=202)
        await world.run_jobs()
        assert (await owner.get(path))["rest"] is None
    assert len([s for s in await _said(project) if s]) == 12
