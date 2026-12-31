"""RF-DETR: the detector that learns from people's labels.

It looks at a square copy of the picture and gives a fixed number of boxes, each with how sure it
is of every class. The kind with masks also draws an outline for each of them.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import torch
from torch import Tensor, nn
from transformers import (
    AutoConfig,
    RfDetrConfig,
    RfDetrForInstanceSegmentation,
    RfDetrForObjectDetection,
)

from openannotate_ml.detect import objects_in
from openannotate_ml.losses import Layer, corners
from openannotate_ml.scores import Said

_ANSWERS = 100  # the surest of a picture


@dataclass(frozen=True)
class Answers:
    """What the model says about a batch: its surest answers for each picture, surest first."""

    boxes: Tensor  # b, k, 4: edges, 0 to 1
    classes: Tensor  # b, k
    sureness: Tensor  # b, k
    masks: Tensor | None = None  # b, k, h, w: above 0 is the object

    def said(self) -> list[Said]:
        """Return the objects in each picture, each of them once. find.py does the same.

        The model can have several boxes for one object. A training counts what is left here, and
        that is also what people get.
        """
        parts = [self.boxes, self.classes, self.sureness]
        parts += [] if self.masks is None else [self.masks]
        found = []
        for one in zip(*(p.float().cpu() for p in parts), strict=True):
            keep = objects_in(one[0], one[2], one[1])
            found.append(Said(*(p[keep].numpy() for p in one)))
        return found


class Detr(nn.Module):
    """RF-DETR with or without masks, behind one interface."""

    def __init__(self, model: RfDetrForObjectDetection | RfDetrForInstanceSegmentation) -> None:
        super().__init__()
        self.model = model
        self.has_masks = isinstance(model, RfDetrForInstanceSegmentation)
        self._boxes: RfDetrForObjectDetection = model.model if self.has_masks else model

    @classmethod
    def load(cls, folder: Path) -> "Detr":
        """Read a model from its folder."""
        config: RfDetrConfig = AutoConfig.from_pretrained(folder)
        masks = config.architectures == ["RfDetrForInstanceSegmentation"]
        kind = RfDetrForInstanceSegmentation if masks else RfDetrForObjectDetection
        return cls(kind.from_pretrained(folder, dtype=torch.float32))

    @property
    def config(self) -> RfDetrConfig:
        """The settings of the model."""
        return self.model.config

    @property
    def size(self) -> int:
        """Return the width and height of the pictures it looks at."""
        return int(self.config.backbone_config.image_size)

    @property
    def mask_size(self) -> int:
        """Return the width and height of the outlines it draws, or 0."""
        return self.size // self.config.mask_downsample_ratio if self.has_masks else 0

    def look_at(self, size: int) -> None:
        """Have it look at larger or smaller pictures from now on, for objects that are tiny.

        What it knows about places is stretched to the new size, as the model itself would do
        with every picture.
        """
        embeddings = self._boxes.model.backbone.backbone.embeddings
        places = torch.zeros(
            1, 1 + (size // embeddings.patch_size) ** 2, embeddings.position_embeddings.shape[-1]
        )
        with torch.no_grad():
            stretched = embeddings.interpolate_pos_encoding(places, size, size).clone()
        embeddings.position_embeddings = nn.Parameter(stretched)
        self.config.backbone_config.image_size = size

    def learn_classes(self, names: Sequence[str]) -> None:
        """Replace the classes. One the model knows by name keeps what it knows.

        The others start as the average of all it knows, which finds things of any kind.
        """
        known = {name.lower(): i for i, name in self.config.id2label.items()}
        for head in [self._boxes.class_embed, *self._boxes.model.enc_out_class_embed]:
            old = head.weight.data, head.bias.data
            new = [
                torch.stack(
                    [v[known[n.lower()]] if n.lower() in known else v.mean(0) for n in names]
                )
                for v in old
            ]
            head.weight, head.bias = nn.Parameter(new[0]), nn.Parameter(new[1])
            head.out_features = len(names)
        self.config.id2label = dict(enumerate(names))
        self.config.label2id = {name: i for i, name in enumerate(names)}

    def keep_groups(self, count: int) -> None:
        """Keep some of the groups of queries. They speed up learning; using it needs only one."""
        inner = self._boxes.model
        for table in (inner.reference_point_embed, inner.query_feat):
            table.weight = nn.Parameter(
                table.weight.data[: count * self.config.num_queries].clone()
            )
            table.num_embeddings = len(table.weight)
        for name in ("enc_output", "enc_output_norm", "enc_out_bbox_embed", "enc_out_class_embed"):
            setattr(inner, name, getattr(inner, name)[:count])
        inner.group_detr = self.config.group_detr = count

    def layers(self, pictures: Tensor) -> list[Layer]:
        """Return what every layer says, for learning."""
        found = self._boxes.model(pictures)
        logits, boxes = self._boxes.predict_class_and_boxes(
            found.intermediate_hidden_states, found.intermediate_reference_points
        )
        first = self._boxes.predict_encoder_class_logits(found.enc_outputs_class)
        masks: Sequence[Tensor | None] = [None] * len(logits)
        first_masks = None
        if self.has_masks:
            size = pictures.shape[-2:]
            masks = self.model.segmentation_head(
                found.backbone_features, found.intermediate_hidden_states, size
            )
            first_masks = self.model.segmentation_head(
                found.backbone_features, found.enc_outputs_class, size, skip_blocks=True
            )
        return [
            *(Layer(*one) for one in zip(logits, boxes, masks, strict=True)),
            Layer(first, found.enc_outputs_coord_logits, first_masks),
        ]

    def forward(self, pictures: Tensor) -> tuple[Tensor, ...]:
        """Return the surest answers: boxes, classes, sureness, and masks when it draws them."""
        found = self.model(pictures)
        sure = found.logits.sigmoid()
        batch, _, classes = sure.shape
        best, place = sure.flatten(1).topk(min(_ANSWERS, sure[0].numel()), dim=1)
        query = place // classes
        rows = torch.arange(batch, device=sure.device)[:, None]
        answers = corners(found.pred_boxes)[rows, query].clamp(0, 1), place % classes, best
        return (*answers, found.pred_masks[rows, query]) if self.has_masks else answers

    @torch.inference_mode()
    def answer(self, pictures: Tensor) -> Answers:
        """Return the surest answers about some pictures."""
        return Answers(*self(pictures))
