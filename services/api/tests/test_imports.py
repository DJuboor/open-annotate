"""Imports from buckets, files, the Hugging Face Hub and agent traces, through the API."""

import csv
import io
import json
import os
import re
import uuid
import zipfile
from datetime import date
from typing import Any

import obstore
import openpyxl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from obstore.store import MemoryStore
from PIL import Image
from sqlalchemy import select, update

from openannotate_server import imports, storage
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.imports import path_pattern
from openannotate_server.items import delete_items, with_links
from openannotate_server.models import (
    Dataset,
    Item,
    Job,
    StorageConnection,
    Webhook,
    WebhookDelivery,
)
from openannotate_server.queue import run_one
from openannotate_server.rows import content_key
from openannotate_server.security import encrypt
from tests.servers import Answer, Call, serve
from tests.test_media import stored
from tests.test_traces import ANTHROPIC, LANGFUSE, OPENAI, OPENTELEMETRY
from tests.world import World


def picture(color: str = "red") -> bytes:
    """Return a small PNG."""
    out = io.BytesIO()
    Image.new("RGB", (8, 8), color).save(out, "PNG")
    return out.getvalue()


def zipped(files: dict[str, bytes | str]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return out.getvalue()


def jsonl(*rows: Any) -> bytes:
    return "\n".join(json.dumps(r) for r in rows).encode()


def parquet(rows: list[dict], schema: pa.Schema | None = None) -> bytes:
    out = io.BytesIO()
    pq.write_table(pa.Table.from_pylist(rows, schema=schema), out)
    return out.getvalue()


async def bucket(world: World, files: dict[str, bytes], prefix: str = "") -> Dataset:
    """Create a dataset on a connected bucket that lives in memory."""
    connection = await world.add(
        StorageConnection(
            org_id=world.org.id, name="b", provider="s3", bucket="photos", prefix=prefix
        )
    )
    store = MemoryStore()
    for path, data in files.items():
        obstore.put(store, path, data)
    place = storage.Place(str(connection.id), store, direct=False)
    storage._connected[connection.id] = (connection.updated_at, place)
    return await world.add(Dataset(org_id=world.org.id, name="Street", connection_id=connection.id))


async def run(world: World, dataset: Dataset, expect: str = "succeeded", **body: Any) -> dict:
    """Start an import as a manager, run it, and return the result, or the error."""
    manager = await world.person("manager")
    started = await manager.post(f"/datasets/{dataset.id}/imports", body, expect=202)
    async with session() as db:  # only this job: measuring the files is somebody else's work
        await db.execute(
            update(Job)
            .where(Job.state == "queued", Job.id != uuid.UUID(started["id"]))
            .values(state="cancelled")
        )
        await db.commit()
    assert await run_one()
    async with session() as db:
        job = await db.get_one(Job, uuid.UUID(started["id"]))
    assert job.state == expect, job.error
    return job.result if expect == "succeeded" else {"error": job.error}


async def preview(world: World, dataset: Dataset, **body: Any) -> dict:
    """Look at an import as a manager. Nothing may be added by that."""
    manager = await world.person("manager")
    shown = await manager.post(f"/datasets/{dataset.id}/imports/preview", body)
    assert not await world.items_of(dataset)
    return shown


# --- Buckets -----------------------------------------------------------------------------


async def test_a_bucket_is_listed_below_a_path(world: World):
    """Given media, metadata and other files, media become items in place, with their metadata."""
    dataset = await bucket(
        world,
        {
            "team/day/a.jpg": b"1",
            "team/day/a.json": b'{"camera": 3}',
            "team/day/b.JPG": b"1",
            "team/day/deep/c.png": b"1",
            "team/day/deep/clip.mp4": b"1",
            "team/day/labels.csv": b"1",
            "team/day/metadata.csv": b"file_name,site\na.jpg,Lyon\ndeep/c.png,Oslo\nz.jpg,Rome\n",
            "team/day/model.bin2": b"1",
            "team/day/photos.zip": zipped({"1.jpg": b"1"}),
            "team/day/trip.zip": zipped({"scans/1.bin": b"1"}),
            "team/night/d.jpg": b"1",
            "team/daytime.jpg": b"1",
            "other/e.jpg": b"1",
        },
        prefix="team/",
    )
    look = await preview(world, dataset, source="bucket", path="day")
    assert (look["count"], look["more"]) == (5, False)
    assert look["kinds"] == {"image": 3, "video": 1, "pointcloud": 1}
    assert look["skipped"]["bin2"] == 1
    pictures = {item["key"]: item["thumb_url"] for item in look["items"]}
    assert "/team/day/a%2Ejpg?" in pictures["day/a.jpg"], "the first pictures can be shown"
    assert pictures["day/deep/clip.mp4"] is None
    result = await run(world, dataset, source="bucket", path="day")
    assert (result["created"], result["failed"]) == (5, 0)
    assert result["skipped"] == {"csv": 1, "bin2": 1, "zip": 1}
    assert "1 row is about something that is not in this dataset" in result["notes"][0]
    found = await world.items_of(dataset)
    media = {"day/a.jpg", "day/b.JPG", "day/deep/c.png", "day/deep/clip.mp4"}
    assert set(found) == {*media, "day/trip.zip"}, "of archives, the scans of a drive are an item"
    assert found["day/a.jpg"].uri == "s3://photos/team/day/a.jpg"
    assert found["day/a.jpg"].meta == {"camera": 3, "site": "Lyon"}
    assert found["day/deep/c.png"].meta == {"site": "Oslo"}

    result = await run(world, dataset, source="bucket", pattern="*.jpg")
    assert (result["created"], result["updated"]) == (2, 2), "running again adds only new ones"
    result = await run(world, dataset, source="bucket", path="nowhere")
    assert "No file below 'nowhere'" in result["notes"][0]


@pytest.mark.parametrize(
    ("pattern", "matches", "misses"),
    [
        ("*.jpg", ["a.jpg", "x/y/a.JPG"], ["a.jpgx", "a.png"]),
        ("day/*.jpg", ["day/a.jpg"], ["a.jpg", "day/x/a.jpg", "x/day/a.jpg"]),
        ("day/**/a?.jpg", ["day/a1.jpg", "day/x/y/a2.jpg"], ["day/a.jpg"]),
        ("**", ["a", "x/y"], []),
        ("a+(1).jpg", ["a+(1).jpg"], ["aa1.jpg"]),
    ],
)
def test_patterns(pattern: str, matches: list[str], misses: list[str]):
    """Given a pattern, * stays in a folder, ** does not, and other signs mean themselves."""
    regex = path_pattern(pattern)
    assert all(regex.fullmatch(m) for m in matches)
    assert not any(regex.fullmatch(m) for m in misses)


async def test_sidecars_across_pages_and_a_limit(world: World):
    """Given more names than one page of a listing, none loses its metadata at the border."""
    files = {f"{n:04}.{t}": b'{"n": %d}' % n for n in range(1200) for t in ("jpg", "json")}
    dataset = await bucket(world, files)
    result = await run(world, dataset, source="bucket", limit=1100)
    assert result["created"] == 1100 and result["skipped"] == {}
    assert all(i.meta == {"n": int(k[:4])} for k, i in (await world.items_of(dataset)).items())


async def test_a_bucket_that_refuses_is_explained(world: World):
    """Given wrong credentials, the job fails at once and says what to check."""

    async def refuse(_: Call) -> Answer:
        denied = b"<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>"
        return 403, denied, {"content-type": "application/xml"}

    async with serve(refuse) as url:
        connection = await world.add(
            StorageConnection(
                org_id=world.org.id,
                name="b",
                provider="s3",
                bucket="photos",
                endpoint_url=url,
                region="us-east-1",
                credentials=encrypt(json.dumps({"access_key_id": "a", "secret_access_key": "b"})),
            )
        )
        dataset = await world.add(
            Dataset(org_id=world.org.id, name="d", connection_id=connection.id)
        )
        result = await run(world, dataset, "failed", source="bucket")
    assert "Allow s3:ListBucket on arn:aws:s3:::photos" in result["error"]


async def test_imports_that_cannot_work_are_refused(world: World):
    """Given no bucket, a foreign file or an unknown field, the request says what to do."""
    manager = await world.person("manager")
    dataset = await world.dataset()
    path = f"/datasets/{dataset.id}/imports"
    problem = await manager.post(path, {"source": "bucket"}, expect=409)
    assert "Connect a bucket" in problem["message"]
    for uri in ("upload://someone-else/x.csv", "https://example.com/x.csv", "s3://photos/x.csv"):
        problem = await manager.post(path, {"source": "file", "uri": uri}, expect=422)
        assert "pload the file" in problem["message"]
    body = {"source": "file", "uri": f"upload://{world.org.id}/x.csv", "columns": {"txt": "a"}}
    problem = await manager.post(path, body, expect=422)
    assert "no field 'txt'" in problem["message"]
    missing = f"upload://{world.org.id}/x.csv"
    for body in ({"source": "file", "uri": missing}, {"source": "scans", "uris": [missing]}):
        problem = await manager.post(path, body, expect=404)
        assert problem["message"] == "This upload is gone. Upload the file again"


# --- Tables ------------------------------------------------------------------------------


async def test_jsonl_rows_become_items(world: World):
    """Given rows of every shape, each becomes what it holds, and bad ones are explained."""
    uri = await world.upload(
        "data.jsonl",
        jsonl(
            {"id": 7, "text": "Hello\x00 there", "url": "https://example.com/page", "n": 1.5},
            {"image_url": "https://example.com/cat?size=l", "caption": "a cat", "tags": ["pet"]},
            {"messages": [{"role": "user", "content": "Hi"}], "topic": "greeting"},
            {"conversations": [{"from": "human", "value": "Hi"}, {"from": "gpt", "value": "Yo"}]},
            {"text": "same"},
            {"text": "same"},
            {"text": ""},
            {"messages": [{"role": "wizard", "content": "Hi"}]},
        )
        + b"\n\n{broken\n",
    )
    dataset = await world.dataset()
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["repeated"], result["failed"]) == (5, 1, 3)
    assert [e["row"] for e in result["errors"]] == [7, 8, 10]
    found = await world.items_of(dataset)
    hello = found.pop("7")
    assert hello.content == {"text": "Hello\N{REPLACEMENT CHARACTER} there"}
    assert hello.meta == {"url": "https://example.com/page", "n": 1.5}
    cat = found.pop("https://example.com/cat?size=l")
    assert cat.modality == "image" and cat.tags == ["pet"] and cat.meta == {"caption": "a cat"}
    chats = [i.content["messages"] for i in found.values() if i.modality == "chat"]
    assert sorted(len(c) for c in chats) == [1, 2]
    assert {"role": "assistant", "content": "Yo"} in [m for c in chats for m in c]

    again = await run(world, dataset, source="file", uri=uri)
    assert (again["created"], again["updated"], again["repeated"]) == (0, 5, 1)


async def test_a_key_that_comes_again_replaces_nothing(world: World, monkeypatch):
    """Given ids that start again far down, those rows are refused and the first ones stay.

    Given an import that runs again after it broke off, what it wrote already is no repetition.
    """
    monkeypatch.setattr(imports, "_CHUNK_ROWS", 2)
    rows = [{"id": n % 4, "text": f"text {n}"} for n in range(6)]
    uri = await world.upload("parts.jsonl", jsonl(*rows))
    dataset = await world.dataset()
    found = await preview(world, dataset, source="file", uri=uri)
    assert (found["count"], found["failed"]) == (4, 2)
    for created in (4, 0):
        result = await run(world, dataset, source="file", uri=uri)
        assert (result["created"], result["updated"], result["failed"]) == (created, 4 - created, 2)
        assert [(e["row"], e["message"]) for e in result["errors"]] == [
            (5, "an earlier row has the same name"),
            (6, "an earlier row has the same name"),
        ]
    assert (await world.items_of(dataset))["0"].content == {"text": "text 0"}


async def test_rows_with_the_same_text_are_one_item(world: World, monkeypatch):
    """Given texts that repeat, far apart too, the preview and the import count each once."""
    monkeypatch.setattr(imports, "_CHUNK_ROWS", 2)
    uri = await world.upload("short.csv", b"text\nsame\nsame\nother\nsame\n")
    dataset = await world.dataset()
    found = await preview(world, dataset, source="file", uri=uri)
    assert (found["count"], found["repeated"]) == (2, 2)
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["updated"], result["repeated"]) == (2, 0, 2)


@pytest.mark.parametrize(
    ("name", "content", "problem"),
    [
        ("header.csv", b"text,id\n", "There are no rows in it"),
        ("empty.zip", zipped({}), "There are no files to label in it"),
        (
            "parts.zip",
            zipped({"1.zip": zipped({"a.jpg": b"x"}), "2.zip": zipped({"b.jpg": b"x"})}),
            "There are only more archives in it. Unpack it, and add those",
        ),
        (
            "odd.zip",
            zipped({"a.exe": b"MZ", "b.xyz": b"x"}),
            "None of the files in it can be labeled: .exe, .xyz",
        ),
        (
            "old.zip",
            zipped({"a.doc": b"x", "b.xyz": b"x"}),
            "None of the files in it can be labeled: .doc, .xyz. Save .doc files as .docx or PDF "
            "to label them",
        ),
    ],
)
async def test_a_file_with_nothing_in_it_says_so(world: World, name, content, problem):
    """Given a file that nothing can be made of, the preview says why."""
    uri = await world.upload(name, content)
    look = await preview(world, await world.dataset(), source="file", uri=uri)
    assert (look["count"], look["problem"]) == (0, problem)


async def test_rows_without_an_id_are_named_by_their_first_words(world: World):
    """Given texts that begin alike, names say how, differ, and stay when the file comes again.

    A preview for an organization says so before there is a dataset.
    """
    start = "The lamp and/or its cord arrived broken, and nobody "
    rows = [{"text": start + "answers"}, {"text": start + "cares"}, {"prompt": "Why 2.5?"}]
    content = [*rows, {"id": "T-1", "text": "Hi"}, {"image": {"bytes": None}, "text": "ひ" * 50}]
    uri = await world.upload("mail.jsonl", jsonl(*content))
    manager = await world.person("manager")
    path = f"/orgs/{world.org.id}/imports/preview"
    shown = await manager.post(path, {"source": "file", "uri": uri})
    dataset = await world.dataset()
    await run(world, dataset, source="file", uri=uri)
    found = await world.items_of(dataset)
    assert sorted(i["key"] for i in shown["items"]) == sorted(found)
    names = sorted(re.sub(r" [0-9a-f]{12}$", "", key) for key in found)
    lamp = "The lamp and or its cord arrived broken,"
    assert names == ["T-1", lamp, lamp, "Why 2.5?", "ひ" * 40]
    again = await run(world, dataset, source="file", uri=uri)
    assert (again["created"], again["updated"]) == (0, 5)


async def _chat(world: World, row: dict, **body: Any) -> dict:
    """Import one row and return the chat it became."""
    dataset = await world.dataset()
    await run(world, dataset, source="file", uri=await world.upload("x.jsonl", jsonl(row)), **body)
    (item,) = (await world.items_of(dataset)).values()
    assert item.modality == "chat"
    return item.content | {"metadata": item.meta}


async def test_answers_to_compare(world: World):
    """Given the usual shapes of preference data, each answer has an id that never changes."""
    asked = [{"role": "user", "content": "2+2?"}]
    row = {"prompt": "2+2?", "response_a": "4", "response_b": "5", "model_a": "m1", "winner": "a"}
    chat = await _chat(world, row)
    assert chat["messages"] == asked and chat["metadata"] == {"winner": "a"}
    first = {"id": "a", "model": "m1", "content": "4"}
    assert chat["responses"] == [first, {"id": "b", "content": "5"}]

    chosen, rejected = ([*asked, {"role": "assistant", "content": c}] for c in "45")
    chat = await _chat(world, {"chosen": chosen, "rejected": rejected})
    assert chat["messages"] == asked
    answers = [{"id": "chosen", "content": "4"}, {"id": "rejected", "content": "5"}]
    assert chat["responses"] == answers
    start = "\n\nHuman: 2+2?\n\nAssistant: "
    tools = [{"type": "function", "function": {"name": "add"}}]
    row = {"chosen": chosen, "rejected": rejected, "messages": chosen, "tools": json.dumps(tools)}
    again = await _chat(world, row)
    assert again == chat | {"tools": tools}, "the conversation does not give away the better one"
    chat = await _chat(world, {"chosen": f"{start}4", "rejected": f"{start}5"})
    assert chat["messages"] == asked and chat["responses"] == answers

    many = {"question": "2+2?", "responses": ["4", {"id": "gpt", "content": "5"}], "answer": "4"}
    chat = await _chat(world, many)
    assert [(r["id"], r["content"]) for r in chat["responses"]] == [
        ("1", "4"),
        ("gpt", "5"),
        ("response", "4"),
    ]
    alpaca = {"instruction": "Translate", "input": "chat", "output": "cat", "system": "Be brief"}
    chat = await _chat(world, alpaca)
    assert [m["content"] for m in chat["messages"]] == ["Be brief", "Translate\n\nchat"]
    assert chat["responses"] == [{"id": "1", "content": "cat"}]


def _videos(chat: dict) -> dict[str, str]:
    return {r["id"]: r["content"][0]["video_url"]["url"] for r in chat["responses"]}


async def test_videos_to_compare(world: World):
    """Given rows that name two videos and a prompt, they become answers to compare."""
    left, right = "https://example.com/a.mp4", "https://example.com/b.webm?sig=1"
    row = {"prompt": "A cat", "video_a": left, "video_b": right, "model_a": "m1", "winner": "a"}
    chat = await _chat(world, row)
    assert chat["messages"] == [{"role": "user", "content": "A cat"}]
    assert _videos(chat) == {"a": left, "b": right}
    assert chat["responses"][0]["model"] == "m1" and chat["metadata"] == {"winner": "a"}
    # What the datasets on Hugging Face call them.
    row = {"caption": "A cat", "video1": left, "video2": right, "model1": "m1"}
    chat = await _chat(world, row)
    assert _videos(chat) == {"a": left, "b": right} and chat["responses"][0]["model"] == "m1"
    assert chat["messages"][0]["content"] == "A cat"
    chat = await _chat(world, {"prompt": "A cat", "chosen": left, "rejected": right})
    assert _videos(chat) == {"chosen": left, "rejected": right}
    chat = await _chat(world, {"prompt": "A cat", "videos": [left, right, left]})
    assert list(_videos(chat)) == ["1", "2", "3"]
    chat = await _chat(world, {"question": "What is it?", "video": left, "answer": "A cat"})
    assert chat["messages"][0]["content"][0]["video_url"]["url"] == left
    assert chat["responses"] == [{"id": "1", "content": "A cat"}]
    words = {"prompt": "Name it", "response_a": "Call it cat.mp4", "response_b": "clip"}
    assert [r["content"] for r in (await _chat(world, words))["responses"]] == [
        "Call it cat.mp4",
        "clip",
    ]


async def test_a_video_with_a_prompt_is_a_video(world: World):
    """Given one video and what it should show, the item is the video and the prompt is with it."""
    dataset = await world.dataset()
    rows = jsonl({"prompt": "A cat", "video": "https://example.com/a.mp4"})
    await run(world, dataset, source="file", uri=await world.upload("x.jsonl", rows))
    (item,) = (await world.items_of(dataset)).values()
    assert (item.modality, item.meta) == ("video", {"prompt": "A cat"})


async def test_a_zip_of_videos_to_compare(world: World):
    """Given a ZIP with a table of pairs, the videos open from it and go when their item goes."""
    dataset = await world.dataset()
    table = "prompt,video_a,video_b\nA cat,clips/1a.mp4,clips/1b.mp4\n"
    files = {"pairs.csv": table, "clips/1a.mp4": b"one", "clips/1b.mp4": b"two"}
    uri = await world.upload("pairs.zip", zipped(files))
    await run(world, dataset, source="file", uri=uri)
    (item,) = (await world.items_of(dataset)).values()
    assert item.modality == "chat" and item.content["messages"][0]["content"] == "A cat"
    keys = [u.removeprefix("upload://") for u in _videos(item.content).values()]
    store = storage.own().store
    assert [bytes(obstore.get(store, k).bytes()) for k in keys] == [b"one", b"two"]
    # What an editor gets are links without a sign-in, and not the addresses inside.
    async with session() as db:
        shown = await with_links(await db.get(Item, item.id), None)
    assert all("/files/" in u or u.startswith("http") for u in _videos(shown).values())
    async with session() as db:
        await delete_items(db, await db.get(Dataset, dataset.id), [item.id])
        await db.commit()
        jobs = await db.scalars(select(Job.payload).where(Job.kind == "files.delete"))
    assert sorted(keys) in [sorted(payload["keys"]) for payload in jobs]


async def test_rows_without_words_are_named_after_their_table(world: World):
    """Given a ZIP with pairs of videos and no prompt, the name of the table names them."""
    dataset = await world.dataset()
    files = {"pairs.csv": "video_a,video_b\na.mp4,b.mp4\n", "a.mp4": b"one", "b.mp4": b"two"}
    uri = await world.upload("clips.zip", zipped(files))
    await run(world, dataset, source="file", uri=uri)
    (key,) = await world.items_of(dataset)
    assert re.fullmatch(r"pairs [0-9a-f]{12}", key)


async def test_a_chat_cannot_show_uploads_of_others(world: World):
    """Given a row with a file of another organization in it, it is refused."""
    dataset = await world.dataset()
    rows = jsonl({"prompt": "?", "video_a": f"upload://{uuid.uuid4()}/x/a.mp4", "video_b": "b.mp4"})
    result = await run(world, dataset, source="file", uri=await world.upload("x.jsonl", rows))
    assert result["created"] == 0 and "your organization" in result["errors"][0]["message"]


async def test_a_table_cannot_show_files_of_others(world: World):
    """Given a table that names files in the installation's storage, the preview links to none."""
    rows = jsonl({"image": "upload://secret.jpg"}, {"image": "https://example.com/cat.jpg"})
    uri = await world.upload("rows.jsonl", rows)
    look = await preview(world, await world.dataset(), source="file", uri=uri)
    links = [item["thumb_url"] for item in look["items"]]
    assert links[-1] == "https://example.com/cat.jpg" and "secret" not in str(links)


async def test_the_columns_of_helpsteer_and_multipref(world: World):
    """Given a conversation called context, or a prompt called text, it comes before the answers."""
    asked = [{"role": "user", "content": "2+2?"}]
    turns = [*asked, {"role": "assistant", "content": "5"}, {"role": "user", "content": "Sure?"}]
    chat = await _chat(world, {"context": turns, "response1": "No, 4", "response2": "Yes"})
    assert chat["messages"] == turns and "context" not in chat
    answers = [{"id": "a", "content": "No, 4"}, {"id": "b", "content": "Yes"}]
    assert chat["responses"] == answers
    row = {"text": "2+2?", "completion_a": "4", "completion_b": "5", "model_b": "m2"}
    chat = await _chat(world, row)
    assert chat["messages"] == asked and chat["metadata"] == {}
    assert chat["responses"][1] == {"id": "b", "model": "m2", "content": "5"}


async def test_an_empty_answer_is_an_answer(world: World):
    """Given a model that said nothing, as in HelpSteer3, both answers are there to compare."""
    answers = [{"id": "x", "content": "4"}, {"id": "y", "content": ""}]
    chat = await _chat(world, {"prompt": "2+2?", "responses": answers})
    assert chat["responses"] == answers
    chat = await _chat(world, {"prompt": "2+2?", "response_a": "", "response_b": "5"})
    assert chat["responses"] == [{"id": "a", "content": ""}, {"id": "b", "content": "5"}]


async def test_context_pictures_and_named_columns(world: World):
    """Given sources, a picture and uncommon names, the chat has them all."""
    row = {
        "Q": "What is it?",
        "contexts": ["One", {"title": "T", "page_content": "Two"}],
        "ground_truth": "a cat",
        "image": "https://example.com/cat.jpg",
        "text": "note",
    }
    chat = await _chat(world, row, columns={"prompt": "Q", "image": "image"})
    assert chat["messages"][0]["content"] == [
        {"type": "image_url", "image_url": {"url": "https://example.com/cat.jpg"}},
        {"type": "text", "text": "What is it?"},
    ]
    assert chat["context"] == [{"text": "One"}, {"title": "T", "text": "Two"}]
    assert chat["reference"] == "a cat" and chat["metadata"] == {"text": "note"}


async def test_csv_as_spreadsheets_write_it(world: World):
    """Given Excel's encoding and separator, rows are read, and columns can be named."""
    out = io.StringIO()
    writer = csv.writer(out, delimiter=";")
    writer.writerows(
        [["Nr", "Bemerkung", "Ort"], ["1", "Grüße;\nzwei", "Köln"], ["2", "Hallo", ""]]
    )
    uri = await world.upload("liste.csv", out.getvalue().encode("cp1252") + b"3;a;b;c\r\n")
    dataset = await world.dataset()
    look = await preview(world, dataset, source="file", uri=uri)
    assert "None of the columns" in look["problem"] and look["notes"] == []
    assert {c["name"]: (c["becomes"], c["examples"]) for c in look["columns"]} == {
        "Nr": ("nothing", ["1", "2"]),
        "Bemerkung": ("nothing", ["Grüße;\nzwei", "Hallo"]),
        "Ort": ("nothing", ["Köln"]),
    }
    look = await preview(world, dataset, source="file", uri=uri, columns={"text": "Bemerkung"})
    assert [c["becomes"] for c in look["columns"]] == ["metadata", "text", "metadata"]
    assert (look["count"], look["more"], look["failed"], look["problem"]) == (2, False, 1, None)
    assert look["items"][1]["preview"] == "Hallo" and look["kinds"] == {"text": 2}
    problem = await run(world, dataset, "failed", source="file", uri=uri)
    assert "None of the columns could be recognized: Nr, Bemerkung" in problem["error"]
    result = await run(
        world, dataset, source="file", uri=uri, columns={"text": "Bemerkung", "id": "Nr"}
    )
    assert result["created"] == 2 and "4 cells" in result["errors"][0]["message"]
    found = await world.items_of(dataset)
    assert found["1"].content == {"text": "Grüße;\nzwei"} and found["1"].meta == {"Ort": "Köln"}
    assert found["2"].meta == {}


async def test_a_table_that_begins_with_data(world: World):
    """Given no names of columns, the first row is an item too, unless somebody says otherwise."""
    lines = (
        "ham\tOk, see you\nspam\tWin, win a prize now\nham\tHome soon, bye\nham\tHi, are you up?\n"
    )
    uri = await world.upload("SMSSpam.tsv", lines.encode())
    dataset = await world.dataset()
    look = await preview(world, dataset, source="file", uri=uri)
    assert (look["first_row"], look["count"], look["problem"]) == ("data", 4, None)
    assert [(c["name"], c["becomes"]) for c in look["columns"]] == [
        ("Column 1", "tags"),
        ("Column 2", "text"),
    ]
    named = await preview(world, dataset, source="file", uri=uri, first_row="names")
    assert (named["first_row"], named["count"]) == ("names", 3)
    result = await run(world, dataset, source="file", uri=uri)
    assert result["created"] == 4 and "one of the rows" in result["notes"][0]
    found = await world.items_of(dataset)
    assert {i.content["text"]: i.tags for i in found.values()}["Ok, see you"] == ["ham"]


async def test_lines_of_a_text_file_are_texts(world: World):
    """Given a .txt file with a text in each line, each is an item. With tabs, it is a table."""
    dataset = await world.dataset()
    uri = await world.upload("ideas.txt", b"Draw a cat\n\nWrite a song, or two\nSing\n")
    look = await preview(world, dataset, source="file", uri=uri)
    assert [i["preview"] for i in look["items"]] == ["Draw a cat", "Write a song, or two", "Sing"]
    uri = await world.upload("spam.txt", b"ham\tSee you\nspam\tWin\nham\tHi\n")
    look = await preview(world, dataset, source="file", uri=uri)
    assert [c["name"] for c in look["columns"]] == ["Column 1", "Column 2"]


async def test_files_that_did_not_come_along(world: World):
    """Given a table that names files without saying where they are, the preview says what to do."""
    uri = await world.upload("train.csv", b"image_id,label\n0001.jpg,cat\n0002.jpg,dog\n")
    look = await preview(world, await world.dataset(), source="file", uri=uri)
    assert look["count"] == 0 and "did not come along, such as 0001.jpg" in look["problem"]
    assert look["columns"][0]["becomes"] == "url"


async def test_a_workbook_of_excel_is_a_table(world: World):
    """Given a title, a gap, dates and a second sheet, rows are read and numbered as Excel does."""
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Tickets"
    for row in (["Tickets of November"], [], ["id", "Day", "text", "Stars"]):
        sheet.append(row)
    sheet.append([50210, date(2026, 11, 1), "The lamp is broken", 2.5])
    sheet.append([])
    sheet.append([50211, None, "=1/0", None])
    book.create_sheet("Notes").append(["Ask Kim", "about these"])
    file = io.BytesIO()
    book.save(file)
    uri = await world.upload("customer feedback.xlsx", file.getvalue())
    dataset = await world.dataset()
    look = await preview(world, dataset, source="file", uri=uri)
    assert (look["count"], look["failed"]) == (1, 1) and look["errors"][0]["row"] == 6
    assert look["notes"] == ["“Notes” has other columns, and was left out"]
    assert look["columns"][1]["examples"] == ["2026-11-01"]
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["failed"]) == (1, 1)
    [(key, item)] = (await world.items_of(dataset)).items()
    assert (key, item.content) == ("50210", {"text": "The lamp is broken"})
    assert item.meta == {"Day": "2026-11-01", "Stars": 2.5}


async def test_paths_in_a_table_lead_into_the_bucket(world: World):
    """Given a table with relative paths and a connected bucket, items point into it."""
    dataset = await bucket(world, {"p/list.csv": b"path,site\nday/a.jpg,Lyon\n"}, prefix="p")
    result = await run(world, dataset, source="file", uri="s3://photos/p/list.csv")
    assert result["created"] == 1
    (item,) = (await world.items_of(dataset)).values()
    assert item.uri == "s3://photos/p/day/a.jpg" and item.meta == {"site": "Lyon"}


async def test_parquet_with_pictures(world: World):
    """Given a Parquet file with bytes in it, each picture is stored and can be opened."""
    rows = [
        {"image": {"bytes": picture(c), "path": f"{c}.png"}, "label": c} for c in ("red", "blue")
    ]
    rows.append({"image": {"bytes": b"not a picture", "path": "x.exe"}, "label": "odd"})
    dataset = await world.dataset()
    uri = await world.upload("p.parquet", parquet(rows))
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["failed"]) == (2, 1)
    found = (await world.items_of(dataset)).values()
    for item in found:
        assert item.uri.startswith(f"upload://{world.org.id}/{dataset.id}/")
        stored = obstore.get(storage.own().store, item.uri.removeprefix("upload://")).bytes()
        assert bytes(stored) == picture(item.meta["label"])
    assert {i.media_type for i in found} == {"image/png"}
    again = await run(world, dataset, source="file", uri=uri)
    assert (again["created"], again["updated"]) == (0, 2)


# --- Archives ----------------------------------------------------------------------------


async def test_a_zip_of_files(world: World):
    """Given an archive with files, sidecars and litter, items carry its name and metadata."""
    files = {
        "a/red.png": picture("red"),
        "a/red.json": '{"camera": 1}',
        "a/metadata.jsonl": '{"file_name": "blue.png", "site": "Lyon"}',
        "a/blue.png": picture("blue"),
        "note.txt": "Grüße",
        "tool.exe": b"MZ",
        "__MACOSX/a/._red.png": b"x",
        ".DS_Store": b"x",
    }
    dataset = await world.dataset()
    uri = await world.upload("batch1.zip", zipped(files))
    result = await run(world, dataset, source="file", uri=uri)
    assert result["created"] == 3 and result["skipped"] == {"exe": 1}, result
    found = await world.items_of(dataset)
    assert found["batch1/note.txt"].content == {"text": "Grüße"}
    assert found["batch1/a/red.png"].meta == {"camera": 1}
    assert found["batch1/a/blue.png"].meta == {"site": "Lyon"}
    red = found["batch1/a/red.png"].uri.removeprefix("upload://")
    assert red.startswith(f"{world.org.id}/{dataset.id}/")
    assert bytes(obstore.get(storage.own().store, red).bytes()) == picture("red")
    again = await run(world, dataset, source="file", uri=uri)
    assert (again["created"], again["updated"]) == (0, 3)


async def test_sorted_texts_in_a_zip(world: World):
    """Given folders of texts below a README, it is no text to label, and old letters are read."""
    prize = "Ein Preis von 5.000 € für das Café in Köln, sagt die Jury. Größer war keiner."
    files = {
        "README.TXT": "Three texts about two topics",
        "sport/001.txt": prize.encode("cp1252"),
        "sport/002.txt": "The captain is out",
        "tech/001.txt": b"Phones learn to read",
    }
    dataset = await world.dataset()
    uri = await world.upload("news.zip", zipped(files))
    result = await run(world, dataset, source="file", uri=uri)
    assert result["notes"] == ["README.TXT is about the other files, and was left out"]
    found = await world.items_of(dataset)
    assert sorted(found) == [
        f"news/{name}" for name in ("sport/001.txt", "sport/002.txt", "tech/001.txt")
    ]
    assert found["news/sport/001.txt"].content == {"text": prize}


async def test_a_large_file_in_a_zip(world: World, monkeypatch: pytest.MonkeyPatch):
    """Given a file that is too large to be held in memory, it is stored as it is."""
    monkeypatch.setattr(imports, "_IN_MEMORY", 10)
    content = os.urandom(12 * 1024 * 1024)
    uri = await world.upload("films.zip", zipped({"boats.mp4": content}))
    dataset = await world.dataset()
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["failed"]) == (1, 0)
    item = (await world.items_of(dataset))["films/boats.mp4"]
    assert await stored(item.uri.removeprefix("upload://")) == content


async def test_dangerous_archives_are_refused(world: World):
    """Given a bomb, a path that leads outside, or damage, nothing is imported."""
    dataset = await world.dataset()

    async def fail(data: bytes) -> str:
        body = {"source": "file", "uri": await world.upload("x.zip", data)}
        return (await run(world, dataset, "failed", **body))["error"]

    assert "leads outside" in await fail(zipped({"ok.png": picture(), "../../x.png": b"x"}))
    bomb = bytearray(zipped({"zeros.png": b"\0" * 5_000_000}))
    at = bomb.index(b"PK\x01\x02")  # claim 4 GB in the directory, as a real bomb would hold
    bomb[at + 24 : at + 28] = (2**32 - 2).to_bytes(4, "little")
    assert "refused" in await fail(bytes(bomb))
    assert "damaged" in await fail(zipped({"a.png": picture()})[:-10])
    assert await world.items_of(dataset) == {}

    broken = bytearray(zipped({"a.png": picture("red") * 50, "b.png": picture("blue")}))
    broken[45:60] = b"\xff" * 15
    uri = await world.upload("y.zip", bytes(broken))
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["failed"]) == (1, 1)
    assert "cannot be unpacked" in result["errors"][0]["message"]


# --- Hugging Face ------------------------------------------------------------------------


@pytest.fixture
async def hub(monkeypatch: pytest.MonkeyPatch):
    """A Hub, to be filled with datasets: {repo: {config: {split: files}}}."""
    made = _Hub()
    async with serve(made.answer) as url:
        monkeypatch.setenv("HF_ENDPOINT", url)
        reload()
        yield made
    monkeypatch.undo()
    reload()


class _Hub:
    """The two addresses of the Hub that imports use."""

    def __init__(self) -> None:
        self.datasets: dict[str, dict[str, dict[str, list[bytes]]]] = {}
        self.gated: set[str] = set()
        self.served = 0
        self.failures = 0

    async def answer(self, asked: Call) -> Answer:
        if self.failures:
            self.failures -= 1
            return 503, None
        if asked.path.startswith("/cdn/"):
            repo, config, split, n = asked.path.removeprefix("/cdn/").rsplit("/", 3)
            data = self.datasets[repo][config][split][int(n)]
            start, end = map(int, asked.headers["range"].removeprefix("bytes=").split("-"))
            part = data[start : end + 1]
            self.served += len(part)
            return 206, part, {"content-range": f"bytes {start}-{end}/{len(data)}"}
        repo, _, rest = asked.path.removeprefix("/api/datasets/").partition("/parquet")
        if repo not in self.datasets:
            return 401, {"error": "Invalid username or password."}
        if rest and repo in self.gated:
            return 401, None
        if rest:  # the Hub sends downloads elsewhere
            return 302, None, {"location": f"/cdn/{repo}{rest.removesuffix('.parquet')}"}
        host = "https://huggingface.co/api/datasets"
        listing = {
            config: {
                split: [
                    f"{host}/{repo}/parquet/{config}/{split}/{n}.parquet" for n in range(len(f))
                ]
                for split, f in splits.items()
            }
            for config, splits in self.datasets[repo].items()
        }
        return 200, listing


async def test_a_dataset_of_the_hub(world: World, hub: _Hub):
    """Given pictures with class labels in several files, only the rows asked for are read."""
    pets = {"names": ["cat", "dog"], "_type": "ClassLabel"}
    boxes = {"feature": {"kind": pets, "size": {"dtype": "int64"}}, "_type": "Sequence"}
    features = {"label": pets, "boxes": boxes, "all": {"feature": pets, "_type": "List"}}
    schema = pa.schema(
        [
            ("image", pa.struct([("bytes", pa.binary()), ("path", pa.string())])),
            ("label", pa.int64()),
            ("boxes", pa.struct([(n, pa.list_(pa.int64())) for n in ("kind", "size")])),
            ("all", pa.list_(pa.int64())),
        ],
        metadata={"huggingface": json.dumps({"info": {"features": features}})},
    )
    rows = [{"image": {"bytes": picture(), "path": None}, "label": n % 2} for n in range(3)]
    rows = [r | {"boxes": {"kind": [1, 0], "size": [1, 0]}, "all": [1]} for r in rows]
    huge = parquet([{"image": {"bytes": b"\x89PNG\r\n\x1a\n" + bytes(2_000_000), "path": None}}])
    hub.datasets["pets/tiny"] = {"plain": {"train": [parquet(rows, schema), parquet(rows), huge]}}
    hub.failures = 1  # a moment of trouble is waited out
    dataset = await world.dataset()
    wanted = {"source": "huggingface", "repo": "pets/tiny"}
    look = await preview(world, dataset, **wanted)
    assert (look["config"], look["split"], look["configs"]) == (
        "plain",
        "train",
        {"plain": ["train"]},
    )
    assert [(c["name"], c["becomes"]) for c in look["columns"]] == [
        ("image", "image"),
        ("label", "tags"),
        ("boxes", "metadata"),
        ("all", "metadata"),
    ]
    assert look["kinds"] == {"image": 7}
    hub.served = 0
    result = await run(world, dataset, **wanted, limit=5)
    assert result["created"] == 5
    assert hub.served < 20_000, "the third file is not needed"
    found = await world.items_of(dataset)
    assert sorted(found) == [f"pets/tiny/plain/train/{n:07}" for n in range(5)]
    assert [found[k].meta["label"] for k in sorted(found)] == ["cat", "dog", "cat", 0, 1]
    first = found["pets/tiny/plain/train/0000000"]
    assert first.media_type == "image/png" and first.tags == ["cat"]
    assert first.meta["boxes"] == {"kind": ["dog", "cat"], "size": [1, 0]}
    assert first.meta["all"] == ["dog"]


async def test_a_hub_that_goes_away_is_tried_again(world: World, hub: _Hub, monkeypatch):
    """Given a network that fails halfway, the job goes back to the queue. The file is fine."""
    hub.datasets["lab/texts"] = {"default": {"train": [parquet([{"text": "hello"}])]}}
    dataset = await world.dataset()
    from openannotate_server import imports

    real = imports._get

    async def fail_on_files(web: Any, url: str, **headers: str) -> Any:
        if url.endswith(".parquet"):
            raise ConnectionError("the Hub cannot be reached")
        return await real(web, url, **headers)

    monkeypatch.setattr(imports, "_get", fail_on_files)
    wanted = {"source": "huggingface", "repo": "lab/texts"}
    assert "cannot be reached" in (await run(world, dataset, "queued", **wanted))["error"]


async def test_chats_of_the_hub_and_problems(world: World, hub: _Hub):
    """Given a dataset that is private, partial or named wrongly, the message says so."""
    rows = [{"id": "x1", "prompt": "Hi", "chosen": "Hello", "rejected": "No"}]
    hub.datasets["lab/prefs"] = {
        "default": {"partial-train": [parquet(rows)], "test": []},
        "extra": {"test": []},
    }
    dataset = await world.dataset()
    result = await run(world, dataset, source="huggingface", repo="lab/prefs")
    assert result["created"] == 1 and "first 5 GB" in result["notes"][0]
    item = (await world.items_of(dataset))["lab/prefs/train/0000000"]
    assert [r["id"] for r in item.content["responses"]] == ["chosen", "rejected"]
    assert item.meta == {"id": "x1"}

    async def problem(**more: str) -> str:
        body = {"source": "huggingface", "repo": "lab/prefs"} | more
        return (await run(world, dataset, "failed", **body))["error"]

    assert "Private and gated datasets cannot be read" in await problem(repo="lab/secret")
    hub.gated.add("lab/prefs")
    assert "Private and gated datasets cannot be read" in await problem()
    hub.gated.clear()
    assert "Choose one of default, extra" in await problem(config="other")
    assert "no split 'dev'" in await problem(split="dev")


# --- Traces ------------------------------------------------------------------------------


async def test_traces_become_chats(world: World):
    """Given logs and spans in one file, each trace is an item and the rest is reported."""
    rows = [OPENAI, ANTHROPIC, *OPENTELEMETRY, *LANGFUSE, {"hello": "world"}]
    dataset = await world.dataset()
    hook = await world.add(
        Webhook(org_id=world.org.id, url="https://x", secret=b"", events=["import.finished"])
    )
    uri = await world.upload("traces.jsonl", jsonl(*rows))
    result = await run(world, dataset, source="traces", uri=uri)
    assert (result["created"], result["failed"]) == (4, 1)
    assert result["errors"][0]["row"] == len(rows)
    found = await world.items_of(dataset)
    trace = found["5b8efff798038103d269b633813fc60c"]
    assert [m["role"] for m in trace.content["messages"]] == (
        ["system", "user", "assistant", "tool", "assistant"]
    )
    assert trace.meta["source"] == "opentelemetry" and found["trace-1"].tags == ["production"]
    async with session() as db:
        told = await db.scalar(select(WebhookDelivery).where(WebhookDelivery.webhook_id == hook.id))
    again = await run(world, dataset, source="traces", uri=uri)
    assert (again["created"], again["updated"]) == (0, 4)
    assert told.payload["created"] == 4 and told.payload["dataset_id"] == str(dataset.id)


# --- The job -----------------------------------------------------------------------------


async def test_an_import_can_be_cancelled(world: World, monkeypatch: pytest.MonkeyPatch):
    """Given a job that somebody cancels, it stops at the next chunk and keeps what it added."""
    dataset = await bucket(world, {f"{n:05}.jpg": b"1" for n in range(2500)})
    manager = await world.person("manager")
    job = await manager.post(f"/datasets/{dataset.id}/imports", {"source": "bucket"}, expect=202)
    from openannotate_server import imports

    real = imports.add_chunk

    async def add_and_cancel(*args: Any) -> None:
        await real(*args)
        async with session() as db:
            await db.execute(
                update(Job).where(Job.org_id == world.org.id).values(state="cancelled")
            )
            await db.commit()

    monkeypatch.setattr(imports, "add_chunk", add_and_cancel)
    async with session() as db:
        await db.execute(update(Job).where(Job.id == uuid.UUID(job["id"])).values(priority=99))
        await db.commit()
    assert await run_one()
    assert len(await world.items_of(dataset)) == 1000
    async with session() as db:
        assert (await db.get_one(Job, uuid.UUID(job["id"]))).state == "cancelled"
        assert (await db.get_one(Dataset, dataset.id)).item_count == 1000


async def test_rows_of_words_become_texts(world: World):
    """Given rows with words and tags, each is a text, and the tags are no tags of the item."""
    text = "Ada left"
    dataset = await world.dataset()
    rows = [
        {"tokens": text.split(), "tags": ["B-PER", "O"], "pos_tags": [1, 2], "source": "wiki"},
        {"id": "g", "tokenized_text": ["Bob", "left"], "ner": [[0, 0, "PER"]]},
        {"response": "Hello", "tokens": ["Hel", "lo"]},
        {"text": "Counted", "tokens": 12},
    ]
    uri = await world.upload("train.jsonl", "\n".join(map(json.dumps, rows)))
    result = await run(world, dataset, source="file", uri=uri)
    assert (result["created"], result["failed"]) == (4, 0)
    assert result["notes"][0].startswith("The tags of the words in 'tags' are left out here")
    items = {(i.content or {}).get("text"): i for i in (await world.items_of(dataset)).values()}
    ada = items[text]
    assert (ada.tags, ada.meta, ada.key) == ([], {"source": "wiki"}, content_key(ada.content))
    assert items["Bob left"].key == "g"
    assert items["Counted"].meta == {"tokens": 12} and None in items, "an answer stays a chat"
