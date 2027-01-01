"""Recordings over time: files of many devices are read exactly, and shown at any zoom."""

import base64
import io
import json
import math
import struct
import uuid
import zipfile
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
import openpyxl
import pyarrow as pa
import pyarrow.parquet as pq
import pytest
from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.media.files import Unreadable
from openannotate_server.media.recordings import Recording
from openannotate_server.media.series import measure_series
from openannotate_server.media.sheets import recognized
from openannotate_server.media.signals import Beat, edf_notes, read_beats, read_wfdb, write_beats
from openannotate_server.models import Annotation, Dataset, Item, Project, new_id
from openannotate_server.series import ms_of, own_time, time_of_day
from tests.sample_files import ffmpeg, zipped
from tests.test_exports import download, make
from tests.test_imports import bucket, run
from tests.test_media import stored
from tests.world import World

ROWS = 40


def table(head: str, row: Callable[[int], str], rows: int = ROWS) -> bytes:
    return (head + "".join(row(i) + "\n" for i in range(rows))).encode()


def opened(copy: bytes) -> tuple[dict[str, Any], list[np.ndarray], list[np.ndarray]]:
    """Return the header of a copy, the times of its clocks, and the values of its channels."""
    assert copy[:4] == b"OATS"
    (length,) = struct.unpack("<I", copy[4:8])
    head = json.loads(copy[8 : 8 + length])
    times, values = [], [np.zeros(0)] * len(head["channels"])
    for n, clock in enumerate(head["clocks"]):
        members = [i for i, c in enumerate(head["channels"]) if c["clock"] == n]
        level, parts, ticks = clock["levels"][0], {i: [] for i in members}, []
        at = 8 + length + level["at"]
        for start in range(0, level["count"], level["block"]):
            count = min(level["block"], level["count"] - start)
            if clock["step"] is None:
                ticks.append(np.frombuffer(copy, "<f8", count, at))
                at += 8 * count
            for i in members:
                parts[i].append(np.frombuffer(copy, "<f4", count, at))
                at += 4 * count
        for i in members:
            values[i] = np.concatenate(parts[i]) + head["channels"][i]["offset"]
        steady = np.arange(clock["count"]) * (clock["step"] or 0)
        times.append(np.concatenate(ticks) if ticks else steady)
    return head, times, values


def read(folder: Path, data: bytes, rate: float | None = None) -> tuple[dict, dict, np.ndarray]:
    """Return what an item says of a file, the values by channel, and the times."""
    path = folder / "file"
    path.write_bytes(data)
    measured = measure_series(path, "text/csv", folder, rate)
    _, times, values = opened(measured.files["view_key"].read_bytes())
    series = measured.values["series"]
    names = [c["name"] for c in series["channels"]]
    return series, dict(zip(names, values, strict=True)), times[0]


@pytest.mark.parametrize(
    ("head", "row", "kind", "unit", "second", "third_ms"),
    [
        ("timestamp,x\n", lambda i: f"{1700000000000 + 20 * i},{i}", "date", "ms", 20, 40),
        ("time_ns,x\n", lambda i: f"{17 * 10**17 + 25 * 10**5 * i},{i}", "date", "ns", 2.5, 5),
        ("Date;Time;x\n", lambda i: f"16/12/2006;17:{i:02}:00;{i}", "date", None, 6e4, 12e4),
        ("Date,x\n", lambda i: f"{1 + i // 28}/{1 + i % 28}/2020,{i}", "date", None, 864e5, 1728e5),
        ("# t x\n", lambda i: f"  {i * 0.01:.2f}   {i}", "time", "s", 10, 20),
        ("time (min),x\n", lambda i: f"{i},{i}", "time", "min", 6e4, 12e4),
        (
            "'Elapsed time','x'\n'hh:mm:ss.mmm','mV'\n",
            lambda i: f"0:0{i * 0.003:.3f},{i}",
            *("time", None, 3, 6),
        ),
        ("depth (m),x\n", lambda i: f"{100 + i / 2},{i}", "number", "m", 500, 1000),
        ("Time (s),x\n", lambda i: f"{i * 2e-9:.3e},{i}", "number", "s", 2, 4),
        ("Zeit;x [°C]\n", lambda i: f"01.02.2020 00:00:{i:02},5;{i},0", "date", None, 1e3, 2e3),
    ],
    ids=[
        "ms",
        "ns",
        "date and time",
        "US",
        "spaces",
        "minutes",
        "clock",
        "depth",
        "scope",
        "comma",
    ],
)
def test_time_is_read_however_a_file_writes_it(
    tmp_path: Path, head, row, kind, unit, second, third_ms
):
    """Given a way to write time, samples lie at the right milliseconds, and labels lead back."""
    series, values, times = read(tmp_path, table(head, row))
    axis = series["axis"]
    assert (axis["kind"], axis["unit"]) == (kind, unit)
    np.testing.assert_allclose(times[1:3], [second, third_ms], atol=1e-3)
    np.testing.assert_array_equal(values["x"], np.arange(ROWS))
    # What the file calls the third sample, and the way back.
    third = own_time(axis, third_ms)
    assert ms_of(axis, third) == pytest.approx(third_ms, abs=1e-3)
    if kind != "date" or unit:
        assert math.isclose(float(str(third).replace("0:0", "")), float(_first_number(row(2))))


def _first_number(line: str) -> str:
    return line.replace(";", " ").replace(",", " ").split()[0].replace("0:0", "")


def test_missing_values_and_pauses_stay_missing(tmp_path: Path):
    """Given empty cells, a word, a pause and a column of labels, nothing is made up."""

    def row(i: int) -> str:
        shown = {3: "", 900: "error"}.get(i, str(i))
        return f"{i * 0.5 + (60 if i >= 500 else 0)},{shown},walking"

    series, values, times = read(tmp_path, table("time,x,label\n", row, 1000))
    assert list(values) == ["x"]
    assert np.flatnonzero(np.isnan(values["x"])).tolist() == [3, 900]
    assert times[500] - times[499] == 60_500
    assert series["clocks"][0]["step"] is None
    assert 500 < series["clocks"][0]["gap"] < 60_500


def test_a_table_without_time_has_a_rate_or_rows(tmp_path: Path):
    """Given only values, samples follow each other at the rate that was said, or by number."""
    data = table("x,y\n", lambda i: f"{math.sin(i)},{i % 3}")
    series, _, times = read(tmp_path, data, rate=50)
    assert (series["axis"]["kind"], times[1]) == ("time", 20)
    (tmp_path / "again").mkdir()
    series, _, times = read(tmp_path / "again", data)
    assert (series["axis"]["kind"], own_time(series["axis"], times[7])) == ("row", 7)


def test_newest_first_is_turned_round(tmp_path: Path):
    """Given prices with the latest day on top, the recording begins with the oldest."""
    data = table("Date,Close\n", lambda i: f"2020-02-{28 - i:02},{i}", 28)
    series, values, _ = read(tmp_path, data)
    assert series["reversed"]
    assert values["Close"][0] == 27
    assert own_time(series["axis"], 0) == "2020-02-01T00:00:00"


@pytest.mark.parametrize(
    ("data", "said"),
    [
        (table("time,x\n", lambda i: f"{i % 20},{i}"), "In row 21 the time goes back"),
        (table("time,x\n", lambda i: f"{i if i != 7 else ''},{i}"), "Row 8 does not say when"),
        (b"Dear Sir,\nthis is a letter.\n", "not a table with rows of numbers"),
        (table("a,b\n", lambda i: f"{i},{i}" + ",9" * (i == 30)), "another number of columns"),
        (b"0       not an EDF file", "not a readable EDF file"),
    ],
)
def test_what_cannot_be_read_says_what_to_do(tmp_path: Path, data: bytes, said: str):
    with pytest.raises(Unreadable, match=said):
        read(tmp_path, data)


def test_every_level_holds_the_lowest_and_highest(tmp_path: Path):
    """Given many samples of numbers far from zero, no peak is lost at any zoom."""
    rng = np.random.default_rng(1)
    x = 1e7 + rng.normal(size=100_000).cumsum()
    x[70_001] = 1e7 + 5000
    times = np.arange(len(x)) * 10 + rng.integers(0, 5, len(x))
    sheet = pa.table({"timestamp": pa.array(times, pa.timestamp("ms")), "x": x, "y": -x})
    pq.write_table(sheet, tmp_path / "in.parquet")
    data = (tmp_path / "in.parquet").read_bytes()
    _, values, found = read(tmp_path, data)
    np.testing.assert_array_equal(found, times - times[0])
    np.testing.assert_allclose(values["x"], x, atol=1e-3)
    copy = (tmp_path / "series.oats").read_bytes()
    head, *_ = opened(copy)
    (length,) = struct.unpack("<I", copy[4:8])
    clock, channel = head["clocks"][0], head["channels"][1]
    assert len(clock["levels"]) == 3
    for level, info in enumerate(clock["levels"][1:], 1):
        size, at = 8**level, 8 + length + info["at"]
        assert info["count"] == math.ceil(len(x) / size)
        for start in range(0, info["count"], info["block"]):
            count = min(info["block"], info["count"] - start)
            ends = np.frombuffer(copy, "<f8", 2 * count, at).reshape(-1, 2)
            y = np.frombuffer(copy, "<f4", 2 * count, at + 24 * count).reshape(-1, 2)
            at += 32 * count
            for n in (0, count // 2, count - 1):
                part = slice((start + n) * size, (start + n + 1) * size)
                assert ends[n].tolist() == [found[part][0], found[part][-1]]
                lowest = [(-x[part]).min(), (-x[part]).max()]
                np.testing.assert_allclose(y[n] + channel["offset"], lowest, atol=1e-3)


def test_a_sensor_that_was_off_does_not_set_the_scale(tmp_path: Path):
    """Given a tenth of a recording at one far value, the usual range is that of the rest."""
    x = np.concatenate([np.sin(np.arange(9000)), np.full(1000, -2000.0)])
    sheet = pa.table({"seconds": np.arange(len(x)), "x": x, "still": np.full(len(x), 5.0)})
    pq.write_table(sheet, tmp_path / "in.parquet")
    read(tmp_path, (tmp_path / "in.parquet").read_bytes())
    head, *_ = opened((tmp_path / "series.oats").read_bytes())
    moving, still = head["channels"]
    assert moving["low"] == -2000
    assert moving["typical"] == pytest.approx([-1, 1], abs=0.01)
    assert still["typical"] == [5, 5]


# --- EDF and WFDB --------------------------------------------------------------------------


def edf(records: int, begins: Callable[[int], float], notes: Callable[[int], bytes]) -> bytes:
    """Return an EDF+ file with 10 and 2 samples a second, and annotations."""
    signals = [("EEG", "uV", 10), ("Temp", "C", 2), ("EDF Annotations", "", 20)]
    head = f"{'0':8}{'X X X X':80}{'Startdate X X X X':80}01.01.0100.00.00"
    head += f"{256 * 4:<8}{'EDF+D':44}{records:<8}{1:<8}{3:<4}"
    columns = [
        [f"{name:16}" for name, _, _ in signals],
        [" " * 80] * 3,
        [f"{unit:8}" for _, unit, _ in signals],
        [f"{-100:<8}"] * 3,
        [f"{100:<8}"] * 3,
        [f"{-1000:<8}"] * 3,
        [f"{1000:<8}"] * 3,
        [" " * 80] * 3,
        [f"{samples:<8}" for *_, samples in signals],
        [" " * 32] * 3,
    ]
    out = (head + "".join("".join(c) for c in columns)).encode()
    for n in range(records):
        out += np.arange(n * 10, n * 10 + 10, dtype="<i2").tobytes()
        out += np.array([n, -n], "<i2").tobytes()
        out += (f"+{begins(n):g}\x14\x14\0".encode() + notes(n)).ljust(40, b"\0")
    return out


def test_edf_keeps_rates_pauses_and_annotations(tmp_path: Path):
    """Given an EDF+D file that paused, each rate has its clock, and nothing fills the pause."""
    data = edf(
        4, lambda n: n + 100 * (n > 1), lambda n: b"+2\x1530\x14Sleep stage W\x14\0" * (n == 2)
    )
    path = tmp_path / "night.edf"
    path.write_bytes(data)
    measured = measure_series(path, "application/x-edf", tmp_path)
    head, times, values = opened(measured.files["view_key"].read_bytes())
    assert [(c["name"], c["unit"]) for c in head["channels"]] == [("EEG", "uV"), ("Temp", "C")]
    np.testing.assert_allclose(values[0], np.arange(40) / 10, atol=1e-6)
    assert times[0][[0, 1, 19, 20]].tolist() == [0, 100, 1900, 102_000]
    assert times[1][:3].tolist() == [0, 500, 1000]
    with path.open("rb") as file:
        assert edf_notes(file) == [(2.0, 30.0, "Sleep stage W")]


@pytest.mark.parametrize(
    ("said", "expected"), [("22.47.05", 82_025_500), ("00.00.00", None), ("xx.xx.xx", None)]
)
def test_the_time_of_day_comes_from_the_header(tmp_path: Path, said: str, expected: float | None):
    """Given an EDF+ file that begins half a second after the time in its header.

    One that somebody took the time out of begins at no time, and not at midnight.
    """
    data = edf(4, lambda n: n + 0.5, lambda n: b"").replace(b"00.00.00", said.encode(), 1)
    path = tmp_path / "night.edf"
    path.write_bytes(data)
    measured = measure_series(path, "application/x-edf", tmp_path)
    axis = opened(measured.files["view_key"].read_bytes())[0]["axis"]
    assert axis["clock_ms"] == expected
    later = time_of_day(axis, 4_380_000)
    assert later == ("00:00:05.500" if expected else None)


def edf_of_harry() -> bytes:
    """Return an EDF with the patient that the specification of EDF+ invented."""
    named = bytearray(edf(4, lambda n: n, lambda n: b""))
    named[8:88] = b"MCH-0234567 F 02-MAY-1951 Haagse_Harry".ljust(80)
    named[88:168] = b"Startdate 02-MAR-2002 EMG561 BK/JOP Sony. MNC R Median Nerve.".ljust(80)
    named[168:184] = b"17.04.0111.25.00"
    return bytes(named)


async def test_who_was_measured_stays_out_of_edf_files(world: World):
    """Given a name, a birth date and a hospital, uploads lose them, and the day if nobody says."""
    named = edf_of_harry()
    maya = await world.person("manager")
    for keep, patient_and_day in (
        (False, "X X X X|Startdate X X X X|01.01.8511.25.00"),
        (True, "X X X X|Startdate 02-MAR-2002 X X X|17.04.0111.25.00"),
    ):
        body = {"name": f"Nights {keep}", "keep_dates": keep}
        made = await maya.post(f"/orgs/{world.org.id}/datasets", body, expect=201)
        async with session() as db:
            dataset = await db.get_one(Dataset, uuid.UUID(made["id"]))
        uri = await world.upload("nights.zip", zipped({"n/night.edf": named}))
        await run(world, dataset, source="file", uri=uri)
        await world.run_jobs()
        [item] = (await world.items_of(dataset)).values()
        assert (item.state, item.error) == ("ready", None)
        kept = await stored(item.uri.removeprefix("upload://"))
        fields = (kept[8:88], kept[88:168], kept[168:184])
        assert "|".join(f.decode().strip() for f in fields) == patient_and_day
        assert kept[184:] == named[184:]


async def test_an_edf_in_a_bucket_stays_as_it_is_and_nobody_sees_it(world: World):
    """Given a name in a file of a bucket, neither the item nor an export with files shows it."""
    maya = await world.person("manager")
    remote = await bucket(world, {"night.edf": edf_of_harry()})
    await run(world, remote, source="bucket", path="", pattern="*")
    [item] = (await world.items_of(remote)).values()
    assert (await maya.get(f"/items/{item.id}"))["url"] is None, "the original names somebody"
    await world.run_jobs()
    [item] = (await world.items_of(remote)).values()
    assert (item.uri, item.state) == ("s3://photos/night.edf", "ready")
    project = await maya.post(
        f"/orgs/{world.org.id}/projects",
        {"name": "Nights", "modality": "series", "dataset_id": str(remote.id)}
        | {"label_schema": {"classes": [{"id": "w", "name": "Awake", "kinds": ["segment"]}]}},
        expect=201,
    )
    await world.run_jobs()
    async with session() as db:
        project = await db.get_one(Project, uuid.UUID(project["id"]))
    made = await make(world, maya, project, "openannotate", states=["todo"], include_media=True)
    archive = zipfile.ZipFile(io.BytesIO(await download(maya, made)))
    [name] = [n for n in archive.namelist() if n.endswith("night.edf")]
    assert b"Haagse_Harry" not in archive.read(name) and b"EMG561" not in archive.read(name)


HEADER = """100 2 360 4 0:0:0 1/1/2000
100.dat 212 200 11 1024 995 0 0 MLII
100.dat 212 100/mmHg 11 0 0 0 0 BP
"""


def _packed(pairs: list[tuple[int, int]]) -> bytes:
    out = bytearray()
    for a, b in pairs:
        a, b = a & 0xFFF, b & 0xFFF
        out += bytes([a & 0xFF, a >> 8 | b >> 8 << 4, b & 0xFF])
    return bytes(out)


# A recording of two minutes at 1 frame a second, in which the ECG has 4 samples in each. It begins
# with a minute without any signal, and the blood pressure came later.
LONG = {
    "long.hea": "long/4 2 1 120\nlong_layout 0\n~ 60\nlong_1 30\nlong_2 30\n",
    "long_layout.hea": "long_layout 2 1 0\n~ 0 200/mV 12 0 0 0 0 II\n~ 0 1/mmHg 12 0 0 0 0 ABP\n",
    "long_1.hea": "long_1 1 1 30\nlong_1.dat 16x4 100/mV 16 0 0 0 0 II\n",
    "long_1.dat": np.arange(120, dtype="<i2").tobytes(),
    "long_2.hea": "long_2 2 1 30\nlong_2.dat 16 1/mmHg 16 0 0 0 0 ABP\n"
    "long_2.dat 16x4 200/mV 16 0 0 0 0 II\n",
    "long_2.dat": np.tile(np.arange(5, dtype="<i2"), 30).tobytes(),
}


def record(folder: Path, files: dict[str, str | bytes]) -> Recording:
    """Read the files of a WFDB record."""
    (folder / "record").mkdir()
    for name, data in files.items():
        (folder / "record" / name).write_bytes(data if isinstance(data, bytes) else data.encode())
    return read_wfdb(folder / "record", folder)


def test_segments_of_a_long_recording_are_one(tmp_path: Path):
    """Given segments with other signals, and time without any, there are gaps where none was."""
    found = record(tmp_path, LONG)
    ecg, pressure = found.channels
    assert (ecg.name, ecg.unit, pressure.name) == ("II", "mV", "ABP")
    assert [(c.count, c.step) for c in found.clocks] == [(480, 250.0), (120, 1000.0)]
    assert np.isnan(ecg.values[:240]).all() and np.isnan(pressure.values[:90]).all()
    np.testing.assert_allclose(ecg.values[240:360], np.arange(120) / 100)
    np.testing.assert_allclose(ecg.values[360:364], [0.005, 0.01, 0.015, 0.02])
    assert pressure.values[90:].tolist() == [0] * 30 and found.frame == 1000
    (tmp_path / "other").mkdir()
    with pytest.raises(Unreadable, match=r"long_2\.dat is missing"):
        record(tmp_path / "other", {k: v for k, v in LONG.items() if k != "long_2.dat"})


async def test_segments_in_a_bucket_are_one_recording(world: World):
    """Given a long recording in a bucket, whose parts come first there, it is one item."""
    renamed = {name.replace("long.hea", "stay.hea"): data for name, data in LONG.items()}
    files = {f"icu/{n}": d if isinstance(d, bytes) else d.encode() for n, d in renamed.items()}
    dataset = await bucket(world, files)
    assert (await run(world, dataset, source="bucket", path="", pattern="*"))["created"] == 1
    await world.run_jobs()
    [(key, item)] = (await world.items_of(dataset)).items()
    assert (key, item.state, item.error) == ("icu/stay.hea", "ready", None)


def test_signals_are_what_wfdb_reads(tmp_path: Path):
    """Given differences, a signal that begins later, and FLAC, each is read as WFDB means it."""
    header = "a 3 100 6\na.d8 8 1/mV 8 0 50 0 0 D\na.dat 16:2 1/mV 16 0 0 0 0 S\na.flac 516 1\n"
    steps = np.array([1, 2, -3, 0, 0, 5], "i1").tobytes()
    later = np.array([9, 9, 1, 2, 3, 4], "<i2").tobytes()
    sound = ("-f", "s16le", "-ar", "8000", "-ac", "1", "-i", str(tmp_path / "raw"))
    (tmp_path / "raw").write_bytes(np.arange(-3, 3, dtype="<i2").tobytes())
    ffmpeg(*sound, folder=tmp_path, name="a.flac")
    flac = (tmp_path / "a.flac").read_bytes()
    found = record(tmp_path, {"a.hea": header, "a.d8": steps, "a.dat": later, "a.flac": flac})
    difference, skewed, sounds = (c.values.tolist() for c in found.channels)
    assert difference == [51, 53, 50, 50, 50, 55]
    assert skewed[:4] == [1, 2, 3, 4] and np.isnan(skewed[4:]).all()
    assert sounds == [-3, -2, -1, 0, 1, 2]


async def test_a_zip_of_physionet_has_one_item_for_each_recording(world: World):
    """Given headers beside signals and notes, each recording is one item with all channels."""
    signals = _packed([(995, 0), (1024, -100), (1224, 100), (-2048, 5)])
    files = {
        "mit/100.hea": HEADER,
        "mit/100.dat": signals,
        "mit/100.atr": b"\0\0",
        "mit/RECORDS": "100",
        **{f"icu/{name}": data for name, data in LONG.items()},
        "walk/one.csv": table("time,x\n", lambda i: f"{i},{i}"),
        "walk/two.csv": table("time,x\n", lambda i: f"{i},{i}"),
    }
    maya = await world.person("manager")
    dataset = await world.dataset()
    uri = await world.upload("records.zip", zipped(files))
    body = {"source": "file", "uri": uri}
    job = await maya.post(f"/datasets/{dataset.id}/imports", body, expect=202)
    await world.run_jobs()
    done = await maya.get(f"/jobs/{job['id']}")
    assert done["state"] == "succeeded"
    assert done["result"]["created"] == 4
    items = await world.items_of(dataset)
    assert {key.split("/", 1)[1]: i.modality for key, i in items.items()} == {
        "mit/100.hea": "series",
        "icu/long.hea": "series",
        "walk/one.csv": "series",
        "walk/two.csv": "series",
    }
    [ecg] = [i for key, i in items.items() if key.endswith("100.hea")]
    assert (ecg.state, ecg.error) == ("ready", None)
    head, _, values = opened(await stored(ecg.view_key))
    assert [(c["name"], c["unit"]) for c in head["channels"]] == [("MLII", "mV"), ("BP", "mmHg")]
    np.testing.assert_allclose(values[0], [-0.145, 0, 1, np.nan], atol=1e-6)
    np.testing.assert_allclose(values[1], [0, -1, 1, 0.05], atol=1e-6)
    detail = await maya.get(f"/items/{ecg.id}")
    assert detail["series"]["clocks"] == [{"count": 4, "step": 1000 / 360, "gap": None}]
    assert detail["signals"]["channels"] == 2
    [long] = [i for key, i in items.items() if key.endswith("long.hea")]
    assert (long.state, long.error) == ("ready", None)
    assert (await maya.get(f"/items/{long.id}"))["series"]["frame"] == 1000


def test_annotations_of_physionet_go_out_as_they_came_in():
    """Given beats, far apart and with notes, a WFDB file holds all of them."""
    beats = [
        Beat(18, 28, text="(N"),
        Beat(77, 1),
        Beat(5000, 5, 1, 1),
        Beat(700_000, 1, 0, 1, 2),
        Beat(700_001, 34),
    ]
    found, rate = read_beats(write_beats(beats))
    assert rate is None
    assert [(b.sample, b.code, b.subtype, b.text) for b in found] == [
        (b.sample, b.code, b.subtype, b.text) for b in beats
    ]
    found, rate = read_beats(write_beats(beats, 128.5))
    assert rate == 128.5 and [b.sample for b in found] == [b.sample for b in beats]


# --- Which files are recordings --------------------------------------------------------------


def _start(data: bytes) -> str:
    return base64.b64encode(data[:65536]).decode()


async def test_uploads_tell_recordings_from_tables_of_things(world: World):
    """Given tables, those that hold measurements are items, and the others stay tables."""
    walk = table("time,x,y\n", lambda i: f"{i / 100},{i},{-i}")
    bare = table("x,y\n", lambda i: f"{math.sin(i)},{-i}")
    texts = table("id,text,stars\n", lambda i: f"{i},Good number {i},5")
    about = table("id,has_cactus\n", lambda i: f"{i:05},{i % 2}")
    worn = table("user_id,time,x\n", lambda i: f"7,{i / 100},{-i}")
    files = [
        {"name": "walks/1.csv", "size": len(walk), "start": _start(walk)},
        {"name": "walks/2.csv", "size": 10_000},
        {"name": "runs/1.csv", "size": 10_000},
        {"name": "bare/1.csv", "size": len(bare), "start": _start(bare)},
        {"name": "texts.csv", "size": len(texts), "start": _start(texts)},
        {"name": "photos/train.csv", "size": len(about), "start": _start(about)},
        {"name": "worn/1.csv", "size": len(worn), "start": _start(worn)},
        {"name": "night.edf", "size": 100},
    ]
    maya = await world.person("manager")
    found = await maya.post(f"/orgs/{world.org.id}/uploads/check", {"files": files})
    assert [(f["verdict"], f["modality"], f["has_time"]) for f in found] == [
        ("new", "series", True),
        ("new", "series", True),
        ("new", "series", True),
        ("new", "series", False),
        ("unsupported", "text", True),
        ("unsupported", "text", True),
        ("new", "series", True),
        ("new", "series", True),
    ]


def test_a_parquet_file_is_recognized_by_its_end(tmp_path: Path):
    """Given the last bytes of a Parquet file, its columns tell what it is."""
    count = list(range(3000))
    pq.write_table(pa.table({"time": count, "x": [i / 3 for i in count]}), tmp_path / "a")
    pq.write_table(pa.table({"text": [str(i) for i in count], "stars": count}), tmp_path / "b")
    ends = [(tmp_path / name).read_bytes()[-4000:] for name in "ab"]
    assert [recognized(end, ".parquet", whole=False) for end in ends] == ["timed", None]


# --- Labels ----------------------------------------------------------------------------------

BEATS = {
    "classes": [
        {
            "id": "beat",
            "name": "Beat",
            "color": "#0072B2",
            "kinds": ["segment"],
            "moments": True,
        }
    ]
}


async def test_only_labels_of_time_series_are_moments_on_channels(world: World):
    """Given the same label on a series and on audio, only the first may keep it."""
    lena = await world.person("annotator")
    project = await world.project(lena, contents=({"text": "x"},), schema=BEATS)
    [item] = (await world.items_of(await world.dataset_of(project))).values()
    label = {"id": str(new_id()), "class_id": "beat", "kind": "segment", "attributes": {}}
    data = {"start_ms": 214.0, "end_ms": 214.27777, "channels": ["MLII"]}
    said = {}
    for modality in ("audio", "series"):
        async with session() as db:
            (await db.get_one(Item, item.id)).modality = modality
            await db.commit()
        work = await lena.post(f"/projects/{project.id}/next", {})
        body = {"base_version": 0, "upserts": [label | {"data": data}], "deletes": []}
        path = f"/tasks/{work['task']['id']}/annotations"
        said[modality] = await lena.put(path, body, expect=200 if modality == "series" else 422)
    assert "whole milliseconds" in said["audio"]["message"]
    async with session() as db:
        mine = select(Annotation).where(Annotation.project_id == project.id)
        [kept] = await db.scalars(mine)
    assert kept.data == {"start_ms": 214, "end_ms": 214.278, "channels": ["MLII"]}


# --- Excel -------------------------------------------------------------------------------------


def book(*sheets: tuple[str, list[list[Any]]]) -> bytes:
    """Return an Excel file with these sheets."""
    made = openpyxl.Workbook()
    made.remove(made.active)
    for name, rows in sheets:
        sheet = made.create_sheet(name)
        for row in rows:
            sheet.append(row)
    file = io.BytesIO()
    made.save(file)
    return file.getvalue()


LATE = datetime(2026, 5, 1, 23, 59, 50)
REACTOR = [
    ["time", None, "temperature", "pressure"],
    ["s", None, "°C", "bar"],
    *([i * 10, None, 20 + i / 2, 1] for i in range(ROWS)),
]


def test_a_workbook_reads_like_the_same_rows_in_a_csv(tmp_path: Path):
    """Given names, units, a gap and dates across midnight, the values are those of the cells."""
    rows = [list(row) for row in REACTOR]
    rows[12][2] = None
    info = [["Reactor", "B"], ["Volume", 2], ["Speed", 300], ["Run", 7], ["Valves", 4]]
    data = book(("Info", info), ("Data", rows))
    series, values, times = read(tmp_path, data)
    assert series["axis"]["unit"] == "s" and times[1] == 10_000
    assert [(c["name"], c["unit"]) for c in series["channels"]] == [
        ("temperature", "°C"),
        ("pressure", "bar"),
    ]
    assert values["temperature"][3] == 21.5 and np.isnan(values["temperature"][10])
    (tmp_path / "again").mkdir()
    notes = measure_series(tmp_path / "file", "", tmp_path / "again").values["notes"]
    assert notes == ["Only the sheet “Data” was read, not “Info”"]
    dated = [["Date", "x"], *([LATE + timedelta(seconds=i / 2), i] for i in range(ROWS))]
    (tmp_path / "dated").mkdir()
    series, _, times = read(tmp_path / "dated", book(("Sheet", dated)))
    assert series["axis"]["kind"] == "date" and times[-1] == 500 * (ROWS - 1)


def test_a_workbook_that_cannot_be_read_says_why(tmp_path: Path):
    """Given a workbook of texts, and one that is damaged, a person learns what is wrong."""
    for data, said in (
        (book(("A", [["name", "town"], ["Ann", "Kiel"]])), "one row for each moment"),
        (book(("A", REACTOR))[:-400], "ZIP|zip"),
    ):
        with pytest.raises(Unreadable, match=said):
            read(tmp_path, data)


async def test_workbooks_of_measurements_are_recordings_wherever_they_come_from(world: World):
    """Given workbooks of measurements and of texts, only the first are recordings."""
    texts = book(("A", [["text", "stars"], *([f"Good number {i}", 5] for i in range(ROWS))]))
    runs = {"runs/1.xlsx": book(("A", REACTOR)), "runs/2.xlsx": book(("A", REACTOR[:9]))}
    runs["noted/1.xlsx"] = book(("Info", [["Run", 7], ["By", "Ann"]]), ("Data", REACTOR))
    files = [
        {"name": n, "size": len(d), "start": base64.b64encode(d).decode()}
        for n, d in (runs | {"texts.xlsx": texts}).items()
    ]
    files.append({"name": "cut/1.xlsx", "size": 10**8, "start": files[0]["start"]})
    maya = await world.person("manager")
    found = await maya.post(f"/orgs/{world.org.id}/uploads/check", {"files": files})
    assert [(f["verdict"], f["modality"]) for f in found] == [
        ("new", "series"),
        ("new", "series"),
        ("new", "series"),
        ("unsupported", None),
        ("unsupported", None),
    ]
    dataset = await world.dataset()
    uri = await world.upload("runs.zip", zipped(runs))
    assert (await run(world, dataset, source="file", uri=uri))["created"] == 3
    await world.run_jobs()
    remote = await bucket(world, runs)
    assert (await run(world, remote, source="bucket", path="", pattern="*"))["created"] == 3
    await world.run_jobs()
    for each in (dataset, remote):
        items = (await world.items_of(each)).values()
        assert {(i.modality, i.state, i.error) for i in items} == {("series", "ready", None)}
