"""Classes that an item probably has."""

import uuid

import numpy as np

from openannotate_server.alike import Way, embedder, reading
from openannotate_server.models import ItemEmbedding
from tests.world import World, box


def _vector(*parts: int) -> np.ndarray:
    """Return a unit vector along some of the 768 directions."""
    vector = np.zeros(768, np.float32)
    vector[list(parts)] = 1
    return vector / np.linalg.norm(vector)


async def test_likely_classes_fit_the_picture_or_are_common_in_the_project(
    world: World, monkeypatch
):
    """Given 120 classes, those that fit come first, then the common ones, once a model saw it."""

    async def descriptions(words):
        return [_vector(int(w.removeprefix("a photo of thing "))) for w in words]

    monkeypatch.setattr(embedder, "is_installed", lambda: True)
    monkeypatch.setitem(reading.MADE_BY, Way.LOOK, f"fake-{uuid.uuid4()}")
    monkeypatch.setattr(embedder, "descriptions", descriptions)
    names = [{"id": f"c{n}", "name": f"thing {n}"} for n in range(120)]
    classes = [c | {"color": "#2563EB", "kinds": ["bbox"]} for c in names]
    asks = {"id": "present", "title": "What is there?", "type": "multiselect", "options": names}
    lena = await world.person("annotator")
    project = await world.project(
        lena, schema={"classes": classes, "questions": [asks]}, review_percent=0
    )

    for _ in range(2):
        done = await lena.post(f"/projects/{project.id}/next")
        labels = [box(class_id="c50"), box(class_id="c50")]
        body = {"base_version": done["work"]["version"], "upserts": labels}
        await lena.post(f"/tasks/{done['task']['id']}/submit", body)
    task = await lena.post(f"/projects/{project.id}/next")
    likely = f"/tasks/{task['task']['id']}/likely"
    assert await lena.get(likely) == {"classes": [], "options": {}}

    await world.add(
        ItemEmbedding(
            item_id=uuid.UUID(task["item"]["id"]),
            dataset_id=(await world.dataset_of(project)).id,
            way=Way.LOOK,
            model=reading.MADE_BY[Way.LOOK],
            embedding=_vector(7, 90).tolist(),
        )
    )
    found = await lena.get(likely)
    assert (found["classes"][:3], len(found["classes"])) == (["c7", "c90", "c50"], 20)
    assert found["options"]["present"][:2] == ["c7", "c90"]
