"""The blocks of a page with PP-DocLayout: what each is, and in which order they are read."""

from dataclasses import dataclass, replace
from pathlib import Path

import torch
from PIL import Image
from transformers import AutoImageProcessor, AutoModelForObjectDetection

from openannotate_ml.runtime import Runtime, Together

# A name for people, for each thing the model knows, and how a block like that is read.
# A formula within a sentence is missing, because it is part of the block around it.
NAMES = {
    "doc_title": "Title",
    "paragraph_title": "Section header",
    "text": "Text",
    "abstract": "Abstract",
    "content": "Table of contents",
    "reference": "References",
    "reference_content": "Reference",
    "footnote": "Footnote",
    "vision_footnote": "Note below a figure",
    "figure_title": "Caption",
    "aside_text": "Text at the side",
    "vertical_text": "Vertical text",
    "table": "Table",
    "display_formula": "Formula",
    "formula_number": "Formula number",
    "algorithm": "Code",
    "image": "Picture",
    "chart": "Chart",
    "seal": "Seal",
    "header": "Page header",
    "header_image": "Picture in the page header",
    "footer": "Page footer",
    "footer_image": "Picture in the page footer",
    "number": "Page number",
}
PICTURES = ("image", "chart", "header_image", "footer_image", "seal")
_SAME = 0.8  # of the smaller block within the larger: they are about the same thing
_FORMULA = "inline_formula"
_LONGER = 1.1  # a formula, in heights of its line. A letter with an index is wider than it is high


@dataclass(frozen=True)
class Block:
    """Something on a page. name is one of NAMES, and box is x, y, width and height in pixels."""

    name: str
    box: tuple[float, float, float, float]
    confidence: float
    has_formulas: bool = False  # in its sentences, of more than a plain letter


class Layout:
    """PP-DocLayout. On a processor, a page takes about a second."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._device = device
        self._look = Together(runtime, self._look_at, 4)
        self._model = AutoModelForObjectDetection.from_pretrained(folder).to(device).eval()
        self._processor = AutoImageProcessor.from_pretrained(folder)

    def __call__(self, image: Image.Image, min_confidence: float) -> list[Block]:
        """Return the blocks of a page in the order in which they are read."""
        return [b for b in self._look([image])[0] if b.confidence >= min_confidence]

    def _look_at(self, images: list[Image.Image]) -> list[list[Block]]:
        given = self._processor(images=images, return_tensors="pt").to(self._device)
        sizes = [(image.height, image.width) for image in images]
        found = self._processor.post_process_object_detection(
            self._model(**given), threshold=0.1, target_sizes=sizes
        )
        names = self._model.config.id2label
        return [
            _blocks(
                [
                    Block(names[int(label)], (x0, y0, x1 - x0, y1 - y0), float(score))
                    for label, score, (x0, y0, x1, y1) in zip(
                        page["labels"], page["scores"], page["boxes"].tolist(), strict=True
                    )
                    if x1 > x0 and y1 > y0
                ]
            )
            for page in found
        ]


def _blocks(found: list[Block]) -> list[Block]:
    """Return the blocks among what was found, and note which have formulas in their sentences."""
    formulas = [
        f
        for f in found
        if f.name == _FORMULA and f.confidence > 0.5 and f.box[2] > _LONGER * f.box[3]
    ]
    return [
        replace(block, has_formulas=any(_share(f, block) > _SAME for f in formulas))
        for block in _without_doubles([b for b in found if b.name in NAMES])
    ]


def _without_doubles(blocks: list[Block]) -> list[Block]:
    """Leave out what lies in something else: a second name for the same block, and parts of it.

    Of two blocks that are about equally large the surer one stays, and otherwise the larger.
    """
    kept: list[Block] = []
    for block in sorted(blocks, key=lambda b: -b.confidence):
        rivals = [other for other in kept if _share(block, other) > _SAME]
        if any(_area(other) > _area(block) / 2 for other in rivals):
            continue
        kept = [other for other in kept if other not in rivals] + [block]
    return [block for block in blocks if block in kept]


def _area(block: Block) -> float:
    return block.box[2] * block.box[3]


def _share(a: Block, b: Block) -> float:
    """Return how much of the smaller block lies in the other."""
    (ax, ay, aw, ah), (bx, by, bw, bh) = a.box, b.box
    wide = min(ax + aw, bx + bw) - max(ax, bx)
    high = min(ay + ah, by + bh) - max(ay, by)
    return max(wide, 0) * max(high, 0) / min(_area(a), _area(b))
