"""Requests to addresses that people type: webhooks, model servers, identity providers, files.

The server can often reach things its users should not, such as the metadata service of the cloud
it runs in. Every connection is therefore checked after its name was resolved, and goes to the
address that was checked, so neither a redirect nor a name that changes in between gets around it.
"""

import asyncio
import contextlib
import socket
import ssl
import threading
from collections.abc import Iterable
from concurrent.futures import Future
from functools import cache
from ipaddress import IPv4Address, IPv6Address, ip_address
from typing import Any
from urllib.parse import SplitResult, urlsplit

import httpcore
import httpx

from openannotate_server.config import cfg_get
from openannotate_server.errors import Problem

# Amazon's metadata service over IPv6 is in the private range rather than link-local.
_METADATA = {ip_address("fd00:ec2::254")}


class Blocked(httpx.ConnectError):
    """The address is one that this installation does not connect to."""


def _is_allowed(address: IPv4Address | IPv6Address) -> bool:
    address = getattr(address, "ipv4_mapped", None) or address
    if address.is_link_local or address.is_multicast or address.is_unspecified:
        return False
    if address in _METADATA:
        return False
    return address.is_global or bool(cfg_get("network", "allow_private_urls"))


async def _look_up(host: str, port: int) -> list[IPv4Address | IPv6Address]:
    loop = asyncio.get_running_loop()
    try:
        found = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise httpx.ConnectError(f"{host} could not be found") from exc
    return [ip_address(info[4][0]) for info in found]


def _port_of(url: SplitResult) -> int:
    return url.port or (443 if url.scheme == "https" else 80)


def _is_in_settings(host: str, port: int) -> bool:
    """Return whether whoever runs the installation named this as the place of its models."""
    named = (urlsplit(cfg_get("models", which) or "") for which in ("server", "organs", "language"))
    return any(url.hostname == host and _port_of(url) == port for url in named)


async def _resolve(host: str, port: int) -> list[str]:
    """Return the addresses of a host, after checking that it may be connected to."""
    addresses = await _look_up(host, port)
    # One forbidden address is enough to refuse: a mixed answer is how rebinding attacks look.
    is_allowed = all(map(_is_allowed, addresses)) or _is_in_settings(host, port)
    if not addresses or not is_allowed:
        raise Blocked(f"{host} is an address this installation does not connect to")
    return list(dict.fromkeys(map(str, addresses)))


class _CheckedBackend(httpcore.AsyncNetworkBackend):
    def __init__(self) -> None:
        self._inner = httpcore.AnyIOBackend()

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,  # the signature of the base class
        local_address: str | None = None,
        socket_options: Iterable[Any] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        *others, last = await _resolve(host, port)
        options = port, timeout, local_address, socket_options
        for address in others:
            with contextlib.suppress(httpcore.ConnectError, httpcore.ConnectTimeout):
                return await self._connect(address, *options)
        return await self._connect(last, *options)

    async def _connect(self, address: str, *options: Any) -> httpcore.AsyncNetworkStream:
        stream = await self._inner.connect_tcp(address, *options)
        try:
            stream.get_extra_info("socket")
        except AttributeError as exc:
            # The other side hung up already, so there is no socket, which anyio does not expect.
            raise httpcore.ConnectError("The connection was closed at once") from exc
        return stream

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


@cache
def _tls() -> ssl.SSLContext:
    return httpx.create_ssl_context()  # reading the certificates takes a while


class _CheckedTransport(httpx.AsyncHTTPTransport):
    def __init__(self) -> None:
        super().__init__(verify=_tls())
        self._pool = httpcore.AsyncConnectionPool(
            ssl_context=_tls(),
            max_connections=100,
            max_keepalive_connections=20,
            retries=1,
            network_backend=_CheckedBackend(),
        )


def client(*, seconds: float = 10, **kwargs: Any) -> httpx.AsyncClient:
    """Return an HTTP client for addresses that people typed. Use it with `async with`."""
    return httpx.AsyncClient(transport=_CheckedTransport(), timeout=seconds, **kwargs)


async def is_public(url: str) -> bool:
    """Return whether a host is on the internet, and not inside this network or unknown."""
    try:
        return any(a.is_global for a in await _look_up(urlsplit(url).hostname or "", 80))
    except httpx.ConnectError:
        return False


async def check_url(url: str) -> None:
    """Refuse an address early, for libraries that make their own connections.

    Raises:
        httpx.ConnectError: If the host cannot be found or must not be connected to.
    """
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise httpx.ConnectError(f"{url} is not an http address")
    await _resolve(parts.hostname, _port_of(parts))


# --- For libraries that make their own connections ---------------------------------------


# What checking_proxy answers in place of a server, written like an error of S3.
BLOCKED, UNREACHABLE = "AddressBlocked", "AddressUnreachable"
# Seconds that one side of a connection may go on after the other one is done.
_LAST_WORDS = 60


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    with contextlib.suppress(OSError):
        while data := await reader.read(256 * 1024):
            writer.write(data)
            await writer.drain()
        writer.write_eof()


async def _connect_checked(
    host: str, port: int
) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
    *others, last = await _resolve(host, port)
    for address in others:
        with contextlib.suppress(OSError):
            return await asyncio.open_connection(address, port)
    return await asyncio.open_connection(last, port)


def _refusal(status: str, code: str) -> bytes:
    body = f"<Code>{code}</Code>"
    return f"HTTP/1.1 {status}\r\nContent-Length: {len(body)}\r\n\r\n{body}".encode()


async def _forward(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    """Pass one connection on: a CONNECT tunnel for https, or a request with a full http address."""
    target = None
    try:
        head = await reader.readuntil(b"\r\n\r\n")
        method, address, version = head.split(b"\r\n", 1)[0].decode("ascii").split(" ")
        parts = urlsplit(address if "://" in address else f"//{address}")
        if not parts.hostname:
            raise ValueError("no host")
        target_reader, target = await _connect_checked(parts.hostname, parts.port or 80)
        if method == "CONNECT":
            writer.write(b"HTTP/1.1 200 Connected\r\n\r\n")
        else:
            path = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
            rest = head.split(b"\r\n", 1)[1]
            target.write(f"{method} {path} {version}\r\n".encode() + rest)
        ways = [
            asyncio.create_task(_pipe(reader, target)),
            asyncio.create_task(_pipe(target_reader, writer)),
        ]
        _, others = await asyncio.wait(ways, return_when=asyncio.FIRST_COMPLETED)
        for other in others:
            # Once the client is done, asyncio holds on to this task only because of the timer.
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(other, _LAST_WORDS)
    except Blocked:
        writer.write(_refusal("403 Forbidden", BLOCKED))
    except (httpx.ConnectError, OSError):
        writer.write(_refusal("502 Bad Gateway", UNREACHABLE))
    except (ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        writer.write(_refusal("400 Bad Request", "BadRequest"))
    finally:
        for open_writer in filter(None, (target, writer)):
            open_writer.close()


@cache
def checking_proxy() -> str:
    """Return the address of a proxy, on this machine only, that checks every connection.

    For a library that connects by itself and follows redirects, check_url alone is not enough.
    Give the library this proxy, and tell it not to keep connections open: the proxy reads where
    a connection goes only once. The proxy lives in a thread of its own, because such a library
    can be used from any event loop.
    """
    started: Future[int] = Future()

    async def serve() -> None:
        server = await asyncio.start_server(_forward, "127.0.0.1", 0)
        started.set_result(server.sockets[0].getsockname()[1])
        await server.serve_forever()

    threading.Thread(target=lambda: asyncio.run(serve()), name="proxy", daemon=True).start()
    return f"http://127.0.0.1:{started.result(timeout=10)}"


async def refuse_blocked(url: str) -> None:
    """Refuse to store an address this installation never connects to.

    A host that cannot be found is fine: it may be started later.

    Raises:
        Problem: 422 when the address is blocked.
    """
    try:
        await check_url(url)
    except Blocked as exc:
        raise Problem(422, "blocked_address", f"{exc}. Use a public address") from exc
    except httpx.ConnectError:
        pass


def explain(exc: Exception) -> str:
    """Say in plain words why a request got no answer."""
    if isinstance(exc, httpx.TimeoutException | TimeoutError):
        return "It did not answer in time"
    if isinstance(exc, httpx.ConnectError) and str(exc) in ("", "All connection attempts failed"):
        return "Nothing answers at this address. Is it running, and reachable from this server?"
    return str(exc) or type(exc).__name__
