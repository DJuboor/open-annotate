"""Calls of animals and machines: boxes in time and frequency, their tables and their recordings."""

import io
import struct
import wave
from typing import Any

import numpy as np
import pytest

from openannotate_server.labels import Segment
from openannotate_server.media.recorders import recorder_facts
from tests.formats_help import fitted, given, label, read, record, write
from tests.test_agreement import of, thing
from tests.test_media import processed
from tests.test_moving import packed
from tests.world import World

CALLS: dict[str, Any] = {
    "classes": [
        {
            "id": "robin",
            "name": "American Robin",
            "color": "#2563EB",
            "kinds": ["segment"],
            "bands": True,
            "attributes": [
                {"id": "faint", "name": "Faint", "type": "boolean"},
                {"id": "sure", "name": "Confidence", "type": "text"},
            ],
        },
        {"id": "rain", "name": "Rain", "color": "#F97316", "kinds": ["segment"]},
    ]
}
GUANO = (
    "GUANO|Version:1.0\nMake:Wildlife Acoustics, Inc.\nModel:SM4BAT\n"
    "Timestamp:2021-04-02 20:33:12-06:00\nLoc Position:49.1234 -117.5\nLoc Elevation:612\n"
)
AUDIOMOTH = (
    "Recorded at 05:32:00 27/04/2018 (UTC-4) by AudioMoth 243B1F075C7A3B2F at medium gain while "
    "battery was 4.1V and temperature was 11.2C."
)


def call(start: float, end: float, low: float, high: float, name: str = "call") -> dict:
    """Return a box in time and frequency."""
    data = {"start_ms": start, "end_ms": end, "low_hz": low, "high_hz": high}
    return thing("segment", data, "thing", name)


def test_boxes_in_time_and_frequency_share_an_area():
    """Given calls of a second and 2 kHz, each pair shares what paper and pencil say.

    Half of the time and half of the frequencies are a quarter of one box, and 1/7 of both.
    """
    first = call(0, 1000, 2000, 4000)
    assert of(first, call(0, 1000, 2000, 4000)) == 1
    assert of(first, call(500, 1500, 3000, 5000)) == pytest.approx(1 / 7)
    assert of(first, call(0, 1000, 5000, 7000)) == 0, "at the same time, one above the other"
    stretch = thing("segment", {"start_ms": 0, "end_ms": 500})
    assert of(first, stretch) == pytest.approx(0.5), "only the time, which is all it has"


def test_frequencies_belong_together_and_allow_parts_of_a_millisecond():
    """Given the call of a bat, its times stay exact. Half a band and one upside down are errors."""
    bat = Segment(start_ms=12.3456, end_ms=15, low_hz=25_000, high_hz=61_500.5)
    bat.check_for_media()
    assert (bat.start_ms, bat.end_ms) == (12.346, 15)
    with pytest.raises(ValueError, match="belong together"):
        Segment(start_ms=0, end_ms=1, low_hz=10)
    with pytest.raises(ValueError, match="not above the lowest"):
        Segment(start_ms=0, end_ms=1, low_hz=10, high_hz=10)
    with pytest.raises(ValueError, match="whole milliseconds"):
        Segment(start_ms=0.5, end_ms=2).check_for_media()


def test_tables_of_raven_come_back_with_the_same_numbers():
    """Given calls, the table has the columns that Raven wants first, and reading it gives all back.

    An attribute called Confidence gets a longer title, as it is no probability.
    """
    sure = {"attributes": {"faint": True, "sure": "not very"}}
    before = record(
        "audio",
        label(
            "segment", "robin", sure, start_ms=913.636, end_ms=2202.273, low_hz=4635.1, high_hz=7439
        ),
        label("segment", "robin", start_ms=1000, end_ms=2000, low_hz=2000, high_hz=4000.5),
        key="north/dawn 1.wav",
    )
    out = write("raven", CALLS, before, record("audio", key="quiet.wav"))
    assert out.files == ["north/dawn 1.Table.1.selections.txt", "quiet.Table.1.selections.txt"]
    first, row, _ = out.text(out.files[0]).splitlines()
    assert first.split("\t") == [
        *("Selection", "View", "Channel", "Begin Time (s)", "End Time (s)"),
        *("Low Freq (Hz)", "High Freq (Hz)", "Class", "Faint", "Confidence of the sound"),
    ]
    assert row.split("\t")[:7] == [
        *("1", "Spectrogram 1", "1", "0.913636", "2.202273", "4635.100", "7439.000"),
    ]
    assert len(out.text(out.files[1]).splitlines()) == 1
    [item, *_], _ = read("sound_events", out.zipped, "export.zip")
    assert item.key == "north/dawn 1"
    found = [(a, b) for a, b, _ in fitted(item, CALLS)]
    assert found == [(a, b) for a, b, _ in given(before, CALLS)]
    assert item.labels[0].attributes == {"Faint": "true", "Confidence": "not very"}


def test_what_has_no_frequencies_goes_from_the_lowest_to_the_highest():
    """Given rain in a recording, Raven gets the numbers that it cannot do without."""
    rain = record("audio", label("segment", "rain", start_ms=0, end_ms=500), key="a.wav")
    out = write("raven", CALLS, rain)
    assert out.text(out.files[0]).splitlines()[1].split("\t")[5:8] == [
        "0.000",
        "24000.000",
        "Rain",
    ]
    assert out.warnings == {
        "Wrote {n sounds} without frequencies from the lowest to the highest": 1
    }


def test_tables_of_sounds_have_frequencies_when_classes_do():
    """Given a box and a stretch, the row of the box has its frequencies and exact times."""
    both = record(
        "audio",
        label("segment", "robin", start_ms=1.5, end_ms=4.25, low_hz=2000, high_hz=4000),
        label("segment", "rain", start_ms=5, end_ms=500),
        key="a.wav",
    )
    out = write("sound_events", CALLS, both)
    assert out.text("train.tsv").splitlines() == [
        "filename\tonset\toffset\tevent_label\tlow_freq_hz\thigh_freq_hz",
        "a.wav\t0.001500\t0.004250\tAmerican Robin\t2000.000\t4000.000",
        "a.wav\t0.005\t0.500\tRain\t\t",
    ]
    [item], _ = read("sound_events", out.zipped, "export.zip")
    assert fitted(item, CALLS) == given(both, CALLS)


def test_labels_of_audacity_keep_frequencies():
    """Given a box and a stretch from Audacity, only the line below the box has frequencies."""
    text = "0.0125\t1.5\tRobin\n\\\t2000.5\t7500.0\n2\t3\tRain\n"
    [item], warnings = read("sound_events", text, "dawn.txt")
    robin, rain = item.labels
    assert robin.data == {"start_ms": 12.5, "end_ms": 1500, "low_hz": 2000.5, "high_hz": 7500}
    assert rain.data == {"start_ms": 2000, "end_ms": 3000} and not warnings


def test_birdnet_keeps_the_latin_name_and_marks_stretches():
    """Given tables of BirdNET, whose band is that of the model, sounds are stretches of time."""
    csv = (
        "Start (s),End (s),Scientific name,Common name,Confidence,File\n"
        "3.0,6.0,Haemorhous mexicanus,House Finch,0.8412,/data/dawn.wav\n"
    )
    raven = (
        "Selection\tView\tChannel\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\t"
        "Common Name\tSpecies Code\tConfidence\tBegin Path\tFile Offset (s)\n"
        "1\tSpectrogram 1\t1\t9.0\t12.0\t0\t15000\tRobin\tamerob\t0.5\t/data/dawn.wav\t9.0\n"
    )
    files = {"dawn.BirdNET.results.csv": csv, "dawn.BirdNET.selection.table.txt": raven}
    [item], _ = read("sound_events", packed(files), "birds.zip")
    finch, robin = item.labels
    assert finch.attributes == {"Scientific name": "Haemorhous mexicanus"}
    assert "low_hz" not in robin.data and robin.confidence == 0.5


def recording(rate: int, samples: np.ndarray, *parts: tuple[bytes, bytes]) -> bytes:
    """Return a WAV file with parts of its own after the sound."""
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setparams((samples.ndim, 2, rate, 0, "NONE", ""))
        file.writeframes(samples.T.astype("<i2").tobytes())
    data = out.getvalue()
    for name, content in parts:
        data += name + struct.pack("<I", len(content)) + content + b"\0" * (len(content) % 2)
    return data[:4] + struct.pack("<I", len(data) - 8) + data[8:]


def test_recorders_say_when_and_where(tmp_path):
    """Given what Wildlife Acoustics and AudioMoth write, both give the time, and one the place."""
    comment = AUDIOMOTH.encode() + b"\0"
    listed = b"INFOICMT" + struct.pack("<I", len(comment)) + comment
    found = []
    for part in ((b"guan", GUANO.encode()), (b"LIST", listed), (b"guan", b"Loc Position:x")):
        path = tmp_path / "a.wav"
        path.write_bytes(recording(8000, np.zeros(10), part))
        found.append(recorder_facts(path))
    assert found[0] == {
        "maker": "Wildlife Acoustics, Inc.",
        "model": "SM4BAT",
        "taken_at": "2021-04-02T20:33:12-06:00",
        "latitude": 49.1234,
        "longitude": -117.5,
        "altitude_m": 612,
    }
    assert found[1:] == [{"taken_at": "2018-04-27T05:32:00-04:00", "model": "AudioMoth"}, {}]


async def test_a_spectrogram_gets_the_samples_of_the_file(world: World):
    """Given two channels at 256,000 samples a second, pieces are exact, and silent after the end.

    Who was not given the task cannot listen, and too much at once is refused.
    """
    steps = np.stack([np.arange(5120), -np.arange(5120)])
    data = recording(256_000, steps, (b"guan", GUANO.encode()))
    item = (await processed(world, {"bat.wav": data}))["bat.wav"]
    assert (item.meta["taken_at"], item.meta["latitude"]) == ("2021-04-02T20:33:12-06:00", 49.1234)
    project = await world.project(schema=CALLS, images=0)
    task = await world.add_task(project, item.id)
    viewer = await world.person("viewer")
    path = f"/api/v1/tasks/{task.id}/sound"
    asked = {"start": 1000, "length": 4, "count": 3, "every": 2060, "channel": 0}
    answer = await viewer.client.get(path, params=asked)
    assert answer.status_code == 200, answer.text
    assert answer.headers["x-sample-rate"] == "256000"
    scale = float(answer.headers["x-loudest"])
    found = np.frombuffer(answer.content, "<i2") * scale * 32_768 / 32_767
    assert np.abs(found - [1000, 1001, 1002, 1003, 3060, 3061, 3062, 3063, 0, 0, 0, 0]).max() < 1
    stranger = await world.person("annotator")
    assert (await stranger.client.get(path)).status_code == 404
    too_much = {"length": 1 << 22, "count": 2, "every": 1 << 22}
    assert (await viewer.client.get(path, params=too_much)).json()["code"] == "too_long"
