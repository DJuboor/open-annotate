"""One final answer from what several people said, weighted by who is reliable about what."""

import numpy as np
import pytest
from sqlalchemy import select

from openannotate_server.combining import weigh
from openannotate_server.db import session
from openannotate_server.models import Annotation, Assignment, Task
from tests.test_doubts import LAND, label_all, tasks_by_key
from tests.test_quality import answer
from tests.world import World, box

KINDS = ("dense", "medium", "river", "highway")


def invented(seed, tasks, each, kinds, *, skills):
    """Return the truth and what people said, who are right this often. None always says the same.

    Returns:
        The truth, the numbers of the tasks and of the people, and the answers.
    """
    rng = np.random.default_rng(seed)
    truth = rng.integers(0, kinds, tasks)
    who = np.array([rng.choice(len(skills), each, replace=False) for _ in range(tasks)])
    places, people = np.repeat(np.arange(tasks), each), who.ravel()
    right = rng.random(len(people)) < np.array([s or 0 for s in skills])[people]
    wrong = (truth[places] + rng.integers(1, kinds, len(people))) % kinds
    said = np.where(right, truth[places], wrong)
    said[np.isin(people, [i for i, s in enumerate(skills) if s is None])] = 0
    return truth, places, people, said


def by_majority(truth, places, said, seed):
    """Return what most people said. In a tie, chance decides."""
    votes = np.zeros((len(truth), said.max() + 1))
    np.add.at(votes, (places, said), 1)
    return (votes + 0.01 * np.random.default_rng(seed).random(votes.shape)).argmax(1)


@pytest.mark.parametrize(
    ("tasks", "each", "kinds", "skills", "most"),
    [
        (300, 5, 2, (0.93, 0.93, 0.65, 0.65, None), 0.6),
        (300, 3, 4, (0.93, 0.93, 0.65, 0.65, None), 0.8),
        (30, 3, 2, (0.93, 0.93, 0.65, 0.65, None), 1),
        (30, 5, 2, (0.93, 0.93, 0.65, 0.65, None), 0.7),
        (15, 3, 2, (0.93, 0.93, 0.65, 0.65, None), 1.01),
        (300, 3, 2, (0.85,) * 12, 1.01),
        (30, 3, 2, (0.85,) * 5, 1.01),
    ],
)
def test_reliable_people_count_more(tasks, each, kinds, skills, most):
    """Uneven people leave fewer errors than their majority does, and equal ones not more.

    What is at least 95% sure is right that often.
    """
    wrong, wrong_by_majority, sure, right = 0, 0, 0, 0
    for seed in range(6000 // tasks):  # few tasks say little, so there are more of these
        truth, places, people, said = invented(seed, tasks, each, kinds, skills=skills)
        best, how_sure = weigh(places, people, said, np.full(tasks, -1))
        wrong += (best != truth).sum()
        wrong_by_majority += (by_majority(truth, places, said, seed) != truth).sum()
        sure += (how_sure >= 0.95).sum()
        right += ((how_sure >= 0.95) & (best == truth)).sum()
    assert wrong <= most * wrong_by_majority
    assert right >= 0.95 * sure


def test_known_answers_say_who_is_right():
    """Two people differ about everything. Only tasks with a known answer tell who is right."""
    places, people = np.repeat(np.arange(40), 2), np.tile([0, 1], 40)
    said = np.tile([1, 0, 0, 1], 20)  # the second person says the opposite
    truth = said[::2]
    known = np.where(np.arange(40) < 20, truth, -1)
    best, sure = weigh(places, people, said, known)
    assert (best == truth).all()
    assert sure.min() > 0.95
    assert weigh(places, people, said, np.full(40, -1))[1].max() < 0.95


MORE = {
    "questions": [
        *LAND["questions"],
        *({"id": f"fact_{n}", "title": f"Fact {n}?", "type": "boolean"} for n in range(5)),
        {
            "id": "signs",
            "title": "What can be seen?",
            "type": "multiselect",
            "options": [{"id": "roof", "name": "Roof"}, {"id": "boat", "name": "Boat"}],
        },
    ]
}


async def five_people(world: World, *others, tasks=40, schema=LAND, more=None, **workflow):
    """Create a project in which two careful and three careless people answered every task.

    Each careless one is wrong in every fourth task, where the others are right, and in the 9th and
    25th all three of them are.
    """
    people = [await world.person("annotator", name) for name in ("Ann", "Ben", "Cem", "Dan", "Eva")]
    project = await world.project(
        *people, *others, images=tasks, schema=schema, labels_per_item=5, **workflow
    )
    ids = await tasks_by_key(world, project)
    for n, person in enumerate(people):
        said = {}
        for i, task_id in enumerate(ids):
            truth = KINDS[i % 2]
            is_wrong = n > 1 and (i in (8, 24) or i % 4 == n - 1)
            value = KINDS[(i + 1) % 2] if is_wrong else truth
            said[task_id] = [answer(value, "land"), *(more(n, i) if more else [])]
        await label_all(person, project, said)
    return project, ids


async def finals_of(project, question="land"):
    """Return the final answers to a question, and the states, by task."""
    async with session() as db:
        tasks = (await db.scalars(select(Task).where(Task.project_id == project.id))).all()
        found = {}
        for t in tasks:
            final = (
                await db.get(Assignment, t.final_assignment_id) if t.final_assignment_id else None
            )
            source = final.based_on if final and final.version == 0 else None
            query = select(Annotation.data["value"]).where(
                Annotation.assignment_id == (source or t.final_assignment_id),
                Annotation.class_id == question,
            )
            found[str(t.id)] = (t.state, await db.scalar(query))
    return found


async def test_combined_answers_become_final_and_can_be_undone(world: World):
    """Five people answered. A manager sees what would change, uses it, and takes it back.

    Three careless people outvote two careful ones in two tasks. Together they say what the
    careful ones do. A task that a reviewer decided stays as the reviewer left it.
    """
    boss = await world.person("manager", "Boss")
    rev = await world.person("reviewer", "Rev")
    project, tasks = await five_people(world, boss, rev, review_percent=0, min_agreement=0.5)
    path = f"/projects/{project.id}/combined"
    settled_by_hand = {"task_id": tasks[0], "answers": [{"question_id": "land", "value": "river"}]}
    await rev.post(f"/projects/{project.id}/settle", {"tasks": [settled_by_hand]})
    before = await finals_of(project)
    assert before[tasks[8]] == ("review", None)  # 2 and 3 of 5 agree 40%

    seen = await boss.get(path)
    level = next(x for x in seen["levels"] if x["sure"] == 0.95)
    waiting = [i for i, (state, _) in before.items() if state == "review"]
    assert (seen["tasks"], seen["waiting"], seen["used"]) == (39, len(waiting), None)
    assert level["settled"] == len(waiting) == 2
    example = next(e for e in seen["examples"] if e["task"]["id"] == tasks[8])
    [about] = example["answers"]
    assert about["text"] == "Dense housing"
    assert (
        sorted(s["text"] for s in about["said"]) == ["Dense housing"] * 2 + ["Medium housing"] * 3
    )
    shares = {p["user"]["name"]: p["share"] for p in seen["people"]}
    assert shares["Ann"] == 1 > shares["Cem"]

    job = await boss.post(f"{path}/use", {"sure": 0.95}, expect=202)
    await boss.post(f"{path}/use", {"sure": 0.95}, expect=409)  # one at a time
    await world.run_jobs()
    done = (await boss.get(f"/jobs/{job['id']}"))["result"]
    assert done == {"changed": level["changed"], "settled": 2, "left": 0}
    after = await finals_of(project)
    assert all(after[t] == ("done", KINDS[i % 2]) for i, t in enumerate(tasks) if i)
    assert after[tasks[0]] == ("done", "river")
    history = await boss.get(f"/tasks/{tasks[8]}/history")
    last = history[-1]
    assert (last["action"], last["user"]["name"]) == ("accept", "Boss")
    assert last["comment"] == "From everybody's answers"
    used = (await boss.get(path))["used"]
    assert (used["changed"], used["settled"]) == (level["changed"], 2)
    assert used["user"]["name"] == "Boss"

    other = await world.person("owner", "Olga")
    await other.post(f"{path}/undo", expect=202)
    await world.run_jobs()
    assert await finals_of(project) == before
    assert (await boss.get(f"/tasks/{tasks[8]}/history"))[-1]["user"]["name"] == "Olga"
    again = await boss.get(path)
    assert again["used"] is None
    assert again["levels"] == seen["levels"]  # it can be used again
    await boss.post(f"{path}/undo", expect=409)


async def test_a_finished_task_changes_only_where_it_is_sure(world: World):
    """In one task, each of five people is alone against four about one of five questions.

    The labels of the first person are final, with an answer that four of five rejected. That one
    changes and the others stay. What several people can tick is decided option by option.
    """
    boss = await world.person("manager", "Boss")

    def more(n, i):
        facts = [answer((i % 3 == 0) != (i == 4 and n == k), f"fact_{k}") for k in range(5)]
        seen = (["roof"] if i % 2 or n == 4 else []) + (["boat"] if i % 5 == 0 else [])
        return [*facts, *([answer(seen, "signs")] if seen else [])]

    project, tasks = await five_people(
        world, boss, schema=MORE, more=more, review_percent=0, min_agreement=0
    )
    assert (await finals_of(project, "fact_0"))[tasks[4]] == ("done", True)  # which is wrong
    await boss.post(f"/projects/{project.id}/combined/use", {"sure": 0.95}, expect=202)
    await world.run_jobs()
    for k in range(5):
        fact = await finals_of(project, f"fact_{k}")
        assert [fact[t][1] for t in tasks] == [i % 3 == 0 for i in range(40)]
    signs = await finals_of(project, "signs")
    for i, t in enumerate(tasks):
        wanted = (["roof"] if i % 2 else []) + (["boat"] if i % 5 == 0 else [])
        assert sorted(signs[t][1] or []) == sorted(wanted)


async def test_a_dispute_about_boxes_waits_for_a_reviewer(world: World):
    """All five agree about the question, but one task has boxes at different places.

    Nobody can say from the answers which box is right, so that task goes on waiting.
    """
    boss = await world.person("manager", "Boss")
    schema = MORE | {
        "classes": [{"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["bbox"]}]
    }

    def more(n, i):
        return [box(x=10 + 90 * n if i == 1 else 10)]

    project, tasks = await five_people(
        world, boss, schema=schema, more=more, review_percent=100, min_agreement=0.5
    )
    await boss.post(f"/projects/{project.id}/combined/use", {"sure": 0.8}, expect=202)
    await world.run_jobs()
    states = {t: state for t, (state, _) in (await finals_of(project)).items()}
    assert states.pop(tasks[1]) == "review"
    assert set(states.values()) == {"done"}


async def test_an_answer_that_changes_what_is_asked(world: World):
    """Most say that there is no van, so the color that one person gave has no place any more."""
    boss = await world.person("manager", "Boss")
    schema = {
        "questions": [
            {"id": "van", "title": "Is there a van?", "type": "boolean", "required": True},
            {
                "id": "land",
                "title": "Where?",
                "type": "select",
                "required": True,
                "options": LAND["questions"][0]["options"],
                "show_if": {"field": "van", "any_of": [True]},
            },
        ]
    }
    people = [await world.person("annotator", name) for name in ("Ann", "Ben", "Cem")]
    project = await world.project(
        *people, boss, images=30, schema=schema, labels_per_item=3, review_percent=100
    )
    tasks = await tasks_by_key(world, project)
    for n, person in enumerate(people):
        said = {}
        for i, task_id in enumerate(tasks):
            is_van = i % 2 == 0 or (i == 1 and n == 0)
            said[task_id] = [answer(is_van, "van"), *([answer("river", "land")] if is_van else [])]
        await label_all(person, project, said)
    await boss.post(f"/projects/{project.id}/combined/use", {"sure": 0.8}, expect=202)
    await world.run_jobs()
    vans, land = await finals_of(project, "van"), await finals_of(project)
    assert vans[tasks[1]] == ("done", False)
    assert land[tasks[1]] == ("done", None)
    assert land[tasks[0]] == ("done", "river")
