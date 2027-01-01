"""Downloading the files that requests point to, and opening images.

A link comes from whoever sends the request, and this server may reach machines they cannot. So
every connection, also after a redirect, is checked here: only to public addresses, and to the
hosts in OA_ML_ALLOWED_HOSTS. The connection goes to the address that was checked, so a name that
changes in between does not get around it.
"""

import contextlib
import hashlib
import logging
import shutil
import socket
import tempfile
import threading
from collections.abc import Iterable
from fnmatch import fnmatchcase
from ipaddress import ip_address
from pathlib import Path
from typing import Any, BinaryIO

import httpcore
import httpx
import numpy as np
from fastapi import HTTPException
from PIL import Image, ImageOps

from openannotate_ml.protocol import ItemRef
from openannotate_ml.serving import stop_if_nobody_waits

logging.getLogger("httpx").setLevel(logging.WARNING)  # it writes whole links, which hold keys
Image.MAX_IMAGE_PIXELS = 500_000_000  # larger ones are refused at twice this
MAX_BYTES = 20 * 1024**3
CACHE_BYTES = 20 * 1024**3
_METADATA = {ip_address("fd00:ec2::254")}  # Amazon's, over IPv6; the others are link-local


def resolve(host: str, port: int, allowed_hosts: list[str]) -> list[str]:
    """Return the addresses of a host after checking that this server may connect to it."""
    listed = any(fnmatchcase(host.lower(), pattern) for pattern in allowed_hosts)
    try:
        found = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as error:
        raise HTTPException(
            502,
            f"This server does not find {host}, where the file is. Set OA_INTERNAL_URL of "
            "OpenAnnotate to an address that it reaches.",
        ) from error
    addresses = list(dict.fromkeys(str(info[4][0]) for info in found))
    for text in addresses:
        address = ip_address(text)
        address = getattr(address, "ipv4_mapped", None) or address
        never = address.is_link_local or address.is_multicast or address.is_unspecified
        if never or address in _METADATA or not (listed or address.is_global):
            raise HTTPException(
                403,
                f"{host} is a private address. To fetch files from it, add it to "
                "OA_ML_ALLOWED_HOSTS on the model server.",
            )
    return addresses


class _CheckedBackend(httpcore.NetworkBackend):
    def __init__(self, allowed_hosts: list[str]) -> None:
        self._allowed_hosts = allowed_hosts
        self._inner = httpcore.SyncBackend()

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: Iterable[Any] | None = None,
    ) -> httpcore.NetworkStream:
        *others, last = resolve(host, port, self._allowed_hosts)
        for address in others:
            with contextlib.suppress(httpcore.ConnectError, httpcore.ConnectTimeout):
                return self._inner.connect_tcp(
                    address, port, timeout, local_address, socket_options
                )
        return self._inner.connect_tcp(last, port, timeout, local_address, socket_options)


class Files:
    """Fetches the files of items. Videos, recordings and documents stay on disk for a while.

    People ask several things about the same video, so it is downloaded once. The folder is
    deleted when the server stops, and holds at most CACHE_BYTES.
    """

    def __init__(self, allowed_hosts: list[str]) -> None:
        transport = httpx.HTTPTransport()
        transport._pool = httpcore.ConnectionPool(
            ssl_context=httpx.create_ssl_context(),
            max_connections=100,
            keepalive_expiry=30,
            retries=1,
            network_backend=_CheckedBackend(allowed_hosts),
        )
        self._http = httpx.Client(
            transport=transport, timeout=httpx.Timeout(60, connect=10), follow_redirects=True
        )
        self._folder = tempfile.TemporaryDirectory(prefix="openannotate-ml-")
        self._lock = threading.Condition()
        self._arriving: set[Path] = set()

    def path(self, item: ItemRef) -> Path:
        """Return where the file of an item is on this disk, downloading it when it is not.

        A run asks about many frames of a video at once. The first request downloads it, and the
        others wait.
        """
        path = Path(self._folder.name) / hashlib.sha256(item.id.encode()).hexdigest()
        with self._lock:
            while path in self._arriving:
                self._lock.wait()
            if path.exists():
                path.touch()  # the least recently used files go first
                return path
            self._arriving.add(path)
        part = path.with_suffix(".part")
        try:
            with part.open("wb") as file:
                self._download(_link(item), file)
            part.replace(path)
            self._make_room(path)
        finally:
            part.unlink(missing_ok=True)
            with self._lock:
                self._arriving.remove(path)
                self._lock.notify_all()
        return path

    def image(self, item: ItemRef) -> Image.Image:
        """Return the image of an item, upright and in RGB."""
        return self.image_at(_link(item))

    def image_at(self, url: str, *, at_least: int | None = None) -> Image.Image:
        """Return the image behind a link, upright and in RGB.

        Args:
            url: The link.
            at_least: The size that is needed, when a smaller copy of the image is enough. Large
                JPEGs are then read several times faster.
        """
        with tempfile.SpooledTemporaryFile(16 * 1024**2) as file:
            self._download(url, file)
            file.seek(0)
            return open_image(file, at_least=at_least)

    def _download(self, url: str, file: Any) -> None:
        try:
            with self._http.stream("GET", url) as response:
                if response.status_code != 200:
                    raise HTTPException(
                        502,
                        f"{response.url.host} answered {response.status_code} for the file. "
                        "Links stop working after a while; try again.",
                    )
                size = 0
                room = min(MAX_BYTES, shutil.disk_usage(self._folder.name).free)
                if int(response.headers.get("content-length", 0)) > room:
                    raise HTTPException(413, "The file is too large for this server.")
                for chunk in response.iter_bytes(1024**2):
                    stop_if_nobody_waits()
                    size += len(chunk)
                    if size > room:
                        raise HTTPException(413, "The file is too large for this server.")
                    file.write(chunk)
        except (httpx.HTTPError, httpx.InvalidURL, httpcore.NetworkError) as error:
            # Links hold signatures, so messages name the host at most.
            raise HTTPException(
                502, f"The file could not be fetched ({type(error).__name__})."
            ) from error

    def _make_room(self, keep: Path) -> None:
        with self._lock:
            whole = [f for f in Path(self._folder.name).iterdir() if not f.suffix]
            files = sorted(whole, key=lambda f: f.stat().st_mtime)
            total = sum(f.stat().st_size for f in files)
            for file in files:
                if total <= CACHE_BYTES:
                    break
                if file != keep:
                    total -= file.stat().st_size
                    file.unlink()  # a thread that reads it keeps it until it is done


def _link(item: ItemRef) -> str:
    if not item.url:
        raise HTTPException(422, "The item has no file, so there is nothing to look at.")
    return item.url


def open_image(file: BinaryIO | Path, *, at_least: int | None = None) -> Image.Image:
    """Open an image the way a browser shows it: upright, without transparency, in 8-bit RGB."""
    try:
        image = Image.open(file)
        if at_least:
            image.draft("RGB", (at_least, at_least))
        image.load()
        image = ImageOps.exif_transpose(image)
    except (OSError, Image.DecompressionBombError) as error:
        raise HTTPException(422, f"This is not an image the model can open: {error}") from error
    if image.mode.startswith(("I", "F")):  # 16 bits or more: spread what is there over 8
        values = np.asarray(image, np.float32)
        low, high = float(values.min()), float(values.max())
        image = Image.fromarray(((values - low) * (255 / max(high - low, 1e-6))).astype(np.uint8))
    if image.has_transparency_data:
        image = image.convert("RGBA")
        image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), image)
    return image.convert("RGB")
