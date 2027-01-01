"""The file with numbers about agreement for a paper, as somebody opens it who checks them."""

import csv
import io
import zipfile

import pytest

from openannotate_server import reports
from openannotate_server.chance import krippendorff_alpha
from tests.test_quality import answer, label
from tests.world import World, box


async def test_the_file_for_a_paper_gives_the_numbers_of_the_page(world: World):
    """Given three people who label six images, alpha can be computed again from their answers.

    They are numbers in it. Nobody can read their names, or what they did after the numbers.
    """
    people = [await world.person("annotator", name) for name in ("Zoe", "Quinn", "Yara")]
    boss = await world.person("manager", "Boss")
    project = await world.project(*people, images=7, labels_per_item=3, review_percent=0)
    path = f"/projects/{project.id}/quality"
    problem = await boss.get(f"{path}/paper.zip", expect=409)
    assert problem["code"] == "nothing_to_compare"
    for n in range(6):
        for person, limit in zip(people, (3, 2, 4), strict=True):
            await label(person, project, answer(n < limit), *[box(20 * n)] * (n % 2))
    await reports.outdate(project.id, "quality")
    page = await boss.get(path)
    for person in people:
        await label(person, project, answer(True))

    sent = await boss.client.get(f"/api/v1{path}/paper.zip")
    assert sent.status_code == 200 and sent.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(sent.content)) as file:
        assert file.testzip() is None
        text = {name: file.read(name).decode() for name in file.namelist()}
    assert set(text) == {"README.md", "agreement.csv", "ratings.csv"}
    assert not any(name in "".join(text.values()) for name in ("Zoe", "Quinn", "Yara", "@"))
    numbers = list(csv.DictReader(io.StringIO(text["agreement.csv"])))
    assert all(r["people"].isdigit() for r in numbers if r["about"] != "rubric")
    found = {(r["about"], r["id"], r["number"]): r for r in numbers}
    row = next(c for c in page["classes"] if c["class_id"] == "blurry")
    alpha = found["question", "blurry", "krippendorff_alpha"]
    assert float(alpha["value"]) == row["alpha"] and float(alpha["low"]) == row["low"]
    assert (alpha["items"], alpha["people"], alpha["level"]) == ("6", "3", "nominal")
    assert float(found["question", "blurry", "AC1"]["value"]) == row["gwet"]["value"]
    assert float(found["everything", "", "agreement"]["value"]) == page["agreement"]
    assert float(found["class", "car", "distance_alpha"]["by_chance"]) >= 0
    assert ("people 1 and 2", "blurry", "cohen_kappa") in found

    ratings = list(csv.DictReader(io.StringIO(text["ratings.csv"])))
    assert {r["person"] for r in ratings} == {"1", "2", "3"}
    units = {}
    for r in ratings:
        if r["id"] == "blurry":
            units.setdefault(r["item"], []).append(int(r["value"]))
    assert len(units) == 6, "what came later is not in it"
    assert krippendorff_alpha(units.values(), "nominal") == pytest.approx(row["alpha"])
    boxes = [r["value"] for r in ratings if r["id"] == "car"]
    assert boxes == ["1"] * 9, "only images in which somebody drew one"
    assert f"agree on {page['agreement']:.0%} on average" in text["README.md"]
