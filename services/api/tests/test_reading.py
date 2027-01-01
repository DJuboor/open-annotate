"""Turning items into vectors: what is read of a text, and what is opened of a file."""

from pathlib import Path

import numpy as np
from PIL import Image

from openannotate_server.alike import Way, embedder, reading
from openannotate_server.models import Item
from tests import sample_files as sample
from tests.sample_scans import body, nifti_file
from tests.world import World


def item(**about: object) -> Item:
    return Item(**{"modality": "document", "key": "the-key", **about})


def test_the_texts_of_an_item():
    """Given a chat, the same instructions in all of them are left out. A PDF is read in parts."""
    messages = [
        {"role": "system", "content": "You are kind."},
        {"role": "user", "content": [{"type": "text", "text": "Hi"}, {"type": "image_url"}]},
    ]
    chat = item(
        content={"topic": "Greetings", "messages": messages, "responses": [{"content": "Hello"}]}
    )
    assert reading.texts_of(chat) == ["Greetings\nHi\nHello"]
    assert reading.texts_of(item(content={"text": "  "})) == ["the-key"]
    assert reading.texts_of(item(file_text="Invoice 12")) == ["Invoice 12"]
    parts = reading.texts_of(item(file_text="a" * 50_000 + "the end"))
    assert len(parts) == 8 and {len(p) for p in parts} == {1000} and parts[-1].endswith("the end")
    assert reading.texts_of(item(file_text="")) == reading.texts_of(item()) == []


async def test_what_is_seen_of_each_kind(world: World, tmp_path: Path, monkeypatch):
    """Given files of every kind, a photo is seen once and everything else in several places."""

    async def several(pictures: list[Image.Image], soon: bool) -> int:
        return len({p.tobytes() for p in pictures})

    async def thumbnail(files: list[bytes], soon: bool) -> list[int]:
        assert files[0].startswith(b"RIFF")
        return [1]

    monkeypatch.setattr(embedder, "views", several)
    monkeypatch.setattr(embedder, "pictures", thumbnail)
    given = {
        "photo.png": sample.encoded(sample.photo(), "PNG"),
        "map.png": sample.encoded(sample.photo(9000, 6000), "PNG"),
        "paper.pdf": sample.pdf(["Invoice"]),
        "film.mp4": sample.numbered_video(tmp_path),
        "scan.nii.gz": nifti_file(np.moveaxis(body(24), 0, 2)),
        "street.ply": sample.ply("binary_little_endian"),
        "drive.zip": sample.drive([np.eye(4).tolist()] * 3),
    }
    dataset = await world.dataset()
    await world.add_files(dataset, given)
    await world.run_jobs()
    items = await world.items_of(dataset)
    assert {n: await reading.vector_of(i, Way.LOOK, None) for n, i in items.items()} == {
        "photo.png": 1,
        "map.png": 16,
        "paper.pdf": 1,
        "film.mp4": 8,
        "scan.nii.gz": 9,
        "street.ply": 4,
        "drive.zip": 4,
    }
