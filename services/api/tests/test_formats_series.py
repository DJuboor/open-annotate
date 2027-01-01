"""Labels of measurements over time, out of a project and into the next one."""

import csv
import io
import uuid
import zipfile
from collections.abc import Callable
from typing import Any

import pyarrow.parquet as pq
import pytest

from openannotate_server.db import session
from openannotate_server.formats.names import NameIndex
from openannotate_server.labels import LabelSchema
from openannotate_server.media.signals import read_beats
from openannotate_server.models import Project, new_id
from tests import formats_help as files
from tests.sample_files import zipped
from tests.test_exports import do_task, download, make
from tests.test_label_imports import bring_in, labels_by_key
from tests.test_moving import everything, move
from tests.test_series import HEADER, LONG, edf, table
from tests.world import Person, World

HEART = {
    "classes": [
        {"id": "n", "name": "Normal beat", "kinds": ["segment"], "moments": True},
        {"id": "odd", "name": "Odd", "kinds": ["segment"], "moments": True},
        {"id": "walking", "name": "Walking", "kinds": ["segment"]},
        {"id": "noise", "name": "Noise", "kinds": ["segment"]},
    ]
}
for number, each in enumerate(HEART["classes"]):
    each["color"] = f"#00{number}0ff"

DATES = [f"2024-03-01 08:00:{s:02}" for s in [*range(12), *range(30, 42)]]
FILES = {
    # Newest first, and with a pause.
    "watch.csv": ("time,x,y\n" + "".join(f"{t},{i},1\n" for i, t in enumerate(DATES[::-1]))),
    "walk.csv": table("t (s),x\n", lambda i: f"{5 + i / 50:.2f},{i}", 500),
    "100.hea": HEADER.replace(" 360 4 ", " 360 720 "),
    "100.dat": b"\0\0\0" * 720,
}


def segment(class_id: str, start: float, end: float, *channels: str) -> dict[str, Any]:
    data: dict[str, Any] = {"start_ms": start, "end_ms": end}
    data |= {"channels": list(channels)} if channels else {}
    return {"id": str(new_id()), "class_id": class_id, "kind": "segment", "data": data}


LABELS = {
    "watch": [segment("walking", 1000, 4000), segment("noise", 30000, 32000, "x")],
    "walk": [segment("walking", 0, 1000), segment("walking", 1500, 10000)],
    "100": [segment("n", 25 / 9, 25 / 9), segment("odd", 1000, 1000), segment("noise", 1500, 2000)],
}


def plain(labels: list[dict[str, Any]]) -> list[tuple]:
    """Return labels to compare: their class, times and channels."""
    found = []
    for label in labels:
        data = label["data"]
        times = (round(data["start_ms"], 3), round(data["end_ms"], 3))
        found.append((label["class_id"], *times, *data.get("channels", ())))
    return sorted(found)


def without(name: str) -> dict[str, list[tuple]]:
    return {key: plain(labels) for key, labels in LABELS.items() if key != name}


async def labeled(world: World, owner: Person) -> Callable[..., Any]:
    """Label three recordings, and return what makes another project of them."""
    dataset = await world.dataset()
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as z:
        for name, content in FILES.items():
            z.writestr(name, content)
    body = {"source": "file", "uri": await world.upload("all.zip", packed.getvalue())}
    await owner.post(f"/datasets/{dataset.id}/imports", body, expect=202)
    await world.run_jobs()

    async def project(name: str) -> Project:
        body = {"name": name, "modality": "series", "label_schema": HEART}
        body |= {"dataset_id": str(dataset.id), "workflow": {"review_percent": 0}}
        made = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
        await world.run_jobs()
        async with session() as db:
            return await db.get_one(Project, uuid.UUID(made["id"]))

    first = await project("First")
    for _ in range(3):
        space = await owner.post(f"/projects/{first.id}/next")
        labels = LABELS[space["item"]["key"].rpartition("/")[2].partition(".")[0]]
        await do_task(owner, first, *[label | {"id": str(new_id())} for label in labels])
    project.first = first  # type: ignore[attr-defined]
    return project


async def test_labels_come_back_from_every_format_in_the_time_of_their_file(world: World):
    """Given dates with a pause, newest first, seconds from 5, and an ECG, labels stay in place."""
    owner = await world.person("owner")
    project = await labeled(world, owner)
    files: dict[str, bytes] = {}
    for format_id in ("events", "rows", "wfdb", "label_studio", "openannotate"):
        files[format_id] = await download(
            owner, await make(world, owner, project.first, format_id, include_media=True)
        )
    for format_id, data in files.items():
        other = await project(format_id)
        await bring_in(
            world, owner, other, data, f"{format_id}.zip", format=format_id, use_as="final"
        )
        found = await labels_by_key(world, owner, other)
        back = {k.rpartition("/")[2].partition(".")[0]: plain(v) for k, v in found.items()}
        wanted = {k: plain(v) for k, v in LABELS.items()}
        if format_id == "wfdb":
            del wanted["watch"]  # whose samples are not evenly spaced
            back.pop("watch", None)
        if format_id == "rows":
            # The nearest row of a moment is what a table with rows can say of it.
            assert [x[0] for x in back["100"]] == ["n", "noise", "odd"]
            del wanted["100"], back["100"]
        if format_id == "label_studio":
            wanted["watch"] = [x[:3] for x in wanted["watch"]]
        assert back == wanted, format_id

    archive = zipfile.ZipFile(io.BytesIO(files["events"]))
    rows = list(csv.DictReader(io.StringIO(archive.read("events.csv").decode())))
    times = {(r["item"].rpartition("/")[2], r["class"], r["start"], r["end"]) for r in rows}
    assert ("watch.csv", "Walking", "2024-03-01T08:00:01", "2024-03-01T08:00:04") in times
    assert ("walk.csv", "Walking", "6.5", "15") in times

    archive = zipfile.ZipFile(io.BytesIO(files["rows"]))
    [name] = [n for n in archive.namelist() if n.endswith("watch.parquet")]
    by_row = pq.read_table(io.BytesIO(archive.read(name)))
    walk = "Walking"
    assert by_row.column("label").to_pylist() == [None] * 20 + [walk, walk, walk, None]
    assert by_row.column("label (x)").to_pylist() == [None] * 10 + ["Noise"] * 2 + [None] * 12
    assert str(by_row.column("time")[0]) == "2024-03-01 08:00:41"

    archive = zipfile.ZipFile(io.BytesIO(files["wfdb"]))
    [name] = [n for n in archive.namelist() if n.endswith("100.atr")]
    folder = name.removesuffix("100.atr")
    assert archive.read(folder + "100.hea") == FILES["100.hea"].encode()
    assert archive.read(folder + "100.dat") == FILES["100.dat"]
    beats, _ = read_beats(archive.read(name))
    assert [(b.sample, b.code, b.text) for b in beats] == [
        (1, 1, ""),
        (360, 22, "Odd"),
        (540, 28, "(Noise"),
        (720, 28, "("),
    ]


async def test_annotations_of_physionet_count_frames(world: World):
    """Given an ECG with 4 samples in each frame, files of WFDB say in which frame a beat was."""
    owner = await world.person("owner")
    dataset = await world.dataset()
    uri = await world.upload("long.zip", zipped(LONG))
    await owner.post(f"/datasets/{dataset.id}/imports", {"source": "file", "uri": uri}, expect=202)
    await world.run_jobs()
    body = {"modality": "series", "label_schema": HEART, "dataset_id": str(dataset.id)}
    body |= {"workflow": {"review_percent": 0}}
    made = [
        await owner.post(f"/orgs/{world.org.id}/projects", body | {"name": n}, expect=201)
        for n in ("First", "Other")
    ]
    await world.run_jobs()
    async with session() as db:
        first, other = [await db.get_one(Project, uuid.UUID(p["id"])) for p in made]
    await owner.post(f"/projects/{first.id}/next")
    await do_task(owner, first, segment("n", 90_250, 90_250), segment("walking", 100_000, 120_000))
    data = await download(owner, await make(world, owner, first, "wfdb", include_media=True))
    archive = zipfile.ZipFile(io.BytesIO(data))
    [name] = [n for n in archive.namelist() if n.endswith("long.atr")]
    beats, rate = read_beats(archive.read(name))
    assert rate is None and [b.sample for b in beats] == [90, 100, 120]
    there = {n.rpartition("/")[2]: archive.read(n) for n in archive.namelist()}
    assert all(there[n] == (d if isinstance(d, bytes) else d.encode()) for n, d in LONG.items())
    await bring_in(world, owner, other, data, "back.zip", format="wfdb", use_as="final")
    [back] = (await labels_by_key(world, owner, other)).values()
    assert plain(back) == [("n", 90_000, 90_000), ("walking", 100_000, 120_000)]


@pytest.mark.parametrize(
    ("name", "content", "format_id"),
    [
        ("walk_events.tsv", "onset\tduration\ttrial_type\n6.5\t1.25\tWalking\n", "events"),
        ("walk.csv", "t,Activity\n" + "0,\n" * 75 + "0,Walking\n" * 63 + "0,\n" * 362, "rows"),
    ],
    ids=["BIDS", "a column of the recording"],
)
async def test_tables_of_others_are_understood(world: World, name, content, format_id):
    """Given tables as other tools write them, nobody has to say what they are."""
    owner = await world.person("owner")
    project = await labeled(world, owner)
    other = await project("Other")
    job = await bring_in(world, owner, other, content, name, format="auto", use_as="final")
    assert job["result"]["annotations"] == 1
    found = await labels_by_key(world, owner, other)
    [(_, start, end)] = [plain(v)[0] for v in found.values()]
    assert start == 1500
    assert end == (2750 if format_id == "events" else 2760)


async def test_the_notes_in_an_edf_file_become_labels(world: World):
    """Given a recording that begins late, its notes count from its first sample."""
    owner = await world.person("owner")
    notes = {1: b"+1.75\x14Light off\x14\0", 2: b"+2.5\x151\x14Sleep stage W\x14\0"}
    night = edf(4, lambda n: n + 0.5, lambda n: notes.get(n, b""))
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w") as z:
        z.writestr("night.edf", night)
    dataset = await world.dataset()
    body = {"source": "file", "uri": await world.upload("nights.zip", packed.getvalue())}
    await owner.post(f"/datasets/{dataset.id}/imports", body, expect=202)
    await world.run_jobs()
    kind = {"kinds": ["segment"], "color": "#0000ff"}
    names = {"wake": "Sleep stage W", "off": "Light off"}
    schema = {"classes": [{"id": i, "name": n, "moments": True} | kind for i, n in names.items()]}
    body = {"name": "Nights", "modality": "series", "label_schema": schema}
    body |= {"dataset_id": str(dataset.id), "workflow": {"review_percent": 0}}
    made = await owner.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    async with session() as db:
        project = await db.get_one(Project, uuid.UUID(made["id"]))
    with zipfile.ZipFile(packed, "a") as z:
        z.writestr("other.edf", edf(1, lambda n: n, lambda n: b""))
    job = await bring_in(
        world, owner, project, packed.getvalue(), "n.zip", format="auto", use_as="final"
    )
    assert job["result"]["problems"] == ["Left out 1 file without annotations"]
    [labels] = (await labels_by_key(world, owner, project)).values()
    assert plain(labels) == [("off", 1250, 1250), ("wake", 2000, 3000)]


NIGHT = {
    "classes": [
        {"id": "wake", "name": "Awake", "part_ms": 30_000},
        {"id": "n2", "name": "N2", "part_ms": 30_000},
        {"id": "apnea", "name": "Obstructive apnea"},
    ]
}
for each in NIGHT["classes"]:
    each |= {"color": "#0000ff", "kinds": ["segment"]}
SERIES = {
    "axis": {"kind": "time", "unit": "s", "ms": 1000, "start": 0, "clock_ms": 86_340_000},
    "length": 135_000,
}


def night() -> list[Any]:
    spans = [("wake", 0, 60_000), ("n2", 60_000, 90_000), ("apnea", 70_500, 84_250, "Flow")]
    return [
        files.label(
            "segment",
            class_id,
            start_ms=start,
            end_ms=end,
            **({"channels": channels} if channels else {}),
        )
        for class_id, start, end, *channels in spans
    ]


def test_a_night_goes_out_as_sleep_software_reads_it():
    """Given three labeled half minutes of a bit more than four, the clock passes midnight."""
    written = files.write("parts", NIGHT, files.record("series", *night(), series=SERIES))
    assert written.text("stages/one.csv").splitlines() == [
        "epoch,onset,time,stage",
        "1,0,23:59:00,W",
        "2,30,23:59:30,W",
        "3,60,00:00:00,N2",
        "4,90,00:00:30,UNS",
        "5,120,00:01:00,UNS",
    ]
    assert written.text("events/one.csv").splitlines() == [
        "onset,duration,time,event,channels,text",
        "70.5,13.75,00:00:10.500,Obstructive apnea,Flow,",
    ]


def test_annotations_in_edf_have_the_texts_of_the_standard():
    """Given the same night, what is written can be read, and the file begins at its time."""
    written = files.write("edf", NIGHT, files.record("series", *night(), series=SERIES))
    data = (written.folder / "one_labels.edf").read_bytes()
    assert data[168:184] == b"01.01.8523.59.00"
    [found], _ = files.read("edf", written.zipped, "night.zip")
    assert [(x.class_name, x.data) for x in found.labels] == [
        ("Sleep stage W", {"start_ms": 0, "end_ms": 60_000}),
        ("Sleep stage N2", {"start_ms": 60_000, "end_ms": 90_000}),
        ("Obstructive apnea", {"start_ms": 70_500, "end_ms": 84_250, "channels": ["Flow"]}),
    ]


def test_rhythms_and_waves_have_the_codes_of_wfdb():
    """Given a QRS complex with its peak and an atrial fibrillation, both come back as they were."""
    names = {"qrs": "QRS complex", "peak": "R peak", "af": "Atrial fibrillation"}
    classes = [{"id": i, "name": n} | {"color": "#0000ff"} for i, n in names.items()]
    schema = {"classes": [c | {"kinds": ["segment"]} for c in classes]}
    spans = [("qrs", 100, 200), ("peak", 150, 150), ("af", 300, 900)]
    labels = [files.label("segment", c, start_ms=a, end_ms=b) for c, a, b in spans]
    series = {"clocks": [{"count": 1000, "step": 2}], "channels": [{"name": "II", "clock": 0}]}
    written = files.write("wfdb", schema, files.record("series", *labels, series=series))
    beats, _ = read_beats((written.folder / "one.atr").read_bytes())
    assert [(b.sample, b.code, b.text) for b in beats] == [
        *((50, 39, ""), (75, 1, ""), (100, 40, "")),
        *((150, 28, "(AFIB"), (450, 28, "(")),
    ]
    [found], _ = files.read("wfdb", written.zipped, "atr.zip")
    assert [x.class_name for x in found.labels] == list(names.values())


async def test_a_project_of_label_studio_with_time_series(world: World):
    """Given its export and the tables, a new project has the labels in the time of the files."""
    owner = await world.person("owner")
    config = """<View><TimeSeriesLabels name="label" toName="ts">
      <Label value="Run"/><Label value="Beat"/></TimeSeriesLabels>
      <TimeSeries name="ts" value="$csv" valueType="url" timeColumn="time">
        <Channel column="x"/></TimeSeries></View>"""

    def found(name: str, start: str, end: str) -> dict[str, Any]:
        value = {"start": start, "end": end, "instant": start == end, "timeserieslabels": [name]}
        about = {"id": name, "from_name": "label", "to_name": "ts", "type": "timeserieslabels"}
        return about | {"value": value}

    results = [
        found("Run", "2024-03-01 08:00:01.000", "2024-03-01 08:00:03.000"),
        found("Beat", "2024-03-01 08:00:02", "2024-03-01 08:00:02"),
    ]
    task = {"id": 1, "data": {"csv": "/data/upload/1/ab12cd34-watch.csv"}}
    files = {
        "tasks.json": [task | {"annotations": [{"id": 1, "result": results}]}],
        "config.xml": config,
        "watch.csv": FILES["watch.csv"],
    }
    moved = await move(world, owner, files)
    [record] = (await everything(world, owner, moved)).values()
    assert plain(record["labels"]) == [("Beat", 2000, 2000), ("Run", 1000, 3000)]


def test_a_table_of_events_has_the_names_of_options():
    """Given an event with a chosen option, its cell has the name, and reading finds the id."""
    how = {"id": "how", "name": "How", "type": "select"}
    how["options"] = [{"id": "up_hill", "name": "Up hill"}]
    schema = {"classes": [HEART["classes"][2] | {"attributes": [how]}]}
    one = files.label(
        "segment", "walking", {"attributes": {"how": "up_hill"}}, start_ms=0, end_ms=1500
    )
    axis = {"kind": "elapsed", "unit": "s", "ms": 1000, "start": 0}
    written = files.write("events", schema, files.record("series", one, series={"axis": axis}))
    [row] = csv.DictReader(io.StringIO(written.text("events.csv")))
    assert row["How"] == "Up hill"
    [found], _ = files.read("events", written.zipped, "events.zip")
    [resolved] = map(NameIndex(LabelSchema.model_validate(schema)).resolve, found.labels)
    assert resolved.attributes == {"how": "up_hill"}
