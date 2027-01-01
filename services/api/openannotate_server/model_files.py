"""The files of the models that come with an installation.

Three run in the browser, so that clicking on an object, finding everything like it and following it
through a video need no server with a GPU. The others run in this process and say what is similar;
see the package alike. Each is a folder with a manifest.json and the files it lists, in
data_dir()/models or in the models folder of the built web app. `openannotate-server fetch-models`
downloads those in model_files.json, which pins the checksum of every file. An installation without
internet access gets a copy of the folder instead.
"""

import hashlib
import json
from collections.abc import Callable, Collection, Iterator
from pathlib import Path
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field, ValidationError

from openannotate_server.config import cfg_get, data_dir

MANIFEST = "manifest.json"
RunsOn = Literal["browser", "server"]
_PINNED = Path(__file__).with_name("model_files.json")
_IN_APP = Path(__file__).with_name("web") / "models"


class ModelFile(BaseModel):
    """One file of a model."""

    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size: int
    source: str | None = Field(None, description="Path in the repository it comes from")


class Manifest(BaseModel):
    """What a model is, and how to use it. config is for the editor that runs it."""

    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_.\-]*$")
    runs_on: RunsOn = "browser"
    license: str
    repository: str | None = None
    revision: str | None = None
    address: str | None = Field(
        None, description="Where its files are, when they were made from that repository by us"
    )
    config: dict[str, Any] = {}
    files: dict[str, ModelFile]


def _folders() -> Iterator[Path]:
    for root in (data_dir() / "models", _IN_APP):
        if root.is_dir():
            yield from sorted(p.parent for p in root.glob(f"*/{MANIFEST}"))


def _read(folder: Path) -> Manifest | None:
    """Return the manifest of a folder, unless it is broken or a file is missing or cut short."""
    try:
        manifest = Manifest.model_validate_json((folder / MANIFEST).read_text())
        sizes = {name: (folder / name).stat().st_size for name in manifest.files}
    except (OSError, ValidationError):
        return None
    is_whole = all(sizes[name] == f.size for name, f in manifest.files.items())
    return manifest if is_whole and manifest.id == folder.name else None


def installed(runs_on: RunsOn) -> dict[str, tuple[Manifest, Path]]:
    """Return the models that can be used, and the folder of each, by id."""
    found: dict[str, tuple[Manifest, Path]] = {}
    for folder in _folders():
        manifest = _read(folder)
        if manifest and manifest.runs_on == runs_on:
            found.setdefault(manifest.id, (manifest, folder))
    return found


def missing_bytes() -> int:
    """Return how much there is to download until every pinned model can be used."""
    there = {id_ for where in ("browser", "server") for id_ in installed(where)}
    pinned = map(Manifest.model_validate, json.loads(_PINNED.read_text()))
    return sum(f.size for m in pinned if m.id not in there for f in m.files.values())


def _digest(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def _download(client: httpx.Client, address: str, target: Path, wanted: ModelFile) -> None:
    """Download a file, and keep it only when it is exactly the one that was pinned."""
    partial = target.with_name(target.name + ".part")
    with client.stream("GET", address) as response, partial.open("wb") as f:
        response.raise_for_status()
        for chunk in response.iter_bytes():
            f.write(chunk)
    if _digest(partial) != wanted.sha256:
        partial.unlink()
        raise RuntimeError(f"{address} is not the file that was pinned. Nothing was installed")
    partial.replace(target)


def fetch(
    root: Path | None = None,
    *,
    only: Collection[str] = (),
    say: Callable[[str], None] = print,
) -> None:
    """Download the pinned models that are not there yet.

    Args:
        root: Where to put them, by default data_dir()/models.
        only: The ids of the models that are wanted. Empty means all of them.
        say: Called with a line of text for each step.

    Raises:
        RuntimeError: If a file is not what was pinned.
        httpx.HTTPError: If a file cannot be downloaded.
    """
    in_app = {p.name for p in _IN_APP.glob("*") if _read(p)} if root is None else set()
    root = root or data_dir() / "models"
    hub = str(cfg_get("huggingface", "url")).rstrip("/")
    with httpx.Client(follow_redirects=True, timeout=60) as client:
        for entry in json.loads(_PINNED.read_text()):
            manifest = Manifest.model_validate(entry)
            if only and manifest.id not in only:
                continue
            if manifest.id in in_app:
                say(f"{manifest.id} came with the app")
                continue
            folder = root / manifest.id
            folder.mkdir(parents=True, exist_ok=True)
            for name, wanted in manifest.files.items():
                target = folder / name
                if target.is_file() and _digest(target) == wanted.sha256:
                    say(f"{manifest.id}/{name} is already there")
                    continue
                say(f"{manifest.id}/{name}, {wanted.size / 1e6:.1f} MB")
                source = f"{manifest.repository}/resolve/{manifest.revision}/{wanted.source}"
                own = manifest.address and f"{manifest.address}/{name}"
                _download(client, own or f"{hub}/{source}", target, wanted)
            # Written last, so a download that stopped halfway is never offered.
            (folder / MANIFEST).write_text(manifest.model_dump_json(indent=2))
            say(f"{manifest.id} is ready in {folder}")
