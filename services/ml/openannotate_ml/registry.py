"""The models in models.yaml: which are in use, where their files are, and downloading them."""

import logging
from dataclasses import dataclass
from functools import cache
from hashlib import sha256
from pathlib import Path
from urllib.parse import quote

import httpx
import yaml
from huggingface_hub import hf_hub_download

from openannotate_ml.settings import Settings

log = logging.getLogger("openannotate_ml")


@dataclass(frozen=True)
class Model:
    """One entry of models.yaml."""

    name: str
    role: str
    license: str
    source: str
    revision: str
    size_mb: int
    files: tuple[str, ...] = ()
    sha256: tuple[str, ...] = ()  # of each file, where the source is an address on the web
    default: bool = False

    @property
    def bundled(self) -> bool:
        """Whether the model is part of an installed package, so there is nothing to download."""
        return not self.files

    def folder(self, settings: Settings) -> Path:
        """Return where the files are. A new revision gets a new folder."""
        return settings.models_dir / f"{self.name}@{self.revision[:8]}"

    def is_installed(self, settings: Settings) -> bool:
        """Return whether every file is there."""
        return all((self.folder(settings) / file).is_file() for file in self.files)

    def download(self, settings: Settings) -> Path:
        """Fetch the files that are missing and return their folder."""
        folder = self.folder(settings)
        for n, file in enumerate(self.files):
            if not (folder / file).is_file():
                log.info("downloading %s of %s", file, self.source)
                if self.sha256:
                    _fetch(f"{self.source}/{quote(file)}", folder / file, self.sha256[n])
                    continue
                hf_hub_download(self.source, file, revision=self.revision, local_dir=folder)
        return folder


def _fetch(address: str, to: Path, expected: str) -> None:
    """Download a file, which is there only once it is complete and the one that it should be."""
    to.parent.mkdir(parents=True, exist_ok=True)
    part, digest = to.with_name(f"{to.name}.part"), sha256()
    with httpx.stream("GET", address, follow_redirects=True, timeout=60) as answer:
        answer.raise_for_status()
        with part.open("wb") as file:
            for piece in answer.iter_bytes():
                digest.update(piece)
                file.write(piece)
    if digest.hexdigest() != expected:
        raise ValueError(f"{address} is not the file that models.yaml describes")
    part.rename(to)


@cache
def all_models() -> dict[str, Model]:
    """Return every model of models.yaml by name."""
    entries = yaml.safe_load(Path(__file__).with_name("models.yaml").read_text())
    lists = ("files", "sha256")
    return {
        name: Model(name=name, **entry | {key: tuple(entry.get(key, ())) for key in lists})
        for name, entry in entries.items()
    }


def models_in_use(settings: Settings) -> dict[str, Model]:
    """Return the chosen model of each role. A role that is switched off is missing.

    Raises:
        ValueError: If a setting names a model that is not in models.yaml.
    """
    chosen = {m.role: m for m in all_models().values() if m.default}
    for role, name in settings.models.items():
        if name == "off":
            chosen.pop(role, None)
            continue
        known = [m.name for m in all_models().values() if m.role == role]
        if name not in known:
            raise ValueError(
                f"OA_ML_{role.upper()} is {name!r}. It can be {', '.join(known)}, or off."
            )
        chosen[role] = all_models()[name]
    if "transcribe" not in chosen:
        for role in ("verbatim", "turns", "voices"):  # they only help with that
            chosen.pop(role, None)
    return chosen
