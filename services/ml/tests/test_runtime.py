"""Sharing the device: turns, memory, and models that come and go."""

import threading
import time
from types import SimpleNamespace

import pytest
import torch
from fastapi import HTTPException

from openannotate_ml import runtime as runtime_module
from openannotate_ml.registry import Model
from openannotate_ml.runtime import Line, Runtime, Together, is_run
from openannotate_ml.settings import Settings


def model(name, size_mb=1):
    return Model(name, "segment", "MIT", "a/b", "0" * 40, size_mb)


@pytest.fixture
def runtime():
    return Runtime(Settings(device="cpu"))


def test_threads_are_served_in_the_order_they_came():
    """Given one thread that asks again and again, others get their turn in between."""
    line, served = Line(), []

    def work(name, times):
        for _ in range(times):
            with line:
                served.append(name)
                time.sleep(0.01)

    long = threading.Thread(target=work, args=("video", 10))
    long.start()
    time.sleep(0.015)
    click = threading.Thread(target=work, args=("click", 1))
    click.start()
    long.join()
    click.join()
    assert served.index("click") <= 4


def test_people_go_before_runs():
    """Given five requests of a run that wait already, somebody who clicks is served next."""
    line, served = Line(), []

    def ask(name, of_a_run):
        is_run.set(of_a_run)
        with line:
            served.append(name)

    with line:
        threads = [threading.Thread(target=ask, args=("run", True)) for _ in range(5)]
        threads.append(threading.Thread(target=ask, args=("click", False)))
        for thread in threads:
            thread.start()
            time.sleep(0.01)
    for thread in threads:
        thread.join()
    assert served == ["click", *["run"] * 5]


class Waits:
    """Asks for things at the same time, and remembers what was computed at once."""

    def __init__(self, runtime, most=4, fits=lambda given: None):
        self.groups = []
        self._runtime = runtime
        self.together = Together(runtime, self.step, most, fits)

    def step(self, some):
        self.groups.append(some)
        return [one * 10 for one in some]

    def ask(self, *given, of_a_run=True):
        """Ask for each in a thread of its own while the device is busy."""
        made = {}

        def one(number):
            is_run.set(of_a_run)
            [made[number]] = self.together([number])

        with self._runtime.turn():
            threads = [threading.Thread(target=one, args=(number,)) for number in given]
            for thread in threads:
                thread.start()
                time.sleep(0.01)
        for thread in threads:
            thread.join()
        return made


def test_what_waits_is_computed_at_once(runtime):
    """Given ten requests that wait, they are computed four at a time, and each gets its own."""
    waits = Waits(runtime)
    assert waits.ask(*range(10)) == {n: n * 10 for n in range(10)}
    assert [len(group) for group in waits.groups] == [4, 4, 2]


def test_only_what_fits_is_computed_at_once(runtime):
    """Given pictures of two sizes, each group has one size."""
    waits = Waits(runtime, fits=lambda given: given % 2)
    waits.ask(1, 2, 3, 4, 5)
    assert waits.groups == [[1, 3, 5], [2, 4]]


def test_while_people_click_little_is_computed_at_once(runtime, monkeypatch):
    """Given somebody who clicked a moment ago, a run that takes 0.1 s each does one at a time."""
    waits = Waits(runtime)
    waits.together._seconds = 0.1
    monkeypatch.setattr(time, "monotonic", lambda: 1000.0)
    runtime.compute(lambda: None)  # the click
    with runtime.turn():
        group = threading.Thread(target=lambda: (is_run.set(True), waits.together([1, 2, 3])))
        group.start()
        time.sleep(0.02)
    group.join()
    assert waits.groups[0] == [1]


def test_fewer_are_computed_at_once_when_memory_runs_out(runtime):
    """Given room for two, four that wait are all answered, and later groups have two."""
    waits = Waits(runtime)
    step = waits.together._step

    def small(some):
        if len(some) > 2:
            raise torch.OutOfMemoryError("CUDA out of memory")
        return step(some)

    waits.together._step = small
    assert waits.ask(1, 2, 3, 4) == {1: 10, 2: 20, 3: 30, 4: 40}
    assert waits.groups == [[1, 2], [3, 4]]


def test_requests_share_a_model_and_take_turns_on_the_device(runtime):
    """Given ten requests for a model, it is loaded once, and computes for one at a time."""
    loads, inside, most = [], [], []
    runtime.register("a", model("a"), lambda folder, device: loads.append(1) or "loaded")

    def ask():
        def step():
            inside.append(1)
            most.append(len(inside))
            time.sleep(0.005)
            inside.pop()

        with runtime.use("a") as loaded:
            assert loaded == "loaded"
            runtime.compute(step)

    threads = [threading.Thread(target=ask) for _ in range(10)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(loads) == 1 and max(most) == 1


def test_the_model_that_was_idle_longest_makes_room(runtime, monkeypatch):
    """Given room for two models, loading a third unloads the least recently used one."""

    def free(device):
        return (2 - len(runtime.loaded())) * 1024**3 + 512 * 1024**2 + runtime_module._SPARE

    monkeypatch.setattr(runtime_module, "_free_memory", free)
    for name in "abc":
        runtime.register(name, model(name, size_mb=1024), lambda folder, device: object())
    for name in "aba":
        with runtime.use(name):
            pass
    with runtime.use("c"):
        assert runtime.loaded() == ["a", "c"]


def test_a_model_at_work_is_not_unloaded(runtime, monkeypatch):
    """Given no free memory, a model in use stays while another is loaded."""
    monkeypatch.setattr(runtime_module, "_free_memory", lambda device: 0)
    for name in "ab":
        runtime.register(name, model(name), lambda folder, device: object())
    with runtime.use("a"), runtime.use("b"):
        assert runtime.loaded() == ["a", "b"]


def test_a_card_that_shares_the_memory_has_what_the_system_can_give(monkeypatch):
    """Given a DGX Spark with its memory full of files, which its driver counts as used."""
    shared = SimpleNamespace(is_integrated=1)
    monkeypatch.setattr(torch.cuda, "get_device_properties", lambda device: shared)
    monkeypatch.setattr(torch.cuda, "mem_get_info", lambda device: (0, 128 * 1024**3))
    assert runtime_module._free_memory(torch.device("cuda")) > 0


def test_running_out_of_memory_frees_idle_models_and_tries_again(runtime):
    """Given a computation that does not fit, idle models go, and then it works."""
    runtime.register("idle", model("idle"), lambda folder, device: object())
    with runtime.use("idle"):
        pass

    def fits_alone():
        if runtime.loaded():
            raise torch.OutOfMemoryError("CUDA out of memory")
        return "done"

    assert runtime.compute(fits_alone) == "done"

    def never_fits():
        raise RuntimeError("MPS backend out of memory")

    with pytest.raises(HTTPException) as error:
        runtime.compute(never_fits)
    assert error.value.status_code == 503 and "smaller model" in error.value.detail


def test_quick_means_measured_quick(runtime):
    """Given a model that turns out to be slow, it is no longer called interactive."""
    runtime.register("a", model("a"), lambda folder, device: object())
    assert runtime.is_quick("a", expected=True)
    assert not runtime.is_quick("a", expected=False)
    with runtime.use("a"):
        runtime.compute(lambda: time.sleep(0.05))
    assert runtime.is_quick("a", expected=False)
    assert not runtime.is_quick("a", expected=True, within=0.01)
