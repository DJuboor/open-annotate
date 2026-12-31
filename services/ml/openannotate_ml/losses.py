"""What RF-DETR is trained to make small.

The loss is that of its authors: every object is given to the prediction that fits it best, in each
of the groups of queries that exist only while training. That prediction is pulled toward the
object, and all others toward "nothing here". Written out here, because of the second part: where
nobody said that everything is marked, a prediction beyond the labels is not a mistake. Those are
the classes in Target.unsure, and the regions in Target.ignored, such as a crowd.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import lap
import numpy as np
import torch
from numpy.typing import NDArray
from torch import Tensor
from torch.nn import functional

Array = NDArray[Any]
_CLASS, _BOX, _OVERLAP = 2.0, 5.0, 2.0  # how much each counts when predictions are given out
_WITH_MASKS = 5.0  # how much more classes count while outlines are learned too
_OUTLINE = 5.0
_MASK_POINTS = 1024  # where outlines are compared, out of three times as many
_ROUGH_POINTS = 384  # the same, to find out which prediction fits an object


@dataclass
class Target:
    """What is in a picture. Boxes are center x, center y, width and height, from 0 to 1."""

    classes: Tensor  # n
    boxes: Tensor  # n, 4
    ignored: Tensor  # m, 4: regions in which nothing of a class counts as wrong
    ignored_classes: Tensor  # m
    unsure: Tensor  # c: whether a class can be there without being marked
    masks: Tensor | None = None  # n, h, w

    def to(self, device: torch.device) -> "Target":
        """Return it on another device."""
        parts = {name: getattr(self, name) for name in self.__dataclass_fields__}
        return Target(**{n: t if t is None else t.to(device) for n, t in parts.items()})


@dataclass
class Layer:
    """What one layer of the model predicts. The first dimension is the picture."""

    logits: Tensor  # b, q, c
    boxes: Tensor  # b, q, 4
    masks: Tensor | None = None  # b, q, h, w


def corners(boxes: Tensor) -> Tensor:
    """Turn center and size into the left, top, right and bottom edges."""
    center, size = boxes[..., :2], boxes[..., 2:]
    return torch.cat([center - size / 2, center + size / 2], -1)


def _overlap(a: Tensor, b: Tensor) -> tuple[Tensor, Tensor]:
    """Return IoU and generalized IoU of boxes that are given as edges and broadcast."""
    inside = (torch.minimum(a[..., 2:], b[..., 2:]) - torch.maximum(a[..., :2], b[..., :2])).clamp(
        min=0
    )
    both = inside.prod(-1)
    area = (a[..., 2:] - a[..., :2]).prod(-1) + (b[..., 2:] - b[..., :2]).prod(-1) - both
    around = torch.maximum(a[..., 2:], b[..., 2:]) - torch.minimum(a[..., :2], b[..., :2])
    hull = around.clamp(min=0).prod(-1).clamp(min=1e-9)
    iou = both / area.clamp(min=1e-9)
    return iou, iou - (hull - area) / hull


def loss_of(
    layers: Sequence[Layer], targets: Sequence[Target], groups: int, objects: int
) -> Tensor:
    """Return the loss of all layers over a batch, or a part of one with that many objects."""
    places = _give_out([[_costs(x, i, t) for i, t in enumerate(targets)] for x in layers], groups)
    pairs = zip(layers, places, strict=True)
    return torch.stack([_of_layer(x, targets, given) for x, given in pairs]).sum() / (
        max(objects, 1) * groups
    )


def _of_layer(
    layer: Layer, targets: Sequence[Target], places: list[tuple[Tensor, Tensor]]
) -> Tensor:
    pictures = torch.cat([torch.full_like(q, i) for i, (q, _) in enumerate(places)])
    queries = torch.cat([q for q, _ in places])
    labels = torch.cat([t.classes[o] for t, (_, o) in zip(targets, places, strict=True)])
    wanted = torch.cat([t.boxes[o] for t, (_, o) in zip(targets, places, strict=True)])
    boxes = layer.boxes[pictures, queries]
    iou, giou = _overlap(corners(boxes), corners(wanted))
    where = 5 * functional.l1_loss(boxes, wanted, reduction="sum") + 2 * (1 - giou).sum()
    classes = _classes(layer, targets, (pictures, queries, labels), iou.detach())
    if layer.masks is None:
        return classes + where
    given = zip(targets, places, strict=True)
    outlines = torch.cat([t.masks[o] for t, (_, o) in given if t.masks is not None])
    drawn = _outlines(layer.masks[pictures, queries], outlines) if len(queries) else 0
    return _WITH_MASKS * classes + where + _OUTLINE * drawn


@torch.no_grad()
def _costs(layer: Layer, picture: int, target: Target) -> Tensor:
    """Return how badly each query fits each object of a picture."""
    sure = layer.logits[picture].sigmoid()[:, target.classes]
    present = 0.25 * (1 - sure) ** 2 * -(sure + 1e-8).log()
    absent = 0.75 * sure**2 * -(1 - sure + 1e-8).log()
    boxes = layer.boxes[picture]
    far = (boxes[:, None] - target.boxes[None]).abs().sum(-1)
    _, giou = _overlap(corners(boxes)[:, None], corners(target.boxes)[None])
    cost = _CLASS * (present - absent) + _BOX * far - _OVERLAP * giou
    if layer.masks is not None and target.masks is not None and len(target.masks):
        cost = cost + _OUTLINE * _far_outlines(layer.masks[picture], target.masks)
    return cost


def _far_outlines(masks: Tensor, wanted: Tensor) -> Tensor:
    """Return how badly each mask fits each outline, looked at in the same places."""
    points = torch.rand(1, _ROUGH_POINTS, 1, 2, device=masks.device) * 2 - 1
    said = functional.grid_sample(masks[None].float(), points, align_corners=False)[0, :, :, 0]
    truth = functional.grid_sample(
        wanted[None].float(), points, mode="nearest", align_corners=False
    )[0, :, :, 0]
    # softplus(-x) is the cost of x where the object is, softplus(x) where it is not.
    bits = functional.softplus(-said) @ truth.T + functional.softplus(said) @ (1 - truth).T
    sure = said.sigmoid()
    dice = 1 - (2 * sure @ truth.T + 1) / (sure.sum(1)[:, None] + truth.sum(1)[None] + 1)
    return bits / _ROUGH_POINTS + dice


def _give_out(costs: list[list[Tensor]], groups: int) -> list[list[tuple[Tensor, Tensor]]]:
    """Give each object one query of every group, so that the sum of the costs is smallest.

    Returns, for each layer and picture, the queries and the objects they were given to.
    """
    device = costs[0][0].device
    # Everything is fetched at once, because every trip to a GPU has to wait for it.
    flat = torch.cat([c.flatten() for layer in costs for c in layer]).float().cpu().numpy()
    flat = np.nan_to_num(flat, nan=1e4, posinf=1e4).astype(np.float64)
    found, start = [], 0
    for cost in (c for layer in costs for c in layer):
        shape = (groups, len(cost) // groups, cost.shape[1])
        table = flat[start : start + cost.numel()].reshape(shape)
        start += cost.numel()
        queries, objects = [np.zeros(0, np.int64)], [np.zeros(0, np.int64)]
        for group, part in enumerate(table if cost.shape[1] else ()):
            chosen, given = _cheapest(part)
            queries.append(chosen + group * len(part))
            objects.append(given)
        found.append((np.concatenate(queries), np.concatenate(objects)))
    sizes = [len(q) for q, _ in found]
    pairs = np.stack([np.concatenate([f[i] for f in found]) for i in (0, 1)])
    split = torch.from_numpy(pairs).to(device).split(sizes, dim=1)
    each = [(p[0], p[1]) for p in split]
    size = len(costs[0])
    return [each[i : i + size] for i in range(0, len(each), size)]


def _cheapest(cost: Array) -> tuple[Array, Array]:
    """Return the rows and columns of the cheapest assignment."""
    rows, columns = cost.shape
    use = np.arange(rows)
    if columns < rows:
        # The n columns take n rows, so each gets one of its n cheapest.
        wanted = np.zeros(rows, bool)
        wanted[np.argpartition(cost, columns - 1, axis=0)[:columns]] = True
        use = np.flatnonzero(wanted)
    _, _, row_of = lap.lapjv(cost[use], extend_cost=True)
    taken = np.flatnonzero(row_of >= 0)  # some get none when there are more columns
    return use[row_of[taken]], taken


def _classes(
    layer: Layer, targets: Sequence[Target], placed: tuple[Tensor, Tensor, Tensor], iou: Tensor
) -> Tensor:
    """Compare how sure the model is of every class with how well its box fits."""
    logits = layer.logits
    sure = logits.sigmoid()
    with torch.no_grad():
        good = (sure[placed] ** 0.25 * iou**0.75).clamp(min=0.01)
        yes = torch.zeros_like(logits)
        no = sure**2 * _may_be_wrong(layer, targets)
        yes[placed] = good
        no[placed] = 1 - good
    return -(yes * functional.logsigmoid(logits) + no * functional.logsigmoid(-logits)).sum()


def _may_be_wrong(layer: Layer, targets: Sequence[Target]) -> Tensor:
    """Return 0 for the predictions nobody can call wrong, and 1 for the others."""
    counts = torch.ones_like(layer.logits)
    for mine, boxes, target in zip(counts, layer.boxes, targets, strict=True):
        mine[:, target.unsure] = 0
        if len(target.ignored):
            inside = share_inside(corners(boxes), corners(target.ignored)) > 0.5
            for i, class_ in enumerate(target.ignored_classes.tolist()):
                mine[inside[:, i], class_] = 0
    return counts


def share_inside(boxes: Tensor, regions: Tensor) -> Tensor:
    """Return how much of each box lies in each region. Both are given as edges."""
    a, b = boxes[:, None], regions[None]
    both = torch.minimum(a[..., 2:], b[..., 2:]) - torch.maximum(a[..., :2], b[..., :2])
    return both.clamp(min=0).prod(-1) / (a[..., 2:] - a[..., :2]).prod(-1).clamp(min=1e-9)


def _outlines(masks: Tensor, wanted: Tensor) -> Tensor:
    """Compare masks at points, most of them where the model is least sure."""
    masks, wanted = masks[:, None].float(), wanted[:, None].float()
    with torch.no_grad():
        points = torch.rand(len(masks), 3 * _MASK_POINTS, 1, 2, device=masks.device) * 2 - 1
        doubt = -functional.grid_sample(masks, points, align_corners=False)[:, 0, :, 0].abs()
        most = doubt.topk(_MASK_POINTS * 3 // 4, dim=1).indices
        chosen = points.gather(1, most[..., None, None].expand(-1, -1, 1, 2))
        points = torch.cat([chosen, points[:, : _MASK_POINTS // 4]], 1)
        truth = functional.grid_sample(wanted, points, mode="nearest", align_corners=False)
    said, truth = (
        functional.grid_sample(masks, points, align_corners=False).flatten(1),
        truth.flatten(1),
    )
    bits = functional.binary_cross_entropy_with_logits(said, truth, reduction="none").mean(1)
    sure = said.sigmoid()
    dice = 1 - (2 * (sure * truth).sum(1) + 1) / (sure.sum(1) + truth.sum(1) + 1)
    return (bits + dice).sum()
