"""Tables that say something about items a dataset has already, through the API."""

import io
from typing import Any

import openpyxl

from openannotate_server.models import Dataset
from tests.test_imports import run, zipped
from tests.world import World

_PHOTO = "https://example.com/photo.jpg"


async def with_files(world: World, *names: str) -> Dataset:
    """Return a dataset with files of these names."""
    dataset = await world.dataset()
    await world.add_files(dataset, dict.fromkeys(names, _PHOTO))
    return dataset


async def look(world: World, dataset: Dataset, table: str | bytes, **more: Any) -> dict:
    """Return the preview of a table for a dataset that has items."""
    manager = await world.person("manager")
    body = {"source": "file", "uri": await world.upload("about.csv", table)} | more
    return await manager.post(f"/datasets/{dataset.id}/imports/preview", body)


async def bring(world: World, dataset: Dataset, table: str | bytes, **more: Any) -> dict:
    """Import a table and return the result of the job."""
    uri = await world.upload("about.csv", table)
    return await run(world, dataset, source="file", uri=uri, **more)


async def test_a_table_describes_the_photos_that_are_here(world: World):
    """Given photos and a table that names them, its columns become metadata and its class a tag."""
    dataset = await with_files(world, "mai/a.jpg", "mai/b.jpg", "juni/b.jpg", "c.jpg")
    table = "photo,site,label,note\nz.jpg,Rome,cat,\na.jpg,Lyon,cat,wet\nmai/b.jpg,Oslo,dog,\n"
    shown = await look(world, dataset, table)
    assert (shown["rows_are"], shown["kinds"], shown["missing"]) == (
        "descriptions",
        {"image": 2},
        1,
    )
    assert [(c["name"], c["becomes"]) for c in shown["columns"]] == [
        ("photo", "id"),
        ("site", "metadata"),
        ("label", "tags"),
        ("note", "metadata"),
    ]
    assert [(i["key"], i["tags"]) for i in shown["items"]] == [
        ("mai/a.jpg", ["cat"]),
        ("mai/b.jpg", ["dog"]),
    ]
    for _ in range(2):  # doing it again changes nothing
        result = await bring(world, dataset, table)
        assert (result["created"], result["updated"], result["failed"]) == (0, 2, 0)
        assert result["notes"] == [
            "1 row is about something that is not in this dataset, such as z.jpg"
        ]
        found = await world.items_of(dataset)
        assert found.keys() == {"mai/a.jpg", "mai/b.jpg", "juni/b.jpg", "c.jpg"}
        assert found["mai/a.jpg"].tags == ["cat"] and found["mai/b.jpg"].tags == ["dog"]
        assert found["mai/a.jpg"].meta == {"site": "Lyon", "label": "cat", "note": "wet"}
        assert found["juni/b.jpg"].meta == {} == found["c.jpg"].meta


async def test_names_without_endings_and_numbers_are_names_too(world: World):
    """Given ids as Kaggle has them, or the numbers of an Excel file, the files are found."""
    dataset = await with_files(world, "000bec18.png", "001c5a2f.png")
    result = await bring(world, dataset, "image_id,breed\n000bec18,pug\n001c5a2f,boxer\n")
    assert result["updated"] == 2
    found = await world.items_of(dataset)
    assert {k: (i.tags, i.meta) for k, i in found.items()} == {
        "000bec18.png": (["pug"], {"breed": "pug"}),
        "001c5a2f.png": (["boxer"], {"breed": "boxer"}),
    }

    numbered = await with_files(world, *(f"{n:04}.jpg" for n in range(1, 60)))
    book, out = openpyxl.Workbook(), io.BytesIO()
    book.active.append(["No", "width", "depth"])
    for n in range(1, 40):
        book.active.append([n, 50, n / 8])
    book.save(out)
    result = await bring(world, numbered, out.getvalue())
    assert result["updated"] == 39, "the width is the name of a photo too, but always the same one"
    assert (await world.items_of(numbered))["0012.jpg"].meta == {"width": 50, "depth": 1.5}


async def test_a_text_called_like_a_recording_is_about_it(world: World):
    """Given texts with the names of recordings, or a summary of texts, nothing new is added."""
    calls = await with_files(world, "call-1.wav", "call-2.wav")
    result = await bring(world, calls, "id,text\ncall-1,Hello there\ncall-2,Good morning\n")
    assert (result["created"], result["rows_are"]) == (0, "descriptions")
    assert (await world.items_of(calls))["call-1.wav"].meta == {"text": "Hello there"}

    texts = await world.dataset()
    await bring(world, texts, "id,text\nr1,A quiet room\nr2,Loud all night\n")
    result = await bring(world, texts, "id,summary\nr1,It was a quiet place\nr2,It was too loud\n")
    found = (await world.items_of(texts))["r1"]
    assert (found.content, found.meta) == (
        {"text": "A quiet room"},
        {"summary": "It was a quiet place"},
    )
    result = await bring(world, texts, "id,text\nr1,A very quiet room\n")
    assert (result["updated"], result["rows_are"]) == (1, "items"), "the text itself is new"
    assert (await world.items_of(texts))["r1"].content == {"text": "A very quiet room"}


async def test_what_differs_between_rows_about_one_item_is_left_out(world: World):
    """Given five captions for each photo, only what they all say is about the photo."""
    dataset = await with_files(world, "a.jpg", "b.jpg")
    rows = [f"{name}.jpg,Caption {n},train" for name in "ab" for n in range(5)]
    result = await bring(world, dataset, "\n".join(["image,caption,split", *rows]))
    assert result["updated"] == 2
    assert result["notes"] == [
        "Several rows are about the same item. What differs is left out: caption"
    ]
    assert (await world.items_of(dataset))["a.jpg"].meta == {"split": "train"}


async def test_people_can_say_what_the_rows_are(world: World):
    """Given a table that could be both, or that names nothing, what somebody said counts."""
    dataset = await with_files(world, "1.jpg", "2.jpg")
    table = "id,text\n1,The first text\n2,The second text\n"
    assert (await look(world, dataset, table))["rows_are"] == "descriptions"
    result = await bring(world, dataset, table, rows_are="items")
    assert (result["created"], result["rows_are"]) == (2, "items")

    other = "name,site\nx.jpg,Lyon\n"
    shown = await look(world, dataset, other, rows_are="descriptions")
    assert "No column of this table names items of this dataset" in shown["problem"]
    shown = await look(world, dataset, other)
    assert shown["rows_are"] == "items" and "did not come along" in shown["problem"]


async def test_any_table_in_an_archive_describes_the_files_beside_it(world: World):
    """Given a ZIP with photos, a table about them and another one, the first one counts."""
    dataset = await world.dataset()
    files = {
        "images/a.jpg": b"1",
        "images/b.jpg": b"1",
        "train.csv": "image_id,label\na,cat\nb,dog\n",
        "prices.csv": "city,price\nLyon,12\n",
    }
    uri = await world.upload("pets.zip", zipped(files))
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["skipped"]) == (2, {"csv": 1})
    found = await world.items_of(dataset)
    assert {k: i.tags for k, i in found.items()} == {
        "pets/images/a.jpg": ["cat"],
        "pets/images/b.jpg": ["dog"],
    }


async def test_numbers_beside_photos_are_no_recording(world: World):
    """Given a ZIP with photos and a table of ids and numbers only, it says more about them."""
    dataset = await world.dataset()
    rows = [f"{n:04},{n % 2}" for n in range(40)]
    files = {f"{n:04}.jpg": b"1" for n in range(40)} | {"train.csv": "\n".join(["id,rust", *rows])}
    uri = await world.upload("leaves.zip", zipped(files))
    result = await run(world, dataset, source="file", uri=uri)
    found = await world.items_of(dataset)
    assert (result["created"], len(found)) == (40, 40)
    assert found["leaves/0007.jpg"].meta == {"rust": "1"}
