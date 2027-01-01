"""Reading what is inside a block of a page: text, tables as HTML, and formulas as LaTeX.

PaddleOCR-VL reads, a small language model that sees. It runs here through Transformers, which is
enough to try it on a Mac, or behind vLLM on a card of NVIDIA, which is what many pages need: then
OA_ML_READER_URL says where. Both are asked the same and answer the same.
"""

import base64
import html
import io
import math
import re
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import httpx
import torch
from fastapi import HTTPException
from PIL import Image
from transformers import AutoModelForImageTextToText, AutoProcessor, LogitsProcessor

from openannotate_ml.runtime import Runtime, Together

# What the model was trained to be asked, by what the block holds.
PROMPTS = {
    "text": "OCR:",
    "table": "Table Recognition:",
    "formula": "Formula Recognition:",
}
_MOST_PIXELS = 1280 * 28 * 28  # as its makers ask it
_LONGEST = {"text": 2048, "table": 4096, "formula": 1024}  # tokens of an answer
_AT_ONCE = 16  # requests to another server at the same time
_SECONDS = 300


@dataclass(frozen=True)
class Crop:
    """A block cut out of a page, and what it holds: one of PROMPTS."""

    image: Image.Image
    what: str


@dataclass(frozen=True)
class Read:
    """What is written in a block. confidence is that of its least sure word or so."""

    text: str
    confidence: float


class PageReader(Protocol):
    """Reads blocks, here or on another server."""

    def __call__(self, crops: Sequence[Crop]) -> list[Read]:
        """Return what is written in each of these."""
        ...


class LocalReader:
    """PaddleOCR-VL on the device of this server."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._device = device
        dtype = torch.float32 if device.type == "cpu" else torch.bfloat16
        model = AutoModelForImageTextToText.from_pretrained(folder, dtype=dtype)
        self._model = model.to(device).eval()
        self._processor = AutoProcessor.from_pretrained(folder)
        self._processor.tokenizer.padding_side = "left"
        self._look = Together(runtime, self._read, 4, fits=lambda crop: crop.what)

    def __call__(self, crops: Sequence[Crop]) -> list[Read]:
        """Return what is written in each of these. Those of about the same size go together."""
        order = sorted(range(len(crops)), key=lambda i: math.prod(crops[i].image.size))
        read = dict(zip(order, self._look([crops[i] for i in order]), strict=True))
        return [read[i] for i in range(len(crops))]

    def _read(self, crops: list[Crop]) -> list[Read]:
        what = crops[0].what
        asked = [
            [
                {
                    "role": "user",
                    "content": [
                        {"type": "image", "image": crop.image},
                        {"type": "text", "text": PROMPTS[what]},
                    ],
                }
            ]
            for crop in crops
        ]
        size = self._processor.image_processor.size
        given = self._processor.apply_chat_template(
            asked,
            add_generation_prompt=True,
            tokenize=True,
            return_dict=True,
            return_tensors="pt",
            padding=True,
            processor_kwargs={
                "images_kwargs": {
                    "size": {"shortest_edge": size["shortest_edge"], "longest_edge": _MOST_PIXELS}
                }
            },
        ).to(self._device)
        sureness = _Sureness()
        written = self._model.generate(
            **given,
            max_new_tokens=_LONGEST[what],
            do_sample=False,
            use_cache=True,
            logits_processor=[sureness],
        )[:, given["input_ids"].shape[1] :]
        end = self._processor.tokenizer.eos_token_id
        found = []
        logs = torch.stack(sureness.steps, 1).cpu().tolist()
        for tokens, sure in zip(written.tolist(), logs, strict=True):
            count = tokens.index(end) if end in tokens else len(tokens)
            text = self._processor.tokenizer.decode(tokens[:count])
            found.append(Read(as_text(text, what), sureness_of(sure[:count])))
        return found


class _Sureness(LogitsProcessor):
    """Notes how sure the model is of each token that it writes."""

    def __init__(self) -> None:
        self.steps: list[torch.Tensor] = []

    def __call__(self, input_ids: torch.LongTensor, scores: torch.FloatTensor) -> torch.FloatTensor:
        self.steps.append(scores.float().log_softmax(-1).amax(-1))
        return scores


class RemoteReader:
    """The same model behind a server with the OpenAI chat API, such as vLLM."""

    def __init__(self, url: str) -> None:
        self._url = url.rstrip("/").removesuffix("/v1") + "/v1"

    def __call__(self, crops: Sequence[Crop]) -> list[Read]:
        """Return what is written in each of these."""
        try:
            with httpx.Client(timeout=_SECONDS) as web, ThreadPoolExecutor(_AT_ONCE) as threads:
                name = web.get(f"{self._url}/models").raise_for_status().json()["data"][0]["id"]
                return list(threads.map(lambda crop: self._read(web, name, crop), crops))
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as error:
            raise HTTPException(
                503, f"The server that reads pages does not answer as it should: {error}"
            ) from error

    def _read(self, web: httpx.Client, model: str, crop: Crop) -> Read:
        picture = io.BytesIO()
        crop.image.save(picture, "PNG")
        link = "data:image/png;base64," + base64.b64encode(picture.getvalue()).decode()
        content = [
            {"type": "image_url", "image_url": {"url": link}},
            {"type": "text", "text": PROMPTS[crop.what]},
        ]
        asked = {
            "model": model,
            "messages": [{"role": "user", "content": content}],
            "temperature": 0,
            "max_tokens": _LONGEST[crop.what],
            "logprobs": True,
            "skip_special_tokens": False,
        }
        answer = web.post(f"{self._url}/chat/completions", json=asked).raise_for_status().json()
        choice = answer["choices"][0]
        text = choice["message"]["content"] or ""
        tokens = (choice.get("logprobs") or {}).get("content") or []
        sure = [token["logprob"] for token in tokens if token.get("token") != "</s>"]
        return Read(as_text(text.replace("</s>", ""), crop.what), sureness_of(sure))


def sureness_of(logs: Sequence[float]) -> float:
    """Return how sure a model is of a text, from the log-probability of each token.

    It is that of the worst four tokens in a row: one wrong word in a long paragraph is what
    somebody should look at, and would not show in the average.
    """
    if not logs:
        return 0.0
    window = min(4, len(logs))
    worst = min(sum(logs[i : i + window]) for i in range(len(logs) - window + 1))
    return math.exp(worst / window)


# --- What the model writes -----------------------------------------------------------------


def as_text(said: str, what: str) -> str:
    """Return a table as HTML, a formula without its marks, and text without spare space."""
    said = said.strip()
    if what == "table":
        return table_html(said)
    if what == "formula":
        return re.sub(r"^(\$\$|\\\[)\s*|\s*(\$\$|\\\])$", "", said).strip()
    # Formulas within a sentence, in the marks that Markdown knows.
    said = re.sub(r"\\\(\s*(.+?)\s*\\\)", r"$\1$", said)
    return "\n".join(line.strip() for line in said.splitlines())


_CELLS = re.compile(r"<(fcel|[elux]cel|nl)>(.*?)(?=<(?:fcel|[elux]cel|nl)>|$)", re.DOTALL)


def table_html(said: str) -> str:
    """Return a table as HTML. The model writes its cells with a mark for each.

    <fcel> begins a cell with text and <ecel> an empty one, <nl> ends a row. <lcel> belongs to the
    cell on its left, <ucel> to the one above, and <xcel> to both.
    """
    rows: list[list[tuple[str, str]]] = [[]]
    for mark, text in _CELLS.findall(said):
        if mark == "nl":
            rows.append([])
        else:
            rows[-1].append((mark, text.strip()))
    rows = [row for row in rows if row]
    if not rows:
        return said

    def mark(r: int, c: int) -> str:
        return rows[r][c][0] if r < len(rows) and c < len(rows[r]) else ""

    lines = []
    for r, row in enumerate(rows):
        cells = []
        for c, (kind, text) in enumerate(row):
            if kind not in ("fcel", "ecel"):
                continue
            wide = high = 1
            while mark(r, c + wide) == "lcel":
                wide += 1
            while mark(r + high, c) == "ucel":
                high += 1
            spans = f' colspan="{wide}"' if wide > 1 else ""
            spans += f' rowspan="{high}"' if high > 1 else ""
            cells.append(f"<td{spans}>{html.escape(text, quote=False)}</td>")
        lines.append(f"<tr>{''.join(cells)}</tr>")
    return "<table>\n" + "\n".join(lines) + "\n</table>"
