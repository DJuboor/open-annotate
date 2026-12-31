"""Models get a sharp part of a very large image, and what they find is in its whole."""

import io

import numpy as np
import pytest
from PIL import Image
from sqlalchemy import update

from openannotate_server import cutout, geometry, queue
from openannotate_server.db import session
from openannotate_server.media import images
from openannotate_server.models import Item
from tests.test_assist import detector
from tests.test_windows import HEIGHT, WIDTH, picture, tiff
from tests.world import World

SCHEMA = {"classes": [{"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["bbox", "mask"]}]}
# Where the picture is yellow.
YELLOW = {"x": 1300, "y": 700, "w": 600, "h": 200}


@pytest.fixture(autouse=True)
def _small(monkeypatch):
    monkeypatch.setattr(images, "_CANVAS_PIXELS", 1_000_000)
    monkeypatch.setattr(cutout, "_MOST", 1600)


@pytest.mark.parametrize(
    ("part", "size"),
    [
        ([1200.4, 600, 900, 500], (900, 500)),  # as sharp as it is
        ([-500, -500, 9000, 9000], (1501, 1050)),  # all of it, at half its size
    ],
)
async def test_a_model_sees_the_part_on_the_screen(world: World, part, size):
    """Given a part of a mosaic, a model gets only that, and its answer is about the whole."""
    owner = await world.person()
    project = await world.project(owner, images=1, schema=SCHEMA)
    uri = await world.upload("mosaic.tif", tiff(picture()))
    async with session() as db:
        change = update(Item).where(Item.dataset_id == (await world.dataset_of(project)).id)
        item_id = await db.scalar(change.values(uri=uri, state="processing").returning(Item.id))
        queue.enqueue(db, "items.process", {"item_ids": [str(item_id)]})
        await db.commit()
    await world.run_jobs()
    asked = []

    async def predict(request):
        asked.append(request)
        address = request["item"]["url"]
        content = (await owner.client.get(address[address.index("/files/") :])).content
        shown = np.asarray(Image.open(io.BytesIO(content)).convert("RGB")).astype(int)
        assert shown.shape == (size[1], size[0], 3)
        is_yellow = (np.abs(shown - (250, 200, 0)) < 40).all(axis=2)
        assert is_yellow[
            int(request["prompt"]["points"][0][1]), int(request["prompt"]["points"][0][0])
        ]
        rows, columns = np.nonzero(is_yellow)
        x, y = int(columns.min()), int(rows.min())
        box = {"x": x, "y": y, "w": int(columns.max()) + 1 - x, "h": int(rows.max()) + 1 - y}
        found = {"class_id": "car", "kind": "bbox", "data": box}
        return [found, found | {"kind": "mask", "data": geometry.encode(is_yellow)}]

    async with detector(predict) as url:
        connection = {"name": "Fake", "kind": "http", "url": url}
        model = await owner.post(f"/orgs/{world.org.id}/models", connection, expect=201)
        space = await owner.post(f"/projects/{project.id}/next", {})
        question = {
            "model_connection_id": model["id"],
            "task": "detect",
            "part": part,
            "prompt": {"points": [[1600, 800, 1]]},
        }
        path = f"/tasks/{space['task']['id']}/predict"
        found = (await owner.post(path, question))["annotations"]
        nowhere = await owner.post(path, question | {"part": [9000, 0, 10, 10]}, expect=422)
    assert "outside" in nowhere["message"]
    for label in found:
        x0, y0, x1, y1 = geometry.bounds_of(label["kind"], label["data"])
        assert [x0, y0, x1 - x0, y1 - y0] == pytest.approx(list(YELLOW.values()), abs=6)
        if label["kind"] == "mask":
            assert label["data"]["size"] == [HEIGHT, WIDTH]
            assert geometry.area("mask", label["data"]) == pytest.approx(600 * 200, rel=0.05)
    gone = asked[0]["item"]["url"]
    assert (await owner.client.get(gone[gone.index("/files/") :])).status_code == 404
