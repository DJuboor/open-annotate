"""Finding names in texts, such as people, companies or drugs, with GLiNER2.5.

The network and what lies on top of it come from the package of its authors (gliner2, Apache-2.0).
That is 4,000 lines for the boundaries of names alone, and next to PyTorch and transformers it
brings only an HTTP library. What is here is how texts reach it, and which finds count.
"""

import re
from bisect import bisect_left, bisect_right
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

import torch
from gliner2 import AutoExtractor
from gliner2.processing.word_splitter import WhitespaceTokenSplitter

from openannotate_ml.protocol import ItemRef
from openannotate_ml.runtime import Runtime, Together

# Chinese and Japanese, which write without spaces. There a name can begin at any letter. Thai has
# spaces between phrases: with those as its words the model finds most, and single letters it cannot
# read.
_LETTERS = "\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\U00020000-\U0003ffff"
_HAS_LETTERS = re.compile(f"[{_LETTERS}]")
_LETTER = re.compile(f"[{_LETTERS}]|[^{_LETTERS}]+")
_END = re.compile(r"(?<=[.!?؟।။។…])[\"'”)\]]*\s+|(?<=[。\uff01\uff1f])[”」』]*|\n\s*")

_BY_SPACES = WhitespaceTokenSplitter()
_MOST_WORDS = 256  # in a piece of a text
_MOST_LETTERS = 3000  # the same, for languages whose words are long
_OVERLAP = 48  # words of a piece that the next one reads again
_IN_LINE = 32  # pieces that wait at once, so that a long text lets others through


@dataclass(frozen=True)
class Mention:
    """A name in a text: which of the classes it is, where it is in code points, and how sure."""

    name: int
    start: int
    end: int
    confidence: float


@dataclass(frozen=True)
class Wanted:
    """What to look for."""

    name: str
    description: str = ""


@dataclass(frozen=True)
class _Asked:
    text: str
    wanted: tuple[Wanted, ...]


class NameFinder:
    """GLiNER2.5, which reads the names of the classes before each text."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        # Only pieces that are asked for the same and about as long: short ones are filled up.
        self._read = Together(
            runtime,
            self._read_all,
            32 if device.type == "cuda" else 8,
            lambda asked: (asked.wanted, len(asked.text).bit_length()),
        )
        self._model = AutoExtractor.from_pretrained(
            str(folder), map_location=device, word_splitter=words_in
        ).eval()

    def __call__(
        self, texts: Sequence[str], wanted: Sequence[Wanted], min_confidence: float
    ) -> list[list[Mention]]:
        """Return what each text has of the classes, in the order of the text.

        The same place can have several classes, and a name can lie inside of another. Of one class
        names do not overlap: the surest counts, also where two pieces of a text read it.
        """
        pieces = [(n, *piece) for n, text in enumerate(texts) for piece in pieces_of(text)]
        asked = [_Asked(texts[n][a:b], tuple(wanted)) for n, a, b in pieces]
        said = [
            mentions
            for first in range(0, len(asked), _IN_LINE)
            for mentions in self._read(asked[first : first + _IN_LINE])
        ]
        found: list[list[Mention]] = [[] for _ in texts]
        for (n, begin, _), mentions in zip(pieces, said, strict=True):
            found[n] += [
                Mention(m.name, begin + m.start, begin + m.end, m.confidence)
                for m in mentions
                if m.confidence >= min_confidence
            ]
        return [surest(mentions) for mentions in found]

    def _read_all(self, asked: list[_Asked]) -> list[list[Mention]]:
        names: dict[str, int] = {}
        for n, one in enumerate(asked[0].wanted):
            names.setdefault(one.name, n)
        schema = self._model.create_schema().entities(
            {name: asked[0].wanted[n].description or {} for name, n in names.items()}
        )
        answers = self._model.batch_extract(
            [one.text for one in asked],
            schema,
            batch_size=len(asked),
            threshold=0.05,
            include_confidence=True,
            include_spans=True,
            overlap_policy="allow",
        )
        return [
            [
                Mention(names[name], one["start"], one["end"], one["confidence"])
                for name, some in answer.get("entities", {}).items()
                for one in some
            ]
            for answer in answers
        ]


def parts_of(item: ItemRef) -> dict[str | None, str]:
    """Return the texts of an item, by what a label in them has as its target.

    A text is one of them. In a chat, each message, answer and document is read by itself. Messages
    that are no plain text have nothing to mark.
    """
    content = item.content or {}
    if item.modality == "text":
        return {None: content.get("text") or ""}
    parts = {f"messages/{n}": m.get("content") for n, m in enumerate(content.get("messages") or [])}
    parts |= {f"responses/{r['id']}": r.get("content") for r in content.get("responses") or []}
    parts |= {f"context/{n}": d.get("text") for n, d in enumerate(content.get("context") or [])}
    return {target: said for target, said in parts.items() if isinstance(said, str)}


def surest(mentions: Sequence[Mention]) -> list[Mention]:
    """Return the mentions without those that overlap a surer one of the same class.

    So whoever asks for surer ones only gets some of these, and never others.
    """
    kept: dict[int, list[Mention]] = {}
    for one in sorted(mentions, key=lambda m: (-m.confidence, m.start, m.end)):
        same = kept.setdefault(one.name, [])
        at = bisect_left(same, one.end, key=lambda m: m.start)  # only the one before can overlap
        if not at or same[at - 1].end <= one.start:
            same.insert(at, one)
    return sorted((m for same in kept.values() for m in same), key=lambda m: (m.start, -m.end))


def words_in(text: str, lower: bool = True) -> Iterator[tuple[str, int, int]]:
    """Yield the words of a text and where they are. Names begin and end at words."""
    for word, start, end in _BY_SPACES(text, lower):
        if not _HAS_LETTERS.search(word):
            yield word, start, end
            continue
        for part in _LETTER.finditer(text, start, end):
            yield (part[0].lower() if lower else part[0]), part.start(), part.end()


def pieces_of(text: str) -> Iterator[tuple[int, int]]:
    """Yield where the pieces of a text begin and end, which the model reads one by one.

    They end where a sentence does, if one does. The next one reads the last sentences again, for
    what stands around the names at the border.
    """
    words = [(start, end) for _, start, end in words_in(text)]
    begins = sorted({0, *(bisect_left(words, (m.end(), 0)) for m in _END.finditer(text))})
    first = 0
    while first < len(words):
        most = bisect_right(words, words[first][0] + _MOST_LETTERS, first + 1, key=lambda w: w[1])
        last = min(first + _MOST_WORDS, most)
        if last >= len(words):
            yield words[first][0], words[-1][1]
            return
        sentence = begins[bisect_right(begins, last) - 1]
        cut = sentence if sentence > (first + last) // 2 else last
        overlap = _OVERLAP * (last - first) // _MOST_WORDS
        yield words[first][0], words[cut - 1][1]
        again = begins[bisect_left(begins, cut - overlap)] if sentence == cut else 0
        first = again or cut - overlap
