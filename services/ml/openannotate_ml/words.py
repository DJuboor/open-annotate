"""Words with their times, and how they become the stretches that people read and correct."""

from bisect import bisect_left
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, replace
from math import inf

from openannotate_ml.voices import Turn

PAUSE_MS = 500  # a longer silence begins a new stretch
_NEAR_MS = 400  # how far outside of a turn a word may lie and still belong to it
_CLEARLY_MS = 60  # how much more another voice must say of a word than the one before it
_REACH_MS = 300  # how far a stretch reaches past its words, where its voice is still heard
_SHORTEST_MS = 10


@dataclass(frozen=True)
class Word:
    """A word as it is written, with the space or nothing before it, and when it is said."""

    start_ms: int
    end_ms: int
    text: str
    confidence: float


@dataclass(frozen=True)
class Stretch:
    """Words of one voice without a pause between them, and a little of the voice around them."""

    start_ms: int
    end_ms: int
    words: list[Word]
    voice: int | None = None

    @property
    def text(self) -> str:
        """What is said."""
        return "".join(word.text for word in self.words).strip()

    @property
    def confidence(self) -> float:
        """How sure the model is of its words, on average."""
        return sum(word.confidence for word in self.words) / len(self.words)


def grouped(
    pieces: Iterable[tuple[int, float]], decode: Callable[[list[int]], str], has_spaces: bool
) -> Iterator[tuple[str, range, list[float]]]:
    """Yield words, each with the places and the sureness of the pieces that a model wrote.

    Args:
        pieces: Number and sureness of each piece of text.
        decode: Turns such numbers into text, with the spaces.
        has_spaces: Whether spaces separate words. Without them, as in Japanese, pieces are words.
    """
    text, sure, start = "", [], 0
    letters, sure_letters, place = [], [], 0
    for place, (piece, sureness) in enumerate(pieces, 1):
        letters.append(piece)
        sure_letters.append(sureness)
        new = decode(letters)
        if "\ufffd" in new:  # a letter can take several pieces
            continue
        begins = new[:1].isspace() if has_spaces else _is_said(new)
        if begins and _is_said(text):
            yield text, range(start, place - len(letters)), sure
            text, sure, start = "", [], place - len(letters)
        text, sure = text + new, sure + sure_letters
        letters, sure_letters = [], []
    if text.strip():
        yield text, range(start, place - len(letters)), sure


def _is_said(text: str) -> bool:
    """Return whether a text is more than signs."""
    return any(letter.isalnum() for letter in text)


def stretches(words: Iterable[Word], turns: Sequence[Turn] | None) -> list[Stretch]:
    """Put words together until somebody else speaks or nobody does for half a second.

    Args:
        words: In the order they are said.
        turns: Who speaks when. None when nobody looked for that.
    """
    found: list[tuple[list[Word], int | None]] = []
    speech = _parts(turns) if turns is not None else None
    last: int | None = None
    end = 0
    for word in words:
        word = _within(word, speech) if speech else word
        start = max(word.start_ms, end)
        word = replace(word, start_ms=start, end_ms=max(word.end_ms, start + _SHORTEST_MS))
        voice = _voice_of(word, turns, last) if turns else None
        if found and voice == last and word.start_ms - end < PAUSE_MS:
            found[-1][0].append(word)
        else:
            found.append(([word], voice))
        last, end = voice, word.end_ms
    return _reaching(found, turns or [])


def _reaching(found: list[tuple[list[Word], int | None]], turns: Sequence[Turn]) -> list[Stretch]:
    """Let stretches begin and end with the voice, because models cut off the last sound of words.

    They stay within the turns of their voice, and do not reach into another stretch of it.
    """
    nexts: list[float] = []
    following: dict[int | None, int] = {}
    for words, voice in reversed(found):
        nexts.append(following.get(voice, inf))
        following[voice] = words[0].start_ms
    reached: list[Stretch] = []
    ends: dict[int | None, int] = {}
    for (words, voice), limit in zip(found, reversed(nexts), strict=True):
        first, last = words[0].start_ms, words[-1].end_ms
        start, end = first, last
        for turn in turns:
            if turn.start_ms > last:
                break
            if turn.voice == voice and turn.end_ms >= first:
                start = min(start, max(turn.start_ms, first - _REACH_MS, ends.get(voice, 0)))
                end = max(end, min(turn.end_ms, last + _REACH_MS, limit))
        ends[voice] = end
        reached.append(Stretch(start, end, words, voice))
    return reached


def _parts(turns: Sequence[Turn]) -> list[tuple[int, int]]:
    """Return when anybody speaks."""
    found: list[tuple[int, int]] = []
    for turn in sorted(turns, key=lambda t: t.start_ms):
        if found and turn.start_ms <= found[-1][1]:
            found[-1] = (found[-1][0], max(found[-1][1], turn.end_ms))
        else:
            found.append((turn.start_ms, turn.end_ms))
    return found


def _within(word: Word, speech: list[tuple[int, int]]) -> Word:
    """Return a word without the silence before or after it, which models count to it."""
    at = max(bisect_left(speech, (word.start_ms, 0)) - 1, 0)
    best, most = word, 0
    for start, end in speech[at:]:
        if start >= word.end_ms:
            break
        start, end = max(start, word.start_ms), min(end, word.end_ms)
        if end - start > most:
            best, most = replace(word, start_ms=start, end_ms=end), end - start
    return best


def _voice_of(word: Word, turns: Sequence[Turn], last: int | None) -> int | None:
    """Return who says a word: whoever speaks during most of it, or else closest to it."""
    said: dict[int, int] = defaultdict(int)
    near: dict[int, int] = {}
    for turn in turns:
        if turn.start_ms > word.end_ms + _NEAR_MS:
            break
        said[turn.voice] += max(
            min(turn.end_ms, word.end_ms) - max(turn.start_ms, word.start_ms), 0
        )
        away = max(turn.start_ms - word.end_ms, word.start_ms - turn.end_ms, 0)
        near[turn.voice] = min(away, near.get(turn.voice, away))
    if last is not None and last in said:
        said[last] += _CLEARLY_MS
    if said and max(said.values()) > (_CLEARLY_MS if last in said else 0):
        return max(said, key=lambda voice: said[voice])
    if near and min(near.values()) <= _NEAR_MS:
        return min(near, key=lambda voice: near[voice])
    return last
