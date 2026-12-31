"""Sharing the device: turns, memory, and models that come and go."""

import threading
import time

import pytest
import torch
from fastapi import HTTPException

from openannotate_ml import runtime as runtime_module
from openannotate_ml.registry import Model
from openannotate_ml.runtime import Line, Runtime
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


def test_one_model_serves_one_request_at_a_time(runtime):
    """Given ten requests for a model, it is loaded once and never used by two at once."""
    loads, inside, most = [], [], []
    runtime.register("a", model("a"), lambda folder, device: loads.append(1) or "loaded")

    def ask():
        with runtime.use("a") as loaded:
            assert loaded == "loaded"
            inside.append(1)
            most.append(len(inside))
            time.sleep(0.005)
            inside.pop()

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
