"""Speech to text word for word, with "uh" and half words, by Cohere Transcribe 2."""

import unicodedata
from collections.abc import Iterator
from itertools import pairwise
from pathlib import Path

import numpy as np
import torch
from numpy.typing import NDArray
from transformers import AutoProcessor, CohereAsrV2ForConditionalGeneration

from openannotate_ml.media import SAMPLE_RATE
from openannotate_ml.runtime import Runtime
from openannotate_ml.words import Word, grouped

LANGUAGES = frozenset(
    ["ar", "de", "el", "en", "es", "fr", "it", "ja", "ko", "nl", "pl", "pt", "vi", "zh"]
)
_WITHOUT_SPACES = {"ja", "zh"}
_WINDOW = 35 * SAMPLE_RATE  # it hears this much at a time
_LAST = 5 * SAMPLE_RATE  # of it, in which the quietest moment is looked for, to end there
_MOMENT = SAMPLE_RATE // 10
_SILENCE = 1e-4  # quieter than this is no speech
_LONGEST = 440  # pieces of text in a window, as it was trained; more is a phrase without end


class VerbatimTranscriber:
    """Writes down what is said as it is said. Each window ends where it is quiet."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        self._device = device
        self._dtype = torch.float32 if device.type == "cpu" else torch.bfloat16
        model = CohereAsrV2ForConditionalGeneration.from_pretrained(folder, dtype=self._dtype)
        self._model = model.to(device).eval()
        self._processor = AutoProcessor.from_pretrained(folder)
        labels = self._processor.alignment_tokenizer
        self._blank = labels.convert_tokens_to_ids(self._processor.word_start_token)

    def __call__(self, sound: Iterator[NDArray], language: str) -> Iterator[Word]:
        """Yield the words in order.

        Args:
            sound: One channel of 16,000 samples a second, in pieces of any length.
            language: What is spoken, one of LANGUAGES.
        """
        buffer, start = np.empty(0, np.float32), 0
        while True:
            while len(buffer) < _WINDOW and (piece := next(sound, None)) is not None:
                buffer = np.concatenate([buffer, piece])
            if len(buffer) < SAMPLE_RATE // 10:
                return
            window = buffer[: _quietest(buffer)] if len(buffer) >= _WINDOW else buffer
            if np.sqrt(np.mean(window**2)) > _SILENCE:
                yield from self._hear(window, language, start * 1000 // SAMPLE_RATE)
            buffer, start = buffer[len(window) :], start + len(window)

    def _hear(self, window: NDArray, language: str, begin: int) -> list[Word]:
        given = self._processor.apply_transcription_request(window, language=language)
        given.pop("audio_chunk_index", None)
        mask = given["attention_mask"]

        def write() -> tuple:
            output = self._model.generate(
                **given.to(self._device, dtype=self._dtype),
                return_alignment_logits=True,
                output_logits=True,
                max_new_tokens=_LONGEST,
            )
            logits = torch.stack([step[0].float() for step in output.logits])
            tokens = output.sequences[0, -len(logits) :]
            sureness = logits.log_softmax(-1).gather(1, tokens[:, None])[:, 0].exp()
            return tokens.tolist(), sureness.tolist(), output.alignment_logits

        tokens, sureness, heard = self._runtime.compute(write)
        special = set(self._processor.tokenizer.all_special_ids)
        pieces = [(t, s) for t, s in zip(tokens, sureness, strict=True) if t not in special]
        words = [
            (text, min(sure))
            for text, _, sure in grouped(pieces, self._text, language not in _WITHOUT_SPACES)
        ]
        times = self._times([text for text, _ in words], heard, mask)
        longest = len(window) * 1000 // SAMPLE_RATE
        return [
            Word(begin + start, begin + min(end, longest), text, sure)
            for (text, sure), (start, end) in zip(words, times, strict=True)
        ]

    def _text(self, pieces: list[int]) -> str:
        """Return the text of pieces with the space before it, which decoding would leave out."""
        tokenizer = self._processor.tokenizer
        text = tokenizer.decode(pieces)
        first = tokenizer.convert_ids_to_tokens(pieces[0])
        return f" {text.lstrip()}" if first.startswith(self._processor.word_start_token) else text

    def _times(self, words: list[str], heard: object, mask: torch.Tensor) -> list[tuple[int, int]]:
        """Return when each word begins and ends, in milliseconds.

        The model has a second part for this. It says for each 80 ms which sound is heard. The path
        of the words through that is the likeliest, and their edges are moved to where a third part
        hears words begin and end.
        """
        sounds = [
            [
                one
                for one in self._processor.alignment_tokenizer.encode(
                    unicodedata.normalize("NFKC", word).casefold(), add_special_tokens=False
                )
                if one != self._blank
            ]
            for word in words
        ]
        labels = [one for own in sounds for one in own]
        scores = heard.word_timestamp_logits[0].float().log_softmax(-1).cpu().numpy()
        each = self._processor.subsampling_factor
        scores = scores[: -(-int(mask[0].sum()) // each)]
        repeated = sum(a == b for a, b in pairwise(labels))
        while len(labels) + repeated > len(scores):  # somebody speaks very fast
            scores, each = np.repeat(scores, 2, axis=0), each / 2
        spans = [(round(a * each), round(b * each)) for a, b in path(scores, labels, self._blank)]
        timed, _ = self._processor._time_words(
            list(zip(words, sounds, strict=True)), spans, [0], heard, mask
        )
        found, known = [], iter(timed)
        for own in sounds:
            if own:
                _, start, end = next(known)
                found.append((round(start * 1000), round(end * 1000)))
            else:  # only signs, which are said with what comes before
                found.append((found[-1][1],) * 2 if found else (0, 0))
        return found


def path(scores: NDArray, labels: list[int], blank: int) -> list[tuple[int, int]]:
    """Return the first frame of each label and the one after its last, on the likeliest path.

    Args:
        scores: The logarithm of how likely each label is, by frame.
        labels: What is said, in order. Between two of them nothing may be said.
        blank: The label that stands for nothing.
    """
    if not labels:
        return []
    states = np.full(2 * len(labels) + 1, blank)
    states[1::2] = labels
    # Nothing lies between two different labels, or something does. Between two equal ones it must.
    can_skip = np.zeros(len(states), bool)
    can_skip[3::2] = states[3::2] != states[1:-2:2]
    best = np.full(len(states), -np.inf)
    best[:2] = scores[0, states[:2]]
    came = np.zeros((len(scores), len(states)), np.int8)
    for at in range(1, len(scores)):
        before = np.full((3, len(states)), -np.inf)
        before[0], before[1, 1:] = best, best[:-1]
        before[2, 2:] = np.where(can_skip[2:], best[:-2], -np.inf)
        came[at] = before.argmax(0)
        best = before.max(0) + scores[at, states]
    state = len(states) - 1 if best[-1] >= best[-2] else len(states) - 2
    found = [[0, 0] for _ in labels]
    for at in range(len(scores) - 1, -1, -1):
        if state % 2:
            own = found[state // 2]
            own[0], own[1] = at, own[1] or at + 1
        state -= int(came[at, state])
    return [(start, end) for start, end in found]


def _quietest(samples: NDArray) -> int:
    """Return where to end a window: the middle of the quietest moment near its end."""
    last = samples[_WINDOW - _LAST : _WINDOW]
    loud = (last[: len(last) // _MOMENT * _MOMENT].reshape(-1, _MOMENT) ** 2).mean(1)
    # The latest of those that are about as quiet, for long windows.
    quiet = np.flatnonzero(loud <= loud.min() * 1.5 + 1e-12)[-1]
    return _WINDOW - _LAST + int(quiet) * _MOMENT + _MOMENT // 2
