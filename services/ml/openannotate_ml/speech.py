"""What is said in a recording, by whom, and when each word of it.

Who has a microphone of their own is heard by themselves, so that two who speak at once both keep
their words. With one microphone for all, voices.py tells people apart. Whisper says which language
it is. Then the model that is best in that language writes down what it hears.
"""

from collections.abc import Callable, Iterator, Sequence
from functools import partial
from pathlib import Path

import numpy as np
from numpy.typing import NDArray

from openannotate_ml import media, verbatim
from openannotate_ml.runtime import Runtime
from openannotate_ml.voices import Turn, turns_in, turns_on
from openannotate_ml.words import Stretch, stretches

_AROUND_MS = 200  # words begin before and end after what is surely speech


def said_in(
    runtime: Runtime,
    path: Path,
    start_ms: int = 0,
    end_ms: int | None = None,
    hint: str | None = None,
) -> list[Stretch]:
    """Return what is said between two times, which count from start_ms.

    Args:
        runtime: Knows "transcribe", and unless they are switched off, "verbatim", "turns" and
            "voices". Without the last two, nobody is told apart.
        path: A recording or a video.
        start_ms: Where to begin.
        end_ms: Where to end.
        hint: Names and terms that occur. Only Whisper takes them.
    """
    sound = partial(media.sound, path, start_ms, end_ms)
    if not (runtime.knows("turns") and runtime.knows("voices")):
        return stretches(_words(runtime, sound, hint), None)
    loud = media.loudness(path, start_ms, end_ms)
    if loud is None:
        with runtime.use("turns") as find, runtime.use("voices") as read:
            turns = turns_in(sound(), find, read)
        return stretches(_words(runtime, sound, hint), turns or None)
    channels = range(len(loud))
    with runtime.use("turns") as find:
        turns = turns_on(loud, [sound(channel=channel) for channel in channels], find)
    found = []
    for channel in channels:
        if own := [turn for turn in turns if turn.voice == channel]:
            only = partial(_only, sound, channel, own)
            found += stretches(_words(runtime, only, hint), own)
    return sorted(found, key=lambda stretch: stretch.start_ms)


def _words(runtime: Runtime, sound: Callable[[], Iterator[NDArray]], hint: str | None) -> list:
    """Return the words of one channel, from the model for the language in it."""
    with runtime.use("transcribe") as whisper:
        language = whisper.language(sound())
        if language is None:
            return []
        if hint or language not in verbatim.LANGUAGES or not runtime.knows("verbatim"):
            return list(whisper(sound(), language, hint))
    with runtime.use("verbatim") as model:
        return list(model(sound(), language))


def _only(
    sound: Callable[..., Iterator[NDArray]], channel: int, turns: Sequence[Turn]
) -> Iterator[NDArray]:
    """Yield a channel with silence wherever its own person does not speak."""
    each = media.SAMPLE_RATE // 1000
    at = 0
    for piece in sound(channel=channel):
        keep = np.zeros(len(piece), np.float32)
        for turn in turns:
            begin, end = ((turn.start_ms - _AROUND_MS) * each, (turn.end_ms + _AROUND_MS) * each)
            keep[max(begin - at, 0) : max(end - at, 0)] = 1
        yield piece * keep
        at += len(piece)
