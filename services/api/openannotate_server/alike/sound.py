"""What a recording sounds like, whatever is said in it: a dog, rain, an engine, a kind of music.

CLAP of LAION turns sounds and descriptions of sounds into 512 numbers in one space, so a sound is
found by what it is like, and by words. It hears ten seconds at a time, from 50 Hz to 14 kHz.
"""

from collections.abc import Sequence
from functools import cache
from pathlib import Path

import numpy as np

from openannotate_server.alike import running
from openannotate_server.alike.running import each, filled, loaded, session, together, unit
from openannotate_server.alike.spectrum import loudness
from openannotate_server.media.ffmpeg import sound_of
from openannotate_server.tokens import SpacedBytePairs

MODEL = "built-in-sound-1"  # recordings are read again when it changes

_ID = "clap"
_RATE = 48_000
_SECONDS = 10  # that the model hears at once
_LENGTH = _SECONDS * _RATE
_MOST = 24  # pieces that stand for a long recording
_SILENT = 1e-4  # the loudest sample of a piece with nothing on it
_FAINTEST = 1e-10

# What a recording is compared with to know whether anybody speaks in it. Of 960 clips of people,
# also on the telephone and in noise, all but one come closer to one of these than _SPEAKS. So do 21
# of 1,536 other sounds, most of them coughs and laughter.
_SPEECH = (
    "a person speaking",
    "a man talking",
    "a woman talking",
    "people having a conversation",
    "speech",
)
_SPEAKS = 0.33


def is_installed() -> bool:
    """Return whether the files of the model are there."""
    return running.is_installed(_ID)


def _spectrogram(samples: np.ndarray) -> np.ndarray:
    """Return the loudness in dB as float32 [1001 steps, 64 bands].

    A sound shorter than ten seconds is repeated as often as it fits, then comes silence.
    """
    samples = np.tile(samples[:_LENGTH], _LENGTH // min(len(samples), _LENGTH))
    samples = np.pad(samples, (0, _LENGTH - len(samples)))
    power = loudness(samples, _RATE, window=1024, hop=480, bands=64, lowest=50, highest=14_000)
    return (10 * np.log10(np.maximum(power, _FAINTEST))).astype(np.float32)


def _hear(samples: np.ndarray) -> np.ndarray:
    """Return the 512 numbers of up to ten seconds, one channel from -1 to 1."""
    model = loaded(_ID, "audio_model_quantized.onnx", session)
    given = {"input_features": _spectrogram(samples)[None, None]}
    return unit(model.run(["audio_embeds"], given)[0][0])


def _tokenizer(vocabulary: Path) -> SpacedBytePairs:
    return SpacedBytePairs(vocabulary.parent)


def _describe(words: str) -> np.ndarray:
    """Return the 512 numbers of the sounds that a description fits.

    The model learned from sentences, and finds more for "The sound of rain." than for "rain".
    """
    ids = loaded(_ID, "vocab.json", _tokenizer).encode(f"The sound of {words.strip(' .')}.")
    model = loaded(_ID, "text_model_quantized.onnx", session)
    return unit(model.run(["text_embeds"], {"input_ids": np.array([ids])})[0][0])


async def recording(
    address: str, seconds: float, media_type: str, soon: bool = False
) -> np.ndarray | None:
    """Return the vector of a recording of any length, None when nothing is on it.

    Up to four minutes are heard completely. Of more, 24 pieces at equal distances are read, and
    nothing in between, so an hour takes as long as four minutes.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        seconds: How long the recording is.
        media_type: The type that the item says it has.
        soon: Whether somebody waits for it.

    Raises:
        Unreadable: If there is no sound in the file, or ffmpeg is missing.
    """
    count = min(_MOST, max(1, round(seconds / _SECONDS)))
    heard = []
    for n in range(count):
        start = max(0.0, (n + 0.5) * seconds / count - _SECONDS / 2)
        samples = await sound_of(address, _RATE, media_type, start=start, seconds=_SECONDS)
        if len(samples) and np.abs(samples).max() > _SILENT:
            heard += await each(_hear, [samples], soon)
    return filled(together(heard)) if heard else None


async def descriptions(words: Sequence[str]) -> list[np.ndarray]:
    """Return for each description the vector that finds sounds it fits."""
    found = await each(_describe, words, soon=len(words) == 1)
    return [filled(vector) for vector in found]


@cache
def _speech() -> np.ndarray:
    return np.stack([filled(_describe(words)) for words in _SPEECH])


def has_speech(recordings: np.ndarray) -> np.ndarray:
    """Say for each of some vectors whether anybody speaks in that recording.

    The models for voices and for speech always find something, also in the noise of an engine.
    """
    return (recordings @ _speech().T).max(1) >= _SPEAKS
