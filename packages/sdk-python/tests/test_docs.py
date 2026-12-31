"""Every example in the docstrings and the README does what it says, on a real server."""

import doctest
import importlib
import io
import json
import re
import shlex
import subprocess
import threading
from pathlib import Path

import lance
import numpy as np
import pandas as pd
import pyarrow as pa
import pytest
from PIL import Image

import openannotate as oa
from openannotate.cli import main

_PARTS = ("class_id", "kind", "data")
PACKAGE = Path(oa.__file__).parent
README = (Path(__file__).parents[1] / "README.md").read_text()
TOPICS = [oa.Question("Topic", ["Billing", "Delivery", "Quality"])]


def _examples():
    finder = doctest.DocTestFinder(exclude_empty=True)
    for file in sorted(PACKAGE.glob("*.py")):
        name = "openannotate" if file.stem == "__init__" else f"openannotate.{file.stem}"
        for found in finder.find(importlib.import_module(name), name):
            if found.examples:
                yield pytest.param(found, id=found.name.removeprefix("openannotate."))


@pytest.fixture
def folder(tmp_path, monkeypatch):
    """Work in a folder with the files that the examples talk about."""
    monkeypatch.chdir(tmp_path)
    (tmp_path / "photos").mkdir()
    for n, color in enumerate(("red", "green", "blue")):
        Image.new("RGB", (64, 48), color).save(tmp_path / "photos" / f"{n}.jpg")
    return tmp_path


@pytest.fixture
def world(client, folder, lena):
    """Return the names that examples use: a dataset, and a project with one finished task."""
    data = client.datasets.create("Mails")
    broken = {"id": "t-17", "text": "It broke after a day.", "stars": 1}
    data.add([{"id": "t-1", "text": "Where is my parcel?"}, broken, "Thank you!"])
    project = client.projects.create("Topics", dataset=data, schema=TOPICS, review_percent=0)
    project.add_person("lena@example.com")
    lena(project, oa.answer("topic", "delivery"), key="t-1")
    project.import_labels({"t-17": {"topic": "quality"}}, source="my-model-v3")
    project.import_labels({"t-1": {"topic": "delivery"}}, source="rules")
    names = {"oa": oa, "np": np, "pd": pd, "Path": Path, "client": client}
    return names | {"data": data, "project": project}


@pytest.mark.parametrize("example", list(_examples()))
def test_docstrings(example, request):
    source = "".join(e.source for e in example.examples)
    asks = any(name in source for name in ("client", "data.", "project"))
    names = request.getfixturevalue("world") if asks else {"oa": oa, "np": np}
    example.globs = names | {"slug": oa.schema.slug, "as_labels": oa.labels.as_labels}
    said = io.StringIO()
    result = doctest.DocTestRunner(optionflags=doctest.ELLIPSIS).run(example, out=said.write)
    assert not result.failed, said.getvalue()


def _clip(path):
    """Make a video of half a second."""
    source = ("-f", "lavfi", "-i", "testsrc=size=64x48:rate=10:duration=0.5")
    subprocess.run(["ffmpeg", "-v", "error", *source, "-pix_fmt", "yuv420p", path], check=True)
    return path.read_bytes()


def _clips(path, clip):
    """Write a table like those that video models are trained on, with one row."""
    columns = [("id", pa.string()), lance.blob_field("video"), ("prompt", pa.string())]
    schema = pa.schema([*columns, ("embedding", pa.list_(pa.float32(), 64))])
    row = [
        pa.array(["c-1"]),
        lance.blob_array([clip]),
        pa.array(["A slow pan"]),
        pa.array([[0.5] * 64], schema[3].type),
    ]
    lance.write_dataset(pa.table(row, schema=schema), path)


@pytest.fixture
def labelers(server, people):
    """Ada and Lena, who label whatever comes until the test ends or calls this."""
    over = threading.Event()

    def label(key):
        with oa.Client(server, key) as theirs:
            while not over.wait(0.3):
                work = theirs.request("GET", "/me/work")
                for row in [r for r in work if r["project_name"] in ("Cars", "Mail topics")]:
                    try:
                        space = theirs.request("POST", f"/projects/{row['project_id']}/next", {})
                    except oa.OpenAnnotateError:  # somebody was faster
                        continue
                    if space is None:  # nothing is left
                        continue
                    body = {"base_version": space["work"]["version"], "upserts": [], "deletes": []}
                    if space["item"]["modality"] == "text" and not space["annotations"]:
                        said = oa.answer("topic", "quality")
                        body["upserts"] = [said.model_dump(include={"id", *_PARTS})]
                    theirs.request("POST", f"/tasks/{space['task']['id']}/submit", body)

    threads = [threading.Thread(target=label, args=(key,)) for key in (people.ada, people.lena)]
    for thread in threads:
        thread.start()
    yield over.set
    over.set()
    for thread in threads:
        thread.join()


def test_the_guide_runs_twice_without_doubles(client, folder, labelers, monkeypatch, capsys):
    """Given the example of docs/api.md, the second run finds everything done already."""
    guide = (PACKAGE.parents[3] / "docs" / "api.md").read_text()
    [code] = [c for c in re.findall(r"```python\n(.*?)```", guide, re.DOTALL) if "my_model" in c]
    monkeypatch.setattr("sys.argv", ["cars.py", "photos/", "ada@example.com", "lena@example.com"])
    for _ in range(2):
        exec(compile(code, "api.md", "exec"), {})
    said = capsys.readouterr().out
    assert said.count("Mean average precision of the model: ") == 2
    assert [p.name for p in client.projects] == ["Cars"]
    assert client.projects.get("Cars").progress["done"] == 3


def test_readme(client, folder, people, labelers, server, monkeypatch, capsys):
    """Given nothing but its files, the README runs from top to bottom."""
    (folder / "mails.jsonl").write_text('{"id": "m-1", "text": "Where is my parcel?"}\n')
    answer = {"class_id": "which_one_fits", "kind": "answer", "data": {"value": "delivery"}}
    (folder / "labels.jsonl").write_text(json.dumps({"key": "m-1", "labels": [answer]}))
    clip = _clip(folder / "c-1.mp4")
    _clips(folder / "clips.lance", clip)
    monkeypatch.setattr("getpass.getpass", lambda _: people.ada)
    monkeypatch.setattr("sys.stdin.isatty", lambda: True, raising=False)
    names = {}
    for language, code in re.findall(r"```(\w+)\n(.*?)```", README, re.DOTALL):
        if language == "python":
            code = code.replace("port=8009", "port=0")
            if "models.connect" in code:  # a new mail, which nobody has labeled yet
                labelers()
                names["mails"].add(["The invoice is wrong."])
                names["project"].add(names["mails"])
            if "write_labels" in code:  # after people have labeled some
                said = {"c-1.mp4": {"follows_prompt": "yes"}}
                names["review"].import_labels(said, source="people", use_as="final")
            exec(compile(code, "README.md", "exec"), names)
        elif language == "json":
            args = json.loads(code)["mcpServers"]["openannotate"]["args"]
            assert args[2:4] == ["openannotate", "mcp"]
        else:
            for line in code.splitlines():
                command, *args = shlex.split(line.replace("https://labels.example.com", server))
                if command == "openannotate":
                    main(args)
    names["server"].close()
    assert names["good"]["id"].to_pylist() == ["c-1"]
    assert names["batch"][0][1] == clip
    said = capsys.readouterr().out
    assert "Signed in to Acme as" in said
    assert "1 labels for 1 items in mails" in said
