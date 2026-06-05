"""Workspace file tag helpers backed by extended attributes."""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
from collections.abc import Iterable
from pathlib import Path


FILE_TAG_XATTR = "user.blade_agent.tags"
_FILE_TAG_XATTR_CANDIDATES = (FILE_TAG_XATTR, "com.blade-agent.tags")
MAX_FILE_TAGS = 3
MAX_FILE_TAG_LENGTH = 24


def _errno_values(*names: str) -> set[int]:
    values: set[int] = set()
    for name in names:
        value = getattr(errno, name, None)
        if value is not None:
            values.add(value)
    return values


def normalize_file_tags(value: object) -> list[str]:
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except json.JSONDecodeError:
            raw_tags: Iterable[object] = [value]
        else:
            raw_tags = decoded if isinstance(decoded, Iterable) and not isinstance(decoded, str) else [value]
    elif isinstance(value, Iterable):
        raw_tags = value
    else:
        return []

    tags: list[str] = []
    seen: set[str] = set()
    for raw_tag in raw_tags:
        tag = " ".join(str(raw_tag).strip().split())
        if not tag:
            continue
        if len(tag) > MAX_FILE_TAG_LENGTH:
            tag = tag[:MAX_FILE_TAG_LENGTH].rstrip()
        if tag in seen:
            continue
        seen.add(tag)
        tags.append(tag)
        if len(tags) >= MAX_FILE_TAGS:
            break
    return tags


def set_file_tags(path: str | Path, tags: object) -> None:
    normalized = normalize_file_tags(tags)
    if not normalized:
        return
    payload = json.dumps(normalized, ensure_ascii=False).encode("utf-8")
    target = Path(path)
    for attr_name in _FILE_TAG_XATTR_CANDIDATES:
        if _set_xattr(target, attr_name, payload):
            return


def read_file_tags(path: str | Path) -> list[str]:
    target = Path(path)
    payload: bytes | None = None
    for attr_name in _FILE_TAG_XATTR_CANDIDATES:
        payload = _get_xattr(target, attr_name)
        if payload is not None:
            break
    if payload is None:
        return []
    try:
        decoded = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return []
    return normalize_file_tags(decoded)


def _set_xattr(path: Path, name: str, value: bytes) -> bool:
    try:
        os.setxattr(path, name, value)  # type: ignore[attr-defined]
        return True
    except AttributeError:
        return _set_xattr_with_command(path, name, value)
    except OSError as exc:
        if exc.errno in {
            errno.EACCES,
            errno.ENOENT,
            errno.ENOTSUP,
            errno.EPERM,
            errno.EOPNOTSUPP,
        }:
            return False
        raise


def _get_xattr(path: Path, name: str) -> bytes | None:
    try:
        return os.getxattr(path, name)  # type: ignore[attr-defined]
    except AttributeError:
        return _get_xattr_with_command(path, name)
    except OSError as exc:
        if exc.errno in _errno_values(
            "EACCES",
            "ENODATA",
            "ENOATTR",
            "ENOENT",
            "ENOTSUP",
            "EPERM",
            "EOPNOTSUPP",
        ):
            return None
        raise


def _set_xattr_with_command(path: Path, name: str, value: bytes) -> bool:
    if shutil.which("xattr"):
        result = subprocess.run(
            ["xattr", "-w", name, value.decode("utf-8"), str(path)],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return result.returncode == 0
    if shutil.which("setfattr"):
        result = subprocess.run(
            ["setfattr", "-n", name, "-v", value.decode("utf-8"), str(path)],
            check=False,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return result.returncode == 0
    return False


def _get_xattr_with_command(path: Path, name: str) -> bytes | None:
    if shutil.which("xattr"):
        result = subprocess.run(
            ["xattr", "-p", name, str(path)],
            check=False,
            capture_output=True,
        )
        if result.returncode == 0:
            return result.stdout.rstrip(b"\n")
        return None
    if shutil.which("getfattr"):
        result = subprocess.run(
            ["getfattr", "--only-values", "-n", name, str(path)],
            check=False,
            capture_output=True,
        )
        if result.returncode == 0:
            return result.stdout.rstrip(b"\n")
    return None
