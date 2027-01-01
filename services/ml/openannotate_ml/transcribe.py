"""Speech to text with Whisper, for recordings of any length."""

import math
import zlib
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from numpy.typing import NDArray
from transformers import WhisperForConditionalGeneration, WhisperProcessor
from transformers.modeling_outputs import BaseModelOutput

from openannotate_ml.media import SAMPLE_RATE
from openannotate_ml.runtime import Runtime

_WINDOW = 30 * SAMPLE_RATE  # Whisper hears 30 seconds at a time
_TIMESTAMP_MS = 20
_SILENCE = 1e-4  # quieter than this is no speech, and Whisper invents words for it
_TEMPERATURES = (0.0, 0.2, 0.4, 0.6, 0.8, 1.0)


@dataclass(frozen=True)
class Said:
    """A sentence or so, with its time in milliseconds from the start of the sound."""

    start_ms: int
    end_ms: int
    text: str
    confidence: float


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

    def __call__(self, sound: Iterator[NDArray], hint: str | None = None) -> Iterator[Said]:
        """Yield what is said, in order.

        Args:
            sound: One channel of 16,000 samples a second, in pieces of any length.
            hint: Names and terms that occur, which helps to spell them.
        """
        prompt = None
        if hint:
            prompt = self._processor.get_prompt_ids(hint, return_tensors="pt")
        language = None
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
                heard, language, used = self._hear(window, language, prompt)
                begin = round(start / SAMPLE_RATE * 1000)
                for said in heard:
                    yield Said(
                        begin + said.start_ms, begin + said.end_ms, said.text, said.confidence
                    )
            buffer = buffer[used:]
            start += used

    def _hear(
        self, window: NDArray, language: str | None, prompt: torch.Tensor | None
    ) -> tuple[list[Said], str | None, int]:
        """Return what is said in a window, its language, and how many samples are dealt with."""
        features = self._processor.feature_extractor(
            window, sampling_rate=SAMPLE_RATE, return_tensors="pt"
        ).input_features

        def listen() -> tuple[torch.Tensor, torch.Tensor]:
            heard = features.to(self._device, self._dtype)
            states = self._model.get_encoder()(heard).last_hidden_state
            begin = torch.tensor([[self._model.config.decoder_start_token_id]], device=self._device)
            output = self._model(encoder_outputs=(states,), decoder_input_ids=begin)
            return states, output.logits[0, -1].float().cpu()

        states, first = self._runtime.compute(listen)
        no_speech = float(first.softmax(-1)[self._no_speech])
        if language is None and self._languages and no_speech < 0.6:
            language = max(self._languages, key=lambda name: float(first[self._languages[name]]))

        # A poor or repetitive answer is tried again with more variation.
        for temperature in _TEMPERATURES:
            tokens, scores = self._runtime.compute(
                lambda temperature=temperature: self._write(states, language, prompt, temperature)
            )
            sureness = sum(scores) / len(scores)
            if sureness >= -1 and _repetition(self._processor.decode(tokens)) <= 2.4:
                break
        if no_speech > 0.6 and sureness < -1:
            return [], language, len(window)
        found, used = self._sentences(tokens, scores, len(window))
        return found, language, used

    def _write(
        self,
        states: torch.Tensor,
        language: str | None,
        prompt: torch.Tensor | None,
        temperature: float,
    ) -> tuple[list[int], list[float]]:
        """Return the tokens of an answer and the log-probability of each."""
        spoken = {"language": language, "task": "transcribe"} if self._languages else {}
        output = self._model.generate(
            encoder_outputs=BaseModelOutput(states),
            return_timestamps=True,
            return_dict_in_generate=True,
            output_logits=True,
            force_unique_generate_call=True,
            prompt_ids=None if prompt is None else prompt.to(self._device),
            temperature=temperature,
            **spoken,
        )
        logits = torch.stack([step[0].float() for step in output.logits])
        tokens = output.sequences[0, -len(logits) :].to(logits.device)
        scores = logits.log_softmax(-1).gather(1, tokens[:, None])[:, 0]
        return tokens.tolist(), scores.tolist()

    def _sentences(
        self, tokens: list[int], scores: list[float], samples: int
    ) -> tuple[list[Said], int]:
        """Split an answer at its timestamps, and return how many samples it deals with.

        <0.00> Hello there. <1.40><1.40> How are <EOS> holds one complete sentence. The next
        window starts at 1.40, to hear the second one whole.
        """
        length_ms = round(samples / SAMPLE_RATE * 1000)
        found: list[Said] = []
        begin = 0
        words: list[int] = []
        sureness: list[float] = []

        def finish(end: int) -> None:
            text = self._processor.tokenizer.decode(words, skip_special_tokens=True).strip()
            end = min(max(end, begin + _TIMESTAMP_MS), length_ms)
            if text and end > begin:
                confidence = math.exp(sum(sureness) / len(sureness))
                found.append(Said(begin, end, text, confidence))
            words.clear()
            sureness.clear()

        is_time = [token >= self._first_time for token in tokens]
        for token, score in zip(tokens, scores, strict=True):
            if token >= self._first_time:
                at = (token - self._first_time) * _TIMESTAMP_MS
                if words:
                    finish(at)
                begin = at
            elif token < self._model.config.eos_token_id:
                words.append(token)
                sureness.append(score)
        ends = [i for i, token in enumerate(tokens) if token == self._model.config.eos_token_id]
        last = is_time[: ends[0]] if ends else is_time
        goes_on = bool(words) or last[-2:] == [True, True]
        if goes_on and begin >= 1000:
            return found, min(begin * SAMPLE_RATE // 1000, samples)
        if words:
            finish(length_ms)
        return found, samples


def _repetition(text: str) -> float:
    """Return how well a text compresses. Whisper sometimes repeats a phrase without end."""
    data = text.encode()
    return len(data) / len(zlib.compress(data)) if data else 0.0
