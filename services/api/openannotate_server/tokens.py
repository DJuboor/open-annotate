"""Cutting text into the numbered pieces that the built-in models read.

The package that does this elsewhere (tokenizers) brings a client for the Hugging Face Hub and
everything that one needs. Our models need three short algorithms, so they are here. They give the
same numbers as that package, with two exceptions: the name of a control token in a text, such as
"<|endoftext|>", is read as the characters it consists of, and which signs of rare scripts are
punctuation depends on the version of Unicode that Python knows.
"""

import json
import re
import unicodedata
from functools import lru_cache
from itertools import groupby, pairwise
from pathlib import Path

_ENDINGS = ("s", "t", "re", "ve", "m", "ll", "d")  # of English words, after an apostrophe
_CHINESE = (
    (0x4E00, 0x9FFF),
    (0x3400, 0x4DBF),
    (0x20000, 0x2A6DF),
    (0x2A700, 0x2B73F),
    (0x2B740, 0x2B81F),
    (0x2B920, 0x2CEAF),
    (0xF900, 0xFAFF),
    (0x2F800, 0x2FA1F),
)


def _is_space(char: str) -> bool:
    return char.isspace() and not "\x1c" <= char <= "\x1f"  # Python counts four separators too


def _lower(text: str) -> str:
    """Lowercase each character by itself. str.lower also looks at the ones around a sigma."""
    return "".join(char.lower() for char in text)


def _letters() -> dict[int, str]:
    """Return how lists of pairs write each byte: those that cannot be seen as letters from 256."""
    seen = [*range(33, 127), *range(161, 173), *range(174, 256)]
    hidden = [b for b in range(256) if b not in seen]
    return {b: chr(b) for b in seen} | {b: chr(256 + n) for n, b in enumerate(hidden)}


def _join(parts: list[str], rank: dict[tuple[str, ...], int]) -> list[str]:
    """Join neighbors pair by pair, in the order that was learned."""
    while len(parts) > 1:
        best = min(pairwise(parts), key=lambda pair: rank.get(pair, len(rank)))
        if best not in rank:
            break
        joined, n = [], 0
        while n < len(parts):
            if tuple(parts[n : n + 2]) == best:
                joined.append(parts[n] + parts[n + 1])
                n += 2
            else:
                joined.append(parts[n])
                n += 1
        parts = joined
    return parts


class BytePairs:
    """The tokenizer of CLIP: bytes, joined pair by pair in the order that was learned."""

    START, END = 49406, 49407

    def __init__(self, merges: Path) -> None:
        self._letter = _letters()
        single = list(self._letter.values())
        lines = merges.read_text(encoding="utf-8").splitlines()[1:]  # the first says the version
        pairs = [tuple(line.split()) for line in lines]
        pieces = [*single, *(c + "</w>" for c in single), *("".join(p) for p in pairs)]
        self._ids = {piece: n for n, piece in enumerate(pieces)}
        self._rank = {pair: n for n, pair in enumerate(pairs)}
        self._word = lru_cache(50_000)(self._cut)

    def encode(self, text: str, most: int = 77) -> list[int]:
        """Return the ids of a text between a start and an end, at most this many."""
        text = _lower(unicodedata.normalize("NFC", text))
        ids: list[int] = []
        for word in _clip_words(text):
            ids += self._word(word)
            if len(ids) >= most - 2:
                break
        return [self.START, *ids[: most - 2], self.END]

    def _cut(self, word: str) -> list[int]:
        parts = [self._letter[b] for b in word.encode(errors="replace")]
        parts[-1] += "</w>"
        return [self._ids[part] for part in _join(parts, self._rank)]


def _clip_kind(char: str) -> str:
    """Return " " for space, L for a letter, N for a number, and S for anything else."""
    if _is_space(char):
        return " "
    kind = unicodedata.category(char)[0]
    return kind if kind in "LN" else "S"


def _clip_words(text: str) -> list[str]:
    """Split into runs of letters, single digits, runs of other signs, and endings such as 's."""
    words: list[str] = []
    after_apostrophe = False
    for kind, chars in groupby(text, _clip_kind):
        run = "".join(chars)
        if after_apostrophe and kind == "L":
            # Only an apostrophe by itself starts an ending. Signs before it take it with them.
            ending = next((e for e in _ENDINGS if run.startswith(e)), "")
            words[-1] += ending
            run = run.removeprefix(ending)
        after_apostrophe = run == "'"
        if kind == "N":
            words += run
        elif kind != " " and run:
            words.append(run)
    return words


class SpacedBytePairs:
    """The tokenizer of RoBERTa. Unlike that of CLIP it keeps capitals and spaces before words."""

    START, END = 0, 2

    def __init__(self, folder: Path) -> None:
        self._letter = _letters()
        self._ids: dict[str, int] = json.loads((folder / "vocab.json").read_text(encoding="utf-8"))
        lines = (folder / "merges.txt").read_text(encoding="utf-8").splitlines()[1:]
        self._rank = {tuple(line.split(" ")): n for n, line in enumerate(filter(None, lines))}
        self._word = lru_cache(50_000)(self._cut)

    def encode(self, text: str, most: int = 77) -> list[int]:
        """Return the ids of a text between a start and an end, at most this many."""
        ids: list[int] = []
        for word in _spaced_words(text):
            ids += self._word(word)
            if len(ids) >= most - 2:
                break
        return [self.START, *ids[: most - 2], self.END]

    def _cut(self, word: str) -> list[int]:
        parts = [self._letter[b] for b in word.encode(errors="replace")]
        return [self._ids[part] for part in _join(parts, self._rank)]


_RUNS = re.compile(r" ?L+| ?N+| ?S+|\s+(?!\S)|\s+")  # in the kinds of the characters of a text
_ENDING = re.compile(r"'(?:s|t|re|ve|m|ll|d)")


def _spaced_words(text: str) -> list[str]:
    """Split into runs of letters, numbers and other signs, each with the space before it."""
    kinds = "".join(" " if c == " " else k if (k := _clip_kind(c)) != " " else "\n" for c in text)
    words, at = [], 0
    while at < len(text):
        found = _ENDING.match(text, at) or _RUNS.match(kinds, at)
        assert found is not None  # every kind of character is in one of the runs
        words.append(text[at : found.end()])
        at = found.end()
    return words


def bytes_of_tokens(vocabulary: Path) -> dict[int, bytes]:
    """Return what each token stands for that Whisper writes. A letter can take several tokens."""
    byte = {letter: b for b, letter in _letters().items()}
    pieces = json.loads(vocabulary.read_text(encoding="utf-8"))
    return {
        token: bytes(byte[letter] for letter in piece)
        for piece, token in pieces.items()
        if all(letter in byte for letter in piece)
    }


class WordPieces:
    """The tokenizer of BERT without upper case: the longest known piece, then the next."""

    def __init__(self, vocabulary: Path) -> None:
        pieces = vocabulary.read_text(encoding="utf-8").split("\n")
        self._ids = {piece: n for n, piece in enumerate(pieces) if piece}
        self._start, self._end = self._ids["[CLS]"], self._ids["[SEP]"]
        self._unknown = self._ids["[UNK]"]
        self._word = lru_cache(50_000)(self._cut)

    def encode(self, text: str, most: int = 256) -> list[int]:
        """Return the ids of a text between a start and an end, at most this many."""
        ids: list[int] = []
        for word in _bert_words(text):
            ids += self._word(word)
            if len(ids) >= most - 2:
                break
        return [self._start, *ids[: most - 2], self._end]

    def _cut(self, word: str) -> list[int]:
        if len(word) > 100:
            return [self._unknown]
        ids, start = [], 0
        while start < len(word):
            prefix = "##" if start else ""
            for end in range(len(word), start, -1):
                if (found := self._ids.get(prefix + word[start:end])) is not None:
                    break
            else:
                return [self._unknown]
            ids.append(found)
            start = end
        return ids


def _is_sign(char: str) -> bool:
    is_ascii_sign = "!" <= char <= "~" and not char.isalnum()
    return is_ascii_sign or unicodedata.category(char)[0] == "P"


def _bert_words(text: str) -> list[str]:
    """Split at spaces, around every punctuation mark, and around every Chinese character."""
    clean = []
    for char in text:
        if char in "\t\n\r" or _is_space(char):
            clean.append(" ")
        elif char == "\ufffd" or unicodedata.category(char)[0] == "C":
            continue
        elif any(low <= ord(char) <= high for low, high in _CHINESE):
            clean.append(f" {char} ")
        else:
            clean.append(char)
    plain = unicodedata.normalize("NFD", "".join(clean))
    plain = _lower("".join(c for c in plain if unicodedata.category(c) != "Mn"))
    return "".join(f" {c} " if _is_sign(c) else c for c in plain).split(" ")
