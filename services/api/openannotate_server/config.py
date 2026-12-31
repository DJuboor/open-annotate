"""Configuration: config.yaml with ${VAR:-default} placeholders filled from the environment."""

import os
import re
from functools import cache
from pathlib import Path
from typing import Any

import yaml

_PLACEHOLDER = re.compile(r"\$\{(\w+)(?::-([^}]*))?\}")
_TRUE = {"1", "true", "yes", "on"}


def _resolve(value: Any) -> Any:
    """Fill placeholders. A value that is a single placeholder takes the type of its default."""
    if isinstance(value, dict):
        return {k: _resolve(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_resolve(v) for v in value]
    if not isinstance(value, str):
        return value
    whole = _PLACEHOLDER.fullmatch(value)
    if whole is None:
        return _PLACEHOLDER.sub(lambda m: os.environ.get(m[1]) or m[2] or "", value)
    default = yaml.safe_load(whole[2]) if whole[2] else None
    raw = os.environ.get(whole[1])
    if raw is None or raw == "":
        return default
    if isinstance(default, bool):
        return raw.strip().lower() in _TRUE
    if isinstance(default, int):
        return int(raw)
    return raw


@cache
def _config() -> dict[str, Any]:
    path = Path(os.environ.get("OA_CONFIG") or Path(__file__).with_name("config.yaml"))
    config = _resolve(yaml.safe_load(path.read_text()) or {})
    server = config.setdefault("server", {})
    server["public_url"] = server.get("public_url") or f"http://localhost:{server.get('port')}"
    return config


def cfg_get(section: str, key: str, *, default: Any = None) -> Any:
    """Return a setting, or default when it is unset or empty.

    Args:
        section: Top-level section of config.yaml, such as "server".
        key: Key within the section.
        default: Returned when the setting has no value.
    """
    value = _config().get(section, {}).get(key)
    return default if value is None else value


def reload() -> None:
    """Read the configuration again, after a setting changed in the environment."""
    _config.cache_clear()


def data_dir() -> Path:
    """Return the directory for everything a single-machine install keeps, creating it."""
    path = Path(cfg_get("server", "data_dir")).expanduser().resolve()
    path.mkdir(parents=True, exist_ok=True)
    return path
