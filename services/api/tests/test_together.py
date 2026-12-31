"""Tables that come together, and compressed ones, imported through the API."""

import gzip
import io
import json
import tarfile
from typing import Any

import openpyxl
import pytest

from openannotate_server.together import folders_of
from tests.test_imports import bucket, jsonl, parquet, picture, preview, run, zipped
from tests.world import World

TRAIN = "id,text,label\n1,A quiet room,good\n2,Never again,bad\n3,Would come back,good\n"


def book(**sheets: list[list[Any]]) -> bytes:
    """Return a workbook with these sheets."""
    made = openpyxl.Workbook()
    made.remove(made.active)
    for name, rows in sheets.items():
        sheet = made.create_sheet(name)
        for row in rows:
            sheet.append(row)
    out = io.BytesIO()
    made.save(out)
    return out.getvalue()


async def test_the_tables_of_an_archive_are_one(world: World):
    """Given a download with splits, in which ids begin again, each is a folder of items.

    A table without a text is left out, and so are notes. Rows with an error name their table.
    """
    archive = zipped(
        {
            "README.md": "# Rooms",
            "data/test.csv": "id,text\n1,It was fine\n2,Loud,extra\n",
            "data/train.csv": TRAIN,
            "data/sample_submission.csv": "id,label\n1,good\n",
        }
    )
    dataset, uri = await world.dataset(), await world.upload("archive.zip", archive)
    look = await preview(world, dataset, source="file", uri=uri)
    assert [i["key"] for i in look["items"]] == ["train/1", "train/2", "train/3", "test/1"]
    notes = [
        "data/sample_submission.csv has other columns, and was left out",
        "These tables are read as one: data/train.csv, data/test.csv",
    ]
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["notes"], look["notes"]) == (4, notes, notes)
    message = "data/test.csv: this row has 3 cells, but there are 2 columns"
    assert result["errors"] == look["errors"] == [{"row": 2, "key": None, "message": message}]
    items = await world.items_of(dataset)
    assert (items["train/2"].content, items["train/2"].tags) == ({"text": "Never again"}, ["bad"])


async def test_a_table_can_say_by_its_name_what_its_rows_are(world: World):
    """Given a file for each class, their names are folders, from which a project takes classes.

    Tags for everything in an import come on top of what its rows say.
    """
    archive = zipped(
        {n: f"title,text\n{n},This is a longer text of its own\n" for n in ("Fake.csv", "True.csv")}
    )
    dataset, uri = await world.dataset(), await world.upload("news.zip", archive)
    await run(world, dataset, source="file", uri=uri, tags=["news", " news "])
    items = await world.items_of(dataset)
    assert {key.partition("/")[0] for key in items} == {"Fake", "True"}
    assert [item.tags for item in items.values()] == [["news"], ["news"]]


async def test_parts_of_a_table_keep_their_ids(world: World):
    """Given Parquet files as pipelines and the Hugging Face Hub write them, below a path."""
    dataset = await bucket(
        world,
        {
            f"out/train-0000{n}-of-00002.parquet": parquet([{"id": f"t{n}", "text": f"Text {n}"}])
            for n in range(2)
        },
    )
    result = await run(world, dataset, source="bucket", path="out")
    assert (result["created"], result["skipped"]) == (2, {})
    assert set(await world.items_of(dataset)) == {"t0", "t1"}


async def test_the_sheet_with_the_rows_is_read(world: World):
    """Given a workbook that begins with a cover, or has a sheet for each month."""
    cover = book(About=[["Survey"], ["By Kim"]], Data=[["text", "stars"], ["Too loud", 1]])
    look = await preview(
        world, await world.dataset(), source="file", uri=await world.upload("a.xlsx", cover)
    )
    assert [i["preview"] for i in look["items"]] == ["Too loud"]
    months = book(May=[["id", "text"], [1, "Too loud"]], June=[["id", "text"], [1, "Fine"]])
    look = await preview(
        world, await world.dataset(), source="file", uri=await world.upload("b.xlsx", months)
    )
    assert [i["key"] for i in look["items"]] == ["May/1", "June/1"]


@pytest.mark.parametrize(
    ("name", "content"),
    [
        ("rooms.csv.gz", TRAIN.encode()),
        ("rooms.jsonl.gz", jsonl(*({"id": str(n), "text": f"Text {n}"} for n in (1, 2, 3)))),
    ],
)
async def test_a_compressed_table_is_a_table(world: World, name: str, content: bytes):
    """Given a table that was compressed on its own."""
    dataset, uri = await world.dataset(), await world.upload(name, gzip.compress(content))
    assert (await run(world, dataset, source="file", uri=uri))["created"] == 3
    assert set(await world.items_of(dataset)) == {"1", "2", "3"}


async def test_what_cannot_be_unpacked_says_what_to_do(world: World):
    """Given a TAR archive and a compressed file that is cut off."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as archive:
        about = tarfile.TarInfo("a.png")
        about.size = len(picture())
        archive.addfile(about, io.BytesIO(picture()))
    files = {"photos.tgz": out.getvalue(), "cut.csv.gz": gzip.compress(TRAIN.encode())[:-9]}
    said = [
        (
            await preview(
                world, await world.dataset(), source="file", uri=await world.upload(name, content)
            )
        )["problem"]
        for name, content in files.items()
    ]
    assert said[0].startswith("This is a TAR archive. Unpack it")
    assert said[1].startswith("This file is damaged")


async def test_labels_in_json_are_no_table(world: World):
    """Given an archive with the boxes of COCO, nothing in it is taken for a text."""
    boxes = json.dumps({"images": [], "annotations": [], "categories": []})
    uri = await world.upload("coco.zip", zipped({"annotations/instances.json": boxes}))
    look = await preview(world, await world.dataset(), source="file", uri=uri)
    assert look["problem"] == "None of the files in it can be labeled: .json"


def test_folders_are_named_without_what_all_have():
    """Given files in one folder or several."""
    assert folders_of(["a/train.csv", "a/test.csv"]) == ["train", "test"]
    assert folders_of(["en/train.csv", "de/train.csv", "x.csv"]) == ["en/train", "de/train", "x"]
