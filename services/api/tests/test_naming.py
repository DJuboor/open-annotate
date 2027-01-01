"""Names for groups of similar items."""

import uuid

import numpy as np

from openannotate_server import naming
from openannotate_server.alike import Way, embedder, reading, sound
from openannotate_server.search import Embedder


def _meaning_of(words: str) -> np.ndarray:
    """Return a vector for a thing, the same for "a photo of" it."""
    seed = sum(ord(c) * 31**n for n, c in enumerate(words.removeprefix("a photo of ")))
    vector = np.random.default_rng(seed).normal(size=768).astype(np.float32)
    return vector / np.linalg.norm(vector)


async def _meanings_of(words: list[str]) -> list[np.ndarray]:
    return [_meaning_of(w) for w in words]


async def _names(vectors: np.ndarray, group_of: list[int], texts=None, way=Way.LOOK, by=None):
    """Return the names of groups: of texts when there are any, and else of what one sees."""
    model = Embedder(Way.WORDS if texts else way)
    made_by = by or reading.MADE_BY[model.way]
    count = max(group_of) + 1
    return await naming.names_for(model, made_by, vectors, np.array(group_of), count, texts)


async def test_groups_of_pictures_get_the_thing_they_show(monkeypatch):
    """Given groups that show things of the list, each gets its own, and a mixed one gets none."""
    asked = []

    async def descriptions(words):
        asked.extend(words)
        return [_meaning_of(w) for w in words]

    monkeypatch.setattr(embedder, "is_installed", lambda: True)
    monkeypatch.setitem(reading.MADE_BY, Way.LOOK, f"fake-{uuid.uuid4()}")
    monkeypatch.setattr(embedder, "descriptions", descriptions)
    rng = np.random.default_rng(1)
    shows = ["harbor", "tennis court", "harbor"]
    vectors = [_meaning_of(thing) + rng.normal(0, 0.005, 768) for thing in shows for _ in range(30)]
    vectors += [_meaning_of(shows[n % 3]) + rng.normal(0, 0.005, 768) for n in range(30)]
    vectors = np.array([v / np.linalg.norm(v) for v in vectors], np.float32)
    group_of = [n // 30 for n in range(120)]
    group_of[5] = -1
    names = await _names(vectors, group_of)
    assert names == ["Harbor", "Tennis court", "Harbor", None]

    asked.clear()
    assert await _names(vectors, group_of) == names
    assert not asked, "the list is embedded once"
    assert await _names(vectors, group_of, by="another model") == [None] * 4


async def test_groups_of_recordings_are_named_after_their_sound_and_not_their_voice(monkeypatch):
    """Given groups that sound like rain and a piano, they are called so. Voices have no names."""
    monkeypatch.setitem(reading.MADE_BY, Way.SOUND, f"fake-{uuid.uuid4()}")
    monkeypatch.setattr(sound, "descriptions", _meanings_of)
    vectors = np.repeat([_meaning_of("rain"), _meaning_of("piano")], 20, axis=0)
    groups = [n // 20 for n in range(40)]
    assert await _names(vectors, groups, way=Way.SOUND) == ["Rain", "Piano"]
    assert await _names(vectors, groups, way=Way.VOICE) == [None, None]


async def test_a_mixed_group_is_not_named_after_what_none_of_its_pictures_shows(monkeypatch):
    """Given five things in one group and a word that lies between them, the group has no name."""
    rng = np.random.default_rng(2)
    things = np.linalg.qr(rng.normal(size=(768, 7)))[0].T

    async def descriptions(words):
        made = [things[n % 7] + rng.normal(0, 0.01, 768) for n in range(len(words))]
        made[100:] = rng.normal(
            size=(len(made[100:]), 768)
        )  # most words have nothing to do with it
        if len(words) > 1:
            made[words.index("a photo of wind turbine")] = things[:5].sum(0)
        return [v / np.linalg.norm(v) for v in made]

    monkeypatch.setattr(embedder, "is_installed", lambda: True)
    monkeypatch.setitem(reading.MADE_BY, Way.LOOK, f"fake-{uuid.uuid4()}")
    monkeypatch.setattr(embedder, "descriptions", descriptions)
    shown = [n % 5 for n in range(20)] + [5] * 20 + [6] * 20
    vectors = np.array(things[shown], np.float32)
    mixed, *others = await _names(vectors, [n // 20 for n in range(60)])
    assert mixed is None
    assert all(others)


async def test_pictures_that_no_word_fits_get_no_name(monkeypatch):
    """Given groups that each show the same thing, but none of the list, they have no names."""

    async def descriptions(words):
        return [_meaning_of(w) for w in words]

    monkeypatch.setattr(embedder, "is_installed", lambda: True)
    monkeypatch.setitem(reading.MADE_BY, Way.LOOK, f"fake-{uuid.uuid4()}")
    monkeypatch.setattr(embedder, "descriptions", descriptions)
    # To each of these, the closest word is only as close as the best of so many is by chance.
    things = [_meaning_of(f"something new {n}") for n in (0, 4, 5, 7, 8, 11)]
    things.append(_meaning_of("harbor"))
    vectors = np.repeat(np.array(things, np.float32), 20, axis=0)
    names = await _names(vectors, [n // 20 for n in range(140)])
    assert names == [None] * 6 + ["Harbor"]


async def test_groups_of_texts_get_the_phrases_closest_to_what_they_are_about(monkeypatch):
    """Given texts, a name is frequent in one group, rare in the others, and near its meaning.

    It is written as in the texts. A group that has nothing of its own has no name.
    """
    about = ["Rent for the flat: the landlord, Hill Street", "My cat, your cat, cats", "Of it all"]

    async def descriptions(words):
        near = {"hill street": [2, 0, 0], "landlord": [1.8, 0, 0], "cat": [0, 1, 0]}
        return [np.pad(near.get(w, [0.1, 0.1, 0.1]), (0, 765)).astype(np.float32) for w in words]

    monkeypatch.setattr(embedder, "is_installed", lambda: True)
    monkeypatch.setattr(embedder, "descriptions", descriptions)
    texts = [f"{about[n % 3]} [NAME] {n}" for n in range(90)]
    vectors = np.array([np.eye(768)[n % 3] for n in range(90)], np.float32)
    groups = [n % 3 for n in range(90)]
    assert await _names(vectors, groups, texts) == ["Hill Street, landlord", "Cat", None]

    without_model = await _names(vectors, groups, texts, by="another model")
    assert without_model == ["Flat, Hill", "Cat", None]


async def test_a_group_in_another_language_is_named_after_it(monkeypatch):
    """Given English texts and one group in French and one in Japanese, these are called so.

    Three groups in Spanish are named after their subjects, as the English ones are.
    """
    monkeypatch.setattr(embedder, "descriptions", _meanings_of)
    said = [
        "The cat was on the table and it is asleep",
        "They have been to the harbor and it was closed",
        "We will have to wait for the bus",
        "It is what you can see from the tower",
        "Le chat est sur la table et il dort",
        "\u732b\u306f\u30c6\u30fc\u30d6\u30eb\u306e\u4e0a\u3067\u5bdd\u3066\u3044\u307e\u3059",
        "El gato no se mueve y ya no es de la casa",
        "El puerto no se ve y ya no es de la ciudad",
        "El tren no se para y ya no es de la v\u00eda",
    ]
    texts = [said[n % 9] for n in range(90)]
    groups = [n % 9 for n in range(90)]
    names = await _names(np.zeros((90, 768), np.float32), groups, texts, by="another model")
    assert names[4:6] == ["French", "Japanese"]
    assert [name and name.split(",")[0] for name in names[:4]] == [
        "Asleep",
        "Closed",
        "Bus",
        "Tower",
    ]
    assert [name and name.split(",")[0] for name in names[6:]] == ["Casa", "Ciudad", "Tren"]


async def test_pictures_stay_without_names_when_there_is_no_model(monkeypatch):
    """Given no model for words, a map is still made: its groups just have no names."""
    monkeypatch.setattr(embedder, "descriptions", _meanings_of)
    vectors = np.eye(4, 768, dtype=np.float32)
    assert await _names(vectors, [0, 0, 1, 1], by="another model") == [None, None]
    assert await _names(vectors, [0, 0, 0, 0], by="another model") == [None]
