"""Pages in two steps: their blocks with the order of reading, and then the text in each block.

The first takes about a second for a page. The second is free where a PDF has its text with it. What
is left are scans, tables and formulas, for a model that reads (reading.py), or for the text
recognition, which reads lines and neither tables nor formulas.
"""

from collections.abc import Iterator, Sequence
from itertools import pairwise

from fastapi import HTTPException
from PIL import Image

from openannotate_ml import media
from openannotate_ml.files import Files
from openannotate_ml.layout import NAMES, PICTURES, Block
from openannotate_ml.ocr import Line
from openannotate_ml.protocol import (
    ClassHint,
    PredictedLabel,
    PredictedRelation,
    PredictRequest,
    PredictResponse,
    TextBlock,
)
from openannotate_ml.reading import Crop, PageReader
from openannotate_ml.runtime import Runtime
from openannotate_ml.serving import stop_if_nobody_waits

CLASSES = [ClassHint(id=id_, name=name, kinds=["bbox"]) for id_, name in NAMES.items()]
# They repeat on every page, so they are not read between the end of one and the start of the next.
_ASIDE = ("header", "header_image", "footer", "footer_image", "number", "aside_text", "seal")
_DESCRIBED = ("table", "image", "chart")
# The text that a PDF has for these says nothing about rows and columns, or about fractions.
_NOT_FROM_THE_FILE = ("table", "display_formula", *PICTURES)
_AT_ONCE = 8  # blocks between two looks at whether anybody still waits
_MARGIN = 4  # pixels around a block, so that no letter is cut


class Pages:
    """Answers layout and read."""

    def __init__(self, runtime: Runtime, files: Files, reader: PageReader | None) -> None:
        """Use a reader on another server, or else the one of this server, if it has any."""
        self._runtime, self._files, self._reader = runtime, files, reader

    @property
    def _reads_formulas(self) -> bool:
        return self._reader is not None or self._runtime.knows("read")

    def layout(self, request: PredictRequest) -> PredictResponse:
        """Return the blocks of a page, or of all pages, and how they belong together."""
        labels: list[PredictedLabel] = []
        relations: list[PredictedRelation] = []
        before: list[tuple[str, Block, str]] = []
        for page, image, scale in media.pages(self._files.path(request.item), request.prompt.page):
            stop_if_nobody_waits()
            with self._runtime.use("layout") as model:
                blocks: list[Block] = model(image, request.min_confidence)
            places = [[round(side / scale, 2) for side in block.box] for block in blocks]
            texts = media.text_in(self._files.path(request.item), page, places)
            here = []
            for n, (block, (x, y, w, h), text) in enumerate(
                zip(blocks, places, texts, strict=True)
            ):
                id_ = f"{page}-{n}"
                is_lost = block.name in _NOT_FROM_THE_FILE or (
                    block.has_formulas and self._reads_formulas
                )
                text = "" if is_lost else text
                here.append((id_, block, text))
                labels.append(
                    PredictedLabel(
                        id=id_,
                        class_id=block.name,
                        kind="bbox",
                        data={"x": x, "y": y, "w": w, "h": h, "page": page},
                        attributes={"text": text} if text else {},
                        confidence=round(block.confidence, 4),
                    )
                )
            relations += _order(before, here) + _captions(here)
            before = here or before
        return PredictResponse(labels=labels, relations=relations)

    def read(self, request: PredictRequest) -> PredictResponse:
        """Return what is written in some blocks."""
        blocks = request.prompt.blocks
        if not blocks:
            raise HTTPException(422, "Say which blocks to read.")
        labels = []
        for page in sorted({block.page for block in blocks}):
            some = [block for block in blocks if block.page == page]
            [(_, image, scale)] = media.pages(self._files.path(request.item), page)
            labels += self._read_page(image, scale, some, request.min_confidence)
        return PredictResponse(labels=labels)

    def _read_page(
        self,
        image: Image.Image,
        scale: float,
        blocks: Sequence[TextBlock],
        min_confidence: float,
    ) -> Iterator[PredictedLabel]:
        boxes = [(b.x * scale, b.y * scale, b.w * scale, b.h * scale) for b in blocks]
        if not self._reads_formulas:
            yield from self._read_lines(image, boxes, blocks, min_confidence)
            return
        crops = [
            Crop(_cut(image, box), block.holds) for box, block in zip(boxes, blocks, strict=True)
        ]
        for start in range(0, len(crops), _AT_ONCE):
            stop_if_nobody_waits()
            some = crops[start : start + _AT_ONCE]
            if self._reader is not None:
                read = self._reader(some)
            else:
                with self._runtime.use("read", parts=len(some)) as model:
                    read = model(some)
            for block, said in zip(blocks[start:], read, strict=False):
                if said.text:
                    yield _said(block, said.text, said.confidence)

    def _read_lines(
        self,
        image: Image.Image,
        boxes: Sequence[tuple[float, float, float, float]],
        blocks: Sequence[TextBlock],
        min_confidence: float,
    ) -> Iterator[PredictedLabel]:
        """Read with the text recognition, which knows lines and no tables or formulas."""
        with self._runtime.use("ocr") as model:
            lines: list[Line] = [li for li in model(image) if li.confidence >= min_confidence]
        for (x, y, w, h), block in zip(boxes, blocks, strict=True):
            inside = [
                line
                for line in lines
                if x <= sum(p[0] for p in line.corners) / 4 <= x + w
                and y <= sum(p[1] for p in line.corners) / 4 <= y + h
            ]
            if inside and block.holds == "text":
                text = "\n".join(line.text for line in inside)
                yield _said(block, text, min(line.confidence for line in inside))


def _said(block: TextBlock, text: str, confidence: float) -> PredictedLabel:
    return PredictedLabel(
        id=block.id,
        class_id="",
        kind="bbox",
        data={"x": block.x, "y": block.y, "w": block.w, "h": block.h, "page": block.page},
        attributes={"text": text},
        confidence=round(confidence, 4),
    )


def _cut(image: Image.Image, box: tuple[float, float, float, float]) -> Image.Image:
    x, y, w, h = box
    return image.crop(
        (
            max(0, round(x) - _MARGIN),
            max(0, round(y) - _MARGIN),
            min(image.width, round(x + w) + _MARGIN),
            min(image.height, round(y + h) + _MARGIN),
        )
    )


# --- What belongs together ------------------------------------------------------------------

_Found = tuple[str, Block, str]  # its id, the block, and the text that the file has for it


def _order(before: Sequence[_Found], here: Sequence[_Found]) -> list[PredictedRelation]:
    """Link each block of a page to the next, and the first to the last of the page before."""
    read = [id_ for id_, block, _ in here if block.name not in _ASIDE]
    last = [id_ for id_, block, _ in before if block.name not in _ASIDE][-1:]
    chain = last + read
    return [PredictedRelation(means="order", source=a, target=b) for a, b in pairwise(chain)]


def _captions(here: Sequence[_Found]) -> list[PredictedRelation]:
    """Link each caption to the nearest table or picture, above it or below."""
    things = [(id_, block) for id_, block, _ in here if block.name in _DESCRIBED]
    return [
        PredictedRelation(
            means="describes",
            source=id_,
            target=min(things, key=lambda thing: _distance(block, thing[1]))[0],
        )
        for id_, block, _ in here
        if block.name == "figure_title" and things
    ]


def _distance(a: Block, b: Block) -> float:
    """Return how many pixels are between two blocks."""
    (ax, ay, aw, ah), (bx, by, bw, bh) = a.box, b.box
    across = max(ax - bx - bw, bx - ax - aw, 0)
    down = max(ay - by - bh, by - ay - ah, 0)
    return (across**2 + down**2) ** 0.5
