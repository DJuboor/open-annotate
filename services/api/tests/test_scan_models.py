"""Models that label medical images: organs over a whole project, and outlines from clicks."""

import io

import highdicom
import numpy as np
from sqlalchemy import select

from openannotate_server import geometry
from openannotate_server.db import session
from openannotate_server.formats.common import track_of
from openannotate_server.models import Project, Task
from tests import sample_scans as sample
from tests.servers import serve
from tests.test_exports import make
from tests.test_formats_scans import unpacked
from tests.test_scans import send
from tests.world import Person, World

LIVER = sample.liver()
LIVER[3] = np.roll(LIVER[3], 1)  # not the same as on the slice before
SCHEMA = [
    {"id": "liver", "name": "Liver", "color": "#0891B2", "kinds": ["mask"]},
    {"id": "kidney", "name": "Kidneys", "color": "#DC2626", "kinds": ["polygon"]},
    {"id": "mass", "name": "Mass", "color": "#7C3AED", "kinds": ["mask"]},
]
KNOWN = ["liver", "kidney_left", "kidney_right", "kidney_cyst_left"]
SESSION = "s" * 32


def outline(voxels: np.ndarray) -> dict:
    return track_of({n: (geometry.encode(a), {}) for n, a in enumerate(voxels) if a.any()})


def organ_server(asked: list):
    """A model that finds the liver wherever it looks, and keeps one scan open for clicks."""
    organs = {
        **{"task": "detect", "modalities": ["volume"], "kinds": ["mask"], "model": "organs-1"},
        "classes": [{"id": name, "name": name} for name in KNOWN],
    }
    clicks = {
        **{"task": "segment", "modalities": ["volume"], "kinds": ["mask"], "model": "clicks-1"},
        **{"interactive": True, "sessions": True},
    }

    async def answer(call):
        asked.append((call.method, call.path, call.json if call.body else None))
        if call.path == "/capabilities":
            return 200, {"capabilities": [organs, clicks]}
        if call.path == "/predict":
            labels = [
                {"class_id": c["id"], "kind": "mask", "data": outline(LIVER)}
                for c in call.json["classes"]
            ]
            return 200, {"labels": labels}
        if call.path == "/sessions":
            return 200, {"id": SESSION}
        if SESSION not in call.path:
            return 404, {"detail": "This scan is not open any more."}
        if call.method == "DELETE":
            return 204, None
        mask = geometry.encode(LIVER[2])
        return 200, {"slices": [{"slice": 2, "mask": mask}, {"slice": 3, "mask": None}]}

    return serve(answer)


async def connect(world: World, owner: Person, url: str) -> dict:
    body = {"name": "Organs", "kind": "http", "url": url}
    model = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
    await owner.post(f"/models/{model['id']}/check")
    return model


async def project_with_scan(world: World) -> tuple[Person, Project]:
    dataset, _ = await send(world, "scans.tar", sample.tar(sample.ct()))
    owner = await world.person()
    body = {"name": "Organs", "modality": "volume", "label_schema": {"classes": SCHEMA}}
    body |= {"dataset_id": str(dataset.id), "workflow": {"review_percent": 0}}
    made = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    return owner, Project(id=made["id"], org_id=world.org.id)


async def label_all(world: World, owner: Person, project: Project, model: dict, **more) -> list:
    """Run a model over a project, and return what it suggests for its only scan."""
    body = {"model_connection_id": model["id"]} | more
    job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
    await world.run_jobs()
    done = await owner.get(f"/jobs/{job['id']}")
    assert (done["state"], done["result"]["failed"]) == ("succeeded", 0), done
    async with session() as db:
        task = await db.scalar(select(Task.id).where(Task.project_id == project.id))
    [made] = [s for s in await owner.get(f"/tasks/{task}/labels") if s["stage"] == "suggest"]
    return made["annotations"]


async def segments_in(world: World, owner: Person, project: Project) -> list:
    export = await make(world, owner, project, "dicom_seg")
    files = await unpacked(owner, export)
    seg = highdicom.seg.segread(io.BytesIO(files["segmentations/scan.dcm"]))
    return [(s.SegmentLabel, str(s.SegmentAlgorithmType)) for s in seg.SegmentSequence]


async def test_a_model_outlines_the_organs_that_it_knows(world: World):
    """Given a model with names of its own, each class gets what it means, and a mass stays open.

    Every slice says that a model made it, and the export as well. What a person took or corrected
    is half made by hand there.
    """
    owner, project = await project_with_scan(world)
    asked = []
    async with organ_server(asked) as url:
        model = await connect(world, owner, url)
        [can] = (await owner.get(f"/projects/{project.id}/models"))["models"]
        assert (can["does"], can["left"], can["knows"]) == (["Liver", "Kidneys"], ["Mass"], KNOWN)
        kidneys = ["kidney_left", "kidney_right"]
        assert can["names"] == {"liver": ["liver"], "kidney": kidneys}
        found = await label_all(world, owner, project, model)

    requests = [body["classes"] for _, path, body in asked if path == "/predict"]
    assert [[(c["id"], c["name"]) for c in r] for r in requests] == [
        [("liver", "liver"), ("kidney", "kidney_left"), ("kidney", "kidney_right")]
    ], "all at once, because one look at a scan finds everything"
    assert {a["kind"] for a in found if a["class_id"] == "kidney"} == {"polygon"}
    [liver] = [a for a in found if a["class_id"] == "liver"]
    frames = [
        (k["frame"], k["computed"]) for k in liver["data"]["keyframes"] if not k.get("hidden")
    ]
    assert frames and {made for _, made in frames} == {"model"}

    space = await owner.post(f"/projects/{project.id}/next")
    [mine] = [a for a in space["annotations"] if a["class_id"] == "liver"]
    taken = {k: mine[k] for k in ("id", "class_id", "kind", "data")}
    drawn = taken["data"] | {"keyframes": [dict(k) for k in taken["data"]["keyframes"]]}
    drawn["keyframes"][0].pop("computed")
    body = {
        "base_version": space["work"]["version"],
        "upserts": [
            {**taken, "source": "model"},
            {**taken, "id": taken["id"][:-4] + "1111", "source": "model", "edited": True},
            {**taken, "id": taken["id"][:-4] + "0000", "data": drawn, "source": "human"},
        ],
        "deletes": [a["id"] for a in space["annotations"] if a["class_id"] == "kidney"],
    }
    await owner.post(f"/tasks/{space['task']['id']}/submit", body)
    made = await segments_in(world, owner, project)
    assert sorted(how for _, how in made) == ["AUTOMATIC", "SEMIAUTOMATIC", "SEMIAUTOMATIC"]


async def test_a_corrected_name_stays_with_the_project(world: World):
    """Given what somebody says a class is called, this run asks for it, and so does the next."""
    owner, project = await project_with_scan(world)
    asked = []
    async with organ_server(asked) as url:
        model = await connect(world, owner, url)
        said = {"mass": ["kidney_cyst_left"], "kidney": []}
        await label_all(world, owner, project, model, names=said)
        await label_all(world, owner, project, model)
        [can] = (await owner.get(f"/projects/{project.id}/models"))["models"]
    requests = [body["classes"] for _, path, body in asked if path == "/predict"]
    names = [("liver", "liver"), ("mass", "kidney_cyst_left")]
    assert [[(c["id"], c["name"]) for c in r] for r in requests] == [names, names]
    assert (can["does"], can["left"]) == (["Liver", "Mass"], ["Kidneys"])


async def test_clicks_in_an_open_scan_reach_the_model(world: World):
    """Given a model that keeps scans open, clicks return the slices that changed, until it ends."""
    owner, project = await project_with_scan(world)
    asked = []
    space = await owner.post(f"/projects/{project.id}/next")
    path = f"/tasks/{space['task']['id']}/scan-sessions"
    async with organ_server(asked) as url:
        model = await connect(world, owner, url)
        which = f"?model_connection_id={model['id']}"
        opened = await owner.post(path, {"model_connection_id": model["id"]}, expect=201)
        mark = {"kind": "point", "places": [[20.5, 12.5, 2]], "inside": True}
        found = await owner.post(f"{path}/{opened['id']}/marks{which}", mark)
        assert found["slices"][1] == {"slice": 3, "mask": None}
        assert np.array_equal(geometry.decode(found["slices"][0]["mask"]), LIVER[2])
        await owner.post(f"{path}/{opened['id']}/undo{which}", {})
        await owner.post(f"{path}/{opened['id']}/clear{which}", {}, expect=204)
        gone = await owner.post(f"{path}/{'x' * 32}/marks{which}", mark, expect=410)
        assert gone["code"] == "scan_closed"
        await owner.delete(f"{path}/{opened['id']}{which}", expect=204)
    [item] = [body["item"] for _, where, body in asked if where == "/sessions"]
    assert item["media_type"] == "application/vnd.openannotate.volume"
    sent = [(method, where.removeprefix(f"/sessions/{SESSION}")) for method, where, _ in asked]
    for step in [("POST", "/marks"), ("POST", "/undo"), ("POST", "/clear"), ("DELETE", "")]:
        assert step in sent
