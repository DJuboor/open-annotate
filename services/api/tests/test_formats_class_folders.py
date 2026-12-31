"""A folder for each class, as programs that train classifiers read it and as people sort files."""

import io
import zipfile

import pytest

from openannotate_server.formats.base import Source
from openannotate_server.formats.recognize import recognize
from tests.formats_help import answer, label, read, record, write

LEAVES = {
    "classes": [{"id": "leaf", "name": "Leaf", "kinds": ["bbox"]}],
    "questions": [
        {"id": "note", "title": "Note", "type": "text"},
        {
            "id": "state",
            "title": "State",
            "type": "select",
            "options": [{"id": "0", "name": "Healthy"}, {"id": "1", "name": "Rust/Scab"}],
        },
        {"id": "wet", "title": "Wet", "type": "boolean"},
    ],
}


def archive(*names: str) -> bytes:
    """Return a ZIP with empty files of these names."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as files:
        for name in names:
            files.writestr(name, b"")
    return out.getvalue()


def test_each_file_goes_to_the_folder_of_its_answer():
    """Given several questions, the first with one answer of a few names the folders."""
    written = write(
        "class_folders",
        LEAVES,
        record("image", answer("state", "0"), answer("wet", True), key="north/1.jpg", split="val"),
        record("image", answer("state", "1"), key="2.jpg", media_path="train/Rust_Scab/2.jpg"),
        record("image", label("bbox", "leaf", x=1, y=1, w=5, h=5), key="3.jpg"),
    )
    paths = ["val/Healthy/north__1.jpg", "train/Rust_Scab/2.jpg"]
    assert written.text("files.txt").splitlines() == paths
    assert written.warnings == {
        "Left out {n answers}, which this format has no place for": 1,
        "The files are not in this archive. files.txt says where they belong": 1,
        "Left out {n boxes}, which this format has no place for": 1,
        "Left out {n items} without an answer to “State”": 1,
    }
    # A class has two files or more.
    items, _ = read("class_folders", written.text("files.txt") * 2, "files.txt")
    assert [i.labels[0].data["value"] for i in items[:2]] == ["Healthy", "Rust_Scab"]


@pytest.mark.parametrize("question", [LEAVES["questions"][2], {"id": "wet", "type": "rating"}])
def test_yes_or_no_and_grades_are_folders_too(question: dict):
    """Given a question without options, the folders are called like its answers."""
    schema = {"questions": [question | {"title": "Wet"}]}
    is_grade = question["type"] == "rating"
    said = [answer("wet", 4 if is_grade else True), answer("wet", 5 if is_grade else False)]
    records = [record("audio", one, key=f"{n}.wav") for n, one in enumerate(said)]
    written = write("class_folders", schema, *records)
    names = ["4", "5"] if is_grade else ["yes", "no"]
    assert written.text("files.txt").split() == [f"train/{f}/{n}.wav" for n, f in enumerate(names)]


def test_the_nearest_folder_that_is_no_part_is_the_class():
    """Given parts for training and testing, files outside of a class have no label."""
    names = [f"signs/train/{c}/{n}.png" for c in ("00000", "00001") for n in (1, 2)]
    names += ["signs/train/00000/images/3.png", "signs/test/4.png", "signs/LICENSE.txt"]
    zipped = archive(*names, "signs/index.mat", "__MACOSX/signs/._1.png")
    items, warnings = read("class_folders", zipped, "signs.zip")
    assert {i.key: [x.data["value"] for x in i.labels] for i in items} == {
        "signs/test/4.png": [],
        "signs/train/00000/1.png": ["00000"],
        "signs/train/00000/2.png": ["00000"],
        "signs/train/00000/images/3.png": ["00000"],
        "signs/train/00001/1.png": ["00001"],
        "signs/train/00001/2.png": ["00001"],
    }
    assert warnings == {"Left out {n files} that nothing here can read labels from": 1}


def test_texts_are_files_too():
    """Given texts in folders, they are the items, and an export writes them into such folders."""
    said = {
        "ham/1": "See you at 7",
        "spam/1": "WIN a prize now",
        "ham/2": "ok",
        "spam/2": "Größer!",
    }
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as files:
        files.writestr("sms/README", "Four messages")
        for name, text in said.items():
            files.writestr(f"sms/{name}.txt", text.encode("cp1252"))
    items, _ = read("class_folders", out.getvalue(), "sms.zip")
    assert {i.key: (i.content, i.labels[0].data["value"]) for i in items} == {
        f"sms/{name}.txt": ({"text": text}, name.split("/")[0]) for name, text in said.items()
    }
    schema = {"questions": [{"id": "wet", "title": "Wet", "type": "boolean"}]}
    text = record("text", answer("wet", True), key="1.txt", content={"text": "It rains"})
    written = write("class_folders", schema, text)
    assert written.text("train/yes/1.txt") == "It rains" and not written.warnings


def test_what_other_tools_write_about_files_is_no_text():
    """Given folders with a file of numbers for each picture, they are not taken for texts."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as files:
        for folder in ("gt_training", "gt_test"):
            for n in range(2):
                files.writestr(f"{folder}/{n}.txt", "377,117,463,117,465,130,378,130,Genaxis\n")
    with pytest.raises(ValueError, match="none of the formats"):
        recognize(Source(io.BytesIO(out.getvalue()), "words.zip"))


@pytest.mark.parametrize(
    "names",
    [
        ["a.jpg", "b.jpg"],
        ["set/train/1.jpg", "set/train/2.jpg", "set/val/3.jpg", "set/val/4.jpg"],
        ["2026-05-01/1.jpg", "2026-05-01/2.jpg", "2026-05-02/3.jpg", "2026-05-02/4.jpg"],
        ["patient-1/scan.png", "patient-2/scan.png", "patient-3/scan.png"],
    ],
)
def test_other_folders_are_no_classes(names: list[str], tmp_path):
    """Given parts, days or a folder for each patient, people hear what is missing."""
    (tmp_path / "x.zip").write_bytes(archive(*names))
    (tmp_path / "files.txt").write_text("\n".join(names))
    for name in ("x.zip", "files.txt"):
        with pytest.raises(ValueError, match="These are only pictures or the like"):
            recognize(Source(tmp_path / name, name))
