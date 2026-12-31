"""Outgoing requests cannot reach what users must not see."""

import asyncio
import gc
from urllib.parse import urlsplit

import httpcore
import httpx
import pytest

from openannotate_server import net
from openannotate_server.config import reload


@pytest.fixture
async def local_server():
    async def answer(reader, writer):
        await reader.readuntil(b"\r\n\r\n")
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
        await writer.drain()
        writer.close()

    server = await asyncio.start_server(answer, "127.0.0.1", 0)
    yield f"http://localhost:{server.sockets[0].getsockname()[1]}"
    server.close()


@pytest.mark.parametrize(
    "url",
    [
        "http://169.254.169.254/latest/meta-data",
        "http://[::ffff:169.254.169.254]/",
        "http://[fd00:ec2::254]/",
        "http://0.0.0.0/",
    ],
)
async def test_metadata_services_are_never_reached(url):
    """Given the default settings, addresses of cloud metadata services are refused."""
    async with net.client() as client:
        with pytest.raises(net.Blocked):
            await client.get(url)


async def test_private_addresses_follow_the_setting(local_server, monkeypatch):
    """Given a server on this machine, it is reached unless the installation says otherwise."""
    async with net.client() as client:
        assert (await client.get(local_server)).text == "ok"
    monkeypatch.setenv("OA_ALLOW_PRIVATE_URLS", "false")
    reload()
    try:
        async with net.client() as client:
            with pytest.raises(net.Blocked):
                await client.get(local_server)
        with pytest.raises(httpx.ConnectError):
            await net.check_url("file:///etc/passwd")
    finally:
        monkeypatch.undo()
        reload()


async def test_a_server_that_hangs_up_at_once_counts_as_unreachable(local_server, monkeypatch):
    """Given a connection that is closed before its first use, the error is one callers expect."""

    class Closed(httpcore.AsyncMockStream):
        def get_extra_info(self, info):
            raise AttributeError("'NoneType' object has no attribute 'getpeername'")

    async def connect(*_):
        return Closed([])

    monkeypatch.setattr(httpcore.AnyIOBackend, "connect_tcp", connect)
    async with net.client() as client:
        with pytest.raises(httpx.ConnectError, match="closed at once"):
            await client.get(local_server)


async def ask_through_proxy(answer, question: bytes) -> bytes:
    """Send a question to a server through the proxy, say that this was all, and wait."""
    server = await asyncio.start_server(answer, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    proxy = urlsplit(net.checking_proxy())
    reader, writer = await asyncio.open_connection(proxy.hostname, proxy.port)
    writer.write(f"CONNECT 127.0.0.1:{port} HTTP/1.1\r\n\r\n".encode())
    await reader.readuntil(b"\r\n\r\n")
    writer.write(question)
    writer.write_eof()
    got = await asyncio.wait_for(reader.read(), 5)
    writer.close()
    server.close()
    return got


async def test_the_proxy_passes_on_what_comes_after_the_client_is_done():
    """Given a server that thinks for a while, garbage collection does not cost the answer."""

    async def answer(reader, writer):
        question = await reader.read()
        await asyncio.sleep(0.1)
        gc.collect()
        writer.write(question[::-1])
        writer.close()

    assert await ask_through_proxy(answer, b"abc") == b"cba"


async def test_the_proxy_does_not_wait_forever(monkeypatch):
    """Given a server that never hangs up, the connection ends some time after the client's part."""
    monkeypatch.setattr(net, "_LAST_WORDS", 0.1)
    is_over = asyncio.Event()

    async def stay(reader, writer):
        await is_over.wait()
        writer.close()

    assert await ask_through_proxy(stay, b"abc") == b""
    is_over.set()
