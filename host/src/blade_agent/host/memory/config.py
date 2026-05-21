"""Memory backend configuration."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import yaml


MemoryMode = Literal["auto", "vector", "lexical"]


@dataclass(frozen=True, slots=True)
class VectorMemoryConfig:
    provider: str = ""
    model: str = ""
    base_url: str = ""
    api_key: str = ""
    api_key_env: str = ""
    dims: int = 0
    collection: str = "blade_agent_memory"

    @property
    def resolved_api_key(self) -> str:
        if self.api_key:
            return self.api_key
        if self.api_key_env:
            return os.getenv(self.api_key_env, "")
        return ""


@dataclass(frozen=True, slots=True)
class LexicalMemoryConfig:
    tokenizer: str = "simple"
    min_score: float = 0.05
    top_k: int = 8


@dataclass(frozen=True, slots=True)
class MemoryBackendConfig:
    version: int = 1
    mode: MemoryMode = "auto"
    vector: VectorMemoryConfig = VectorMemoryConfig()
    lexical: LexicalMemoryConfig = LexicalMemoryConfig()

    @property
    def vector_configured(self) -> bool:
        return bool(self.vector.provider and self.vector.model)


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

    vector_raw = _mapping(raw.get("vector"))
    lexical_raw = _mapping(raw.get("lexical"))
    return MemoryBackendConfig(
        version=1,
        mode=mode,  # type: ignore[arg-type]
        vector=VectorMemoryConfig(
            provider=str(vector_raw.get("provider") or ""),
            model=str(vector_raw.get("model") or ""),
            base_url=str(vector_raw.get("base_url") or ""),
            api_key=str(vector_raw.get("api_key") or ""),
            api_key_env=str(vector_raw.get("api_key_env") or ""),
            dims=int(vector_raw.get("dims") or 0),
            collection=str(vector_raw.get("collection") or "blade_agent_memory"),
        ),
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
