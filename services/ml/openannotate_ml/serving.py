"""The web part of a model server: the routes of protocol.py, the key, and errors as text.

This is all that somebody needs to put their own model behind OpenAnnotate; see
examples/custom_model.py. Handlers are ordinary blocking functions. Each request runs in its own
thread, so a handler whose model cannot be used by two threads at once needs a lock.
"""

import asyncio
import functools
import hmac
import logging
import threading
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from pathlib import Path
from typing import Any, Protocol

import anyio
import anyio.to_thread
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse

from openannotate_ml.protocol import (
    Capabilities,
    Capability,
    EmbedRequest,
    EmbedResponse,
    Findings,
    Mark,
    Outlined,
    PredictRequest,
    PredictResponse,
    Session,
    SessionRequest,
    Training,
    TrainRequest,
)
from openannotate_ml.settings import Settings

log = logging.getLogger("openannotate_ml")
_gone: ContextVar[threading.Event | None] = ContextVar("gone", default=None)


_MOST_BYTES = 100 * 1024**2  # of a picture that somebody sends


class Trainer(Protocol):
    """What a server needs to make models from labels."""

    def start(self, request: TrainRequest) -> Training:
        """Have a model made, and answer at once."""
        ...

    def status(self, id_: str) -> Training:
        """Say how far a training is."""
        ...

    def stop(self, id_: str) -> Training:
        """End a training with the best it has."""
        ...

    def delete(self, id_: str) -> None:
        """Remove a model or a training."""
        ...

    def file(self, id_: str) -> tuple[Path, str]:
        """Return the ZIP of a model and what to call it."""
        ...

    def find(self, id_: str, picture: bytes, min_confidence: float | None) -> Findings:
        """Return the objects in a picture."""
        ...


class OpenScans(Protocol):
    """What a server needs to outline things in medical images from clicks. See sessions.py."""

    def start(self, request: SessionRequest) -> Session:
        """Open a scan."""
        ...

    def mark(self, id_: str, mark: Mark) -> Outlined:
        """Take one more mark."""
        ...

    def undo(self, id_: str) -> Outlined:
        """Take the last mark back."""
        ...

    def clear(self, id_: str) -> Outlined:
        """Get ready for another thing in the same scan."""
        ...

    def end(self, id_: str) -> None:
        """Close a scan."""
        ...


class NobodyWaits(Exception):
    """The client hung up, so the answer is not needed any more."""


def stop_if_nobody_waits() -> None:
    """End the current request when its client has hung up. Call it between slow steps."""
    gone = _gone.get()
    if gone is not None and gone.is_set():
        raise NobodyWaits


def create_app(
    capabilities: Callable[[], list[Capability]],
    predict: Callable[[PredictRequest], PredictResponse],
    embed: Callable[[EmbedRequest], EmbedResponse] | None = None,
    trainer: Trainer | None = None,
    scans: OpenScans | None = None,
    *,
    key: str | None = None,
    health: Callable[[], dict[str, Any]] = dict,
) -> FastAPI:
    """Return the web app of a model server.

    Args:
        capabilities: What the server can do now.
        predict: Answers POST /predict. Raise HTTPException to tell the person what is wrong.
        embed: Answers POST /embed.
        trainer: Makes models from labels.
        scans: Outlines things in medical images from clicks.
        key: What clients must send as a bearer token. Read from OA_ML_KEY when omitted.
        health: More to say on GET /healthz.
    """
    key = key or Settings.from_env().key
    # The interactive documentation would load scripts from another host.
    app = FastAPI(title="OpenAnnotate model server", docs_url=None, redoc_url=None)
    threads = anyio.CapacityLimiter(100)

    async def check_key(request: Request) -> None:
        sent = request.headers.get("authorization", "")
        if key and not hmac.compare_digest(sent.encode(), f"Bearer {key}".encode()):
            raise HTTPException(401, "The key is missing or wrong. It is the OA_ML_KEY setting.")

    async def run[Answer](request: Request, handler: Callable[[], Answer]) -> Answer:
        gone = threading.Event()
        _gone.set(gone)  # copied into the thread

        async def watch() -> None:
            while not await request.is_disconnected():
                await asyncio.sleep(0.5)
            gone.set()

        watching = asyncio.create_task(watch())
        try:
            return await _in_thread(handler, threads)
        finally:
            watching.cancel()

    @app.get("/healthz")
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", **health()}

    @app.get("/capabilities", dependencies=[Depends(check_key)])
    async def get_capabilities() -> Capabilities:
        return Capabilities(capabilities=capabilities(), trains=trainer is not None)

    @app.post("/predict", dependencies=[Depends(check_key)])
    async def post_predict(body: PredictRequest, request: Request) -> PredictResponse:
        able = [c for c in capabilities() if c.task == body.task]
        if not able:
            raise HTTPException(422, f"This server has no model for {body.task}.")
        if all(body.item.modality not in c.modalities for c in able):
            works_on = " and ".join(sorted({m for c in able for m in c.modalities}))
            raise HTTPException(
                422, f"{body.task} works on {works_on}, and this item is {body.item.modality}."
            )
        return await run(request, functools.partial(predict, body))

    if embed is not None:

        @app.post("/embed", dependencies=[Depends(check_key)])
        async def post_embed(body: EmbedRequest, request: Request) -> EmbedResponse:
            return await run(request, functools.partial(embed, body))

    if trainer is not None:
        _add_training(app, trainer, run, Depends(check_key))
    if scans is not None:
        _add_sessions(app, scans, run, Depends(check_key))

    @app.exception_handler(RequestValidationError)
    async def invalid(request: Request, error: RequestValidationError) -> JSONResponse:
        problems = [f"{'.'.join(map(str, e['loc'][1:]))}: {e['msg']}" for e in error.errors()]
        return JSONResponse({"detail": "; ".join(problems)}, 422)

    return app


def _add_training(app: FastAPI, trainer: Trainer, run: Callable[..., Any], key: Any) -> None:
    routes = APIRouter(dependencies=[key])

    @routes.post("/train")
    async def post_train(body: TrainRequest, request: Request) -> Training:
        return await run(request, lambda: trainer.start(body))

    @routes.get("/train/{id_}")
    async def get_training(id_: str, request: Request) -> Training:
        return await run(request, lambda: trainer.status(id_))

    @routes.post("/train/{id_}/stop")
    async def stop_training(id_: str, request: Request) -> Training:
        return await run(request, lambda: trainer.stop(id_))

    @routes.delete("/models/{id_}", status_code=204)
    async def delete_model(id_: str, request: Request) -> None:
        await run(request, lambda: trainer.delete(id_))

    @routes.get("/models/{id_}/file")
    async def get_file(id_: str, request: Request) -> FileResponse:
        path, name = await run(request, lambda: trainer.file(id_))
        return FileResponse(path, media_type="application/zip", filename=name)

    @routes.post("/models/{id_}/find")
    async def post_find(
        id_: str, request: Request, min_confidence: float | None = None
    ) -> Findings:
        picture = bytearray()
        async for part in request.stream():
            picture += part
            if len(picture) > _MOST_BYTES:
                raise HTTPException(413, "Send a picture of at most 100 MB.")
        return await run(request, lambda: trainer.find(id_, bytes(picture), min_confidence))

    app.include_router(routes)


def _add_sessions(app: FastAPI, scans: OpenScans, run: Callable[..., Any], key: Any) -> None:
    routes = APIRouter(dependencies=[key])

    @routes.post("/sessions")
    async def post_session(body: SessionRequest, request: Request) -> Session:
        return await run(request, lambda: scans.start(body))

    @routes.post("/sessions/{id_}/marks")
    async def post_mark(id_: str, body: Mark, request: Request) -> Outlined:
        return await run(request, lambda: scans.mark(id_, body))

    @routes.post("/sessions/{id_}/undo")
    async def undo_mark(id_: str, request: Request) -> Outlined:
        return await run(request, lambda: scans.undo(id_))

    @routes.post("/sessions/{id_}/clear")
    async def clear_marks(id_: str, request: Request) -> Outlined:
        return await run(request, lambda: scans.clear(id_))

    @routes.delete("/sessions/{id_}", status_code=204)
    async def end_session(id_: str, request: Request) -> None:
        await run(request, lambda: scans.end(id_))

    app.include_router(routes)


async def _in_thread[Answer](
    handler: Callable[[], Answer], threads: anyio.CapacityLimiter
) -> Answer:
    call: Callable[..., Awaitable[Answer]] = anyio.to_thread.run_sync
    try:
        return await call(handler, limiter=threads)
    except HTTPException:
        raise
    except NobodyWaits:
        raise HTTPException(499, "The client hung up.") from None
    except Exception as error:
        log.exception("a request failed")
        raise HTTPException(500, f"The model failed: {type(error).__name__}: {error}") from error
