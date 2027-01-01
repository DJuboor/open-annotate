"""The words of recordings, written down by a small Whisper inside the server.

They are good enough to compare recordings and to find them by what is said, and have too many
mistakes to be a label: 5 of 100 words in English that is read aloud, 22 in German.

Whisper hears windows of 30 seconds and always works on a whole one. Silence fills what is missing,
so a clip of 5 seconds costs almost as much as one of 30.
"""

import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from openannotate_server.alike import running
from openannotate_server.alike.running import each, loaded, session
from openannotate_server.alike.spectrum import loudness
from openannotate_server.media.ffmpeg import sound_of
from openannotate_server.tokens import bytes_of_tokens

_ID = "whisper"
_RATE = 16_000
_SECONDS = 30
_WINDOW = _SECONDS * _RATE
_MOST_WINDOWS = 4  # of a recording: one finds far worse neighbors, and more hardly better ones
_SILENCE = 1e-4  # quieter than this is no speech, and Whisper invents words for it
_FEWEST = 2  # tokens in a second of speech, which usually has three or four
_MOST = 200  # tokens in a window; fast speech has about 150 in 30 seconds
# The special tokens of all Whisper models that know many languages, up to large-v2.
_SPACE, _END, _START = 220, 50257, 50258
_LANGUAGES = slice(50259, 50358)
_TRANSCRIBE, _NO_SPEECH, _NO_TIMES = 50359, 50362, 50363


def is_installed() -> bool:
    """Return whether the files of the model are there."""
    return running.is_installed(_ID)


def _never_said(settings: Path) -> np.ndarray:
    """Return the tokens that are no speech, such as brackets and notes."""
    return np.array(json.loads(settings.read_text())["suppress_tokens"])


def _spectrogram(samples: np.ndarray) -> np.ndarray:
    """Return the loudness of 80 bands in each of 3,000 steps of 10 milliseconds."""
    sound = np.pad(samples[:_WINDOW], (0, max(0, _WINDOW - len(samples))))
    power = loudness(sound, _RATE, window=400, hop=160, bands=80, highest=8000)[:-1]
    loud = np.log10(np.maximum(power.T, 1e-10))
    return ((np.maximum(loud, loud.max() - 8) + 4) / 4).astype(np.float32)


class _Writer:
    """The half of Whisper that writes, on one window. It remembers what it has written."""

    def __init__(self, heard: np.ndarray) -> None:
        self._model = loaded(_ID, "decoder_model_merged_int8.onnx", session)
        self._heard = heard
        self._past: dict[str, np.ndarray] = {}
        for given in self._model.get_inputs():
            if given.name.startswith("past"):
                _, heads, _, size = given.shape
                self._past[given.name] = np.zeros((1, heads, 0, size), np.float32)
        self._names = [o.name for o in self._model.get_outputs()]
        self._is_first = True

    def __call__(self, tokens: list[int]) -> np.ndarray:
        """Add tokens, and return the score of every token that could be next after each."""
        given: dict[str, Any] = {
            "input_ids": np.array([tokens]),
            "encoder_hidden_states": self._heard,
            "use_cache_branch": np.array([not self._is_first]),
            **self._past,
        }
        scores, *present = self._model.run(None, given)
        for name, value in zip(self._names[1:], present, strict=True):
            # What is known about the sound comes out of the first run only.
            if self._is_first or ".decoder." in name:
                self._past[name.replace("present", "past_key_values")] = value
        self._is_first = False
        return scores[0]


def _chances(scores: np.ndarray) -> np.ndarray:
    powers = np.exp(scores - scores.max())
    return powers / powers.sum()


def _repeated(tokens: list[int]) -> int:
    """Return how many tokens at the end only repeat the ones before, at least three times."""
    for size in range(1, len(tokens) // 4 + 1):
        if tokens[-3 * size :] == tokens[-4 * size : -size]:
            return 3 * size
    return 0


def _loud_seconds(samples: np.ndarray) -> float:
    """Return for how long there is more than a tenth of the greatest loudness."""
    size = _RATE // 10
    blocks = samples[: len(samples) // size * size].reshape(-1, size)
    loud = np.sqrt(np.mean(np.square(blocks), 1))
    return float((loud > loud.max() / 10).sum()) / 10


def _write(heard: np.ndarray, *, with_times: bool) -> tuple[list[int], bool]:
    """Return the tokens of the text of a window, and whether it is speech at all."""
    write, never = _Writer(heard), loaded(_ID, "generation_config.json", _never_said)
    first = write([_START])[-1]
    no_speech = _chances(first)[_NO_SPEECH]
    language = _LANGUAGES.start + int(first[_LANGUAGES].argmax())
    given = [language, _TRANSCRIBE, _NO_TIMES + 1 if with_times else _NO_TIMES]
    time = _NO_TIMES + 1  # the last one that was written; they never go back
    written: list[int] = []
    sureness: list[float] = []
    while len(written) < _MOST:
        scores = write(given)[-1]
        scores[never] = -np.inf
        scores[_END + 1 : time if with_times else None] = -np.inf
        if not written:
            scores[[_SPACE, _END]] = -np.inf
            scores[_END + 1 :] = -np.inf
        elif with_times and given[0] < _END:
            chances = _chances(scores)
            if chances[time:].sum() > chances[:_END].max():
                scores[:_END] = -np.inf  # a sentence ends here, at whatever time
        token = int(scores.argmax())
        sureness.append(float(np.log(_chances(scores)[token])))
        if token == _END:
            break
        time = max(time, token)
        written.append(token)
        if again := _repeated(written):
            del written[-again:]
            break
        given = [token]
    is_speech = no_speech <= 0.6 or float(np.mean(sureness)) >= -1
    return [token for token in written if token < _END], is_speech


def _hear(samples: np.ndarray) -> str:
    """Return what is said in up to 30 seconds, in the language it is said in, or nothing."""
    if len(samples) < _RATE // 10 or np.sqrt(np.mean(np.square(samples))) <= _SILENCE:
        return ""
    encoder = loaded(_ID, "encoder_model_int8.onnx", session)
    heard = encoder.run(None, {"input_features": _spectrogram(samples)[None]})[0]
    tokens, is_speech = _write(heard, with_times=False)
    if not is_speech:
        return ""
    # When a window begins in the middle of a sentence, Whisper often stops after a few words. It
    # goes on when it also writes times, which makes more mistakes otherwise.
    if len(tokens) < _FEWEST * _loud_seconds(samples):
        tokens = max(tokens, _write(heard, with_times=True)[0], key=len)
    pieces = loaded(_ID, "vocab.json", bytes_of_tokens)
    return b"".join(pieces[t] for t in tokens).decode(errors="ignore").strip()


def _starts(seconds: float) -> list[float]:
    """Return where up to four windows begin, spread over a recording."""
    if seconds <= _MOST_WINDOWS * _SECONDS:
        return [float(n * _SECONDS) for n in range(max(1, math.ceil(seconds / _SECONDS)))]
    # Each is in the middle of its share, because recordings begin and end with greetings.
    share = seconds / _MOST_WINDOWS
    return [(n + 0.5) * share - _SECONDS / 2 for n in range(_MOST_WINDOWS)]


async def written(address: str, seconds: float, media_type: str, soon: bool = False) -> str:
    """Return what is said in a recording or a video, and nothing when nobody speaks.

    Of more than two minutes, it is what is said in four parts of half a minute, a line for each.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        seconds: How long the recording is.
        media_type: The type that the item says it has.
        soon: Whether somebody waits for it.

    Raises:
        Unreadable: If there is no sound in the file, or ffmpeg is missing.
    """
    windows = [
        await sound_of(address, _RATE, media_type, start=start, seconds=_SECONDS)
        for start in _starts(seconds)
    ]
    return "\n".join(filter(None, await each(_hear, windows, soon)))
