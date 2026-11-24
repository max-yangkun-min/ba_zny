"""Memory backend configuration."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

@dataclass(frozen=True, slots=True)
class LexicalMemoryConfig:
    tokenizer: str = "simple"
    min_score: float = 0.05
    top_k: int = 8


@dataclass(frozen=True, slots=True)
class MemoryBackendConfig:
    version: int = 1
    lexical: LexicalMemoryConfig = LexicalMemoryConfig()


def default_memory_config_path(workspace: Path) -> Path:
    return workspace / ".blade" / "memory" / "config.yaml"


def load_memory_backend_config(path: str | Path | None, *, workspace: Path) -> MemoryBackendConfig:
    config_path = Path(path).expanduser() if path else default_memory_config_path(workspace)
    if not config_path.exists():
        return MemoryBackendConfig()
    try:
        raw = yaml.safe_load(config_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ValueError(f"failed to read memory config yaml: {config_path}: {exc}") from exc
    if raw is None:
        return MemoryBackendConfig()
    if not isinstance(raw, dict):
        raise ValueError("memory config yaml must be a mapping")

    version = raw.get("version")
    if version != 1:
        raise ValueError(f"unsupported memory config version: {version!r}")

    mode = str(raw.get("mode") or "auto")
    if mode not in {"auto", "vector", "lexical"}:
        raise ValueError(f"unsupported memory mode: {mode!r}")

    # Legacy auto/vector modes use lexical settings and ignore retired vector options.
    lexical_raw = _mapping(raw.get("lexical"))
    return MemoryBackendConfig(
        version=1,
        lexical=LexicalMemoryConfig(
            tokenizer=str(lexical_raw.get("tokenizer") or "simple"),
            min_score=float(lexical_raw.get("min_score") or 0.05),
            top_k=int(lexical_raw.get("top_k") or 8),
        ),
    )


def _mapping(value: Any) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("memory config sections must be mappings")
    return value
