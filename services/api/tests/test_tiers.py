"""Sentences, the words in them and the sounds in those, and the files of ELAN and Praat."""

import io
import wave
from typing import Any
from xml.etree import ElementTree

import pytest

from openannotate_server.checks import SchemaChecker
from openannotate_server.labels import LabelSchema, problems_in
from tests.formats_help import fitted, given, label, read, record, write
from tests.test_moving import move
from tests.world import World


def _class(id_: str, **more: Any) -> dict[str, Any]:
    return {"id": id_, "name": id_.title(), "color": "#2563EB", "kinds": ["segment"]} | more


SPEECH = {
    "classes": [
        _class(
            "sentence",
            attributes=[
                {"id": "translation", "name": "Translation", "type": "text"},
                {
                    "id": "mood",
                    "name": "Mood",
                    "type": "select",
                    "options": [{"id": "q", "name": "Question"}, {"id": "s", "name": "Statement"}],
                },
            ],
        ),
        _class("tone", moments=True, within="word"),
        _class("word", within="sentence"),
        _class("sound", within="word", fills=True),
    ]
}


def _said(class_id: str, start: int, end: int, text: str = "", **attributes: Any):
    data = {"start_ms": start, "end_ms": end} | ({"text": text} if text else {})
    return label("segment", class_id, {"attributes": attributes}, **data)


def _spoken(*more: Any, **about: Any):
    """Return a recording of two words in a sentence, the first with two sounds and a tone."""
    return record(
        "audio",
        _said("sentence", 100, 2000, "ba do", translation="Who goes?", mood="q"),
        _said("word", 100, 900, "ba"),
        _said("word", 1000, 2000, "do"),
        _said("sound", 100, 350, "b"),
        _said("sound", 350, 900, "a"),
        *more,
        **({"key": "a/one.wav", "duration_ms": 3000} | about),
    )


TONE = _said("tone", 500, 500, "H*")


def _tiers(xml: str) -> tuple[dict[str, tuple[str | None, str | None]], ElementTree.Element]:
    """Return what each tier of a file lies in, and how."""
    root = ElementTree.fromstring(xml)
    types = {
        t.get("LINGUISTIC_TYPE_ID"): t.get("CONSTRAINTS") for t in root.iter("LINGUISTIC_TYPE")
    }
    found = {
        t.get("TIER_ID", ""): (t.get("PARENT_REF"), types[t.get("LINGUISTIC_TYPE_REF")])
        for t in root.iter("TIER")
    }
    return found, root


def test_words_outside_of_sentences_and_gaps_between_sounds_are_left_to_do():
    """Given a word that leaves its sentence and sounds with a gap, both are named, and saved."""
    checker = SchemaChecker(LabelSchema.model_validate(SPEECH))
    right = _spoken(TONE).labels
    assert checker.missing(right, None) == []
    word, sound = _said("word", 1900, 2100, "uh"), _said("sound", 1000, 1500, "d")
    for one in (word, sound, TONE):
        checker.check(one, "audio")
    wrong = checker.missing([*right, word, sound], None)
    assert [(m.field, m.message) for m in wrong] == [
        ("within", "Word “uh” at 0:01.900 lies in no Sentence"),
        ("fills", "Word “do” at 0:01.000 has a gap between its Sound labels, at 0:01.500"),
    ]
    assert [m.annotation_id for m in wrong] == [word.id, right[2].id]
    with pytest.raises(ValueError, match="the end is not after the start"):
        checker.check(_said("word", 5, 5), "audio")
    with pytest.raises(ValueError, match="the end is not after the start"):
        checker.check(TONE, "video")


@pytest.mark.parametrize(
    ("classes", "wanted"),
    [
        ([_class("word", within="x")], "“Word” lies in the class “x”, which does not exist"),
        ([_class("a", within="b"), _class("b", within="a")], "“A” cannot lie in itself"),
        (
            [_class("call", bands=True), _class("note", within="call")],
            "“Note” cannot lie in “Call”, because “Call” does not mark stretches of time of any "
            "length",
        ),
        (
            [_class("tone", moments=True), _class("note", within="tone")],
            "“Tone” marks moments, in which nothing can lie",
        ),
    ],
)
def test_a_class_lies_in_one_that_can_hold_it(classes: list, wanted: str):
    """Given a class in one that is missing, in itself or in what has no length, it says why."""
    assert problems_in({"classes": classes})[0][1] == wanted


def test_layers_are_listed_from_the_top():
    """Given classes in any order, each is followed by those that lie in it."""
    found = LabelSchema.model_validate(SPEECH).layers
    assert [(c.id, depth) for c, depth in found] == [
        ("sentence", 0),
        ("word", 1),
        ("tone", 2),
        ("sound", 2),
    ]


def test_elan_keeps_what_lies_in_what():
    """Given sentences, words, sounds and translations, the tiers lie in each other, and back.

    Sounds share the times of their word, and the words have gaps between them.
    """
    before = _spoken()
    out = write("elan", SPEECH, before)
    assert out.files == ["a/one.eaf"]
    found, root = _tiers(out.text("a/one.eaf"))
    assert found == {
        "Sentence": (None, None),
        "Translation": ("Sentence", "Symbolic_Association"),
        "Mood": ("Sentence", "Symbolic_Association"),
        "Word": ("Sentence", "Included_In"),
        "Tone": ("Word", "Included_In"),
        "Sound": ("Word", "Time_Subdivision"),
    }
    assert [v.text for v in root.iter("CVE_VALUE")] == ["Question", "Statement"]
    words, sounds = (root.findall(f"TIER[@TIER_ID='{t}']/*/*") for t in ("Word", "Sound"))
    assert sounds[0].get("TIME_SLOT_REF1") == words[0].get("TIME_SLOT_REF1")
    assert sounds[0].get("TIME_SLOT_REF2") == sounds[1].get("TIME_SLOT_REF1")
    [item], warnings = read("elan", out.zipped, "export.zip")
    assert (item.key, warnings) == ("a/one.wav", {})
    assert sorted(fitted(item, SPEECH), key=str) == sorted(given(before, SPEECH), key=str)


@pytest.mark.parametrize(("middle", "kind"), [(500, "Symbolic_Subdivision"), (700, "Time")])
def test_equal_shares_of_elan_stay_what_they_are_until_an_edge_moves(middle: int, kind: str):
    """Given words that ELAN only counted, they still have no times, unless somebody moved one.

    Then the export says that the tier is of another kind now.
    """
    schema = {"classes": [SPEECH["classes"][0], _class("word", within="sentence", fills=True)]}
    said = [_said("sentence", 0, 1000, "ba do"), _said("word", 0, middle, "ba")]
    about = {"elan": {"Word": {"constraint": "Symbolic_Subdivision", "in": "Sentence", "place": 0}}}
    before = record("audio", *said, _said("word", middle, 1000, "do"), key="a.wav", metadata=about)
    out = write("elan", schema, before)
    found, _ = _tiers(out.text("a.eaf"))
    upper, constraint = found["Word"]
    assert (upper, str(constraint).startswith(kind)) == ("Sentence", True)
    assert list(out.warnings.values()) == ([] if middle == 500 else [1])


def test_tiers_of_elan_keep_their_order():
    """Given a file with the translation after the sounds, the next one has the same order."""
    out = write("elan", SPEECH, _spoken())
    root = ElementTree.fromstring(out.text("a/one.eaf"))
    tiers = {t.get("TIER_ID"): t for t in root.iter("TIER")}
    wanted = ["Sentence", "Word", "Sound", "Mood", "Tone", "Translation"]
    for name in wanted:
        root.remove(tiers[name])
    at = len([c for c in root if c.tag in ("LICENSE", "HEADER", "TIME_ORDER")])
    root[at:at] = [tiers[name] for name in wanted]
    [item], _ = read("elan", ElementTree.tostring(root), "one.eaf")
    again = write("elan", SPEECH, _spoken(metadata=item.metadata))
    found = ElementTree.fromstring(again.text("a/one.eaf")).iter("TIER")
    assert [t.get("TIER_ID") for t in found] == wanted


def test_what_overlaps_or_lies_outside_has_a_tier_of_its_own_in_elan():
    """Given a word over another and one in no sentence, ELAN gets both, and nothing is lost."""
    before = _spoken(_said("word", 500, 700, "uh"), _said("word", 2500, 2600, "hm"))
    out = write("elan", SPEECH, before)
    found, _ = _tiers(out.text("a/one.eaf"))
    assert (found["Word"][0], found["Word (2)"]) == ("Sentence", (None, None))
    assert list(out.warnings.values()) == [1]
    [item], _ = read("elan", out.zipped, "export.zip")
    assert sorted(fitted(item, SPEECH), key=str) == sorted(given(before, SPEECH), key=str)


def test_words_of_several_speakers_are_told_apart_in_elan():
    """Given two speakers with a class Words each, their tiers say whose they are, and back."""
    schema = {
        "classes": [
            *(_class(id_, name=name, kinds=[]) for id_, name in (("a", "Ann"), ("b", "Bo"))),
            *(_class(f"line_{x}", name="Line", parent=x) for x in "ab"),
            *(_class(f"word_{x}", name="Words", parent=x, within=f"line_{x}") for x in "ab"),
        ]
    }
    said = [(f"{kind}_{x}", 0, 100, x) for kind in ("line", "word") for x in "ab"]
    before = record("audio", *(_said(*one) for one in said), key="talk.wav")
    out = write("elan", schema, before)
    found, root = _tiers(out.text("talk.eaf"))
    assert (found["Words@Ann"][0], found["Words@Bo"][0]) == ("Line@Ann", "Line@Bo")
    voices = {t.get("TIER_ID"): t.get("PARTICIPANT") for t in root.iter("TIER")}
    assert voices["Line@Bo"] == "Bo"
    [item], _ = read("elan", out.zipped, "export.zip")
    assert sorted(fitted(item, schema), key=str) == sorted(given(before, schema), key=str)


def test_praat_has_points_for_moments_and_tiers_in_their_order():
    """Given words with a tone, the TextGrid has a tier of points below them, and back."""
    before = _spoken(TONE)
    out = write("textgrid", SPEECH, before)
    grid = out.text("a/one.TextGrid")
    names = [line.split('"')[1] for line in grid.splitlines() if "        name = " in line]
    assert names == [
        "Sentence",
        "Sentence - Translation",
        "Sentence - Mood",
        "Word",
        "Tone",
        "Sound",
    ]
    assert 'class = "TextTier"\n        name = "Tone"' in grid
    assert 'points [1]:\n            number = 0.5\n            mark = "H*"' in grid
    [item], warnings = read("textgrid", out.zipped, "export.zip")
    assert warnings == {}
    assert sorted(fitted(item, SPEECH), key=str) == sorted(given(before, SPEECH), key=str)


def _sound(ms: int) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setparams((1, 2, 8000, 0, "NONE", ""))
        file.writeframes(bytes(16 * ms))
    return out.getvalue()


async def test_files_of_elan_with_their_recordings_become_a_project_with_layers(world: World):
    """Given two .eaf files beside their recordings, one step makes a project and its classes.

    Words lie in sentences and fill them, a translation is a text, a list of values has its
    options, and the .eaf that comes out has the same tiers again.
    """
    owner = await world.person("owner")
    schema = {"classes": [c | {"fills": c["id"] == "word"} for c in SPEECH["classes"]]}
    words = [_said("word", 0, 300, "ba"), _said("word", 300, 900, "do")]
    line = _said("sentence", 0, 900, "ba do", translation="Who goes?", mood="q")
    files: dict[str, Any] = {}
    for key in ("one", "two"):
        out = write("elan", schema, record("audio", line, *words, key=f"{key}.wav"))
        files |= {f"{key}.eaf": out.text(f"{key}.eaf"), f"{key}.wav": _sound(1000)}
    moved = await move(world, owner, files)
    assert moved["problems"] == []
    project = await owner.get(f"/projects/{moved['project_id']}")
    classes = {c["name"]: c for c in project["label_schema"]["classes"]}
    upper, lower = classes["Sentence"], classes["Word"]
    assert (lower["within"], lower["fills"]) == (upper["id"], True)
    translation, mood = upper["attributes"]
    assert (translation["type"], mood["type"]) == ("text", "select")
    assert [o["name"] for o in mood["options"]] == ["Question", "Statement"]
    assert classes["Sound"]["within"] == lower["id"]


async def test_sounds_lie_in_sentences_when_nobody_wants_the_words(world: World):
    """Given sentences, words and sounds of ELAN, leaving out the words keeps the other two."""
    owner = await world.person("owner")
    out = write("elan", SPEECH, _spoken(key="one.wav"))
    files = {"one.eaf": out.text("one.eaf"), "one.wav": _sound(3000)}
    moved = await move(world, owner, files, left_out=["word"])
    project = await owner.get(f"/projects/{moved['project_id']}")
    classes = {c["name"]: c for c in project["label_schema"]["classes"]}
    assert "Word" not in classes
    assert classes["Sound"]["within"] == classes["Sentence"]["id"]
