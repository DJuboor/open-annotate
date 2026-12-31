"""Training a detector on pictures that people labeled.

It starts from a model that knows everyday things, and looks at the pictures again and again, each
time cut, mirrored and lit another way. Every now and then the average of its last states answers
the pictures for checking, and the best state so far is kept. When it has not become better for a
while, it ends.
"""

import copy
import gc
import logging
import math
import time
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

import numpy as np
import torch
from torch import nn

from openannotate_ml import shapes
from openannotate_ml.detr import Answers, Detr
from openannotate_ml.losses import Target, loss_of
from openannotate_ml.pictures import Known, Pictures
from openannotate_ml.runtime import is_out_of_memory
from openannotate_ml.scores import Said, Score, rate
from openannotate_ml.trained import enlarge

log = logging.getLogger("openannotate_ml")
_BATCH = 8
_GROUPS = 5  # of queries: 13 as its authors have take twice the memory and learn hardly better
_RATE = 2e-4
_BACKBONE = 0.5  # of that rate, for the part that already knows how to see
_CLASSES = 10.0  # times that rate, for telling the new classes apart, which starts from nothing
_WARM = 50  # steps until the rate is reached
_LAST = 0.05  # of the rate, at the end
_AVERAGE = 0.99
_ROUNDS = 12
_PATIENCE = 3  # rounds without a better one
_LEAST_STEPS, _MOST_STEPS = 600, 20_000
_LEAST_SURE = 0.05  # OpenAnnotate asks for no less when it checks the model


class NotEnoughMemory(Exception):
    """Not even one picture at a time fits."""


@dataclass
class Data:
    """What there is to learn from. known has what is in each of the pictures."""

    pictures: Pictures
    known: Sequence[Known]
    learn: Sequence[int]
    check: Sequence[int]
    can_mirror: bool = True


@dataclass
class Best:
    """The best state so far."""

    score: Score
    state: dict[str, torch.Tensor] = field(repr=False)


Report = Callable[[int, int, Score | None], None]
"""Told how many steps are done, of how many at most, and the score when there is a new one."""


def steps_for(pictures: int) -> int:
    """Return how many batches to learn from: few pictures are looked at more often."""
    return min(_LEAST_STEPS + 5 * pictures // 4, _MOST_STEPS)


def fit(
    model: Detr,
    data: Data,
    device: torch.device,
    report: Report,
    should_stop: Callable[[], bool],
    steps: int | None = None,
) -> Score:
    """Train a model, leave it in its best state, and return how good that is.

    Raises:
        NotEnoughMemory: When the device cannot learn even from one picture at a time.
    """
    steps = steps or steps_for(len(data.learn))
    rounds = max(steps // _ROUNDS, 1)
    torch.manual_seed(1)
    model.keep_groups(_GROUPS)
    model.to(device).train()
    average = copy.deepcopy(model).eval()
    optimizer = _optimizer(model)
    curve = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda i: _rate_at(i, steps))
    parts = 1  # how many the batch is learned in, one after the other
    best: Best | None = None
    waited = 0
    batches = _batches(model, data)
    with ThreadPoolExecutor(1) as ahead:
        coming = ahead.submit(next, batches)
        for step in range(1, steps + 1):
            pictures, targets = coming.result()
            coming = ahead.submit(next, batches)
            while True:
                try:
                    _learn(model, pictures, targets, parts, device)
                    break
                except RuntimeError as error:
                    if not is_out_of_memory(error):
                        raise
                if parts >= len(pictures):
                    raise NotEnoughMemory
                parts *= 2
                log.warning("out of memory, learning from %d at a time", len(pictures) // parts)
                optimizer.zero_grad(set_to_none=True)
                _give_back(device)
            nn.utils.clip_grad_norm_(model.parameters(), 0.1)
            optimizer.step()
            optimizer.zero_grad(set_to_none=True)
            curve.step()
            keep = min(_AVERAGE, (1 + step) / (10 + step))
            with torch.no_grad():
                torch._foreach_lerp_([*average.parameters()], [*model.parameters()], 1 - keep)
            stopping = should_stop()
            if step % rounds and step < steps and not stopping:
                report(step, steps, None)
                continue
            score = evaluate(average, data, device)
            waited += 1
            if best is None or _goodness(score) > _goodness(best.score):
                state = {k: v.detach().cpu().clone() for k, v in average.state_dict().items()}
                best, waited = Best(score, state), 0
            report(step, steps, score)
            if stopping or waited >= _PATIENCE:
                break
    assert best is not None
    model.load_state_dict(best.state)
    model.keep_groups(1)
    model.cpu().eval()
    return best.score


def evaluate(model: Detr, data: Data, device: torch.device) -> Score:
    """Return how good a model is on the pictures for checking."""
    pairs = []
    for i in range(0, len(data.check), 2 * _BATCH):
        places = data.check[i : i + 2 * _BATCH]
        said = _kept(model.answer(data.pictures.whole(places, model.size).to(device)), model.size)
        size = model.size if model.has_masks else 0
        pairs += zip([data.known[p].truth(size) for p in places], said, strict=True)
    return rate(pairs, model.config.num_labels)


def _kept(answers: Answers, size: int) -> list[Said]:
    """Return what OpenAnnotate gets when it asks the model, so that both count the same."""
    found = []
    for said in answers.said():
        sure = np.flatnonzero(said.sureness >= _LEAST_SURE)
        masks = None
        if said.masks is not None:
            drawn = said.masks[sure]
            masks = np.zeros((len(sure), size, size), bool)
            for mask, small in zip(masks, drawn, strict=True):
                mask[:] = shapes.clean(enlarge(small, (size, size)))
            there = masks.any((1, 2))
            sure, masks = sure[there], masks[there]
        sureness = said.sureness[sure].astype(np.float64).round(4)
        found.append(Said(said.boxes[sure], said.classes[sure], sureness, masks))
    return found


def _goodness(score: Score) -> float:
    return score.ap50 + score.ap


def _learn(
    model: Detr,
    pictures: torch.Tensor,
    targets: Sequence[Target],
    parts: int,
    device: torch.device,
) -> None:
    """Work out in which direction one batch wants the model to change."""
    objects = sum(len(t.boxes) for t in targets)
    size = math.ceil(len(pictures) / parts)
    for i in range(0, len(pictures), size):
        some = [t.to(device) for t in targets[i : i + size]]
        layers = model.layers(pictures[i : i + size].to(device))
        loss_of(layers, some, _GROUPS, objects).backward()


def _batches(model: Detr, data: Data) -> Iterator[tuple[torch.Tensor, list[Target]]]:
    """Go through the pictures for learning in a new order each time, without an end."""
    dice = np.random.default_rng(1)
    classes, size = model.config.num_labels, model.size
    order: list[int] = []
    while True:
        while len(order) < _BATCH:
            order += dice.permutation(data.learn).tolist()
        now, order = order[:_BATCH], order[_BATCH:]
        yield data.pictures.varied(
            now,
            [data.known[i] for i in now],
            classes,
            size,
            dice,
            may_mirror=data.can_mirror,
            mask_size=model.mask_size,
        )


def _optimizer(model: Detr) -> torch.optim.Optimizer:
    kinds: dict[tuple[float, bool], list[nn.Parameter]] = {}
    for name, values in model.named_parameters():
        rate = 1.0
        if "backbone.backbone" in name:
            rate = _BACKBONE
        elif "class_embed" in name:
            rate = _CLASSES
        kinds.setdefault((rate, values.ndim > 1), []).append(values)
    return torch.optim.AdamW(
        [
            {
                "params": values,
                "lr": _RATE * rate,
                "weight_decay": 1e-4 if is_table else 0,
            }
            for (rate, is_table), values in kinds.items()
        ]
    )


def _rate_at(step: int, steps: int) -> float:
    """Return the share of the rate: up quickly, then down along half a wave."""
    wave = (1 + math.cos(math.pi * min(step / steps, 1))) / 2
    return min(1, (step + 1) / _WARM) * (_LAST + (1 - _LAST) * wave)


def _give_back(device: torch.device) -> None:
    gc.collect()
    if device.type == "cuda":
        torch.cuda.empty_cache()
    elif device.type == "mps":
        torch.mps.empty_cache()


class Clock:
    """Says how long something still takes, from how fast it was lately."""

    def __init__(self) -> None:
        self._marks: list[tuple[float, int]] = []

    def left(self, done: int, of: int) -> float | None:
        """Return the seconds that are left, or None as long as nobody knows."""
        self._marks = [*self._marks[-60:], (time.monotonic(), done)]
        (start, first), (now, last) = self._marks[0], self._marks[-1]
        return (now - start) / (last - first) * (of - done) if last - first >= 5 else None
