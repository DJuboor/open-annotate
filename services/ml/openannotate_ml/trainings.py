"""The trainings of a model server, each in a process of its own (train.py).

They fetch their pictures at once, because the links stop working after a while, and then compute
one after the other. What there is to know about them is in their folders, so nothing is lost when
the server ends. A training that was not finished then starts again, with the pictures it has.
"""

import atexit
import logging
import shutil
import subprocess
import sys
import threading
from pathlib import Path

from fastapi import HTTPException

from openannotate_ml.protocol import Training, TrainRequest
from openannotate_ml.settings import Settings
from openannotate_ml.train import REQUEST, STATUS, STOP, write
from openannotate_ml.trained import ABOUT, About, folder_of_all

log = logging.getLogger("openannotate_ml")
_LOG, _STARTS = "log.txt", "starts"
_MOST_STARTS = 3
PROGRAM = ["-m", "openannotate_ml.train"]
_KEPT = {ABOUT, STATUS, "config.json", "model.safetensors", "model.zip"}


class Trainings:
    """Starts trainings, and knows the models they made."""

    def __init__(self, settings: Settings, device: str) -> None:
        self._settings, self._device = settings, device
        self._folder = folder_of_all(settings)
        self._changing = threading.RLock()
        self._running: dict[str, subprocess.Popen] = {}
        self._closed = False
        self._models: dict[str, About] = {}
        atexit.register(self.close)
        unfinished = [f.parent for f in self._folder.glob(f"*/{REQUEST}")]
        for folder in sorted(unfinished, key=lambda f: f.stat().st_mtime):
            self._run(folder)

    def start(self, request: TrainRequest) -> Training:
        """Have a model trained, as soon as no other one is."""
        parts = {e.checking for e in request.examples}
        if parts != {True, False}:
            raise HTTPException(
                422,
                "Give pictures to learn from, and others with `checking` to see how good it is.",
            )
        folder = self._folder / request.id
        with self._changing:
            if not folder.exists():
                folder.mkdir(parents=True)
                write(folder / STATUS, Training(id=request.id, state="fetching").model_dump_json())
                write(folder / REQUEST, request.model_dump_json())
                self._run(folder)
        return self.status(request.id)

    def status(self, id_: str) -> Training:
        """Return how far a training is."""
        path = self._folder_of(id_) / STATUS
        return Training.model_validate_json(path.read_text(encoding="utf-8"))

    def stop(self, id_: str) -> Training:
        """Have a training end with the best it has so far."""
        folder = self._folder_of(id_)
        if (folder / REQUEST).exists():
            (folder / STOP).touch()
        return self.status(id_)

    def delete(self, id_: str) -> None:
        """Remove a model, or a training with all it has so far."""
        folder = self._folder_of(id_)
        with self._changing:
            running = self._running.pop(id_, None)
            self._models.pop(id_, None)
        if running:
            running.kill()
            running.wait()
        shutil.rmtree(folder, ignore_errors=True)

    def models(self) -> list[About]:
        """List the models that are ready, the newest last."""
        ready = sorted(self._folder.glob(f"*/{ABOUT}"), key=lambda f: f.stat().st_mtime)
        for path in ready:
            if path.parent.name not in self._models:
                about = About.model_validate_json(path.read_text(encoding="utf-8"))
                self._models[path.parent.name] = about
        return [self._models[path.parent.name] for path in ready]

    def model(self, id_: str) -> About:
        """Return one of the models that are ready."""
        for about in self.models():
            if about.id == id_:
                return about
        raise HTTPException(404, "This model is not on the model server any more. Train it again.")

    def folder(self, id_: str) -> Path:
        """Return where the files of a model are."""
        return self._folder / self.model(id_).id

    def _folder_of(self, id_: str) -> Path:
        # Only names that are there, so an id can never point elsewhere.
        for folder in self._folder.glob("*"):
            if folder.name == id_ and (folder / STATUS).exists():
                return folder
        raise HTTPException(404, "The model server does not know this training any more.")

    # --- Their processes ---------------------------------------------------------------------

    def close(self) -> None:
        """End what is running. It starts again with the server."""
        with self._changing:
            self._closed = True
            for process in self._running.values():
                process.kill()

    def _run(self, folder: Path) -> None:
        counter = folder / _STARTS
        starts = 1 + (len(counter.read_text()) if counter.exists() else 0)
        if starts > _MOST_STARTS:
            self._fail(
                folder,
                "The model server ended several times while this was training. It may have too "
                "little memory.",
            )
            return
        counter.write_text("x" * starts)
        process = self._running[folder.name] = self._start(folder)
        threading.Thread(target=self._watch, args=(folder, process), daemon=True).start()

    def _watch(self, folder: Path, process: subprocess.Popen) -> None:
        process.wait()
        with self._changing:
            # It is not there any more when it was deleted.
            if not self._closed and self._running.pop(folder.name, None):
                self._tidy(folder)

    def _start(self, folder: Path) -> subprocess.Popen:
        environment = self._settings.as_env() | {"OA_ML_DEVICE": self._device}
        with (folder / _LOG).open("w") as output:
            return subprocess.Popen(  # noqa: S603
                [sys.executable, *PROGRAM, str(folder)],
                env=environment,
                stdout=output,
                stderr=output,
                stdin=subprocess.DEVNULL,
            )

    def _tidy(self, folder: Path) -> None:
        """Keep only the model, or why there is none."""
        said = (folder / _LOG).read_text(errors="replace").strip()
        state = self.status(folder.name).state
        for line in said.splitlines()[-30:]:
            log.info("training %s: %s", folder.name, line)
        if state not in ("done", "failed"):
            last = said.splitlines()[-1] if said else "it was ended from outside"
            self._fail(folder, f"The training broke off: {last}")
            return
        for file in folder.iterdir():
            if file.name not in _KEPT:
                file.unlink()

    def _fail(self, folder: Path, problem: str) -> None:
        now = self.status(folder.name)
        changes = {"state": "failed", "problem": problem, "seconds_left": None}
        write(folder / STATUS, now.model_copy(update=changes).model_dump_json())
        for file in folder.iterdir():
            if file.name != STATUS:
                file.unlink()
