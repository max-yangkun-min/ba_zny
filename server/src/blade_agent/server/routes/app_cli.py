"""Install and expose an application's own CLI inside a session sandbox."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import shlex
import stat
import weakref
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from typing import Any, Literal, cast
from uuid import uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from blade_agent.host.runner_reads import runner_read_scope
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth,
    get_engine,
    get_runner_adapter,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session

router = APIRouter(prefix="/api/sessions", tags=["app-cli"])
log = logging.getLogger(__name__)

MAX_APP_CLI_BYTES = 16 * 1024 * 1024
MAX_APP_CONTEXT_BYTES = 64 * 1024
MAX_APP_MANIFEST_BYTES = 64 * 1024
MAX_APP_BACKGROUND_REFS_BYTES = 256 * 1024
MAX_APP_SOURCE_NAME_BYTES = 1024
MAX_RETAINED_APP_CLI_GENERATIONS = 3
_COMMAND_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
_GENERATION_RE = re.compile(r"^[a-f0-9]{64}$")
_BACKGROUND_TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_PROTECTED_COMMANDS = {"bash", "blade", "python", "python3", "sh"}
_SANDBOX_SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
_DIRECTORY_OPEN_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
_FILE_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
_APP_BIN_ENV = "BLADE_INTERNAL_APP_BIN"
_APP_CLI_GENERATION_METADATA = "_blade_app_cli_generation"
_HOST_SUPPORTS_SECURE_DIR_FD = os.name == "posix"
_APP_CLI_STATE_LOCKS: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()
_APP_BACKGROUND_REFS: dict[str, dict[str, dict[str, str]]] = {}
_RESTORED_APP_BACKGROUND_REF_SESSIONS: set[str] = set()


class AppCliAttachment(BaseModel):
    command: str
    runtime: Literal["python", "executable"]
    digest: str


def app_cli_state_lock(session_id: str) -> asyncio.Lock:
    lock = _APP_CLI_STATE_LOCKS.get(session_id)
    if lock is None:
        lock = asyncio.Lock()
        _APP_CLI_STATE_LOCKS[session_id] = lock
    return lock


def _session_paths(engine: Any, session_id: str) -> tuple[Path, str]:
    engine.session_manager.assert_modern_layout(session_id)
    engine._workspace_context_for_session(session_id)
    if not _HOST_SUPPORTS_SECURE_DIR_FD:
        raise HTTPException(
            501,
            "Application CLI storage requires a POSIX Blade Server host",
        )
    return (
        engine.session_manager.runtime_state_dir(session_id),
        str(engine.session_manager.runtime_state_display_path(session_id)).rstrip("/"),
    )


async def _ensure_command_available(
    engine: Any,
    session_id: str,
    command: str,
) -> None:
    try:
        resolved_env: dict[str, str] = engine._resolve_tool_env(session_id, None)
        effective_path = resolved_env.get("PATH", _SANDBOX_SYSTEM_PATH)
        state_display_root = str(
            engine.session_manager.runtime_state_display_path(session_id)
        ).rstrip("/")
        app_bin_prefix = f"{state_display_root}/app-cli/generations/"
        path_entries: list[str] = []
        for entry in effective_path.split(":"):
            relative = (
                entry.removeprefix(app_bin_prefix) if entry.startswith(app_bin_prefix) else ""
            )
            generation, separator, leaf = relative.partition("/")
            if separator and leaf == "bin" and _GENERATION_RE.fullmatch(generation):
                continue
            path_entries.append(entry)
        lookup_path = ":".join(path_entries) or _SANDBOX_SYSTEM_PATH
        runtime_manager = engine._execution_runtime
        runtime = await asyncio.to_thread(runtime_manager.runtime_for_session, session_id)
        result = await runtime.run_command(
            f"command -v {shlex.quote(command)} >/dev/null 2>&1",
            cwd=".",
            timeout=10,
            env={"PATH": lookup_path},
        )
    except Exception as exc:
        raise HTTPException(503, "Could not inspect commands in the application sandbox") from exc
    if result.timed_out:
        raise HTTPException(503, "Timed out while inspecting commands in the application sandbox")
    if result.exit_code is None:
        raise HTTPException(503, "Could not inspect commands in the application sandbox")
    if result.exit_code == 0:
        raise HTTPException(
            422,
            f"command '{command}' conflicts with a command installed in the sandbox",
        )


def _runtime_state_anchor(state_dir: Path, session_id: str) -> tuple[Path, tuple[str, ...]]:
    if (
        state_dir.name == session_id
        and state_dir.parent.name == "runtime"
        and state_dir.parent.parent.name == ".blade"
    ):
        return state_dir.parents[2], (".blade", "runtime", session_id)
    return state_dir.parent, (state_dir.name,)


def _open_child_dir(parent_fd: int, name: str, *, create: bool) -> int:
    if create:
        try:
            os.mkdir(name, mode=0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
    return os.open(name, _DIRECTORY_OPEN_FLAGS, dir_fd=parent_fd)


@contextmanager
def _open_state_directory(
    engine: Any,
    session_id: str,
    *,
    create: bool,
    directory: str,
) -> Iterator[tuple[int, str]]:
    state_dir, display_root = _session_paths(engine, session_id)
    anchor, parts = _runtime_state_anchor(state_dir, session_id)
    fds: list[int] = []
    try:
        current_fd = os.open(anchor, _DIRECTORY_OPEN_FLAGS)
        fds.append(current_fd)
        for part in (*parts, directory):
            current_fd = _open_child_dir(current_fd, part, create=create)
            fds.append(current_fd)
        yield current_fd, f"{display_root}/{directory}"
    finally:
        for fd in reversed(fds):
            os.close(fd)


def _open_app_state(engine: Any, session_id: str, *, create: bool):
    return _open_state_directory(engine, session_id, create=create, directory="app-cli")


def _runner_app_background_refs(engine: Any, session_id: str) -> dict[str, dict[str, str]]:
    """Read live Go task references directly; no worker-local reference cache."""
    references: dict[str, dict[str, str]] = {}
    try:
        with runner_read_scope(), _open_state_directory(
            engine, session_id, create=False, directory="bg_logs",
        ) as (root_fd, _):
            for task_id in os.listdir(root_fd):
                if not _BACKGROUND_TASK_ID_RE.fullmatch(task_id):
                    continue
                try:
                    task_fd = _open_child_dir(root_fd, task_id, create=False)
                    try:
                        if {"exitcode", "result.json", "result.synthesized.json", "notified"}.intersection(os.listdir(task_fd)):
                            continue
                        fd = os.open("meta.json", os.O_RDONLY | _FILE_NOFOLLOW, dir_fd=task_fd)
                        with os.fdopen(fd, "rb") as handle:
                            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                                continue
                            data = handle.read(64 * 1024 + 1)
                        if len(data) > 64 * 1024:
                            continue
                        value = json.loads(data)
                        raw = value.get("app_resources") if isinstance(value, dict) else None
                        if not isinstance(raw, dict):
                            continue
                        references[task_id] = {
                            key: candidate for key in ("context_snapshot_id", "cli_generation")
                            if isinstance((candidate := raw.get(key)), str)
                            and _GENERATION_RE.fullmatch(candidate)
                        }
                    finally:
                        os.close(task_fd)
                except (OSError, ValueError, RecursionError):
                    continue
    except (AttributeError, HTTPException, OSError):
        pass
    return references


def _atomic_write_at(parent_fd: int, name: str, content: bytes, mode: int) -> None:
    temporary = f".{name}.{uuid4().hex}.tmp"
    fd = -1
    try:
        fd = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | _FILE_NOFOLLOW,
            mode,
            dir_fd=parent_fd,
        )
        with os.fdopen(fd, "wb") as handle:
            fd = -1
            handle.write(content)
            handle.flush()
            os.fchmod(handle.fileno(), mode)
            os.fsync(handle.fileno())
        os.replace(
            temporary,
            name,
            src_dir_fd=parent_fd,
            dst_dir_fd=parent_fd,
        )
    finally:
        if fd >= 0:
            os.close(fd)
        try:
            os.unlink(temporary, dir_fd=parent_fd)
        except FileNotFoundError:
            pass


def _read_manifest(app_fd: int) -> dict[str, Any] | None:
    try:
        fd = os.open(
            "attachment.json",
            os.O_RDONLY | os.O_NONBLOCK | _FILE_NOFOLLOW,
            dir_fd=app_fd,
        )
    except FileNotFoundError:
        return None
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > MAX_APP_MANIFEST_BYTES:
            return None
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            raw = handle.read(MAX_APP_MANIFEST_BYTES + 1)
        if len(raw) > MAX_APP_MANIFEST_BYTES:
            return None
        value = json.loads(raw)
    except (json.JSONDecodeError, OSError, RecursionError, UnicodeDecodeError):
        return None
    finally:
        if fd >= 0:
            os.close(fd)
    return value if isinstance(value, dict) else None


def _retained_generations(
    previous: dict[str, Any] | None,
    current: str,
) -> list[str]:
    candidates: list[Any] = [current]
    if previous:
        candidates.append(previous.get("generation"))
        retained = previous.get("retained_generations")
        if isinstance(retained, list):
            candidates.extend(retained)
    result: list[str] = []
    for candidate in candidates:
        if (
            isinstance(candidate, str)
            and _GENERATION_RE.fullmatch(candidate)
            and candidate not in result
        ):
            result.append(candidate)
        if len(result) == MAX_RETAINED_APP_CLI_GENERATIONS:
            break
    return result


def _remove_flat_directory_at(parent_fd: int, name: str) -> None:
    try:
        child_fd = os.open(
            name,
            _DIRECTORY_OPEN_FLAGS | os.O_NONBLOCK,
            dir_fd=parent_fd,
        )
    except FileNotFoundError:
        return
    except OSError:
        os.unlink(name, dir_fd=parent_fd)
        return
    try:
        for child in os.listdir(child_fd):
            os.unlink(child, dir_fd=child_fd)
    finally:
        os.close(child_fd)
    os.rmdir(name, dir_fd=parent_fd)


def _remove_generation_at(generations_fd: int, generation: str) -> None:
    generation_fd = _open_child_dir(generations_fd, generation, create=False)
    try:
        for entry in os.listdir(generation_fd):
            if entry in {"asset", "bin"}:
                _remove_flat_directory_at(generation_fd, entry)
            else:
                os.unlink(entry, dir_fd=generation_fd)
    finally:
        os.close(generation_fd)
    os.rmdir(generation, dir_fd=generations_fd)


def _prune_generations(generations_fd: int, retained: set[str]) -> None:
    try:
        entries = os.listdir(generations_fd)
    except OSError:
        log.warning(
            "failed to list application CLI generations for pruning",
            exc_info=True,
        )
        return
    for entry in entries:
        if not _GENERATION_RE.fullmatch(entry) or entry in retained:
            continue
        try:
            _remove_generation_at(generations_fd, entry)
        except (OSError, RecursionError):
            log.warning(
                "failed to prune obsolete application CLI generation %s",
                entry,
                exc_info=True,
            )


@runner_read_scope()
def get_app_cli_runtime(
    engine: Any,
    session_id: str,
    *,
    context_snapshot_id: str | None = None,
) -> dict[str, str]:
    """Return internal env and command metadata for a sandbox chat run."""
    try:
        _, state_display_root = _session_paths(engine, session_id)
    except (AttributeError, HTTPException, OSError):
        return {}
    display_root = f"{state_display_root}/app-cli"
    result: dict[str, str] = {}
    if context_snapshot_id is not None:
        if not _GENERATION_RE.fullmatch(context_snapshot_id):
            return {}
        result["BLADE_APP_CONTEXT_FILE"] = f"{display_root}/contexts/{context_snapshot_id}.json"
    try:
        with _open_app_state(engine, session_id, create=False) as (
            app_fd,
            _,
        ):
            manifest = _read_manifest(app_fd)
    except (FileNotFoundError, OSError):
        return result
    command = manifest.get("command") if manifest else None
    generation = manifest.get("generation") if manifest else None
    if (
        isinstance(command, str)
        and _COMMAND_RE.fullmatch(command)
        and isinstance(generation, str)
        and _GENERATION_RE.fullmatch(generation)
    ):
        result["command"] = command
        result[_APP_CLI_GENERATION_METADATA] = generation
        result[_APP_BIN_ENV] = f"{display_root}/generations/{generation}/bin"
    return result


def take_app_cli_generation(runtime: dict[str, str]) -> str | None:
    return runtime.pop(_APP_CLI_GENERATION_METADATA, None)


def serialize_app_context(context: dict[str, Any]) -> str:
    try:
        serialized = json.dumps(
            context,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        )
        encoded = serialized.encode("utf-8")
    except (TypeError, UnicodeEncodeError, ValueError) as exc:
        raise ValueError("app_context must be JSON serializable") from exc
    if len(encoded) > MAX_APP_CONTEXT_BYTES:
        raise ValueError("app_context exceeds the 64 KiB limit")
    return serialized


def _validate_source_name(source_name: str) -> str:
    try:
        encoded = source_name.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise HTTPException(422, "Application CLI filename is not valid UTF-8") from exc
    if len(encoded) > MAX_APP_SOURCE_NAME_BYTES:
        raise HTTPException(
            422,
            "Application CLI filename exceeds the 1 KiB limit",
        )
    return source_name


def app_context_snapshot_id(serialized: str) -> str:
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _read_app_background_refs(app_fd: int) -> dict[str, dict[str, str]]:
    try:
        fd = os.open(
            "background-contexts.json",
            os.O_RDONLY | os.O_NONBLOCK | _FILE_NOFOLLOW,
            dir_fd=app_fd,
        )
    except FileNotFoundError:
        return {}
    try:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > MAX_APP_BACKGROUND_REFS_BYTES:
            raise ValueError("invalid application background references")
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            raw = handle.read(MAX_APP_BACKGROUND_REFS_BYTES + 1)
        if len(raw) > MAX_APP_BACKGROUND_REFS_BYTES:
            raise ValueError("application background references are too large")
        value = json.loads(raw)
    except (
        json.JSONDecodeError,
        OSError,
        RecursionError,
        UnicodeDecodeError,
    ) as exc:
        raise ValueError("invalid application background references") from exc
    finally:
        if fd >= 0:
            os.close(fd)
    if not isinstance(value, dict):
        raise ValueError("invalid application background references")
    references: dict[str, dict[str, str]] = {}
    for task_id, raw_reference in value.items():
        if (
            not isinstance(task_id, str)
            or not _BACKGROUND_TASK_ID_RE.fullmatch(task_id)
            or not isinstance(raw_reference, dict)
        ):
            continue
        reference = {
            key: candidate
            for key in ("context_snapshot_id", "cli_generation")
            if isinstance((candidate := raw_reference.get(key)), str)
            and _GENERATION_RE.fullmatch(candidate)
        }
        if reference:
            references[task_id] = reference
    return references


def _load_app_background_refs(
    engine: Any,
    session_id: str,
) -> dict[str, dict[str, str]]:
    cached = _APP_BACKGROUND_REFS.get(session_id)
    if cached is not None:
        return cached
    try:
        with (
            runner_read_scope(),
            _open_app_state(engine, session_id, create=False) as (app_fd, _),
        ):
            references = _read_app_background_refs(app_fd)
    except (AttributeError, FileNotFoundError, HTTPException, OSError, ValueError):
        references = {}
    _APP_BACKGROUND_REFS[session_id] = references
    if references:
        _RESTORED_APP_BACKGROUND_REF_SESSIONS.add(session_id)
    return references


def _persist_app_background_refs(
    engine: Any,
    session_id: str,
    references: dict[str, dict[str, str]],
) -> None:
    with _open_app_state(engine, session_id, create=True) as (app_fd, _):
        if references:
            payload = json.dumps(
                references,
                ensure_ascii=True,
                separators=(",", ":"),
                sort_keys=True,
            ).encode()
            if len(payload) > MAX_APP_BACKGROUND_REFS_BYTES:
                raise ValueError("too many application background references")
            _atomic_write_at(app_fd, "background-contexts.json", payload, 0o600)
        else:
            try:
                os.unlink("background-contexts.json", dir_fd=app_fd)
            except FileNotFoundError:
                pass


def register_app_background(
    engine: Any,
    session_id: str,
    task_id: str,
    *,
    context_snapshot_id: str | None,
    cli_generation: str | None,
) -> None:
    if not _BACKGROUND_TASK_ID_RE.fullmatch(task_id):
        return
    reference = {
        key: candidate
        for key, candidate in (
            ("context_snapshot_id", context_snapshot_id),
            ("cli_generation", cli_generation),
        )
        if isinstance(candidate, str) and _GENERATION_RE.fullmatch(candidate)
    }
    if not reference:
        return
    references = _load_app_background_refs(engine, session_id)
    references[task_id] = reference
    try:
        _persist_app_background_refs(engine, session_id, references)
    except (AttributeError, HTTPException, OSError, ValueError):
        log.warning("failed to persist application background reference", exc_info=True)


def release_app_backgrounds(
    engine: Any,
    session_id: str,
    task_ids: set[str],
) -> None:
    references = _load_app_background_refs(engine, session_id)
    for task_id in task_ids:
        references.pop(task_id, None)
    if not references:
        _APP_BACKGROUND_REFS.pop(session_id, None)
        _RESTORED_APP_BACKGROUND_REF_SESSIONS.discard(session_id)
    try:
        _persist_app_background_refs(engine, session_id, references)
    except (AttributeError, HTTPException, OSError, ValueError):
        log.warning("failed to persist application background release", exc_info=True)


def referenced_app_context_snapshots(engine: Any, session_id: str) -> set[str]:
    return {
        snapshot_id
        for reference in {**_load_app_background_refs(engine, session_id),
                          **_runner_app_background_refs(engine, session_id)}.values()
        if (snapshot_id := reference.get("context_snapshot_id")) is not None
    }


def referenced_app_cli_generations(engine: Any, session_id: str) -> set[str]:
    return {
        generation
        for reference in {**_load_app_background_refs(engine, session_id),
                          **_runner_app_background_refs(engine, session_id)}.values()
        if (generation := reference.get("cli_generation")) is not None
    }


async def reconcile_app_background_refs(engine: Any, session_id: str) -> None:
    """Drop refs for background processes that ended after a server restart."""
    references = await asyncio.to_thread(_load_app_background_refs, engine, session_id)
    if session_id not in _RESTORED_APP_BACKGROUND_REF_SESSIONS or not references:
        return
    try:
        _, state_display_root = await asyncio.to_thread(_session_paths, engine, session_id)
        runtime = await asyncio.to_thread(engine._execution_runtime.runtime_for_session, session_id)
        live_task_ids: set[str] = set()
        task_ids = list(references)
        for offset in range(0, len(task_ids), 64):
            checks: list[str] = []
            for task_id in task_ids[offset : offset + 64]:
                background_dir = f"{state_display_root}/bg_logs/{task_id}"
                exitcode_path = shlex.quote(f"{background_dir}/exitcode")
                pgid_path = shlex.quote(f"{background_dir}/pgid")
                quoted_task_id = shlex.quote(task_id)
                checks.append(
                    f"if [ ! -e {exitcode_path} ] && "
                    f"pgid=$(cat -- {pgid_path} 2>/dev/null); then "
                    'case "$pgid" in ""|*[!0-9]*) ;; *) '
                    'if [ "$pgid" -gt 1 ] && '
                    'kill -0 -- "-$pgid" 2>/dev/null; then '
                    f"printf '%s\\n' {quoted_task_id}; fi ;; esac; fi"
                )
            result = await runtime.run_command(
                "\n".join(checks),
                cwd=".",
                timeout=10,
                env={"PATH": _SANDBOX_SYSTEM_PATH},
            )
            if result.timed_out or result.exit_code != 0:
                raise RuntimeError("background liveness check failed")
            live_task_ids.update(result.output.splitlines())
    except Exception:
        log.warning(
            "failed to reconcile restored application background references",
            exc_info=True,
        )
        return

    stale_task_ids = set(references) - live_task_ids
    if stale_task_ids:
        release_app_backgrounds(engine, session_id, stale_task_ids)


def _prune_context_snapshots(contexts_fd: int, retained: set[str]) -> None:
    try:
        entries = os.listdir(contexts_fd)
    except OSError:
        log.warning("failed to list application context snapshots", exc_info=True)
        return
    for entry in entries:
        snapshot_id, suffix = os.path.splitext(entry)
        if (
            suffix != ".json"
            or not _GENERATION_RE.fullmatch(snapshot_id)
            or snapshot_id in retained
        ):
            continue
        try:
            os.unlink(entry, dir_fd=contexts_fd)
        except OSError:
            log.warning(
                "failed to prune application context snapshot %s",
                entry,
                exc_info=True,
            )


def write_app_context(
    engine: Any,
    session_id: str,
    snapshot_id: str,
    serialized: str,
    retained_snapshot_ids: set[str] | None = None,
) -> None:
    if not _GENERATION_RE.fullmatch(snapshot_id) or snapshot_id != app_context_snapshot_id(
        serialized
    ):
        raise ValueError("application context snapshot id does not match its content")
    with _open_app_state(engine, session_id, create=True) as (app_fd, _):
        contexts_fd = _open_child_dir(app_fd, "contexts", create=True)
        try:
            _atomic_write_at(
                contexts_fd,
                f"{snapshot_id}.json",
                f"{serialized}\n".encode(),
                0o600,
            )
            retained = {
                value for value in retained_snapshot_ids or set() if _GENERATION_RE.fullmatch(value)
            }
            _prune_context_snapshots(contexts_fd, {snapshot_id, *retained})
        finally:
            os.close(contexts_fd)


def prepare_app_context(
    engine: Any, session_id: str, admission_log_seq: int, serialized: str | None,
) -> None:
    """Retain all preparations competing for the same durable admission point.

    Admission advances before a later idle input can prepare. Until then, even
    an omitted context must not prune a peer input that can still be admitted.
    The file lock covers both the epoch and snapshots across Python workers.
    """
    try:
        with _open_app_state(engine, session_id, create=serialized is not None) as (app_fd, _):
            import fcntl

            try:
                lock_fd = os.open("context-preparation.lock", os.O_RDWR | os.O_CREAT | os.O_EXCL | _FILE_NOFOLLOW, 0o600, dir_fd=app_fd)
            except FileExistsError:
                lock_fd = os.open("context-preparation.lock", os.O_RDWR | _FILE_NOFOLLOW, dir_fd=app_fd)
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                previous = None
                try:
                    fd = os.open("context-admission-seq", os.O_RDONLY | _FILE_NOFOLLOW, dir_fd=app_fd)
                    with os.fdopen(fd, "rb") as handle:
                        previous = int(handle.read(32))
                except FileNotFoundError:
                    pass
                if previous is not None and previous > admission_log_seq:
                    raise HTTPException(409, "Session admission changed during input preparation")
                retained = referenced_app_context_snapshots(engine, session_id)
                if previous == admission_log_seq:
                    try:
                        contexts_fd = _open_child_dir(app_fd, "contexts", create=False)
                        try:
                            retained.update(name[:-5] for name in os.listdir(contexts_fd)
                                            if name.endswith(".json") and _GENERATION_RE.fullmatch(name[:-5]))
                        finally:
                            os.close(contexts_fd)
                    except FileNotFoundError:
                        pass
                _atomic_write_at(app_fd, "context-admission-seq", str(admission_log_seq).encode(), 0o600)
                if serialized is None:
                    clear_app_context(engine, session_id, retained)
                else:
                    snapshot_id = app_context_snapshot_id(serialized)
                    write_app_context(engine, session_id, snapshot_id, serialized, retained)
            finally:
                os.close(lock_fd)
    except (AttributeError, HTTPException, OSError) as error:
        if serialized is not None or isinstance(error, HTTPException) and error.status_code == 409:
            raise


def clear_app_context(
    engine: Any,
    session_id: str,
    retained_snapshot_ids: set[str] | None = None,
) -> None:
    try:
        with _open_app_state(engine, session_id, create=False) as (app_fd, _):
            contexts_fd = _open_child_dir(app_fd, "contexts", create=False)
            try:
                retained = {
                    value
                    for value in retained_snapshot_ids or set()
                    if _GENERATION_RE.fullmatch(value)
                }
                _prune_context_snapshots(contexts_fd, retained)
            finally:
                os.close(contexts_fd)
    except (AttributeError, FileNotFoundError, HTTPException, OSError):
        pass


async def _has_running_background_commands(engine: Any, session_id: str) -> bool:
    """Whether the session has background commands still running.

    The runner owns background tasks and stores them under the session's sandbox,
    so the answer has to come from it. The Python-side registry this used to read
    is only fed by ExecutionRuntime.start_background, which the Go runner never
    calls, so it always reported none.
    """
    try:
        result = await get_runner_adapter().background(
            "list",
            {
                "session_id": session_id,
                "user_id": await _session_owner_id(engine, session_id),
            },
        )
    except Exception:  # noqa: BLE001 - an unreachable runner must not block the update path
        log.warning("background list failed for %s", session_id, exc_info=True)
        return False
    tasks = result.get("tasks") if isinstance(result, dict) else None
    if not isinstance(tasks, list):
        return False
    return any(
        isinstance(task, dict)
        and str(task.get("status") or "") in {"starting", "running", "cancelling"}
        for task in tasks
    )


async def _session_owner_id(engine: Any, session_id: str) -> str:
    session = await asyncio.to_thread(engine.get_session, session_id)
    return str(getattr(session, "user_id", "") or "")


async def _ensure_cli_update_is_idle(engine: Any, session_id: str) -> None:
    await reconcile_app_background_refs(engine, session_id)
    # Ask the runner, not the local session index. The agent loop runs in Go, so
    # the index's session.status is not maintained and would report an executing
    # session as idle, silently allowing the CLI to be swapped underneath it.
    has_running_chat = getattr(engine, "has_running_chat", None)
    if callable(has_running_chat) and await cast(Callable[[str], Awaitable[bool]], has_running_chat)(session_id):
        raise HTTPException(409, "Application CLI cannot be updated during an active chat")
    if await _has_running_background_commands(engine, session_id):
        raise HTTPException(
            409,
            "Application CLI cannot be updated while background commands are running",
        )
    if await asyncio.to_thread(referenced_app_cli_generations, engine, session_id):
        raise HTTPException(
            409,
            "Application CLI cannot be updated while background commands are running",
        )


def _install_app_cli_state(
    engine: Any,
    session_id: str,
    *,
    command: str,
    runtime: Literal["python", "executable"],
    content: bytes,
    source_name: str,
) -> AppCliAttachment:
    digest = hashlib.sha256(content).hexdigest()
    generation = hashlib.sha256(f"{command}\0{runtime}\0{digest}".encode()).hexdigest()
    asset_name = "main.py" if runtime == "python" else "main"
    try:
        with _open_app_state(engine, session_id, create=True) as (
            app_fd,
            display_root,
        ):
            previous = _read_manifest(app_fd)
            retained_generations = _retained_generations(previous, generation)
            generations_fd = _open_child_dir(app_fd, "generations", create=True)
            try:
                generation_fd = _open_child_dir(generations_fd, generation, create=True)
                try:
                    asset_fd = _open_child_dir(generation_fd, "asset", create=True)
                    try:
                        bin_fd = _open_child_dir(generation_fd, "bin", create=True)
                        try:
                            _atomic_write_at(
                                asset_fd,
                                asset_name,
                                content,
                                0o444 if runtime == "python" else 0o555,
                            )
                            launcher = _app_cli_launcher(
                                display_root, generation, runtime
                            )
                            _atomic_write_at(bin_fd, command, launcher, 0o555)
                        finally:
                            os.close(bin_fd)
                    finally:
                        os.close(asset_fd)
                finally:
                    os.close(generation_fd)
                manifest = {
                    "command": command,
                    "runtime": runtime,
                    "digest": digest,
                    "generation": generation,
                    "retained_generations": retained_generations,
                    "source_name": source_name,
                }
                manifest_payload = (
                    f"{json.dumps(manifest, ensure_ascii=False, indent=2)}\n".encode()
                )
                if len(manifest_payload) > MAX_APP_MANIFEST_BYTES:
                    raise HTTPException(
                        422,
                        "Application CLI metadata exceeds the 64 KiB limit",
                    )
                _atomic_write_at(
                    app_fd,
                    "attachment.json",
                    manifest_payload,
                    0o600,
                )
                _prune_generations(generations_fd, set(retained_generations))
            finally:
                os.close(generations_fd)
    except OSError as exc:
        raise HTTPException(
            409, "Application CLI state is not a safe directory"
        ) from exc

    return AppCliAttachment(command=command, runtime=runtime, digest=digest)


def _app_cli_launcher(display_root: str, generation: str, runtime: str) -> bytes:
    asset_name = "main.py" if runtime == "python" else "main"
    runtime_path = f"{display_root}/generations/{generation}/asset/{asset_name}"
    executable = "/usr/local/bin/python3" if runtime == "python" else runtime_path
    arguments = f"{shlex.quote(runtime_path)} " if runtime == "python" else ""
    return f'#!/bin/sh\nexec {shlex.quote(executable)} {arguments}"$@"\n'.encode()


def _app_cli_file_matches(parent_fd: int, name: str, content: bytes, mode: int) -> bool:
    fd = os.open(name, os.O_RDONLY | os.O_NONBLOCK | _FILE_NOFOLLOW, dir_fd=parent_fd)
    with os.fdopen(fd, "rb") as handle:
        metadata = os.fstat(handle.fileno())
        return (
            stat.S_ISREG(metadata.st_mode)
            and stat.S_IMODE(metadata.st_mode) == mode
            and metadata.st_size == len(content)
            and handle.read(len(content) + 1) == content
        )


def _matching_app_cli_state(
    engine: Any,
    session_id: str,
    *,
    command: str,
    runtime: Literal["python", "executable"],
    content: bytes,
    source_name: str,
) -> AppCliAttachment | None:
    """Reuse a complete installation, not just a matching manifest or digest."""
    digest = hashlib.sha256(content).hexdigest()
    generation = hashlib.sha256(f"{command}\0{runtime}\0{digest}".encode()).hexdigest()
    expected = {
        "command": command,
        "runtime": runtime,
        "digest": digest,
        "generation": generation,
        "source_name": source_name,
    }
    try:
        with _open_app_state(engine, session_id, create=False) as (
            app_fd,
            display_root,
        ):
            manifest = _read_manifest(app_fd)
            if manifest is None or any(
                manifest.get(key) != value for key, value in expected.items()
            ):
                return None
            fds: list[int] = []
            try:
                generations_fd = _open_child_dir(app_fd, "generations", create=False)
                fds.append(generations_fd)
                generation_fd = _open_child_dir(
                    generations_fd, generation, create=False
                )
                fds.append(generation_fd)
                for directory, name, payload, mode in (
                    (
                        "asset",
                        "main.py" if runtime == "python" else "main",
                        content,
                        0o444 if runtime == "python" else 0o555,
                    ),
                    (
                        "bin",
                        command,
                        _app_cli_launcher(display_root, generation, runtime),
                        0o555,
                    ),
                ):
                    child_fd = _open_child_dir(generation_fd, directory, create=False)
                    fds.append(child_fd)
                    if not _app_cli_file_matches(child_fd, name, payload, mode):
                        return None
            finally:
                for fd in reversed(fds):
                    os.close(fd)
    except OSError:
        return None
    return AppCliAttachment(command=command, runtime=runtime, digest=digest)


@router.post("/{session_id}/app-cli", response_model=AppCliAttachment)
async def install_app_cli(
    session_id: str,
    command: str = Form(...),
    runtime: Literal["python", "executable"] = Form(...),
    file: UploadFile = File(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> AppCliAttachment:
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    await asyncio.to_thread(_session_paths, engine, session_id)

    command = command.strip()
    if not _COMMAND_RE.fullmatch(command):
        raise HTTPException(
            422,
            "command must start with a letter and contain only letters, digits, '-' or '_'",
        )
    if command.lower() in _PROTECTED_COMMANDS:
        raise HTTPException(422, f"command '{command}' is reserved")
    content = await file.read(MAX_APP_CLI_BYTES + 1)
    if len(content) > MAX_APP_CLI_BYTES:
        raise HTTPException(413, "Application CLI exceeds the 16 MiB limit")
    if not content:
        raise HTTPException(422, "Application CLI file is empty")
    source_name = _validate_source_name(
        file.filename or ("main.py" if runtime == "python" else "main")
    )

    lock = app_cli_state_lock(session_id)
    await lock.acquire()
    release_on_exit = True
    try:
        await _ensure_cli_update_is_idle(engine, session_id)
        install = partial(
            _install_app_cli_state,
            engine,
            session_id,
            command=command,
            runtime=runtime,
            content=content,
            source_name=source_name,
        )
        existing = await asyncio.to_thread(
            _matching_app_cli_state,
            engine,
            session_id,
            command=command,
            runtime=runtime,
            content=content,
            source_name=source_name,
        )
        if existing is not None:
            return existing
        await _ensure_command_available(engine, session_id, command)
        work = asyncio.get_running_loop().run_in_executor(None, install)

        def finish(completed: asyncio.Future[AppCliAttachment]) -> None:
            lock.release()
            if not completed.cancelled():
                completed.exception()

        work.add_done_callback(finish)
        release_on_exit = False
        return await asyncio.shield(work)
    finally:
        if release_on_exit:
            lock.release()
