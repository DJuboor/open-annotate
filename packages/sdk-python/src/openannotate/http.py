"""Talking to the server: where it is, who asks, trying again, and errors people can read."""

import json
import os
import random
import time
from collections.abc import Iterator
from importlib.metadata import version
from pathlib import Path
from typing import IO, Any
from urllib.parse import urlsplit

import httpx

from openannotate.data import plain
from openannotate.errors import NotFound, NotSignedIn, OpenAnnotateError

_TRIES = 6
_BUSY = {429, 502, 503, 504}
_HOW_TO_SIGN_IN = (
    "Run `openannotate login`, or set OPENANNOTATE_URL and OPENANNOTATE_API_KEY. "
    "Keys are made in the app under Settings, API keys"
)


def settings_file() -> Path:
    """Return where `openannotate login` keeps the address and the key."""
    if chosen := os.environ.get("OPENANNOTATE_CONFIG"):
        return Path(chosen)
    base = os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config"
    return Path(base) / "openannotate" / "login.json"


def save_login(url: str, api_key: str) -> Path:
    """Keep the address and the key for this user only. Returns the file."""
    path = settings_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.unlink(missing_ok=True)
    # Created unreadable for others, rather than closed to them a moment later.
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as file:
        json.dump({"url": url, "api_key": api_key}, file)
    return path


def find_login(url: str | None, api_key: str | None) -> tuple[str, str]:
    """Return the address and key to use: those given, of the environment, or stored.

    A stored key is only sent to the address it was stored with.

    Raises:
        NotSignedIn: If one of them is nowhere.
    """
    url = url or os.environ.get("OPENANNOTATE_URL")
    api_key = api_key or os.environ.get("OPENANNOTATE_API_KEY")
    if not (url and api_key) and settings_file().is_file():
        stored = json.loads(settings_file().read_text())
        if api_key is None and url in (None, stored["url"]):
            api_key = stored["api_key"]
        url = url or stored["url"]
    if not url:
        raise NotSignedIn(f"Which server? {_HOW_TO_SIGN_IN}", code="not_signed_in")
    if not api_key:
        raise NotSignedIn(f"No API key for {url}. {_HOW_TO_SIGN_IN}", code="not_signed_in")
    return clean_url(url), api_key


def clean_url(url: str) -> str:
    """Return the address of the server as people type it: without scheme, or of some page."""
    if "://" not in url:
        is_here = url.partition(":")[0] in ("localhost", "127.0.0.1")
        url = f"{'http' if is_here else 'https'}://{url}"
    return url.rstrip("/").removesuffix("/api/v1")


class Connection:
    """The API of one server, used with one key. Several threads may share it."""

    def __init__(
        self, url: str, api_key: str, *, timeout: float = 60, hf_token: str | None = None
    ) -> None:
        self.url = url
        # The proxy of a private Space reads the usual header itself.
        keys = {"Authorization": f"Bearer {hf_token or api_key}"}
        keys |= {"X-API-Key": api_key} if hf_token else {}
        about = {"User-Agent": f"openannotate-sdk/{version('openannotate-sdk')}"}
        limits = httpx.Limits(max_connections=64, max_keepalive_connections=32)
        self._api = httpx.Client(
            base_url=f"{url}/api/v1",
            headers=about | keys,
            timeout=timeout,
            limits=limits,
        )
        # Links to files are signed. Buckets refuse requests that also carry a key.
        # A private Space, on the other hand, wants its own for them as well.
        self._files = httpx.Client(
            headers=about | (keys if hf_token else {}),
            timeout=timeout,
            limits=limits,
            follow_redirects=True,
        )

    def close(self) -> None:
        """Close all connections."""
        self._api.close()
        self._files.close()

    def call(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        params: dict[str, Any] | None = None,
        again: bool | None = None,
    ) -> Any:
        """Send a request to the API and return the decoded answer.

        Args:
            method: GET, POST, PUT, PATCH or DELETE.
            path: Below /api/v1, such as "/datasets/ID".
            body: What to send as JSON.
            params: The query. None is left out.
            again: Whether sending it twice does no harm, so that it may be repeated when the
                connection breaks. By default everything but POST.
        """
        params = {k: v for k, v in (params or {}).items() if v is not None}
        again = method != "POST" if again is None else again
        content = None if body is None else json.dumps(body, default=plain, allow_nan=False)
        about = {"Content-Type": "application/json"} if content else {}
        for wait in _waits():
            try:
                answer = self._api.request(
                    method, path, content=content, headers=about, params=params
                )
            except httpx.TransportError as exc:
                # What never arrived can always be sent again.
                if wait is None or not (again or isinstance(exc, httpx.ConnectError)):
                    raise _unreachable(self.url, exc) from exc
                time.sleep(wait)
                continue
            is_busy = answer.status_code == 429 or (again and answer.status_code in _BUSY)
            if wait is None or not is_busy:
                return _read(answer)
            time.sleep(max(wait, _asked_to_wait(answer)))
        raise AssertionError  # the last wait is None

    def send(self, path: str, file: IO[bytes], **params: str) -> Any:
        """Send a file as the body of a request, which may be repeated, and return the answer."""
        size = {"Content-Length": str(file.seek(0, os.SEEK_END))}
        for wait in _waits():
            file.seek(0)
            try:
                answer = self._api.post(path, content=file, headers=size, params=params)
            except httpx.TransportError as exc:
                if wait is None:
                    raise _unreachable(self.url, exc) from exc
            else:
                if wait is None or answer.status_code not in _BUSY:
                    return _read(answer)
            time.sleep(wait)

    def put_file(self, url: str, file: Path | bytes, headers: dict[str, str]) -> None:
        """Send a file straight to storage."""
        url = self._absolute(url)
        for wait in _waits():
            try:
                if isinstance(file, bytes):
                    answer = self._files.put(url, content=file, headers=headers)
                else:
                    size = {"Content-Length": str(file.stat().st_size)}  # buckets insist on it
                    with file.open("rb") as content:
                        answer = self._files.put(url, content=content, headers=headers | size)
            except httpx.TransportError as exc:
                if wait is None:
                    raise _unreachable(url, exc) from exc
            else:
                if answer.is_success:
                    return
                if wait is None or (answer.status_code < 500 and answer.status_code != 429):
                    raise _refused(answer)
            time.sleep(wait)

    def download(self, url: str, to: Path) -> Path:
        """Fetch a file. It appears under its name only once it is complete."""
        to.parent.mkdir(parents=True, exist_ok=True)
        part = to.with_name(to.name + ".part")
        if url.startswith("/api/"):  # sends us to storage, which must not get the key
            answer = self._api.get(self._absolute(url))
            if answer.status_code != 302:
                raise _refused(answer)
            url = answer.headers["location"]
        for wait in _waits():
            try:
                with self._files.stream("GET", self._absolute(url)) as answer:
                    if not answer.is_success:
                        answer.read()
                        raise _refused(answer)
                    with part.open("wb") as file:
                        for chunk in answer.iter_bytes(1 << 20):
                            file.write(chunk)
                break
            except httpx.TransportError as exc:
                if wait is None:
                    raise _unreachable(url, exc) from exc
                time.sleep(wait)
        return part.replace(to)

    def _absolute(self, url: str) -> str:
        return url if "://" in url else self.url + url


def _waits() -> Iterator[float | None]:
    """Yield how long to wait before each next try, and None for the last one."""
    for n in range(_TRIES - 1):
        yield 0.25 * 2**n * random.uniform(0.75, 1.25)  # noqa: S311  # spreads requests, no secret
    yield None


def _asked_to_wait(answer: httpx.Response) -> float:
    seconds = answer.headers.get("retry-after", "")
    return min(float(seconds), 60) if seconds.isdecimal() else 0


def _read(answer: httpx.Response) -> Any:
    if not answer.is_success:
        raise _refused(answer)
    if not answer.content:
        return None
    if "json" in answer.headers.get("content-type", ""):
        return answer.json()
    if "html" in answer.headers.get("content-type", ""):
        raise OpenAnnotateError(
            f"{answer.url} answered with a web page. Is this the address of OpenAnnotate?"
        )
    return answer.text


def _refused(answer: httpx.Response) -> OpenAnnotateError:
    """Turn an error into an exception with the words of the server."""
    status = answer.status_code
    try:
        said = answer.json()
        message, code = said["message"], said["code"]
        fields = {f["path"]: f["message"] for f in said.get("fields", [])}
    except (ValueError, KeyError, TypeError):
        host = urlsplit(str(answer.url)).netloc
        message, code, fields = f"{host} answered with status {status}", "error", {}
    if status == 401:
        message = f"{message}. {_HOW_TO_SIGN_IN}"
    kind = {401: NotSignedIn, 404: NotFound}.get(status, OpenAnnotateError)
    return kind(message, code=code, status=status, fields=fields)


def _unreachable(url: str, exc: Exception) -> OpenAnnotateError:
    host = urlsplit(url)
    why = (
        "took too long to answer"
        if isinstance(exc, httpx.TimeoutException)
        else "cannot be reached"
    )
    detail = f" ({exc})" if str(exc) else ""
    return OpenAnnotateError(f"{host.scheme}://{host.netloc} {why}{detail}", code="unreachable")
