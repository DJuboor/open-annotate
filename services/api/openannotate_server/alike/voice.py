"""Who speaks in a recording: the same person lies together, whatever is said in any language.

ReDimNet2 (B3) turns a voice into 192 numbers. It takes the sound itself: the filter banks are its
first layers, so nothing is computed here that could differ from what it learned with. Of two
people who read books aloud, 1 pair in 1,000 is as close as recordings of one person usually are.

A long recording is not read from start to end. Up to 12 stretches, spread evenly, are decoded, the
loudest part of each is kept, and each becomes a vector. What the recording gets is the voice that
is heard in most of them, and not the average of everybody, which would be nobody's voice.
"""

from collections.abc import Sequence

import numpy as np

from openannotate_server.alike import running
from openannotate_server.alike.running import each, filled, loaded, session, together, unit
from openannotate_server.media.ffmpeg import sound_of

MODEL = "built-in-voice-1"  # recordings are read again when it changes
SIZE = 192  # numbers that say who speaks
# The mean distance below which recordings are of one person. Measured with 148 people and clips of
# two seconds and more: of 100 pairs in the groups that come out, 98 are of one person, and of 100
# pairs of one person, 94 are in one group. With clips of one second, only 44 are.
SAME = 0.45

_ID = "redimnet2"
_RATE = 16_000
_STRETCHES = 12
_DECODED, _KEPT = 8 * _RATE, 4 * _RATE  # of each stretch: what is read, and what is used of it
_SHORTEST = _RATE // 2  # less than this says nothing about who it is
_BLOCK = _RATE // 10
_SILENT = 1e-3  # -60 dB, quieter than the noise of any microphone
_QUIETER = 0.05  # blocks this much quieter than the loud ones are pauses: -26 dB
_ALIKE = 0.5  # similarity of two parts of one recording in which the same person speaks


def is_installed() -> bool:
    """Return whether the files of the model are there."""
    return running.is_installed(_ID)


def _hear(samples: np.ndarray) -> np.ndarray | None:
    """Return the 192 numbers of a stretch in which one person speaks.

    None when it is silent or shorter than half a second. How loud it is does not matter.
    """
    if len(samples) < _SHORTEST or np.abs(samples).max() < _SILENT:
        return None
    model = loaded(_ID, "redimnet2_b3.onnx", session)
    return unit(model.run(["embedding"], {"input_values": samples[None]})[0][0])


def _spoken(samples: np.ndarray) -> np.ndarray:
    """Return the sound without its pauses, by loudness alone."""
    blocks = samples[: len(samples) // _BLOCK * _BLOCK].reshape(-1, _BLOCK)
    if not len(blocks):
        return samples[:0]
    loud = np.sqrt((blocks**2).mean(1))
    return blocks[loud > max(_SILENT, _QUIETER * np.quantile(loud, 0.9))].ravel()


async def _parts(address: str, seconds: float, media_type: str) -> list[np.ndarray]:
    """Return the parts of a recording that stand for it: up to 12, of 4 seconds or less."""
    if seconds * _RATE <= _STRETCHES * _DECODED:
        stretches = [_spoken(await sound_of(address, _RATE, media_type))]
    else:
        length = _DECODED / _RATE
        starts = np.linspace(0, seconds - length, _STRETCHES)
        read = [
            await sound_of(address, _RATE, media_type, start=float(start), seconds=length)
            for start in starts
        ]
        stretches = [_spoken(samples)[:_KEPT] for samples in read]
    parts = [s[at : at + _KEPT] for s in stretches for at in range(0, max(len(s), 1), _KEPT)]
    # A short rest says little, unless there is nothing else.
    long = [part for part in parts if len(part) >= _KEPT // 2]
    parts = long or [part for part in parts if len(part) >= _SHORTEST]
    chosen = np.linspace(0, len(parts) - 1, min(len(parts), _STRETCHES)).round().astype(int)
    return [parts[n] for n in chosen]


def _main_voice(vectors: Sequence[np.ndarray]) -> np.ndarray:
    """Return the voice that is heard in most parts of a recording."""
    every = np.stack(vectors)
    is_alike = every @ every.T > _ALIKE
    return together(every[is_alike[is_alike.sum(1).argmax()]])


async def recording(
    address: str, seconds: float, media_type: str, soon: bool = False
) -> np.ndarray | None:
    """Return the vector of who speaks most in a recording, None when it is silent.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        seconds: How long the recording is.
        media_type: The type that the item says it has.
        soon: Whether somebody waits for it.

    Raises:
        Unreadable: If there is no sound in the file, or ffmpeg is missing.
    """
    found = await each(_hear, await _parts(address, seconds, media_type), soon)
    voices = [vector for vector in found if vector is not None]
    return filled(_main_voice(voices)) if voices else None
