from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable


@dataclass(frozen=True, slots=True)
class SkillSourceConfig:
    source_paths: tuple[Path, ...]
    download_cache_path: Path | None


def _resolve_path(raw_path: str | Path, *, repo_root: Path | None) -> Path:
    path = Path(raw_path).expanduser()
    if not path.is_absolute() and repo_root is not None:
        path = repo_root / path
    return path.resolve()


def _iter_env_paths(raw_value: str | None) -> tuple[str, ...]:
    if not raw_value:
        return ()
    return tuple(segment.strip() for segment in raw_value.split(os.pathsep) if segment.strip())


def _validate_source_path(path: Path) -> Path:
    if not path.is_dir():
        raise RuntimeError(f"skill source path missing: {path}")
    if not os.access(path, os.R_OK):
        raise RuntimeError(f"skill source path unreadable: {path}")
    return path


def _first_writable_path(paths: Iterable[Path]) -> Path | None:
    for path in paths:
        if os.access(path, os.W_OK):
            return path
    return None


def resolve_skill_source_paths(
    *,
    cli_paths: Iterable[Path] = (),
    env_multi: str | None = None,
    env_single: str | None = None,
    env_download_cache: str | None = None,
    default_relative: Path | None = None,
    repo_root: Path | None = None,
) -> SkillSourceConfig:
    repo_root = repo_root.resolve() if repo_root is not None else None
    ordered_sources: list[Path] = []
    seen: set[Path] = set()

    def add_source(raw_path: str | Path, *, use_repo_root: bool) -> None:
        resolved = _validate_source_path(
            _resolve_path(raw_path, repo_root=repo_root if use_repo_root else None)
        )
        if resolved in seen:
            return
        seen.add(resolved)
        ordered_sources.append(resolved)

    for cli_path in cli_paths:
        add_source(cli_path, use_repo_root=False)
    for raw_path in _iter_env_paths(env_multi):
        add_source(raw_path, use_repo_root=True)
    if env_single and env_single.strip():
        add_source(env_single.strip(), use_repo_root=True)
    if not ordered_sources and default_relative is not None:
        # Implicit default: tolerate a missing directory so clean checkouts
        # without agent_env/skills still start. Explicit CLI/env paths above
        # keep strict validation.
        resolved_default = _resolve_path(default_relative, repo_root=repo_root)
        if resolved_default.is_dir() and os.access(resolved_default, os.R_OK):
            seen.add(resolved_default)
            ordered_sources.append(resolved_default)

    download_cache_path: Path | None = None
    if env_download_cache and env_download_cache.strip():
        download_cache_path = _resolve_path(env_download_cache.strip(), repo_root=repo_root)
    else:
        download_cache_path = _first_writable_path(ordered_sources)

    return SkillSourceConfig(
        source_paths=tuple(ordered_sources),
        download_cache_path=download_cache_path,
    )
