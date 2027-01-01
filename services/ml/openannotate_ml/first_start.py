"""What a server says about itself on GET /healthz: what it runs on, and what it downloads.

It answers while it downloads, so that whoever waits sees how far it is. Everything is there
before it counts as ready: a first request that fetches gigabytes would run into a time limit.
"""

import contextlib
import logging
import platform
import subprocess
import threading
import time
from collections.abc import Iterable
from typing import Any

import torch

from openannotate_ml.registry import Model
from openannotate_ml.settings import Settings

log = logging.getLogger("openannotate_ml")
_AGAIN = 60  # seconds until what could not be downloaded is tried again


def card(device: torch.device) -> dict[str, Any] | None:
    """Return the name of the graphics card and its memory, if it has its own.

    Raises:
        SystemExit: If the settings ask for an NVIDIA card that cannot be used. The processor would
            be many times slower, and nobody would know why.
    """
    if device.type == "cuda":
        if not torch.cuda.is_available():
            raise SystemExit(
                "OA_ML_DEVICE asks for an NVIDIA card, and none can be used here. It needs driver "
                "580 or later, and in Docker the NVIDIA Container Toolkit."
            )
        about = torch.cuda.get_device_properties(device)
        return {"name": about.name, "memory_gb": round(about.total_memory / 1024**3)}
    if device.type == "mps":
        asked = ["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"]
        name = subprocess.run(asked, capture_output=True, text=True).stdout.strip()  # noqa: S603
        return {"name": name or platform.machine(), "memory_gb": None}
    return None


class Downloads:
    """Fetches the files of models in the background, and knows how far that is."""

    def __init__(self, models: Iterable[Model], settings: Settings) -> None:
        self._settings = settings
        self._models = [m for m in models if not m.is_installed(settings)]
        self._problem: str | None = None
        if self._models and not settings.offline:
            threading.Thread(target=self._run, name="downloads", daemon=True).start()

    def _run(self) -> None:
        while missing := [m for m in self._models if not m.is_installed(self._settings)]:
            problem = None
            for model in missing:
                try:
                    model.download(self._settings)
                except Exception as error:  # the library raises many kinds
                    log.warning("could not download %s: %s", model.name, error)
                    problem = f"{model.name} could not be downloaded from {model.source}"
            self._problem = problem
            if problem:
                time.sleep(_AGAIN)
        log.info("all models are here")

    def state(self) -> dict[str, Any] | None:
        """Return how much is here and what went wrong, or None when nothing is missing."""
        if self._settings.offline or all(m.is_installed(self._settings) for m in self._models):
            return None
        total = sum(m.size_mb for m in self._models)
        done = sum(map(self._size, self._models)) // 1000**2
        return {"done_mb": min(done, total), "total_mb": total, "problem": self._problem}

    def _size(self, model: Model) -> int:
        """Return the bytes that are here, with those of files that are not complete yet."""
        size = 0
        for file in model.folder(self._settings).rglob("*"):
            with contextlib.suppress(FileNotFoundError):  # it was moved to its place meanwhile
                size += file.stat().st_size
        return size
