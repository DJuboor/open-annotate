"""One training, in a process of its own: `python -m openannotate_ml.train FOLDER`.

trainings.py starts it. The folder has request.json; status.json says how far it is, and at the
end the model is there. A file named `stop` asks it to finish with the best it has.
"""

import fcntl
import gc
import json
import logging
import math
import os
import re
import sys
import time
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, TextIO

import cv2
import numpy as np
import torch
import transformers
from fastapi import HTTPException
from transformers import AutoConfig

from openannotate_ml import shapes
from openannotate_ml.detr import Detr
from openannotate_ml.files import Files
from openannotate_ml.pictures import Known, Pictures
from openannotate_ml.protocol import (
    LearnedClass,
    PredictedLabel,
    Score,
    TrainExample,
    Training,
    TrainingRound,
    TrainRequest,
)
from openannotate_ml.registry import Model, models_in_use
from openannotate_ml.scores import Score as Rating
from openannotate_ml.settings import Settings
from openannotate_ml.trained import ABOUT, About, pack
from openannotate_ml.trainer import Clock, Data, NotEnoughMemory, fit

log = logging.getLogger("openannotate_ml")
REQUEST, STATUS, STOP = "request.json", "status.json", "stop"
_PIXELS, _READ = "pictures.u8", "read.json"
_ROOM = 5 / 4  # how much larger than the model needs them pictures are kept, to cut parts out
_TINY = 20  # pixels: smaller objects than that are hard to find
_LARGEST = 1.5  # times the usual size of a picture: at twice, learning takes too long
_NOTHING_YET = "It was stopped before it had learned anything."
_SIDES = re.compile(r"\b(left|right)\b", re.IGNORECASE)


class Failed(Exception):
    """It cannot go on. The message tells a person what to do."""


class Told:
    """status.json, which is always whole for whoever reads it."""

    def __init__(self, folder: Path, now: Training) -> None:
        self._path, self.now = folder / STATUS, now

    def say(self, **changes: Any) -> None:
        """Change what it says."""
        self.now = self.now.model_copy(update=changes)
        write(self._path, self.now.model_dump_json())


def write(path: Path, text: str) -> None:
    """Write a file so that nobody ever reads half of it."""
    part = path.with_suffix(".part")
    part.write_text(text, encoding="utf-8")
    part.replace(path)


def main() -> None:
    """Train what the folder asks for."""
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stderr)
    transformers.logging.set_verbosity_error()
    transformers.logging.disable_progress_bar()
    os.nice(10)  # people who label come first
    folder = Path(sys.argv[1])
    settings = Settings.from_env()
    if settings.device == "cpu":
        torch.set_num_threads(max(torch.get_num_threads() // 2, 1))
    request = TrainRequest.model_validate_json((folder / REQUEST).read_text(encoding="utf-8"))
    told = Told(folder, Training(id=request.id, state="fetching", device=settings.device))
    try:
        run(folder, request, settings, told)
    except Failed as error:
        told.say(state="failed", problem=str(error), seconds_left=None)
    except NotEnoughMemory:
        told.say(
            state="failed",
            seconds_left=None,
            problem="The model server has too little memory to train. Close other programs there, "
            "or set OA_ML_TRAIN to a smaller model.",
        )


def run(folder: Path, request: TrainRequest, settings: Settings, told: Told) -> None:
    """Fetch the pictures, train, and leave a model in the folder."""
    server = os.getppid()

    def should_stop() -> bool:
        if os.getppid() != server:
            sys.exit("The server is gone. It starts this again when it is back.")
        return (folder / STOP).exists()

    base = _base(settings, outlines=request.outlines)
    told.say(base=base.name)
    source = _fetched(base, settings)
    known = [_known(e, request) for e in request.examples]
    size = _size_for(source, known)
    pictures, good = _pictures(folder, request.examples, size, settings, told, should_stop)
    learn = [i for i in good if not request.examples[i].checking]
    check = [i for i in good if request.examples[i].checking]
    if not learn or not check:
        raise Failed("Hardly any picture could be read. The log of the model server says why.")
    turn = _wait_for_turn(folder.parent, told, should_stop)
    model = Detr.load(source)
    if size != model.size:
        model.look_at(size)
        log.info("looking at pictures of %d pixels, because the objects are small", size)
    model.learn_classes([c.name for c in request.classes])
    can_mirror = not any(_SIDES.search(c.name) for c in request.classes)
    clock, started = Clock(), time.monotonic()

    def report(step: int, steps: int, rating: Rating | None) -> None:
        changes: dict[str, Any] = {
            "progress": step / steps,
            "seconds_left": clock.left(step, steps),
            "seconds": time.monotonic() - started,
        }
        if rating is not None:
            changes["rounds"] = [
                *told.now.rounds,
                TrainingRound(pictures=step * 8, ap50=rating.ap50),
            ]
            if told.now.score is None or rating.ap50 + rating.ap > _goodness(told.now.score):
                changes["score"] = _score(rating, request)
            log.info("step %d of %d: mAP50 %.3f, mAP %.3f", step, steps, rating.ap50, rating.ap)
        told.say(**changes)

    told.say(state="training", progress=0, seconds_left=None, rounds=[], score=None)
    data = Data(pictures, known, learn, check, can_mirror)
    rating = fit(model, data, torch.device(settings.device), report, should_stop)
    told.say(state="packing", progress=1, seconds_left=None)
    about = About(
        id=request.id,
        name=request.name,
        classes=request.classes,
        outlines=model.has_masks,
        score=_score(rating, request),
    )
    model.model.save_pretrained(folder)
    pack(folder, model, about, len(learn))
    write(folder / ABOUT, about.model_dump_json())
    told.say(state="done", score=about.score, seconds=time.monotonic() - started)
    turn.close()


def _wait_for_turn(folder: Path, told: Told, should_stop: Callable[[], bool]) -> TextIO:
    """Wait until no other training computes. The others wait until the file is closed."""
    turn = (folder / "turn").open("w")
    told.say(state="waiting", progress=0, seconds_left=None)
    while True:
        try:
            fcntl.flock(turn, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if should_stop():
                raise Failed(_NOTHING_YET) from None
            time.sleep(1)
        else:
            return turn


def _base(settings: Settings, *, outlines: bool) -> Model:
    models = models_in_use(settings)
    base = models.get("train_outlines" if outlines else "train")
    if base is None:
        raise Failed("Training is switched off on the model server.")
    return base


def _fetched(model: Model, settings: Settings) -> Path:
    if model.is_installed(settings):
        return model.folder(settings)
    if settings.offline:
        raise Failed(
            f"{model.name}, which training starts from, is not on the model server, and it may "
            "not download it. Run `openannotate-ml download` where there is internet access."
        )
    return model.download(settings)


def _size_for(source: Path, known: Sequence[Known]) -> int:
    """Return how large pictures have to be so that most objects are not tiny."""
    config = AutoConfig.from_pretrained(source).backbone_config
    usual, step = config.image_size, config.patch_size * config.num_windows
    boxes = np.concatenate([k.boxes for k in known])
    if not len(boxes):
        return usual
    side = float(np.median(np.sqrt((boxes[:, 2:] - boxes[:, :2]).prod(1))))
    times = min(max(_TINY / max(side * usual, 1e-6), 1), _LARGEST)
    return max(usual, math.floor(usual * times / step) * step)


# --- Pictures and what is in them ----------------------------------------------------------


def _pictures(
    folder: Path,
    examples: Sequence[TrainExample],
    size: int,
    settings: Settings,
    told: Told,
    should_stop: Callable[[], bool],
) -> tuple[Pictures, list[int]]:
    """Fetch the pictures, and return which could be read. After a restart they are still there."""
    looked_at, size = size, round(size * _ROOM)
    path, done = folder / _PIXELS, folder / _READ
    if done.exists():
        return Pictures(path, len(examples), size, keep=True), json.loads(done.read_text())
    needed = len(examples) * size * size * 3
    free = os.statvfs(folder)
    if needed > free.f_bavail * free.f_frsize:
        raise Failed(
            f"The pictures need {needed / 1e9:.0f} GB while training, and the disk of the model "
            "server has less than that."
        )
    pictures = Pictures(path, len(examples), size)
    files, clock = Files(settings.allowed_hosts), Clock()
    problems: list[str] = []

    def fetch(place: int) -> int | None:
        item, checking = examples[place].item, examples[place].checking
        try:
            # Those for checking are read as they are when somebody asks the model about them.
            is_known = item.width and item.height and item.url and not checking
            picture = files.image_at(item.url, at_least=size) if is_known else files.image(item)
        except HTTPException as error:
            problems.append(str(error.detail))
            return None
        pictures.put(place, picture, looked_at if checking else None)
        return place

    good = []
    with ThreadPoolExecutor(8) as threads:
        for i, place in enumerate(threads.map(fetch, range(len(examples))), 1):
            if place is not None:
                good.append(place)
            if i % 20 == 0:
                left = clock.left(i, len(examples))
                told.say(progress=i / len(examples), seconds_left=left, skipped=i - len(good))
                if should_stop():
                    threads.shutdown(cancel_futures=True)
                    raise Failed(_NOTHING_YET)
    if not good:
        raise Failed(f"No picture could be read. {problems[0]}")
    for problem in dict.fromkeys(problems):
        log.warning("a picture is left out: %s", problem)
    told.say(skipped=len(examples) - len(good))
    write(done, json.dumps(good))
    gc.collect()
    return pictures, good


def _known(example: TrainExample, request: TrainRequest) -> Known:
    """Turn labels in pixels of the original into shares of the picture."""
    number = {c.id: i for i, c in enumerate(request.classes)}
    item = example.item
    if not item.width or not item.height:
        raise Failed("Every picture needs its width and height.")
    size = np.array([item.width, item.height], np.float64)

    def read(labels: Sequence[PredictedLabel]) -> tuple[np.ndarray, np.ndarray, list]:
        some = [label for label in labels if label.class_id in number]
        rings = [[r / size for r in _rings(label)] for label in some]
        boxes = [np.concatenate([_low(r), _high(r)]) for r in rings]
        classes = np.array([number[label.class_id] for label in some], np.int64)
        return classes, np.array(boxes).reshape(-1, 4).clip(0, 1), rings

    classes, boxes, rings = read(example.labels)
    crowd_classes, crowds, crowd_rings = read(example.crowds)
    unsure = np.array([number[c] for c in example.unsure if c in number], np.int64)
    return Known(classes, boxes, crowds, crowd_classes, unsure, rings, crowd_rings)


def _low(rings: Sequence[np.ndarray]) -> np.ndarray:
    return np.concatenate(rings).min(0)


def _high(rings: Sequence[np.ndarray]) -> np.ndarray:
    return np.concatenate(rings).max(0)


def _rings(label: PredictedLabel) -> list[np.ndarray]:
    """Return the outline of a label in pixels: a box, polygon or mask."""
    data = label.data
    if label.kind == "polygon":
        return [np.array(ring, np.float64) for ring in data["rings"]]
    if label.kind == "mask":
        bitmap = shapes.from_mask(data)
        found, _ = cv2.findContours(bitmap, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
        return [ring[:, 0].astype(np.float64) + 0.5 for ring in found]
    if label.kind != "bbox":
        raise Failed(
            f"It can learn boxes, polygons and masks, but not labels of kind {label.kind}."
        )
    x, y, w, h = (data[name] for name in "xywh")
    corners = np.array([[x, y], [x + w, y], [x + w, y + h], [x, y + h]], np.float64)
    if not (angle := math.radians(data.get("r") or 0)):
        return [corners]
    turn = np.array([[math.cos(angle), math.sin(angle)], [-math.sin(angle), math.cos(angle)]])
    middle = np.array([x + w / 2, y + h / 2])
    return [(corners - middle) @ turn + middle]


# --- Scores --------------------------------------------------------------------------------


def _goodness(score: Score) -> float:
    return score.ap50 + score.ap


def _score(rating: Rating, request: TrainRequest) -> Score:
    return Score(
        found=rating.found,
        right=rating.right,
        min_confidence=rating.sureness,
        ap50=rating.ap50,
        ap=rating.ap,
        classes=[
            LearnedClass(
                class_id=hint.id,
                objects=c.objects,
                found=c.found,
                right=c.right,
                ap50=c.ap50,
                ap=c.ap,
            )
            for hint, c in zip(request.classes, rating.classes, strict=True)
        ],
    )


if __name__ == "__main__":
    main()
