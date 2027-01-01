"""Fetching files: from where, and what comes out."""

import socket
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import pytest
import yaml
from fastapi import HTTPException
from PIL import Image

from openannotate_ml import files as files_module
from openannotate_ml.files import Files, open_image, resolve
from openannotate_ml.protocol import ItemRef


def fails(status, call, *args):
    with pytest.raises(HTTPException) as error:
        call(*args)
    assert error.value.status_code == status
    return error.value.detail


def image_item(url):
    return ItemRef(id="1", modality="image", media_type="image/png", url=url)


@pytest.fixture
def names(monkeypatch):
    """Name servers that know a few hosts."""
    known = {
        "public.example": ["93.184.215.14"],
        "inside.example": ["10.0.0.5"],
        "mixed.example": ["93.184.215.14", "127.0.0.1"],
        "metadata.example": ["169.254.169.254"],
        "mapped.example": ["::ffff:10.0.0.5"],
        "bucket.s3.example": ["10.1.1.1"],
    }

    def look_up(host, port, **kwargs):
        return [(None, None, None, "", (address, port)) for address in known[host]]

    monkeypatch.setattr(socket, "getaddrinfo", look_up)


def test_without_a_list_only_public_addresses_are_fetched_from(names):
    """Given no OA_ML_ALLOWED_HOSTS, private addresses are refused in every disguise."""
    assert resolve("public.example", 443, []) == ["93.184.215.14"]
    for host in ("inside.example", "mixed.example", "metadata.example", "mapped.example"):
        assert "OA_ML_ALLOWED_HOSTS" in fails(403, resolve, host, 80, [])


def test_a_list_adds_private_hosts_to_the_public_ones(names):
    """Given a list, its hosts may be private. Others may not, and metadata never is fetched."""
    listed = ["inside.example", "*.s3.example", "metadata.example"]
    assert resolve("inside.example", 80, listed) == ["10.0.0.5"]
    assert resolve("BUCKET.s3.example".lower(), 80, listed) == ["10.1.1.1"]
    assert resolve("public.example", 443, listed) == ["93.184.215.14"]
    fails(403, resolve, "mapped.example", 80, listed)
    fails(403, resolve, "metadata.example", 80, listed)


def test_with_docker_compose_files_come_from_the_app():
    """Given compose.yaml, the model server may fetch from the address that the app gives it."""
    compose = yaml.safe_load((Path(__file__).parents[3] / "compose.yaml").read_text())["services"]
    address = compose["app"]["environment"]["OA_INTERNAL_URL"]
    default = urlsplit(address.removeprefix("${OA_INTERNAL_URL:-").removesuffix("}"))
    allowed = compose["models"]["environment"]["OA_ML_ALLOWED_HOSTS"].split(",")
    assert default.hostname in allowed


def test_a_redirect_is_checked_too(files):
    """Given an allowed host that redirects to another, the other is not contacted."""
    port = files.url("").split(":")[2].rstrip("/")
    files.redirects["/a.png"] = f"http://localhost:{port}/secret.png"
    detail = fails(403, Files(["127.0.0.1"]).image, image_item(files.url("a.png")))
    assert "localhost" in detail
    assert files.requests == ["/a.png"]


def test_errors_do_not_repeat_the_link(files):
    """Given a link with a signature that has expired, the message leaves the signature out."""
    detail = fails(502, Files(["127.0.0.1"]).image, image_item(files.url("a.png?sig=SECRET")))
    assert "404" in detail and "SECRET" not in detail
    assert "SECRET" not in fails(502, Files([]).image, image_item("ftp://x/a?sig=SECRET"))


def test_old_files_make_room_for_new_ones(files, monkeypatch):
    """Given a full cache, the file that was not used for longest is deleted."""
    monkeypatch.setattr(files_module, "CACHE_BYTES", 250)
    cache = Files(["127.0.0.1"])
    items = {}
    for name in "abc":
        (files.folder / name).write_bytes(b"x" * 100)
        items[name] = ItemRef(id=name, modality="video", media_type="", url=files.url(name))
    a, b = cache.path(items["a"]), cache.path(items["b"])
    time.sleep(0.05)  # Linux counts the times of files in steps of up to 10 ms
    cache.path(items["a"])  # used again
    cache.path(items["c"])
    assert a.exists() and not b.exists()
    assert files.requests == ["/a", "/b", "/c"]


def test_many_who_need_a_video_wait_for_one_download(files):
    """Given requests for frames of two videos at the same moment, each is downloaded once."""
    cache = Files(["127.0.0.1"])
    items = []
    for name in "ab":
        (files.folder / name).write_bytes(name.encode() * 1_000_000)
        items.append(ItemRef(id=name, modality="video", media_type="", url=files.url(name)))
    with ThreadPoolExecutor(16) as requests:
        sizes = list(requests.map(lambda item: cache.path(item).stat().st_size, items * 20))
    assert sizes == [1_000_000] * 40 and sorted(files.requests) == ["/a", "/b"]


def test_images_look_the_way_a_browser_shows_them(tmp_path):
    """Given a sideways photo, a transparent image and a 16-bit scan, all come out as seen."""
    photo = Image.new("RGB", (40, 20))
    exif = photo.getexif()
    exif[0x0112] = 6  # to be turned by 90 degrees
    photo.save(tmp_path / "a.jpg", exif=exif)
    assert open_image(tmp_path / "a.jpg").size == (20, 40)

    Image.new("RGBA", (4, 4), (0, 0, 0, 0)).save(tmp_path / "b.png")
    assert open_image(tmp_path / "b.png").getpixel((0, 0)) == (255, 255, 255)

    scan = np.array([[1000, 1000], [3000, 5000]], np.uint16)
    Image.fromarray(scan).save(tmp_path / "c.png")
    assert np.asarray(open_image(tmp_path / "c.png"))[..., 0].tolist() == [[0, 0], [127, 255]]


def test_a_broken_image_is_explained(tmp_path):
    """Given half a file, the error says that it is not an image."""
    Image.new("RGB", (400, 400), "red").save(tmp_path / "a.png")
    half = (tmp_path / "a.png").read_bytes()[:300]
    (tmp_path / "a.png").write_bytes(half)
    assert "not an image" in fails(422, open_image, tmp_path / "a.png")
