"""brat: texts with an .ann file beside each."""

import pytest

from openannotate_server.formats.base import Source, describe
from openannotate_server.formats.recognize import recognize
from tests.formats_help import read
from tests.test_formats_spans import ADA, said
from tests.test_moving import everything, look, move, packed
from tests.world import World

ANN = """T1\tPerson 0 12\tAda Lovelace
T2\tPlace 22 28\tLondon
T3\tPerson 0 3;22 28\tAda London
T4\tPlace 1 5\tKiel
T5\tLive 13 18\tlived
E1\tLive:T5 Who:T1
R1\tlives_in Arg1:T1 Arg2:T2\t
R2\tlives_in Arg1:E1 Arg2:T2
*\tsame T1 T3
A1\tFamous T1
M2\tSize T2 large
A3\tNegation E1
N1\tReference T1 Wikidata:Q7259\tAda Lovelace
#1\tAnnotatorNotes T1\tthe countess
"""
CONF = """# Our types
[entities]
!Thing
\tPerson
\tPlace
\tShip
-----
[relations]
lives_in\tArg1:Person, Arg2:Place
[events]
[attributes]
"""
BRAT = {"docs/ada.txt": ADA, "docs/ada.ann": ANN, "docs/bob.txt": "Bob", "docs/bob.ann": ""}
BRAT |= {"docs/annotation.conf": CONF, "docs/README.txt": "About these texts"}


def test_brat_beside_its_texts(tmp_path):
    """Given a text with every kind of line, labels, links and attributes come, others are counted.

    A label in pieces becomes one. One whose words are not at its place is left out.
    """
    (tmp_path / "brat.zip").write_bytes(packed(BRAT))
    source = Source(tmp_path / "brat.zip", "brat.zip")
    assert recognize(source).id == "brat"
    (ada, bob), warnings = read("brat", tmp_path / "brat.zip", "brat.zip")
    assert (ada.key, bob.key, bob.labels, bob.is_unread) == (
        "docs/ada.txt",
        "docs/bob.txt",
        [],
        False,
    )
    assert said(ada) == [
        "Person: Ada Lovelace",
        "Place: London",
        f"Person: {ADA}",
        "Live: lived",
    ]
    person, place, both, *_ = ada.labels
    assert (person.attributes, place.attributes) == ({"Famous": True}, {"Size": "large"})
    links = [(x.class_name, x.data) for x in ada.labels[4:]]
    assert links == [
        ("lives_in", {"source": str(person.id), "target": str(place.id)}),
        ("same", {"source": str(person.id), "target": str(both.id)}),
    ]
    assert describe(warnings) == [
        "1 label had several pieces and became one, from the first piece to the last",
        "Left out 1 label, because the text has other words at their place than the file says",
        "Left out 1 event. The words that name them stay as labels",
        "Left out 1 relation of events, or of labels that were left out",
        "Left out 1 attribute of events, relations, or labels that were left out",
        "Left out 1 link of labels to a database",
        "Left out 1 note",
    ]
    with pytest.raises(ValueError, match=r"a.ann, line 1 is not a label of brat"):
        read("brat", packed({"a.txt": "Ada", "a.ann": "T1 Person 0 3 Ada"}), "x.zip")


async def test_a_folder_of_brat_becomes_a_project(world: World):
    """Given texts with .ann files, the project has them with labels, links and attributes."""
    owner = await world.person("owner")
    found = await look(world, owner, BRAT)
    assert (found["format"], found["modality"], found["items"]) == ("brat", "text", 2)
    classes = [c["name"] for c in found["label_schema"]["classes"]]
    assert classes == ["Person", "Place", "Ship", "Live"]
    moved = await move(world, owner, BRAT)
    ada = (await everything(world, owner, moved))["docs/ada.txt"]
    assert sorted(x["kind"] for x in ada["labels"]) == ["relation"] * 2 + ["span"] * 4
