"""The heartbeat finder: where beats are, which are unlike the others, and who is offered them."""

from typing import Any

import numpy as np
import pytest
from sqlalchemy import update

from openannotate_server.db import session
from openannotate_server.finding import beats, heart
from openannotate_server.finding.beats import Signal
from openannotate_server.labels import LabelSchema
from openannotate_server.models import Item, Project
from tests.world import Person, World

SECONDS = 90
ODD = (20, 45, 80)


def moments(*names: str) -> list[dict[str, Any]]:
    """Return classes that mark moments, called like this."""
    shared = {"color": "#000000", "kinds": ["segment"], "moments": True}
    return [shared | {"id": f"c{i}", "name": name} for i, name in enumerate(names)]


def ecg(rate: float, odd: tuple[int, ...] = ()) -> tuple[np.ndarray, np.ndarray]:
    """Return an ECG in millivolts with breathing and noise, and the seconds of its R peaks.

    The beats with these numbers are early and wide and point down after a first wave, like those
    that begin in a ventricle.
    """
    chance = np.random.default_rng(3)
    at = 0.6 + np.cumsum(0.8 + 0.03 * chance.standard_normal(int(SECONDS / 0.8) - 3))
    at[list(odd)] -= 0.25
    t = np.arange(int(SECONDS * rate)) / rate
    x = 0.3 * np.sin(2 * np.pi * 0.25 * t) + 0.02 * chance.standard_normal(len(t))

    def wave(middle: float, height: float, width: float) -> np.ndarray:
        return height * np.exp(-(((t - middle) / width) ** 2) / 2)

    for i, r in enumerate(at):
        if i in odd:
            x += wave(r, 1.6, 0.03) + wave(r + 0.09, -0.9, 0.04)
        else:
            x += wave(r - 0.16, 0.12, 0.02) + wave(r, 1.2, 0.011) + wave(r + 0.03, -0.25, 0.01)
            x += wave(r + 0.27, 0.35, 0.05)  # the T wave, which is no beat
    return x, at


def off(found: beats.Beats, at: np.ndarray) -> np.ndarray:
    """Return how many milliseconds each beat is from the one that was found for it."""
    assert len(found.at) == len(at)
    return np.abs(found.at - 1000 * at)


@pytest.mark.parametrize("rate", [100, 360, 2000])
@pytest.mark.parametrize("way", [1, -1])
def test_every_beat_is_found_at_its_peak(rate: float, way: int):
    """Given an ECG at some rate, also upside down, each beat is found once and on the R peak."""
    x, at = ecg(rate)
    found = beats.find([Signal("MLII", way * x, rate)])
    assert off(found, at).max() <= max(8, 1000 / rate)


def test_the_channel_that_shows_beats_counts():
    """Given noise, a flat line, an electrode that falls off and a good lead, that one counts."""
    x, at = ecg(250)
    noise = np.random.default_rng(1).standard_normal(len(x))
    half = np.where(np.arange(len(x)) < len(x) / 2, x, np.nan)
    signals = [Signal("V1", noise, 250), Signal("V2", 0 * x, 250), Signal("V3", half, 250)]
    found = beats.find([*signals, Signal("II", x, 250)])
    assert found.channel == "II" and off(found, at).max() <= 8


def test_beats_unlike_the_others_are_the_least_sure():
    """Given three early and wide beats among normal ones, those three are the least sure."""
    x, at = ecg(360, ODD)
    found = beats.find([Signal("ECG", x, 360)])
    assert off(found, at).max() <= 25
    assert set(np.argsort(found.sure)[:3].tolist()) == set(ODD)


def test_what_is_no_ecg_has_no_beats():
    """Given brain waves and the hum of a machine, nothing is called a beat."""
    chance = np.random.default_rng(2)
    brain = np.convolve(chance.standard_normal(30_000), np.ones(12) / 12, "same")
    hum = np.sin(np.arange(30_000) / 4) + 0.1 * chance.standard_normal(30_000)
    found = beats.find([Signal("EEG Fpz-Cz", brain, 100), Signal("vibration", hum, 100)])
    assert not len(found.at) and found.channel is None


@pytest.mark.parametrize(
    ("names", "wanted"),
    [
        (["Premature ventricular contraction", "Normal beat"], "c1"),
        (["Beat", "Normal"], "c1"),
        (["R-peak"], "c0"),
        (["Fault", "Pressure drop"], None),
    ],
)
def test_which_class_beats_get(names: list[str], wanted: str | None):
    """Given the classes of a project, beats get the one for normal beats, or for every beat."""
    assert heart.class_for(LabelSchema.model_validate({"classes": moments(*names)})) == wanted


async def _project(world: World, *people: Person) -> Project:
    """Create a project with two ECGs, in which three beats are unlike the others."""
    x, _ = ecg(250, ODD)
    table = "time,II\n" + "".join(f"{i / 250},{v:.4f}\n" for i, v in enumerate(x))
    dataset = await world.dataset()
    await world.add_files(dataset, {"a.csv": table.encode(), "b.csv": table.encode()})
    async with session() as db:
        await db.execute(
            update(Item).where(Item.dataset_id == dataset.id).values(modality="series")
        )
        await db.commit()
    await world.run_jobs()
    schema = {"classes": moments("Premature beat", "Normal beat")}
    project = await world.project(*people, images=0, schema=schema)
    async with session() as db:
        (await db.get_one(Project, project.id)).modality = "series"
        await db.commit()
    for item in (await world.items_of(dataset)).values():
        await world.add_task(project, item.id)
    return project


async def test_the_open_recording_gets_its_beats(world: World):
    """Given an open ECG, one request finds its beats, the three that are unlike others first."""
    ada = await world.person("annotator")
    project = await _project(world, ada)
    task = (await ada.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    before = await ada.get(f"/tasks/{task}/find")
    assert before["finds"] == ["c1"] and before["state"] == "none"
    await ada.post(f"/tasks/{task}/find", expect=202)
    await world.run_jobs()
    after = await ada.get(f"/tasks/{task}/find")
    _, at = ecg(250, ODD)
    found = [label["data"]["start_ms"] for label in after["annotations"]]
    assert after["state"] == "done" and len(found) == len(at)
    assert sorted(found[:3]) == pytest.approx(1000 * at[list(ODD)], abs=25)


async def test_all_recordings_of_a_project(world: World):
    """Given a run over a project, each recording gets every beat, also those unlike the others."""
    owner = await world.person()
    project = await _project(world, owner)
    [here] = (await owner.get(f"/projects/{project.id}/models"))["models"]
    assert (here["does"], here["left"]) == (["Normal beat"], ["Premature beat"])
    body = {"model_connection_id": here["id"]}
    job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
    await world.run_jobs()
    result = (await owner.get(f"/jobs/{job['id']}"))["result"]
    _, at = ecg(250, ODD)
    assert (result["labeled"], result["labels"]) == (2, 2 * len(at))
