"""Settings, all from the environment. README.md lists them."""

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

ROLES = (
    *("segment", "detect", "phrases", "embed", "transcribe", "verbatim", "turns", "voices"),
    *("ocr", "layout", "read", "names", "hear", "animals", "train", "train_outlines"),
)


@dataclass(frozen=True)
class Settings:
    """What a person can change about the server."""

    key: str | None = None
    allowed_hosts: list[str] = field(default_factory=list)
    offline: bool = False
    device: str = "auto"
    models_dir: Path = Path.home() / ".cache" / "openannotate-ml"
    models: dict[str, str] = field(default_factory=dict)  # role -> name in models.yaml, or "off"
    reader_url: str | None = None  # of another server that reads the blocks of pages

    @classmethod
    def from_env(cls, env: Mapping[str, str] = os.environ) -> "Settings":
        """Read OA_ML_* variables. Empty ones count as not set."""
        hosts = env.get("OA_ML_ALLOWED_HOSTS", "").replace(",", " ").split()
        return cls(
            key=env.get("OA_ML_KEY") or None,
            allowed_hosts=[host.lower() for host in hosts],
            offline=env.get("OA_ML_OFFLINE", "").lower() in ("1", "true", "yes", "on"),
            device=env.get("OA_ML_DEVICE") or "auto",
            models_dir=Path(env.get("OA_ML_MODELS_DIR") or cls.models_dir),
            reader_url=env.get("OA_ML_READER_URL") or None,
            models={r: env[f"OA_ML_{r.upper()}"] for r in ROLES if env.get(f"OA_ML_{r.upper()}")},
        )

    def as_env(self) -> dict[str, str]:
        """Return the environment for another process with the same settings, without the key."""
        mine = {
            "OA_ML_ALLOWED_HOSTS": " ".join(self.allowed_hosts),
            "OA_ML_OFFLINE": "1" if self.offline else "",
            "OA_ML_DEVICE": self.device,
            "OA_ML_MODELS_DIR": str(self.models_dir),
            "OA_ML_READER_URL": self.reader_url or "",
        }
        mine |= {f"OA_ML_{role.upper()}": name for role, name in self.models.items()}
        others = {k: v for k, v in os.environ.items() if not k.startswith("OA_ML_")}
        return others | mine
