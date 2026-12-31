"""Asking a model for the next message of a conversation, and reading it while it is written.

Endpoints with the OpenAI chat API differ in small things: which words they have for the greatest
length, whether another temperature than the usual one is allowed, where they put what a model
thinks before it answers, and whether they stream at all. What one of them refuses is left out and
remembered for as long as this process runs. A function that somebody serves speaks protocol.py.
"""

import json
from collections.abc import AsyncGenerator, Sequence
from dataclasses import dataclass
from typing import Any

import httpx
from pydantic import ValidationError

from openannotate_server.assist import ModelBusy, ModelError, ModelRefused, capabilities_of, lines
from openannotate_server.models import ModelConnection
from openannotate_server.protocol import ReplyPiece, ReplyRequest

Json = dict[str, Any]

_NOT_ITS_FORM = "The answer does not have the form of the OpenAI chat API"
_refused: dict[tuple[str, str], frozenset[str]] = {}  # what each model does not take


@dataclass
class Piece:
    """What has come since the last piece."""

    text: str = ""
    thinks: bool = False  # it is busy with words that are not part of the answer
    has_thought: bool = False  # it was, at some time before the end of this piece
    version: str | None = None  # what the model calls itself
    tokens: int | None = None  # how many it wrote in all
    cut: bool = False  # it reached the greatest length


def can_reply(model: ModelConnection) -> bool:
    """Return whether people can talk with a model."""
    return model.kind == "openai" or any(c.task == "reply" for c in capabilities_of(model))


async def reply(
    http: httpx.AsyncClient,
    model: ModelConnection,
    messages: Sequence[Json],
    *,
    temperature: float | None,
    max_tokens: int,
) -> AsyncGenerator[Piece]:
    """Yield the next message of a conversation while a model writes it.

    Raises:
        ModelError: If it does not answer, or stops before it is done.
    """
    pieces = _of_function if model.kind == "http" else _of_endpoint
    thoughts, has_thought = _Thoughts(), False
    async for piece in pieces(http, model, messages, temperature, max_tokens):
        has_thought |= piece.thinks
        if piece.text:
            piece.text = thoughts.cut_out(piece.text)
            piece.thinks = thoughts.is_open
        piece.has_thought = has_thought or thoughts.were_any
        yield piece
    if rest := thoughts.rest():
        yield Piece(rest)


async def _of_function(
    http: httpx.AsyncClient,
    model: ModelConnection,
    messages: Sequence[Json],
    temperature: float | None,
    max_tokens: int,
) -> AsyncGenerator[Piece]:
    request = ReplyRequest(messages=[*messages], temperature=temperature, max_tokens=max_tokens)
    name = next((c.model for c in capabilities_of(model) if c.task == "reply"), None)
    async for line in lines(http, model, "/reply", request.model_dump(mode="json")):
        if not line:
            continue
        try:
            piece = ReplyPiece.model_validate_json(line)
        except ValidationError as exc:
            raise ModelRefused("The answer does not follow the protocol of model servers") from exc
        if piece.detail:
            raise ModelError(piece.detail)
        yield Piece(piece.text, version=name)
        if piece.done:
            return
    raise ModelBusy("The answer broke off")


async def _of_endpoint(
    http: httpx.AsyncClient,
    model: ModelConnection,
    messages: Sequence[Json],
    temperature: float | None,
    max_tokens: int,
) -> AsyncGenerator[Piece]:
    place = (model.url, str(model.config["model"]))
    while True:
        body = _body(model, messages, temperature, max_tokens, _refused.get(place, frozenset()))
        has_begun = False
        try:
            async for piece in _stream(http, model, body):
                has_begun = True
                yield piece
            return
        except ModelError as exc:
            other = None if has_begun or type(exc) is not ModelError else _wrong_in(body, str(exc))
            if other is None:
                raise
            if other == "limit":  # too long for this conversation, but not for others
                max_tokens = 0
            else:
                _refused[place] = _refused.get(place, frozenset()) | {other}


def _body(
    model: ModelConnection,
    messages: Sequence[Json],
    temperature: float | None,
    max_tokens: int,
    refused: frozenset[str],
) -> Json:
    body: Json = {"model": model.config["model"], "messages": [*messages], "stream": True}
    if temperature is not None and "temperature" not in refused:
        body["temperature"] = temperature
    if max_tokens:
        body["max_completion_tokens" if "max_tokens" in refused else "max_tokens"] = max_tokens
    if "stream_options" not in refused:
        body["stream_options"] = {"include_usage": True}
    return body


def _wrong_in(body: Json, message: str) -> str | None:
    """Return what to leave out, or to say in another way, after an endpoint refused a request."""
    if "stream_options" in body and "stream_options" in message:
        return "stream_options"
    if "max_tokens" in body and "max_completion_tokens" in message:
        return "max_tokens"
    if "temperature" in body and "temperature" in message:
        return "temperature"
    has_limit = "max_tokens" in body or "max_completion_tokens" in body
    return "limit" if has_limit and ("max_" in message or "maximum" in message) else None


async def _stream(
    http: httpx.AsyncClient, model: ModelConnection, body: Json
) -> AsyncGenerator[Piece]:
    ended, whole = False, ""
    async for line in lines(http, model, "/chat/completions", body):
        field, _, said = line.partition(":")
        if field != "data":
            # Comments keep the connection open. Anything else is an answer that is not streamed.
            whole += line if field not in ("", "event", "id", "retry") else ""
            continue
        if said.strip() == "[DONE]":
            return
        piece, is_last = _read(said, "delta")
        ended |= is_last
        yield piece
    if whole:
        piece, _ = _read(whole, "message")
        yield piece
    elif not ended:
        raise ModelBusy("The answer broke off")


def _read(said: str, part: str) -> tuple[Piece, bool]:
    """Read one chunk of an answer. Returns it, and whether it says that the answer ends."""
    try:
        chunk = json.loads(said)
        if wrong := chunk.get("error"):
            raise ModelError(str(wrong.get("message") if isinstance(wrong, dict) else wrong)[:500])
        piece = Piece(version=chunk.get("model") or None)
        piece.tokens = (chunk.get("usage") or {}).get("completion_tokens")
        choice = next(iter(chunk.get("choices") or []), None)
        if choice is None:
            return piece, False
        message = choice.get(part) or {}
        content = message.get("content") or message.get("refusal") or ""
        if isinstance(content, list):  # Mistral puts thoughts and text in pieces of their own
            piece.thinks = any(p.get("type") == "thinking" for p in content)
            content = "".join(p.get("text") or "" for p in content)
        piece.text = content
        piece.thinks |= bool(message.get("reasoning_content") or message.get("reasoning"))
        ended = choice.get("finish_reason")
    except (ValueError, AttributeError, TypeError) as exc:
        raise ModelRefused(_NOT_ITS_FORM) from exc
    if ended == "content_filter":
        raise ModelError("The service of this model blocked the answer")
    piece.cut = ended == "length"
    return piece, bool(ended)


_OPEN, _CLOSE = "<think>", "</think>"


class _Thoughts:
    """Leaves out what some models write between <think> tags before they answer."""

    def __init__(self) -> None:
        self.is_open = False
        self.were_any = False
        self._is_over = False  # the answer has begun
        self._held = ""

    def cut_out(self, text: str) -> str:
        """Take the next words, and return those that belong to the answer."""
        self._held += text
        if not self._is_over and not self.is_open:
            self._held = self._held.lstrip()
            if self._held.startswith(_OPEN):
                self.is_open = self.were_any = True
            elif _OPEN.startswith(self._held):
                return ""  # may still become a tag
            else:
                self._is_over = True
        if self.is_open:
            _, tag, after = self._held.partition(_CLOSE)
            if not tag:
                self._held = self._held[-len(_CLOSE) :]
                return ""
            self.is_open, self._is_over, self._held = False, True, after.lstrip()
            if not self._held:
                self._is_over = False  # and with it the line breaks before the answer
                return ""
        text, self._held = self._held, ""
        return text

    def rest(self) -> str:
        """Return what was held back, when nothing follows."""
        return "" if self.is_open else self._held
