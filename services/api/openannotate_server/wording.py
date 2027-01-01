"""How far two texts are apart, in words and in characters.

Speech is written down by different people with other commas and capitals, so those are no
difference between transcripts. Neither are tags for what is not a word, such as [laughter] and
(??). Scripts without spaces between words are compared letter by letter.
"""

import re
import unicodedata
from bisect import bisect_left
from collections import Counter
from collections.abc import Sequence
from typing import Any

# What the editor takes for a tag, see tagsIn in services/web/src/editor/audio/segments.ts.
_TAG = re.compile(r"\[[^\W\d_][\w -]{0,30}\](?![(\[:])|\(\?+\)")
# Thai, Lao, Burmese and Khmer, then Japanese and Chinese.
_NO_SPACES = (
    "\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff"
    "\u3005-\u3007\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0003ffff"
)
_WORD = re.compile(rf"[{_NO_SPACES}]|[^\s{_NO_SPACES}]+")
# So many words in a row that stand once in each of two long texts are the same place in both.
_IN_A_ROW = 6
_LONG = 2_000  # characters
_SPACE_BESIDE = re.compile(rf"(?<=[{_NO_SPACES}])\s+|\s+(?=[{_NO_SPACES}])")


class _Punctuation(dict[int, str]):
    """What becomes of each character, for str.translate. Combining marks stay: they are letters."""

    def __missing__(self, code: int) -> str:
        character = chr(code)
        if unicodedata.category(character)[0] != "P":
            kept = character
        else:
            # "don't" is one word and T_N_O_ is TNO. Every other mark can stand between two words.
            kept = "" if character in "'\u2019_" else " "
        self[code] = kept
        return kept


_PUNCTUATION = _Punctuation()


def spoken(text: str) -> str:
    """Return a transcript without what two people write differently for the same words."""
    plain = unicodedata.normalize("NFC", _TAG.sub(" ", text)).casefold()
    return _SPACE_BESIDE.sub("", " ".join(plain.translate(_PUNCTUATION).split()))


def words_of(text: str) -> list[str]:
    """Split a text at its spaces, and into letters where its script has none."""
    return _WORD.findall(text)


def edits(a: Sequence[str], b: Sequence[str]) -> int:
    """Return how many words or characters to put in, take out or replace to make b of a.

    The Levenshtein distance. Each row of its table is two numbers with a bit for each place, which
    say where it grows and where it shrinks (Myers 1999, Hyyrö 2003).
    """
    start, longest = 0, min(len(a), len(b))
    while start < longest and a[start] == b[start]:
        start += 1
    end = 0
    while end < longest - start and a[-1 - end] == b[-1 - end]:
        end += 1
    a, b = a[start : len(a) - end], b[start : len(b) - end]
    if not a or not b:
        return len(a) + len(b)
    places: dict[str, int] = {}
    for i, one in enumerate(a):
        places[one] = places.get(one, 0) | 1 << i
    every, last = (1 << len(a)) - 1, 1 << (len(a) - 1)
    grows, shrinks, distance = every, 0, len(a)
    for one in b:
        here = places.get(one, 0)
        level = (((here & grows) + grows) ^ grows) | here | shrinks
        up, down = shrinks | (every & ~(level | grows)), level & grows
        distance += bool(up & last) - bool(down & last)
        up = up << 1 | 1
        grows, shrinks = (down << 1 | ~(level | up)) & every, up & level & every
    return distance


def apart(a: str, b: str) -> tuple[int, int]:
    """Return how many edits make b of a, in words and in characters.

    Long texts are cut where both say the same, and compared piece by piece.
    """
    in_words, in_letters, at = 0, 0, (0, 0)
    cuts = _same_places(a, b) if min(len(a), len(b)) > _LONG else []
    for cut in (*cuts, (len(a), len(b))):
        one, other = a[at[0] : cut[0]], b[at[1] : cut[1]]
        if one != other:
            in_words += edits(words_of(one), words_of(other))
            in_letters += edits(one, other)
        at = cut
    return in_words, in_letters


def _same_places(a: str, b: str) -> list[tuple[int, int]]:
    """Return where the same words begin in two texts, in an order that is the same in both."""
    places: list[dict[tuple[str, ...], int]] = []
    for text in (a, b):
        found = list(_WORD.finditer(text))
        words = [m.group() for m in found]
        rows = list(zip(*(words[i:] for i in range(_IN_A_ROW)), strict=False))
        times = Counter(rows)
        places.append({r: m.start() for m, r in zip(found, rows, strict=False) if times[r] == 1})
    # The most of them that go up in the second text as well. Each knows the one before it.
    ends: list[int] = []
    chains: list[Any] = [None]
    for row, at in places[0].items():
        there = places[1].get(row)
        if there is not None:
            i = bisect_left(ends, there)
            ends[i : i + 1], chains[i + 1 : i + 2] = [there], [((at, there), chains[i])]
    chain, chosen = chains[-1], []
    while chain:
        place, chain = chain
        chosen.append(place)
    return chosen[::-1]
