"""The web application: API, files and, when it was built, the web interface."""

import asyncio
import contextlib
import logging
import re
from collections.abc import AsyncIterator
from importlib import import_module
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from pkgutil import iter_modules
from typing import Any

from fastapi import APIRouter, Depends, FastAPI, Response
from fastapi.responses import FileResponse
from fastapi.routing import APIRoute
from pydantic.json_schema import models_json_schema
from sqlalchemy import text
from starlette.convertors import PathConvertor, register_url_convertor
from starlette.datastructures import MutableHeaders
from starlette.middleware.gzip import DEFAULT_EXCLUDED_CONTENT_TYPES, GZipMiddleware
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from openannotate_server import api, queue, spaces, talking, visits
from openannotate_server.config import cfg_get
from openannotate_server.db import engine, session
from openannotate_server.errors import ErrorBody, install_error_handlers
from openannotate_server.labels import PAYLOADS, ChatContent, Track
from openannotate_server.queue import run_worker

log = logging.getLogger(__name__)
WEB = Path(__file__).with_name("web")
_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "same-origin",
    # Together these let pages use threads in WebAssembly, which makes models in the browser
    # several times faster. credentialless still allows images from a bucket.
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
}
# What the web interface may load. Only this server gives it code to run. Pictures, sound and
# other files may be in a bucket anywhere.
_PAGE_POLICY = "; ".join(
    (
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval'",
        "worker-src 'self' blob:",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self' data:",
        "img-src * data: blob:",
        "media-src * blob:",
        "connect-src * data: blob:",
        "object-src 'none'",
        "base-uri 'none'",
    )
)


def _headers() -> dict[str, str]:
    """Return the headers of every answer. Only a Space lets another site show it in a frame."""
    if not spaces.is_here():
        return _HEADERS
    # The older header cannot name a site, and browsers obey the stricter of both.
    others = {k: v for k, v in _HEADERS.items() if k != "X-Frame-Options"}
    return others | {"Content-Security-Policy": spaces.frame_ancestors()}


try:
    VERSION = version("openannotate-server")
except PackageNotFoundError:
    VERSION = "0.0.0"


class _SecurityHeaders:
    """Adds _HEADERS to every response that does not set them itself."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                for name, value in _headers().items():
                    headers.setdefault(name, value)
            await send(message)

        await self.app(scope, receive, send_with_headers)


@contextlib.asynccontextmanager
async def _lifespan(_: FastAPI) -> AsyncIterator[None]:
    worker = None
    if cfg_get("server", "inline_worker"):
        worker = asyncio.create_task(run_worker(cfg_get("server", "worker_concurrency")))
    yield
    await talking.stop()
    if worker:
        worker.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await worker
    await engine().dispose()


# Links to join, to choose a password and to use a new address, also as the page to go on to. What
# comes after these words opens an account.
_TOKEN = re.compile(
    r"((?:/|%2F)(?:invite|(?<!orgs/)invitations|reset|email)(?:/|%2F))[^/?&%]+", re.IGNORECASE
)
# Addresses whose query has a signature for a file, or what single sign-on hands from page to page.
_SEALED = re.compile(r"/files/|/api/v1/(auth/)?sso/|/settings/sign-in/")
_SEAL = re.compile(r"([?&](?:s|code|state|ticket|result|test)=)[^&]+")


class _WithoutSecrets(logging.Filter):
    """Keeps what opens an account or a file out of the log of requests."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple) and len(record.args) == 5:
            client, method, path, *rest = record.args
            path = _TOKEN.sub(r"\1…", str(path))
            if _SEALED.match(path):
                path = _SEAL.sub(r"\1…", path)
            record.args = (client, method, path, *rest)
        return True


_without_secrets = _WithoutSecrets()


def _operation_id(route: APIRoute) -> str:
    """Name operations after their function, so generated clients read naturally."""
    return route.name


def _describe_labels(app: FastAPI) -> None:
    """Add what labels and chats hold to the OpenAPI document, so clients get types for it."""
    without_labels = app.openapi

    def openapi() -> dict[str, Any]:
        document = without_labels()
        models = [(m, "validation") for m in (*PAYLOADS.values(), Track, ChatContent)]
        _, labels = models_json_schema(models, ref_template="#/components/schemas/{model}")
        document["components"]["schemas"] |= labels["$defs"]
        return document

    app.openapi = openapi  # type: ignore[method-assign]


def _add_health(app: FastAPI) -> None:
    @app.get("/healthz", include_in_schema=False)
    async def alive() -> dict[str, str]:
        return {"status": "ok", "version": VERSION}

    @app.get("/readyz", include_in_schema=False)
    async def ready() -> dict[str, str]:
        async with session() as db:
            await db.execute(text("SELECT 1"))
        return {"status": "ok"}

    @app.get("/healthz/jobs", include_in_schema=False)
    async def jobs(response: Response) -> dict[str, Any]:
        """Answers 503 when imports and exports wait for a worker that is not there."""
        async with session() as db:
            found = await queue.health(db)
        response.status_code = 503 if found["status"] == "stuck" else 200
        return found


class _PagePath(PathConvertor):
    """Every path but those of the API, where nothing may answer in place of a missing route."""

    regex = r"(?!api/).*"


register_url_convertor("page", _PagePath())


def _add_web(app: FastAPI) -> None:
    """Serve the built web interface. Unknown paths get index.html, which routes them itself."""
    policy = f"{_PAGE_POLICY}; {spaces.frame_ancestors()}"

    @app.get("/{path:page}", include_in_schema=False)
    async def web(path: str) -> Response:
        asset = (WEB / path).resolve()
        if path and asset.is_relative_to(WEB.resolve()) and asset.is_file():
            # Build tools put a content hash in the names under assets/, so they never change.
            hashed = path.startswith("assets/")
            cache = "public, max-age=31536000, immutable" if hashed else "no-cache"
            return FileResponse(asset, headers={"Cache-Control": cache})
        if path.startswith(("files/", "assets/")):
            return Response(status_code=404)
        headers = {"Cache-Control": "no-cache", "Content-Security-Policy": policy}
        return FileResponse(WEB / "index.html", headers=headers)


def create_app() -> FastAPI:
    """Build the application. Every module in openannotate_server.api adds its router."""
    # Adding the same one twice changes nothing.
    logging.getLogger("uvicorn.access").addFilter(_without_secrets)
    app = FastAPI(
        title="OpenAnnotate",
        version=VERSION,
        lifespan=_lifespan,
        docs_url="/api/docs",
        redoc_url=None,
        redirect_slashes=False,
        openapi_url="/api/v1/openapi.json",
        generate_unique_id_function=_operation_id,
        responses={
            422: {"model": ErrorBody, "description": "Something in the request is not valid"},
            "4XX": {"model": ErrorBody, "description": "The request was refused"},
        },
    )
    install_error_handlers(app)
    # The editor asks for parts of the copies of scans (view.bin), which a browser cannot put
    # together with a compressed whole.
    files = (*DEFAULT_EXCLUDED_CONTENT_TYPES, "application/x-kitti-points")
    app.add_middleware(
        GZipMiddleware, minimum_size=2048, compresslevel=5, exclude_content_types=files
    )
    app.add_middleware(_SecurityHeaders)
    v1 = APIRouter(prefix="/api/v1", dependencies=[Depends(visits.refuse_the_rest)])
    for module in sorted(m.name for m in iter_modules(api.__path__)):
        router: APIRouter = import_module(f"openannotate_server.api.{module}").router
        (app if module == "files" else v1).include_router(router)
    app.include_router(v1)
    _describe_labels(app)
    _add_health(app)
    if (WEB / "index.html").exists():
        _add_web(app)
    return app
