"""One shape for every error: {"code": ..., "message": ...}, plus fields for bad input."""

import logging
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from obstore.exceptions import BaseError as StorageError
from pydantic import BaseModel
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as NoneFree
from starlette.background import BackgroundTask
from starlette.exceptions import HTTPException as StarletteHTTPException

from openannotate_server.db import why_away

log = logging.getLogger(__name__)


class FieldError(BaseModel):
    """What is wrong with one field of a request."""

    path: str
    message: str


class ErrorBody(BaseModel):
    """The body of every response with status 400 and above."""

    code: str
    message: str
    fields: list[FieldError] = []


class Problem(HTTPException):
    """An error the caller can act on: a stable code for programs, a message for people.

    What is left to do `after` it runs once the answer is out, so nobody can tell from how long
    the answer took that there was something to do.
    """

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        headers: dict[str, str] | None = None,
        after: BackgroundTask | None = None,
    ) -> None:
        super().__init__(status, message, headers)
        self.code, self.after = code, after


# How Postgres refuses a NUL character, in text and in JSON.
_NUL_CHARACTER = {"22021", "22P05"}
_CODES = {401: "not_signed_in", 403: "forbidden", 404: "not_found", 405: "method_not_allowed"}


def _in_words(error: dict[str, Any]) -> str:
    """Return what is wrong with a field, for the person who filled it in."""
    limits = error.get("ctx", {})
    if error["type"] == "string_too_short":
        least = limits["min_length"]
        return "This cannot be empty" if least == 1 else f"Use at least {least} characters"
    if error["type"] == "string_too_long":
        return f"Use at most {limits['max_length']} characters"
    if error["msg"].startswith("value is not a valid email address"):
        return "This is not a complete email address"
    if error["type"].startswith("url_"):
        return "This is not a complete address, such as https://example.com"
    if error["type"] == "json_invalid":
        place = error["loc"][-1] + 1
        return f"The body is not JSON: {limits['error']}, at character {place}"
    return error["msg"].removeprefix("Value error, ")


def _field_error(error: dict[str, Any], body: Any) -> FieldError:
    if error["type"] == "json_invalid":  # it has a position in the text, and no field
        return FieldError(path="", message=_in_words(error))
    if error["loc"] == ("body",) and isinstance(body, bytes):  # it was not read as JSON
        return FieldError(path="", message="Send the header Content-Type: application/json")
    path = ".".join(str(p) for p in error["loc"] if p not in ("body", "query", "path"))
    return FieldError(path=path, message=_in_words(error))


def install_error_handlers(app: FastAPI) -> None:
    """Make the app answer every error in the shape above."""

    @app.exception_handler(StarletteHTTPException)
    async def http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        code = getattr(exc, "code", None) or _CODES.get(exc.status_code, "error")
        message = str(exc.detail)
        if exc.status_code == 404 and not isinstance(exc, Problem):  # no route has this address
            message = "There is no such address. See /api/docs"
        body = ErrorBody(code=code, message=message)
        after = getattr(exc, "after", None)
        return JSONResponse(body.model_dump(), exc.status_code, exc.headers, background=after)

    @app.exception_handler(DBAPIError)
    async def not_storable(request: Request, exc: DBAPIError) -> JSONResponse:
        if getattr(exc.orig, "sqlstate", None) not in _NUL_CHARACTER:
            return await no_database(request, exc)
        body = ErrorBody(code="invalid", message="Text cannot have NUL characters (\\u0000)")
        return JSONResponse(body.model_dump(), 422)

    @app.exception_handler(OSError)
    @app.exception_handler(NoneFree)  # this request has waited long enough
    async def no_database(_: Request, exc: OSError | DBAPIError | NoneFree) -> JSONResponse:
        reason = exc if isinstance(exc, NoneFree) else await why_away()
        if reason is None:
            raise exc
        log.error("the database does not answer (%s)", reason)
        message = "The server cannot reach its database right now. Try again in a moment"
        return JSONResponse(ErrorBody(code="unavailable", message=message).model_dump(), 503)

    @app.exception_handler(StorageError)
    async def no_files(_: Request, exc: StorageError) -> JSONResponse:
        from openannotate_server.buckets import own_problem  # which needs Problem from here

        reason = await own_problem()
        log.error("the storage gives and takes no files (%s)", reason or str(exc).split("\n")[0])
        why = reason or "its log says why"
        message = f"The server cannot reach its files. Tell whoever runs it: {why}"
        return JSONResponse(
            ErrorBody(code="storage_unavailable", message=message).model_dump(), 503
        )

    @app.exception_handler(RequestValidationError)
    async def invalid(_: Request, exc: RequestValidationError) -> JSONResponse:
        fields = [_field_error(e, exc.body) for e in exc.errors()]
        first = fields[0]
        message = f"{first.path}: {first.message}" if first.path else first.message
        return JSONResponse(
            ErrorBody(code="invalid", message=message, fields=fields).model_dump(), 422
        )
