"""Speech to text with Whisper, in nearly 100 languages, for recordings of any length."""

import math
import zlib
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path

import numpy as np
import torch
from numpy.typing import NDArray
from transformers import WhisperForConditionalGeneration, WhisperProcessor
from transformers.modeling_outputs import BaseModelOutput

from openannotate_ml.media import SAMPLE_RATE
from openannotate_ml.runtime import Runtime
from openannotate_ml.words import Word, grouped

_WINDOW = 30 * SAMPLE_RATE  # Whisper hears 30 seconds at a time
_TIMESTAMP_MS = 20
_HOP = 160  # samples from one frame of what it hears to the next
_SILENCE = 1e-4  # quieter than this is no speech, and Whisper invents words for it
_TEMPERATURES = (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)
_WITHOUT_SPACES = {"zh", "ja", "yue", "th", "lo", "my", "km", "bo"}


class Transcriber:
    """Whisper. Each window starts where the last complete sentence of the one before ended."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        self._device = device
        self._dtype = torch.float32 if device.type == "cpu" else torch.float16
        model = WhisperForConditionalGeneration.from_pretrained(folder, dtype=self._dtype)
        self._model = model.to(device).eval()
        self._processor = WhisperProcessor.from_pretrained(folder)
        options = self._model.generation_config
        self._first_time = options.no_timestamps_token_id + 1
        self._no_speech = options.no_timestamps_token_id - 1
        self._languages = options.lang_to_id if getattr(options, "is_multilingual", True) else {}

    def language(self, sound: Iterator[NDArray]) -> str | None:
        """Return the code of the language that is spoken first, such as "en". None without speech.

        Args:
            sound: One channel of 16,000 samples a second, in pieces of any length.
        """
        for window in _windows(sound):
            if self._languages and np.sqrt(np.mean(window**2)) > _SILENCE:
                _, first = self._listen(window)
                if self._is_speech(first):
                    name = max(self._languages, key=lambda n: float(first[self._languages[n]]))
                    return name.strip("<|>")
        return None

    def __call__(
        self, sound: Iterator[NDArray], language: str | None = None, hint: str | None = None
    ) -> Iterator[Word]:
        """Yield the words in order.

        Args:
            sound: One channel of 16,000 samples a second, in pieces of any length.
            language: What is spoken.
            hint: Names and terms that occur, which helps to spell them.
        """
        prompt = None
        if hint:
            prompt = self._processor.get_prompt_ids(hint, return_tensors="pt")
        buffer = np.empty(0, np.float32)
        start = 0  # of the buffer, in samples
        while True:
            while len(buffer) < _WINDOW and (piece := next(sound, None)) is not None:
                buffer = np.concatenate([buffer, piece])
            if len(buffer) < SAMPLE_RATE // 10:
                return
            window = buffer[:_WINDOW]
            used = len(window)
            if np.sqrt(np.mean(window**2)) > _SILENCE:
                heard, used = self._hear(window, language, prompt)
                begin = round(start / SAMPLE_RATE * 1000)
                for one in heard:
                    yield replace(one, start_ms=begin + one.start_ms, end_ms=begin + one.end_ms)
            buffer = buffer[used:]
            start += used

    def _listen(self, window: NDArray) -> tuple[torch.Tensor, torch.Tensor]:
        """Return what the model makes of a window, and how likely each first token is."""
        features = self._processor.feature_extractor(
            window, sampling_rate=SAMPLE_RATE, return_tensors="pt"
        ).input_features

        def listen() -> tuple[torch.Tensor, torch.Tensor]:
            heard = features.to(self._device, self._dtype)
            states = self._model.get_encoder()(heard).last_hidden_state
            begin = torch.tensor([[self._model.config.decoder_start_token_id]], device=self._device)
            output = self._model(encoder_outputs=(states,), decoder_input_ids=begin)
            return states, output.logits[0, -1].float().cpu()

        return self._runtime.compute(listen)

    def _is_speech(self, first: torch.Tensor) -> bool:
        return float(first.softmax(-1)[self._no_speech]) < 0.6

    def _hear(
        self, window: NDArray, language: str | None, prompt: torch.Tensor | None
    ) -> tuple[list[Word], int]:
        """Return the words of a window, and how many samples are dealt with."""
        states, first = self._listen(window)
        # A poor or repetitive answer is tried again with more variation.
        for temperature in _TEMPERATURES:
            tokens, scores, times = self._runtime.compute(
                lambda temperature=temperature: self._write(
                    states, language, prompt, temperature, len(window)
                )
            )
            sureness = sum(scores) / len(scores)
            if sureness >= -1 and _repetition(self._processor.decode(tokens)) <= 2.4:
                break
        if not self._is_speech(first) and sureness < -1:
            return [], len(window)
        return self._words(tokens, scores, times, len(window), language not in _WITHOUT_SPACES)

    def _write(
        self,
        states: torch.Tensor,
        language: str | None,
        prompt: torch.Tensor | None,
        temperature: float,
        samples: int,
    ) -> tuple[list[int], list[float], list[float]]:
        """Return the tokens of an answer, the log-probability of each, and when it is said.

        Where the model listens while it writes a token says when that is, in seconds. The last
        time is the end of the last token.
        """
        spoken = {"language": language or "en", "task": "transcribe"} if self._languages else {}
        output = self._model.generate(
            encoder_outputs=BaseModelOutput(states),
            return_timestamps=True,
            return_token_timestamps=True,
            return_dict_in_generate=True,
            num_frames=torch.tensor([samples // _HOP]),
            output_logits=True,
            force_unique_generate_call=True,
            prompt_ids=None if prompt is None else prompt.to(self._device),
            temperature=temperature,
            **spoken,
        )
        logits = torch.stack([step[0].float() for step in output["logits"]])
        tokens = output["sequences"][0, -len(logits) :].to(logits.device)
        scores = logits.log_softmax(-1).gather(1, tokens[:, None])[:, 0]
        times = output["token_timestamps"][0, -len(logits) :].tolist()
        return tokens.tolist(), scores.tolist(), [*times, samples / SAMPLE_RATE]

    def _words(
        self,
        tokens: list[int],
        scores: list[float],
        times: list[float],
        samples: int,
        has_spaces: bool,
    ) -> tuple[list[Word], int]:
        """Split an answer at its timestamps, and return how many samples it deals with.

        <0.00> Hello there. <1.40><1.40> How are <EOS> holds one complete sentence. The next
        window starts at 1.40, to hear the second one whole.
        """
        length_ms = round(samples / SAMPLE_RATE * 1000)
        found: list[Word] = []
        begin = 0
        own: list[int] = []  # places of the tokens of a sentence

        def finish(end: int) -> None:
            end = max(end, begin)
            pieces = [(tokens[place], scores[place]) for place in own]
            words = [
                Word(
                    *(round(times[place] * 1000) for place in (own[at[0]], own[at[-1]] + 1)),
                    text,
                    math.exp(min(sure)),
                )
                for text, at, sure in grouped(pieces, self._processor.tokenizer.decode, has_spaces)
            ]
            found.extend(w for w in _inside(words, begin, end) if w.start_ms < length_ms)
            own.clear()

        is_time = [token >= self._first_time for token in tokens]
        for place, token in enumerate(tokens):
            if token >= self._first_time:
                # It may hear words in the silence that fills up half a minute.
                at = min((token - self._first_time) * _TIMESTAMP_MS, length_ms)
                if own:
                    finish(at)
                begin = at
            elif token < self._model.config.eos_token_id:
                own.append(place)
        ends = [i for i, token in enumerate(tokens) if token == self._model.config.eos_token_id]
        last = is_time[: ends[0]] if ends else is_time
        goes_on = bool(own) or last[-2:] == [True, True]
        if goes_on and begin >= 1000:
            return found, min(begin * SAMPLE_RATE // 1000, samples)
        if own:
            finish(length_ms)
        return found, samples


def _inside(words: list[Word], begin: int, end: int) -> list[Word]:
    """Return the words of a sentence with times that lie in it.

    The model says when a sentence is said as well, and after silence that is right more often. So
    where most of its words would be elsewhere, they get a share of the sentence by their length.
    """
    inside = [
        replace(w, start_ms=min(max(w.start_ms, begin), end), end_ms=min(max(w.end_ms, begin), end))
        for w in words
    ]
    if sum(w.end_ms > w.start_ms for w in inside) * 2 >= len(words):
        return inside
    lengths = np.cumsum([0, *(len(w.text) for w in words)])
    at = begin + np.round(lengths / lengths[-1] * (end - begin)).astype(int)
    return [
        replace(w, start_ms=int(a), end_ms=int(b))
        for w, a, b in zip(words, at[:-1], at[1:], strict=True)
    ]


def _windows(sound: Iterator[NDArray]) -> Iterator[NDArray]:
    """Yield half a minute after the other."""
    buffer = np.empty(0, np.float32)
    for piece in sound:
        buffer = np.concatenate([buffer, piece])
        if len(buffer) >= _WINDOW:
            yield buffer[:_WINDOW]
            buffer = buffer[_WINDOW:]
    if len(buffer) >= SAMPLE_RATE // 10:
        yield buffer


def _repetition(text: str) -> float:
    """Return how well a text compresses. Whisper sometimes repeats a phrase without end."""
    data = text.encode()
    return len(data) / len(zlib.compress(data)) if data else 0.0
