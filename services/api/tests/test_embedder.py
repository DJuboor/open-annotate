"""The built-in models: cutting text into pieces, and one space for pictures and texts."""

import asyncio
import io
import json
import threading
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

from openannotate_server import model_files
from openannotate_server.alike import embedder
from openannotate_server.tokens import BytePairs, WordPieces

SENTENCES = {  # what the package tokenizers says, for CLIP and for MiniLM
    "A harbor with 12 boats, isn't it?": (
        [49406, 320, 10202, 593, 272, 273, 10080, 267, 2923, 713, 585, 286, 49407],
        [101, 1037, 6496, 2007, 2260, 6242, 1010, 3475, 1005, 1056, 2009, 1029, 102],
    ),
    "  Café\tnaïve 北京 😀!!": (
        [49406, 15304, 1097, 35689, 563, 161, 234, 245, 21078, 361, 12832, 748, 49407],
        [101, 7668, 15743, 1781, 1755, 100, 999, 999, 102],
    ),
}
needs_models = pytest.mark.skipif(
    not embedder.is_installed(), reason="openannotate-server fetch-models --to .../web/models"
)


def test_byte_pairs(tmp_path: Path):
    """Given two learned pairs, words are joined by them, and never across an apostrophe."""
    merges = tmp_path / "merges.txt"
    merges.write_text("#version: 0.2\na t</w>\nc at</w>\n")
    pieces = BytePairs(merges)
    cat, at, t = 513, 512, 256 + ord("t") - 33
    end = 256 + ord("'") - 33, 256 + ord("s") - 33
    assert pieces.encode("Cat at  t") == [49406, cat, at, t, 49407]
    assert pieces.encode("cat's")[1:-1] == [cat, ord("'") - 33, end[1]], "'s is one word"
    assert pieces.encode("cat'")[1:-1] == [cat, end[0]]
    assert pieces.encode("cat " * 100) == [49406, *[cat] * 75, 49407]


def test_word_pieces(tmp_path: Path):
    """Given a small vocabulary, the longest piece is taken first, without accents or case."""
    vocabulary = tmp_path / "vocab.txt"
    vocabulary.write_text("[UNK]\n[CLS]\n[SEP]\nun\n##able\n##a\ncafe\n!\n北\n")
    pieces = WordPieces(vocabulary)
    assert pieces.encode("Unable CAFÉ!!") == [1, 3, 4, 6, 7, 7, 2]
    assert pieces.encode("北北 unknown") == [1, 8, 8, 0, 2]
    assert pieces.encode("cafe " * 9, most=4) == [1, 6, 6, 2]


async def test_both_halves(monkeypatch):
    """Given models of pictures and texts, a description is near to what fits it of either."""
    seen, read = np.eye(512, dtype=np.float32), np.eye(256, dtype=np.float32)
    monkeypatch.setattr(embedder, "_look", lambda file: seen[len(file)] if file else None)
    monkeypatch.setattr(embedder, "_describe", lambda words: seen[len(words)])
    monkeypatch.setattr(embedder, "_read", lambda words: read[len(words)])
    picture, other, broken = await embedder.pictures([b"cat", b"horse", b""])
    [text] = await embedder.texts(["cat"])
    [wanted] = await embedder.descriptions(["dog"])
    assert broken is None
    assert not picture[512:].any() and not text[:512].any()
    assert picture @ text == 0 and wanted @ other == 0
    assert wanted @ picture == wanted @ text == pytest.approx(0.5**0.5)
    assert np.linalg.norm(wanted) == pytest.approx(1)


async def test_what_somebody_waits_for_is_not_behind_many_items(monkeypatch):
    """Given many pictures of a dataset under way, one that somebody waits for does not wait."""
    may_end, seen = threading.Event(), np.ones(512, np.float32)
    monkeypatch.setattr(
        embedder, "_look", lambda file: seen if file == b"mine" or may_end.wait(10) else None
    )
    many = asyncio.create_task(embedder.pictures([b"theirs"] * 100))
    try:
        async with asyncio.timeout(5):
            assert await embedder.pictures([b"mine"], soon=True)
        assert not many.done()
    finally:
        may_end.set()
        await many


def _png(color: str, shape: str) -> bytes:
    picture, out = Image.new("RGB", (400, 200), "white"), io.BytesIO()
    getattr(ImageDraw.Draw(picture), shape)((120, 20, 280, 180), fill=color)
    picture.save(out, "PNG")
    return out.getvalue()


@needs_models
async def test_the_real_models():
    """Given the models themselves, pictures and texts are found by what they show and say."""
    _, clip = model_files.installed("server")["clip"]
    _, minilm = model_files.installed("server")["minilm"]
    for sentence, (for_clip, for_minilm) in SENTENCES.items():
        assert BytePairs(clip / "merges.txt").encode(sentence) == for_clip
        assert WordPieces(minilm / "vocab.txt").encode(sentence) == for_minilm
    given = [_png("red", "ellipse"), _png("blue", "rectangle"), b"not a picture"]
    *pictures, broken = await embedder.pictures(given)
    texts = await embedder.texts(["The tenant pays the rent monthly.", "Our cat sleeps all day."])
    assert broken is None
    vectors = np.stack([*pictures, *texts])
    assert np.linalg.norm(vectors, axis=1) == pytest.approx(1, abs=1e-3)
    [alone] = await embedder.pictures(given[:1])
    assert json.dumps(alone.tolist()) == json.dumps(pictures[0].tolist()), "never by its neighbors"
    asked = ["a red circle", "a blue square", "lease agreement", "a pet"]
    for n, wanted in enumerate(asked):
        [vector] = await embedder.descriptions([wanted])
        among = range(2) if n < 2 else range(2, 4)
        assert max(among, key=lambda k: vectors[k] @ vector) == n, wanted
