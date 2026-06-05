"""Helpers for session file route path handling."""

from __future__ import annotations

import os
import re
from collections.abc import Callable
from pathlib import Path, PurePosixPath, PureWindowsPath

from fastapi import HTTPException

FILENAME_SUFFIX_PATTERN = re.compile(r"^(?P<base>.+?)_(?P<index>\d+)$")
MAX_PATH_SUFFIX_ATTEMPTS = 10_000
HIDDEN_WORKSPACE_DIR_NAMES = {"__pycache__"}
HIDDEN_WORKSPACE_FILE_SUFFIXES = {".pyc", ".pyo"}


def _path_exists(path: Path) -> bool:
    return path.exists() or path.is_symlink()


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _normalize_upload_relative_path(raw_path: str) -> tuple[str, Path] | None:
    normalized = raw_path.replace("\\", "/").strip()
    if not normalized:
        return None

    candidate = PurePosixPath(normalized)
    if candidate.is_absolute() or PureWindowsPath(normalized).is_absolute():
        return None

    safe_parts = [part for part in candidate.parts if part not in {"", "."}]
    if not safe_parts or any(part == ".." for part in safe_parts):
        return None

    display_path = "/".join(safe_parts)
    return display_path, Path(*safe_parts)


def _split_filename(filename: str) -> tuple[str, str]:
    path = Path(filename)
    suffix = "".join(path.suffixes)
    if not suffix:
        return filename, ""
    stem = filename[: -len(suffix)]
    return stem or filename, suffix


def _find_available_path(
    path_factory: Callable[[int], Path],
    *,
    start_index: int,
) -> Path:
    for index in range(start_index, start_index + MAX_PATH_SUFFIX_ATTEMPTS):
        candidate = path_factory(index)
        if not _path_exists(candidate):
            return candidate
    raise HTTPException(409, "Too many conflicting files")


def _deduplicate_filename(target_dir: Path, filename: str) -> Path:
    candidate = target_dir / filename
    if not _path_exists(candidate):
        return candidate

    stem, suffix = _split_filename(filename)
    match = FILENAME_SUFFIX_PATTERN.match(stem)
    if match:
        base = match.group("base")
        next_index = int(match.group("index")) + 1
    else:
        base = stem
        next_index = 1

    return _find_available_path(
        lambda index: target_dir / f"{base}_{index}{suffix}",
        start_index=next_index,
    )


def _build_copy_path(source: Path) -> Path:
    stem, suffix = _split_filename(source.name)
    return _find_available_path(
        lambda index: source.with_name(
            f"{stem}_copy{'' if index == 1 else f'_{index}'}{suffix}"
        ),
        start_index=1,
    )


def _resolve_sandbox_path(
    sandbox: Path,
    relative_path: str,
    *,
    follow_leaf: bool = True,
    user_home: Path | None = None,
) -> Path:
    sandbox = sandbox.resolve()
    session_root = sandbox.parent.resolve()
    candidate = Path(relative_path)

    if candidate.is_absolute():
        try:
            rel = candidate.relative_to("/workspace")
        except ValueError:
            target = candidate
        else:
            target = sandbox / rel
        normalized_parts = list(rel.parts) if "rel" in locals() else list(candidate.parts)
    else:
        normalized_parts = [part for part in candidate.parts if part not in {"", "."}]
        if normalized_parts and normalized_parts[0] == ".blade":
            target = session_root.joinpath(*normalized_parts)
        elif normalized_parts and normalized_parts[0] == ".home" and user_home is not None:
            # .home 路径直接映射到用户文件目录（不依赖文件系统 symlink）
            target = user_home.joinpath(*normalized_parts[1:])
        else:
            target = sandbox.joinpath(*normalized_parts)

    allowed_roots: list[Path] = [sandbox]
    if user_home is not None:
        allowed_roots.append(user_home.resolve())

    if follow_leaf:
        resolved = Path(os.path.realpath(target))
    elif target == sandbox:
        resolved = sandbox
    else:
        parent = Path(os.path.realpath(target.parent))
        if not any(_is_within(parent, root) for root in allowed_roots):
            raise HTTPException(403, "Access denied")
        resolved = parent / target.name

    if not any(_is_within(resolved, root) for root in allowed_roots):
        raise HTTPException(403, "Access denied")
    if follow_leaf and resolved == sandbox:
        return resolved
    if _is_within(resolved, session_root / ".blade"):
        raise HTTPException(403, "Access denied")
    if _is_within(resolved, sandbox):
        relative_to_sandbox = resolved.relative_to(sandbox)
        if relative_to_sandbox.parts and relative_to_sandbox.parts[0] == ".blade":
            raise HTTPException(403, "Access denied")
    return resolved


def _to_sandbox_path(sandbox: Path, path: Path, *, user_home: Path | None = None) -> str:
    sandbox = sandbox.resolve()
    path = path.resolve()
    try:
        return path.relative_to(sandbox).as_posix()
    except ValueError:
        if user_home is not None:
            user_home_resolved = user_home.resolve()
            try:
                rel = path.relative_to(user_home_resolved)
                return f".home/{rel.as_posix()}" if str(rel) != "." else ".home"
            except ValueError:
                pass
        raise


def _validate_new_name(new_name: str) -> str:
    normalized = new_name.strip()
    if (
        not normalized
        or normalized in {".", ".."}
        or "/" in normalized
        or "\\" in normalized
        or ".." in normalized
    ):
        raise HTTPException(400, "Invalid new name")
    return normalized


def _should_hide_workspace_entry(path: Path) -> bool:
    if path.name.startswith("."):
        return True
    if path.name in HIDDEN_WORKSPACE_DIR_NAMES:
        return True
    return path.is_file() and path.suffix.lower() in HIDDEN_WORKSPACE_FILE_SUFFIXES
