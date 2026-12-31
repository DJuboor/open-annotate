"""Pictures in the instructions of a project."""

import io

from PIL import Image

from openannotate_server.api import pictures
from tests import sample_files as sample
from tests.world import World


async def test_a_picture_in_the_instructions_is_seen_by_who_labels(world: World):
    """Given a sideways photo of 24 megapixels, people get it upright, small, without its place."""
    manager, worker = await world.person("manager"), await world.person("annotator")
    elsewhere = await world.person("annotator")
    project = await world.project(manager, worker)
    exif = Image.Exif()
    exif[0x0112] = 6  # the camera was held sideways
    exif.get_ifd(0x8825).update({1: "N", 2: (48.0, 51.0, 24.0)})
    photo = sample.encoded(Image.new("RGB", (6000, 4000), "teal"), "JPEG", exif=exif)

    path = f"/projects/{project.id}/pictures"
    kept = await manager.call("POST", path, 201, content=photo)
    assert await manager.call("POST", path, 201, content=photo) == kept
    answer = await worker.client.get(kept["url"])
    assert answer.status_code == 200 and answer.headers["content-type"] == "image/webp"
    seen = Image.open(io.BytesIO(answer.content))
    assert seen.size == (1067, 1600) and "exif" not in seen.info
    assert (await elsewhere.client.get(kept["url"])).status_code == 404
    assert (await worker.client.post(f"/api/v1{path}", content=photo)).status_code == 403


async def test_what_is_no_picture_is_refused(world: World, monkeypatch):
    """Given a text and a file that is too large, the answer says what is wrong."""
    manager = await world.person("manager")
    path = f"/projects/{(await world.project(manager)).id}/pictures"
    refused = await manager.call("POST", path, 422, content=b"no picture")
    assert refused["message"] == "This is not a readable image file"
    monkeypatch.setattr(pictures, "_MOST_MB", 0)
    refused = await manager.call("POST", path, 413, content=b"large")
    assert refused["message"] == "Pictures may have at most 0 MB"
