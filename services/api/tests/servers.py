"""Real HTTP servers on this machine that stand in for the systems of other people."""

import asyncio
import contextlib
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import uvicorn


@dataclass
class Call:
    """A request a fake server got."""

    method: str
    path: str
    headers: dict[str, str]
    body: bytes

    @property
    def json(self) -> Any:
        return json.loads(self.body)


# What a fake server answers: a status, the body as bytes or as what to send as JSON, and headers.
Answer = tuple[int, Any] | tuple[int, Any, dict[str, str]]


@contextlib.asynccontextmanager
async def serve(answer: Callable[[Call], Awaitable[Answer]]) -> AsyncIterator[str]:
    """Run a server that answers with this function. Gives its address."""

    async def app(scope, receive, send):
        body, more = b"", True
        while more:
            message = await receive()
            body, more = body + message.get("body", b""), message.get("more_body", False)
        headers = {k.decode(): v.decode() for k, v in scope["headers"]}
        call = Call(scope["method"], scope["path"], headers, body)
        status, content, *extra = await answer(call)
        if not isinstance(content, bytes):
            content = b"" if content is None else json.dumps(content).encode()
        sent = {"content-type": "application/json"} | (extra[0] if extra else {})
        raw = [(k.encode(), v.encode()) for k, v in sent.items()]
        await send({"type": "http.response.start", "status": status, "headers": raw})
        await send({"type": "http.response.body", "body": content})

    async with _running(app) as url:
        yield url


@contextlib.asynccontextmanager
async def talker(say: Callable[[Any], AsyncIterator[str]]) -> AsyncIterator[str]:
    """Run a language model that streams, as endpoints with the OpenAI chat API do.

    Args:
        say: Gets the request, and yields the answer in pieces. Raising an error breaks it off.
    """

    async def app(scope, receive, send):
        body, more = b"", True
        while more:
            message = await receive()
            body, more = body + message.get("body", b""), message.get("more_body", False)
        asked = json.loads(body)
        raw = [(b"content-type", b"text/event-stream")]
        await send({"type": "http.response.start", "status": 200, "headers": raw})

        async def chunk(delta, ended=None, **about):
            choice = {"index": 0, "delta": delta, "finish_reason": ended}
            told = {"model": f"{asked['model']}-0125", "choices": [choice]} | about
            line = f"data: {json.dumps(told)}\n\n".encode()
            await send({"type": "http.response.body", "body": line, "more_body": True})

        async for text in say(asked):
            await chunk({"content": text})
        await chunk({}, "stop")
        await chunk({}, choices=[], usage={"completion_tokens": 7})
        await send({"type": "http.response.body", "body": b"data: [DONE]\n\n"})

    async with _running(app) as url:
        yield url


@contextlib.asynccontextmanager
async def _running(app: Any) -> AsyncIterator[str]:
    config = uvicorn.Config(app, port=0, lifespan="off", log_level="critical", access_log=False)
    server = uvicorn.Server(config)
    running = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.005)
    yield f"http://127.0.0.1:{server.servers[0].sockets[0].getsockname()[1]}"
    server.should_exit = server.force_exit = True
    await running
