"""Reading what many items are like, in several ways at once."""

import numpy as np
import pytest

from openannotate_server.alike import Way
from openannotate_server.db import session
from openannotate_server.models import ItemEmbedding
from openannotate_server.vectors import vectors_of
from tests.test_search import recordings
from tests.world import World


async def test_vectors_of_two_ways_are_next_to_each_other(world: World):
    """Given five recordings, rows hold voice and sound, each of length one, or zeros for nothing.

    The second has no voice in it, which counts as read. That of another model, and what was never
    read, do not count.
    """
    dataset = await recordings(world, *[{}] * 5)
    items = [item for _, item in sorted((await world.items_of(dataset)).items())]
    both = {Way.VOICE: "voice-1", Way.SOUND: "sound-1"}
    one = np.eye(768, dtype=np.float32)
    known = [
        (items[0], Way.VOICE, "voice-1", 2 * one[3]),
        (items[0], Way.SOUND, "sound-1", one[4]),
        (items[1], Way.VOICE, "voice-1", None),
        (items[1], Way.SOUND, "sound-1", one[5]),
        (items[2], Way.VOICE, "voice-0", one[6]),
        (items[2], Way.SOUND, "sound-1", one[7]),
        (items[3], Way.VOICE, "voice-1", one[8]),
    ]
    for i, way, model, vector in known:
        about = {"item_id": i.id, "dataset_id": dataset.id, "way": way, "model": model}
        await world.add(ItemEmbedding(**about, embedding=vector))
    async with session() as db:
        found, is_whole = await vectors_of(db, [i.id for i in reversed(items)], both)
    found, is_whole = found[::-1], is_whole[::-1]
    assert is_whole.tolist() == [True, True, False, False, False]
    places = [np.flatnonzero(row).tolist() for row in found]
    assert places == [[3, 768 + 4], [768 + 5], [768 + 7], [8], []]
    assert found[found > 0] == pytest.approx(1)
