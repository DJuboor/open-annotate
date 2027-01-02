"""The example projects are right and free to share, can be added, and fill a demo."""

import random
import re
import runpy
from collections import Counter
from itertools import pairwise
from pathlib import Path
from zipfile import ZipFile

import obstore
import pytest
from sqlalchemy import func, select

from openannotate_server import db, demo, demo_talks, queue, samples
from openannotate_server.alike import sound, speech, voice
from openannotate_server.checks import SchemaChecker
from openannotate_server.mistakes import Hand, settled
from openannotate_server.models import (
    Annotation,
    Assignment,
    Item,
    Project,
    Source,
    Stage,
    Task,
)
from openannotate_server.storage import own
from openannotate_server.tasklist import is_disputed, is_settled
from tests.world import Visitor, World

FREE = {
    *("CC0-1.0", "Public domain", "CC-BY-4.0", "ODC-BY-1.0"),
    *("CDLA-Permissive-1.0", "Apache-2.0"),
}
PASSWORD = "a long demo password"
NOTHING = {"questions": [{"id": "ok", "title": "OK?", "type": "boolean"}]}


@pytest.mark.parametrize("sample_id", samples.IDS)
def test_a_sample_is_complete(sample_id: str):
    """Given a folder in samples/, its labels are finished and its files are there and free."""
    chosen = samples.sample(sample_id)  # checks every label against the label schema
    checker = SchemaChecker(chosen.label_schema)
    for item in chosen.items:
        assert checker.missing(item.labels, item.content) == [], item.key
        assert len({x.id for x in item.labels}) == len(item.labels), item.key
        # An aligner puts sounds in their places and does not say how sure it is.
        says_how_sure = chosen.suggested_by != "Montreal Forced Aligner"
        assert all(bool(x.confidence) == says_how_sure for x in item.suggestions), item.key
        if item.file:
            assert item.source, item.key
            assert item.source.license in FREE, item.key
            assert all((item.source.page, item.source.author, item.source.changes)), item.key
    files = [*chosen.pictures(), *(i.file for i in chosen.items if i.file)]
    files += [camera.file for item in chosen.items for camera in item.beside]
    there = [p.name for p in (samples.FOLDER / sample_id).iterdir()]
    if "files.zip" in there:
        there.remove("files.zip")
        with ZipFile(samples.FOLDER / sample_id / "files.zip") as archive:
            assert archive.testzip() is None
            there += archive.namelist()
    assert sorted(there) == sorted([*files, "sample.yaml"])
    gold = sum(i.gold for i in chosen.items)
    assert gold <= len(chosen.items) / 2, "somebody who adds it has something left to label"
    assert gold or not chosen.workflow.gold_percent, "what people write has no one right answer"
    assert any(i.suggestions for i in chosen.items if not i.gold)


def test_an_open_conversation_can_be_held_without_a_model():
    """Given the open conversations of the demo, one has enough messages with two answers each."""
    [turns] = demo_talks.waiting().values()
    assert len(turns) == 3
    for turn in turns:
        first, second = turn["responses"]
        assert [first["id"], second["id"]] == ["a", "b"]
        assert turn["message"] and first["content"] != second["content"]


def test_the_samples_are_small():
    """They are part of every download of the server."""
    size = sum(p.stat().st_size for p in Path(samples.FOLDER).rglob("*") if p.is_file())
    assert size < 45_500_000


async def test_the_public_site_shows_samples_as_the_server_sends_them():
    """Given a new field of the API, the script that makes the files of the site knows it too."""
    script = Path(__file__).parents[2] / "web" / "site-samples.py"
    site, news = runpy.run_path(str(script)), samples.sample("news")
    work = await site["_workspace"]("news", news, news.items[0])
    assert work.item.content == news.items[0].content
    assert site["_project"]("news", news, 3).progress.total == 3


def test_invented_people_hand_in_no_caption_alone():
    """Given pages where a caption needs its table or picture, somebody who misses that, or the
    link, hands in no caption either, because the server would not take it.
    """
    chosen = samples.sample("papers")
    checker = SchemaChecker(chosen.label_schema)
    for seed in range(50):
        hand = Hand(checker, 0.3, random.Random(seed))
        for item in chosen.items:
            attempt = hand.label(item.labels, item.suggestions, None)
            assert checker.missing(attempt.labels, None) == [], (seed, item.key)


@pytest.mark.parametrize("sample_id", ["papers", "voices"])
def test_an_invented_reviewer_chooses_what_somebody_has_right(sample_id: str):
    """Given two people who get some of it wrong, what is accepted has each label as the first of
    them made it who has it right. What both have wrong is corrected, and nothing else is there.
    """
    chosen = samples.sample(sample_id)
    checker = SchemaChecker(chosen.label_schema)
    hand = Hand(checker, 0.3, random.Random(sample_id))
    for item in chosen.items:
        both = [hand.label(item.labels, item.suggestions, None) for _ in range(2)]
        final = settled(checker, item.labels, both)
        assert checker.missing(final, None) == [], item.key
        made = [x for attempt in both for x in attempt.labels if x.id not in attempt.wrong]
        for label, right in zip(final, item.labels, strict=True):
            assert label == next((x for x in made if x.id == right.id), right), item.key


@pytest.mark.parametrize("sample_id", ["voices", "robot"])
def test_invented_people_write_nothing_down_twice(sample_id: str):
    """Given suggestions for what people write down themselves, nobody hands in both."""
    chosen = samples.sample(sample_id)
    hand = Hand(SchemaChecker(chosen.label_schema), 0.3, random.Random(sample_id))
    for item in chosen.items * 50:
        known = {label.id for label in item.labels}
        made = hand.label(item.labels, item.suggestions, None).labels
        written = [label for label in made if label.kind == "segment" and label.data.get("text")]
        for kept in (label for label in written if label.id not in known):
            start, end = kept.data["start_ms"], kept.data["end_ms"]
            there = [x for x in written if x.data["start_ms"] < end and start < x.data["end_ms"]]
            assert there == [kept], item.key


async def _counts(project_id: str) -> tuple[int, int, int]:
    async with db.session() as reader:
        tasks = select(func.count(), func.count(Task.gold)).where(Task.project_id == project_id)
        suggested = select(func.count(Annotation.id)).join(
            Assignment, Assignment.id == Annotation.assignment_id
        )
        suggested = suggested.where(
            Assignment.project_id == project_id, Assignment.stage == Stage.SUGGEST
        )
        return (*(await reader.execute(tasks)).one(), await reader.scalar(suggested))


async def test_a_sample_brings_the_pictures_of_its_instructions(world: World):
    """Given a sample that shows what is right and wrong, its project shows it too."""
    owner = await world.person("owner")
    job = await owner.post(f"/orgs/{world.org.id}/samples", {"sample_ids": ["street"]}, expect=202)
    await world.run_jobs()
    project_id = (await owner.get(f"/jobs/{job['id']}"))["result"]["projects"]["street"]
    instructions = (await owner.get(f"/projects/{project_id}"))["instructions"]
    addresses = re.findall(r"\]\((\S+\.webp)\)", instructions)
    assert len(addresses) == len(samples.sample("street").pictures()) == 4
    for address in addresses:
        picture = await owner.client.get(address)
        assert picture.headers["content-type"] == "image/webp"


async def test_add_samples_once(world: World):
    """Given an organization, adding a sample makes a project to label in, and only one."""
    owner = await world.person("owner")
    offered = {s["id"]: s for s in await owner.get("/samples")}
    assert list(offered) == list(samples.IDS)
    path, wanted = f"/orgs/{world.org.id}/samples", ["news", "invoices"]
    job = await owner.post(path, {"sample_ids": wanted}, expect=202)
    again = await owner.post(path, {"sample_ids": wanted}, expect=202)
    await world.run_jobs()
    projects = (await owner.get(f"/jobs/{job['id']}"))["result"]["projects"]
    assert (await owner.get(f"/jobs/{again['id']}"))["result"]["projects"] == projects

    listed = await owner.get(f"/orgs/{world.org.id}/projects")
    assert {p["id"] for p in listed} == set(projects.values())
    for sample_id, project_id in projects.items():
        chosen = samples.sample(sample_id)
        gold = sum(i.gold for i in chosen.items)
        suggested = sum(len(i.suggestions) for i in chosen.items)
        assert await _counts(project_id) == (len(chosen.items), gold, suggested)
        task = await owner.post(f"/projects/{project_id}/next", {"stage": "annotate"})
        assert task["item"]["key"]
    async with db.session() as reader:
        states = select(Item.state, func.count()).join(Task).join(Project)
        states = states.where(Project.org_id == world.org.id).group_by(Item.state)
        assert [state for state, _ in await reader.execute(states)] == ["ready"]


async def test_the_files_of_samples_wait_for_what_people_add(world: World):
    """Given samples that were just added, an own project has its tasks before their files are read.

    Otherwise somebody who tries the product with their own data waits for all the samples.
    """
    owner = await world.person("owner")
    await owner.post(f"/orgs/{world.org.id}/samples", {"sample_ids": ["street"]}, expect=202)
    assert await queue.run_one()
    own = await world.dataset({"text": "Is it there yet?"})
    body = {"name": "Mine", "modality": "text", "dataset_id": str(own.id), "label_schema": NOTHING}
    project = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    for _ in range(2):  # the tasks of the sample, which has them already, and those of the project
        assert await queue.run_one()
    assert await _counts(project["id"]) == (1, 0, 0)
    async with db.session() as reader:
        states = select(Item.state, func.count()).where(Item.org_id == world.org.id)
        found = dict((await reader.execute(states.group_by(Item.state))).all())
    assert found == {"processing": len(samples.sample("street").items), "ready": 1}


async def test_a_sample_with_cameras(world: World):
    """Given the robot, its episodes come with both videos, and know how to go back to LeRobot."""
    owner = await world.person("owner")
    job = await owner.post(f"/orgs/{world.org.id}/samples", {"sample_ids": ["robot"]}, expect=202)
    await world.run_jobs()
    project_id = (await owner.get(f"/jobs/{job['id']}"))["result"]["projects"]["robot"]
    task = await owner.post(f"/projects/{project_id}/next", {"stage": "annotate"})
    assert [(b["name"], b["fps"], b["error"]) for b in task["item"]["beside"]] == [
        ("side", 30, None),
        ("up", 30, None),
    ]
    assert task["project"]["workflow"]["shown_fields"] == ["task"]
    body = {"name": "All", "format": "lerobot", "options": {"states": ["todo"]}}
    export = await owner.post(f"/projects/{project_id}/exports", body, expect=202)
    await world.run_jobs()
    assert (await owner.get(f"/jobs/{export['job']['id']}"))["state"] == "succeeded"


async def test_a_sample_with_a_zip(world: World):
    """Given the photos that are kept in a zip, their files can be opened like all others."""
    chosen = samples.sample("aerial")
    kinds = Counter(i.labels[0].data["value"] for i in chosen.items)
    assert len(kinds) == 21
    assert set(kinds.values()) == {50}
    owner = await world.person("owner")
    photo = await owner.client.get("/api/v1/samples/aerial/files/photo-0417.webp")
    assert photo.headers["content-type"] == "image/webp"
    assert photo.content[8:12] == b"WEBP"
    await owner.get("/samples/aerial/files/files.zip", expect=404)


@pytest.mark.parametrize(
    ("sample_id", "kinds", "each"),
    [("sounds", 20, 20), ("rhythms", 5, 48), ("questions", 16, 60)],
)
def test_samples_with_a_map_have_as_many_of_each_kind(sample_id: str, kinds: int, each: int):
    """Given a sample that is there for its map, no kind is rare, so each can be a region."""
    chosen = samples.sample(sample_id)
    counts = Counter(i.labels[0].data["value"] for i in chosen.items)
    assert len(counts) == kinds
    assert set(counts.values()) == {each}


@pytest.mark.parametrize("who", ["right", "suggested", "careless", "accepted"])
def test_sounds_fill_words_and_words_lie_in_sentences(who: str):
    """Given sentences with words and sounds, no label sticks out of the one that it lies in.

    That holds for the right labels, for what the program found, for what somebody makes of them in
    the demo who moves many edges, and for what is accepted of that.
    """
    chosen = samples.sample("words")
    checker = SchemaChecker(chosen.label_schema)
    careless = Hand(checker, 0.3, random.Random(0))
    for item in chosen.items:
        labels = {"right": item.labels, "suggested": item.suggestions}.get(who)
        if labels is None:
            attempt = careless.label(item.labels, item.suggestions, None)
            labels = attempt.labels
            assert attempt.wrong, item.key
            if who == "accepted":
                labels = settled(checker, item.labels, [attempt])
        at: dict[str, list[tuple[int, int]]] = {"sentence": [], "word": [], "sound": []}
        for label in labels:
            if label.class_id in at:
                at[label.class_id].append((label.data["start_ms"], label.data["end_ms"]))
        for ranges in at.values():
            edges = [ms for found in ranges for ms in found]
            assert edges == sorted(edges), item.key
            assert all(start < end for start, end in ranges), item.key
        for start, end in at["word"]:
            assert any(a <= start and end <= b for a, b in at["sentence"]), (item.key, start)
            inside = [(a, b) for a, b in at["sound"] if start <= a and b <= end]
            assert (inside[0][0], inside[-1][1]) == (start, end), (item.key, start)
            assert all(a[1] == b[0] for a, b in pairwise(inside)), (item.key, start)
        for a, b in at["sound"]:
            assert any(start <= a and b <= end for start, end in at["word"]), (item.key, a)


def test_nobody_hands_in_a_page_with_a_gap_in_its_order():
    """Given pages in order, somebody careless swaps parts, and all that are there are linked."""
    chosen = samples.sample("papers")
    careless = Hand(SchemaChecker(chosen.label_schema), 0.1, random.Random(0))
    reasons: list[str] = []
    for item in chosen.items:
        attempt = careless.label(item.labels, item.suggestions, None)
        right, made = (
            {x.data["source"]: x.data["target"] for x in labels if x.class_id == "read_next"}
            for labels in (item.labels, attempt.labels)
        )
        linked = {*right, *right.values()} & {str(x.id) for x in attempt.labels}
        assert {*made, *made.values()} == linked, item.key
        assert len(made) == len(linked) - 1, item.key
        reasons += attempt.wrong.values()
    assert "Two parts are in the wrong order" in reasons


def test_everybody_is_heard_often_enough_for_the_map_of_voices():
    """Given the sentences read aloud, 40 people read eight each, and a quarter is damaged."""
    chosen = samples.sample("sentences")
    readers = Counter(i.metadata["reader"] for i in chosen.items)
    assert set(readers.values()) == {8} and len(readers) == 40
    assert sum(i.labels[0].data["value"] != "clean" for i in chosen.items) == 80


def test_a_real_model_looked_at_the_wildlife():
    """Given photos with five kinds of animals, most of what a model found is right, and one kind is
    much harder for it than the others.
    """
    chosen = samples.sample("wildlife")
    said, right = Counter(), Counter()
    for item in chosen.items:
        for found in item.suggestions:
            said[found.class_id] += 1
            right[found.class_id] += demo._class_of(item, found.id) == found.class_id
    assert set(said) == {"zebra", "wildebeest", "gazelle", "elephant", "buffalo"}
    assert right.total() > 0.6 * said.total()
    assert right["zebra"] > 0.9 * said["zebra"] and right["buffalo"] < 0.5 * said["buffalo"]
    words = {c.id: len(c.words) for c in chosen.label_schema.classes if c.words}
    assert words == {"wildebeest": 3, "gazelle": 2, "buffalo": 2}


def test_a_real_model_read_the_news():
    """Given short articles, most names that a model found are marked as people marked them, and
    it missed a few.
    """
    items = [i for i in samples.sample("news").items if i.suggestions]
    said = [(i.key, x.class_id, str(x.data)) for i in items for x in i.suggestions]
    right = {(i.key, x.class_id, str(x.data)) for i in items for x in i.labels if x.kind == "span"}
    assert len(items) == 9
    assert 0.8 * len(said) < len(right & set(said)) < min(len(said), len(right))


async def test_samples_show_what_is_in_them(world: World):
    """Given samples of every kind of data, each has pictures of its first items or their words."""
    owner = await world.person("owner")
    offered = await owner.get("/samples")
    assert {look["modality"] for s in offered for look in s["covers"]} == {
        "image", "chat", "text", "document", "video", "audio", "series", "pointcloud", "volume"
    }  # fmt: skip
    for sample in offered:
        assert 0 < len(sample["covers"]) <= 5
        first = sample["covers"][0]
        assert first["thumb_url"] or first["preview"], sample["id"]
        if first["thumb_url"]:
            picture = await owner.client.get(first["thumb_url"])
            begins = b"<svg" if first["modality"] == "audio" else b"RIFF"
            assert picture.content.startswith(begins), sample["id"]
    await owner.get("/samples/street/pictures/sample.yaml", expect=404)
    await owner.get("/samples/nothing/pictures/a.jpg", expect=404)


async def test_a_deleted_sample_can_be_added_again(world: World):
    """Given a sample whose project was deleted, adding it makes a new project."""
    owner = await world.person("owner")

    async def add() -> str:
        body = {"sample_ids": ["rubric"]}
        job = await owner.post(f"/orgs/{world.org.id}/samples", body, expect=202)
        await world.run_jobs()
        return (await owner.get(f"/jobs/{job['id']}"))["result"]["projects"]["rubric"]

    first = await add()
    name = samples.sample("rubric").name
    await owner.delete(f"/projects/{first}", params={"confirm": name})
    assert await add() != first


async def test_a_deleted_sample_leaves_nothing_behind(world: World):
    """Given three samples, one with photos and one with a dataset that another project uses,
    deleting them removes what came with them, also from the disk, and the dataset that is still
    used stays.
    """
    owner = await world.person("owner")
    path = f"/orgs/{world.org.id}"
    ids = ["rubric", "news", "street"]
    job = await owner.post(f"{path}/samples", {"sample_ids": ids}, expect=202)
    await world.run_jobs()
    added = (await owner.get(f"/jobs/{job['id']}"))["result"]["projects"]
    names = {s: samples.sample(s).name for s in ids}
    [news] = [d for d in (await owner.get(f"{path}/datasets")) if d["name"] == names["news"]]
    mine = {"name": "Mine", "modality": "text", "dataset_id": news["id"]}
    mine = await owner.post(f"{path}/projects", mine | {"label_schema": NOTHING}, expect=201)
    await world.run_jobs()
    listed = await owner.get(f"{path}/projects")
    assert {p["id"]: p["is_sample"] for p in listed} == {mine["id"]: False} | dict.fromkeys(
        added.values(), True
    )
    for sample_id in ids:
        await owner.delete(f"/projects/{added[sample_id]}", params={"confirm": names[sample_id]})
    await world.run_jobs()
    assert [d["name"] for d in await owner.get(f"{path}/datasets")] == [names["news"]]
    schemas = await owner.get(f"{path}/ontologies")
    assert [s["id"] for s in schemas] == [mine["ontology"]["ontology_id"]]
    assert [f async for f in obstore.list(own().store, prefix=f"{world.org.id}/")] == []


async def test_only_who_may_create_projects_adds_samples(world: World):
    """Given a reviewer, or a sample that does not exist, nothing is added."""
    path = f"/orgs/{world.org.id}/samples"
    reviewer, owner = await world.person("reviewer"), await world.person("owner")
    await reviewer.post(path, {"sample_ids": ["news"]}, expect=403)
    problem = await owner.post(path, {"sample_ids": ["nothing"]}, expect=422)
    assert problem["code"] == "no_such_sample"


def _is_full(report: dict, *, unless: tuple[str, ...] = ()) -> bool:
    return all(value not in (None, [], {}) for key, value in report.items() if key not in unless)


async def _photos_need_decisions(project_id: str) -> None:
    """Check the photos: three people labeled most of them, and mixed up kinds that look alike."""
    all_wrong = demo._ALL_WRONG["aerial"]
    said = (
        select(func.array_agg(Annotation.data["value"].astext.distinct()))
        .join(Assignment, Assignment.id == Annotation.assignment_id)
        .where(Assignment.task_id == Task.id, Assignment.stage == Stage.ANNOTATE)
        .scalar_subquery()
    )
    async with db.session() as reader:

        async def count(*where) -> int:
            tasks = select(func.count()).select_from(Task).join(Item)
            tasks = tasks.where(Task.project_id == project_id, Task.gold.is_(None), *where)
            return await reader.scalar(tasks) or 0

        assert await count() == 1029
        assert await count(Task.agreement.is_(None)) == 102  # nobody has labeled these
        assert await count(Task.agreement < 1) == 75
        assert await count(Task.agreement < 1, is_settled()) == 29
        assert await count(is_disputed(1)) == 46
        found = select(said).where(Task.project_id == project_id, Task.agreement < 1)
        pairs = Counter(tuple(answers) for answers in await reader.scalars(found))
        everybody_wrong = Task.agreement == 1, Item.key.in_(all_wrong)
        assert await count(*everybody_wrong) == len(all_wrong)
        final = select(Item.key, Annotation.data["value"].astext).join(
            Task, Task.item_id == Item.id
        )
        final = final.join(Annotation, Annotation.assignment_id == Task.final_assignment_id)
        final = final.where(Task.project_id == project_id, Item.key.in_(all_wrong))
        assert dict((await reader.execute(final)).all()) == all_wrong
    expected = {tuple(sorted(pair)) for pair in demo._MIX_UPS["aerial"].items()}
    assert {pair for pair, _ in pairs.most_common(4)} == expected
    assert sum(pairs[pair] for pair in expected) > 0.8 * pairs.total()


async def _found_animals_are_left_to_check(owner: Visitor, project_id: str) -> None:
    """Check the wildlife: how good the model is at zebras is known, and much is left to check."""
    found = await owner.get(f"/projects/{project_id}/objects")
    assert found["computed_at"]
    classes = {c["class_id"]: c for c in found["classes"]}
    zebra = classes["zebra"]
    assert zebra["precision"]["low"] < found["goal"] < zebra["precision"]["high"]
    assert zebra["recall"]["low"] and classes["gazelle"]["recall"]["low"]
    assert zebra["right"] and zebra["wrong"] and not zebra["left"]
    many = [c["left"] for c in classes.values() if c["left"] > 50]
    assert len(many) >= 3 and sum(many) >= 230
    assert sum(c["left"] for c in classes.values()) >= 250
    pictures = (await owner.get(f"/projects/{project_id}/words/pictures"))["pictures"]
    assert sum(p["is_finished"] for p in pictures) >= 30


async def test_demo(empty_installation: None, app, monkeypatch):
    """Given an empty installation, the demo leaves a team at work and no report empty."""
    # Part of the work is enough to see that, and listening to recordings takes minutes.
    for listens in (sound, speech, voice):
        monkeypatch.setattr(listens, "is_installed", lambda: False)
    for sample_id, most in {"questions": 240, "sentences": 120, "sounds": 120}.items():
        chosen = samples.sample(sample_id)
        monkeypatch.setattr(chosen, "items", chosen.items[:most])
    await demo.fill(PASSWORD)
    async with World(app).client() as client:
        owner = Visitor(client)
        await owner.post("/auth/login", {"email": demo.EMAIL, "password": PASSWORD})
        [org] = (await owner.get("/me"))["organizations"]
        path = f"/orgs/{org['id']}"
        assert (await owner.get(f"{path}/overview"))["disputed"]
        assert _is_full(await owner.get(f"{path}/stats"), unless=("refresh_error",))
        projects = await owner.get(f"{path}/projects")
        [talks] = [p for p in projects if p["name"] == demo_talks.NAME]
        preferred = await owner.get(f"/projects/{talks['id']}/preferred-models")
        assert preferred["questions"][0]["compared"] == 26 and preferred["computed_at"]
        projects.remove(talks)
        assert len(projects) == len(samples.IDS)
        to_review = {p["name"] for p in projects if p["progress"]["review"]}
        for sample_id in ("street", "news", "agent-traces", "papers", "lidar", "robot"):
            assert samples.sample(sample_id).name in to_review, "where a visitor can try it"
        for project in projects:
            path = f"/projects/{project['id']}"
            stats = await owner.get(f"{path}/stats")
            quality = await owner.get(f"{path}/quality")
            [origin] = await owner.get(f"{path}/evaluations")
            found = await owner.get(f"{path}/evaluation", params={"origin": origin["origin"]})
            empty = ("refresh_error", "rubrics", "criteria", "numbers", "suggestions", "measures")
            assert _is_full(stats, unless=empty), project["name"]
            if quality["compared_items"] == 1:
                empty += ("agreement_low", "agreement_high")  # one task has no range
            is_written = project["name"] == samples.sample("write-rubrics").name
            assert is_written or _is_full(quality, unless=empty), project["name"]
            is_marked = any(c["metric"] != "alpha" for c in quality["classes"])
            assert bool(quality["measures"]) == is_marked, project["name"]
            assert found["computed_at"], project["name"]
            assert found["classes"] or found["questions"], project["name"]
            [export] = await owner.get(f"{path}/exports")
            assert export["job"]["state"] == "succeeded", project["name"]
    [photos] = [p["id"] for p in projects if p["name"] == samples.sample("aerial").name]
    await _photos_need_decisions(photos)
    async with World(app).client() as client:
        owner = Visitor(client)
        await owner.post("/auth/login", {"email": demo.EMAIL, "password": PASSWORD})
        [animals] = [p["id"] for p in projects if p["name"] == samples.sample("wildlife").name]
        await _found_animals_are_left_to_check(owner, animals)
        async with db.session() as reader:
            barber = select(Task.id).join(Item).where(Item.key == "barber-in-a-hurry.mp3")
            asked = await owner.get(f"/tasks/{await reader.scalar(barber)}/disputes")
        assert {"class", "words"} <= {d["about"] for d in asked}, "an ear was heard, and not hair"
    async with db.session() as reader:
        said = select(Item.key, Item.file_text).where(Item.key.startswith("sentence-"))
        known = {item.key: item.said for item in samples.sample("sentences").items}
        assert dict((await reader.execute(said)).all()) == known, "no model has to write it down"
        final = Annotation.assignment_id == Task.final_assignment_id
        unchecked = select(func.count()).select_from(Annotation).join(Task, final)
        unchecked = unchecked.where(Annotation.source == Source.MODEL, ~Annotation.edited)
        assert not await reader.scalar(unchecked), "people looked at what they finished"
    with pytest.raises(demo.NotEmpty):
        await demo.fill(PASSWORD)
