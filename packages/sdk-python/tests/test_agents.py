"""The MCP server, asked by the client of the MCP package the way an agent does."""

import asyncio
import json
import sys

import pytest
from mcp import ClientSession, StdioServerParameters, stdio_client

import openannotate as oa


@pytest.fixture
def ask(server, people):
    """Return a function that runs a story: a coroutine that gets a function to call tools."""

    def run(story, *options):
        command = StdioServerParameters(
            command=sys.executable,
            args=["-m", "openannotate.cli", "mcp", *options],
            env={"OPENANNOTATE_URL": server, "OPENANNOTATE_API_KEY": people.ada},
        )

        async def connected():
            async with (
                stdio_client(command) as (read, write),
                ClientSession(read, write) as session,
            ):
                await session.initialize()

                async def call(tool, expect_error=False, **arguments):
                    result = await session.call_tool(tool, arguments)
                    said = result.content[0].text
                    assert bool(result.is_error) == expect_error, said
                    return said if expect_error else json.loads(said)

                call.session = session
                return await story(call)

        return asyncio.run(connected())

    return run


def test_an_agent_labels_tickets_and_learns_where_people_disagree(
    ask, client, lena, name, tmp_path
):
    """Given 50 tickets, an agent suggests, people decide, and it finds what they changed."""
    tickets = [
        {"id": f"t-{n:02}", "text": f"Ticket {n}: {'Where is my parcel' if n % 2 else 'Refund me'}"}
        for n in range(50)
    ]

    async def prepare(call):
        made = await call("add_items", dataset=name, items=tickets)
        assert made["added"] == 50
        question = {"title": "Topic", "options": ["Billing", "Delivery"]}
        project = {"name": name, "dataset": name, "questions": [question]}
        assert (await call("create_project", **project))["tasks"] == 50
        assert "already" in await call("create_project", expect_error=True, **project)

        read, after = [], None
        while True:
            page = await call("read_tasks", project=name, state="todo", limit=30, after=after)
            read += page["tasks"]
            if not (after := page.get("next")):
                break
        assert len({t["key"] for t in read}) == 50
        suggestions = [
            {
                "key": t["key"],
                "answers": {"Topic": "Delivery" if "parcel" in t["content"] else "Billing"},
                "confidence": 0.9,
                "reason": "It says so",
            }
            for t in read
        ]
        saved = await call("suggest_labels", project=name, suggestions=suggestions)
        assert (saved["items"], saved["labels"], saved["saved_as"]) == (50, 50, "helper")
        project = await call("get_project", project=name)
        assert project["suggestions_from"] == {"helper": 50}
        assert project["questions"]["topic"]["options"] == ["billing", "delivery"]

    ask(prepare, "--name", "helper")

    project = client.projects.get(name)
    project.update(review_percent=0)
    project.add_person("lena@example.com")
    for n in range(4):  # she decides otherwise once
        lena(
            project, oa.answer("topic", "billing" if n in (0, 1, 2) else "delivery"), key=f"t-0{n}"
        )

    async def learn(call):
        found = await call("read_disagreement", project=name, source="helper")
        assert found["compared_tasks"] == 4
        [wrong] = found["tasks"]
        assert wrong["key"] == "t-01"
        assert wrong["said"]["people"] == {"topic": "billing"}
        assert wrong["said"]["helper"]["topic"] == "delivery"
        assert found["questions"]["topic"]["most_often"] == ["1x Delivery where people say Billing"]
        task = await call("read_task", project=name, key="t-01")
        assert {s["by"] for s in task["said"]} == {"helper", "lena@example.com"}

        given = await call("assign_tasks", project=name, people=["Lena"], keys=["t-10", "t-11"])
        assert given["tasks"] == 2
        folder = tmp_path / "out"
        out = await call("export_labels", project=name, folder=str(folder))
        assert out["items"] == 4 and "labels.jsonl" in out["files"]
        again = {"project": name, "folder": str(folder)}
        assert "not empty" in await call("export_labels", expect_error=True, **again)

    ask(learn, "--name", "helper")
    task = next(t for t in project.tasks() if t.key == "t-20")
    [only] = task.label_sets()
    assert not only.is_person and only.stage == "suggest" and task.state == "todo"


def test_an_agent_reads_first_what_people_get_first(ask, client, name):
    """Given an urgent ticket and one with suggestions, an agent gets the others in the order of
    the queue. Where people do not see suggestions, it is told so.
    """
    data = client.datasets.create(name)
    data.add([{"id": f"t-{n}", "text": "Refund me"} for n in range(4)])
    project = client.projects.create(
        name, dataset=data, schema=[oa.Question("Topic", ["Billing", "Delivery"])]
    )
    project.edit_tasks("prioritize", [t for t in project.tasks() if t.key == "t-3"], priority=5)

    async def story(call):
        async def keys(**more):
            return [t["key"] for t in (await call("read_tasks", project=name, **more))["tasks"]]

        assert await keys() == ["t-3", "t-0", "t-1", "t-2"]
        one = {"project": name, "suggestions": [{"key": "t-0", "answers": {"Topic": "Billing"}}]}
        assert "note" not in await call("suggest_labels", **one)
        assert await keys() == ["t-3", "t-1", "t-2"]
        assert await keys(with_suggested=True) == ["t-3", "t-0", "t-1", "t-2"]

        project.update(blind_percent=100)
        for told in (await call("suggest_labels", **one), await call("get_project", project=name)):
            assert told["note"].startswith("People do not see suggestions in this project")

    ask(story)


def test_marks_are_found_by_their_words(ask, client, name):
    """Given words of a text instead of positions, the right place is marked."""
    data = client.datasets.create(name)
    data.add([{"id": "a", "text": "Ada met Ada in London"}])
    client.projects.create(name, dataset=data, schema=[oa.Class("Person", "span")])

    async def story(call):
        marks = [
            {"label": "Person", "text": "Ada", "occurrence": 2},
            {"label": "Person", "text": "Bob"},
        ]
        one = {"key": "a", "marks": marks}
        saved = await call("suggest_labels", project=name, suggestions=[one])
        assert saved["labels"] == 1 and "Bob" in saved["problems"][0]
        read = await call("read_items", dataset=name, search="London")
        assert read["items"][0]["key"] == "a"
        refused = [{"id": "b", "image": "/etc/passwd"}]
        assert "upload" in await call("add_items", expect_error=True, dataset=name, items=refused)

    ask(story)
    [task] = client.projects.get(name).tasks()
    [mark] = task.label_sets()[0].labels
    assert (mark.data["start"], mark.data["end"]) == (8, 11)


def test_an_agent_judges_the_criteria_of_each_prompt(ask, client, name):
    """Given a prompt with a rubric, an agent sees it and says what a response meets."""
    data = client.datasets.create(name)
    rubric = [{"criterion": "Names the fridge", "points": 5, "tags": []}]
    data.add(
        [{"id": "a", "prompt": "How do I keep insulin?", "response": "Cold", "rubric": rubric}]
    )
    client.projects.create(name, dataset=data, schema="prompt-rubric")

    async def story(call):
        about = await call("get_project", project=name)
        assert about["questions"]["met"]["about"].startswith("each criterion")
        [task] = (await call("read_tasks", project=name))["tasks"]
        [criterion] = task["content"]["rubric"]
        [response] = task["content"]["responses"]
        part = f"responses/{response['id']}/criteria/{criterion['id']}"
        one = {"key": "a", "answers": {f"met ({part})": False}, "reason": "It says only cold"}
        assert (await call("suggest_labels", project=name, suggestions=[one]))["labels"] == 1
        read = await call("read_task", project=name, key="a")
        assert read["said"][0]["labels"] == {f"met ({part})": False, "reason": one["reason"]}

    ask(story)


def test_read_only_agents_can_only_look(ask):
    """Given --read-only, tools that change something are not even offered."""

    async def story(call):
        tools = (await call.session.list_tools()).tools
        assert all(t.annotations.read_only_hint for t in tools)
        assert {"overview", "read_tasks"} <= {t.name for t in tools}
        assert "suggest_labels" not in {t.name for t in tools}
        assert (await call("overview"))["organization"] == "Acme"

    ask(story, "--read-only")
