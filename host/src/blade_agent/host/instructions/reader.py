"""Boundary-checked, race-resistant instruction file reading."""

from __future__ import annotations

import errno
import base64
import json
import os
import shlex
import stat
from collections.abc import Callable, Sequence
from pathlib import Path

from .types import (
    InstructionCandidate,
    InstructionDiagnostic,
    InstructionDocument,
    InstructionReadResult,
    SafeFileRead,
)

MAX_INSTRUCTION_FILE_BYTES = 64 * 1024
_READ_CHUNK_BYTES = 16 * 1024

_RUNTIME_BATCH_SCRIPT = r"""
import base64, errno, json, os, pathlib, stat, sys
request = json.loads(base64.b64decode(sys.argv[1]).decode())
names = tuple(request['candidate_names'])
markers = tuple(request['project_root_markers'])
file_cap = int(request['max_file_bytes'])
overall_cap = int(request['max_total_bytes'])
rows = []
errors = []
seen = set()
content_total = 0

def visible_path(root, visible_root, discovered):
    rel = pathlib.Path(discovered).relative_to(pathlib.Path(root)).as_posix()
    return visible_root.rstrip('/') + '/' + rel

def select_one(directory):
    for name in names:
        try:
            path = pathlib.Path(directory) / name
            if os.path.lexists(path):
                return path
        except (OSError, ValueError, TypeError):
            continue
    return None

def safe_read(discovered, authorized_root):
    try:
        root = pathlib.Path(authorized_root).resolve(strict=True)
        target = pathlib.Path(discovered).resolve(strict=True)
    except FileNotFoundError:
        return None, None, False, 'dangling-link'
    except RuntimeError:
        return None, None, False, 'symlink-loop'
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return None, None, False, 'symlink-loop'
        return None, None, False, 'resolve-failed:' + str(exc.errno or 'unknown')
    except Exception:
        return None, None, False, 'resolve-failed'
    try:
        relative = target.relative_to(root)
    except ValueError:
        return target, None, False, 'out-of-root'
    except Exception:
        return target, None, False, 'resolve-failed'
    if not relative.parts:
        return target, None, False, 'non-regular-target'
    nofollow = getattr(os, 'O_NOFOLLOW', 0)
    directory = getattr(os, 'O_DIRECTORY', 0)
    nonblock = getattr(os, 'O_NONBLOCK', 0)
    parent_fd = None
    file_fd = None
    try:
        parent_fd = os.open(root, os.O_RDONLY | directory | nofollow)
        for part in relative.parts[:-1]:
            next_fd = os.open(
                part,
                os.O_RDONLY | directory | nofollow,
                dir_fd=parent_fd,
            )
            previous_fd = parent_fd
            parent_fd = next_fd
            os.close(previous_fd)
        leaf = relative.parts[-1]
        before = os.stat(leaf, dir_fd=parent_fd, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode):
            return target, None, False, 'non-regular-target'
        file_fd = os.open(
            leaf,
            os.O_RDONLY | nofollow | nonblock,
            dir_fd=parent_fd,
        )
        opened = os.fstat(file_fd)
        if not stat.S_ISREG(opened.st_mode):
            return target, None, False, 'non-regular-target'
        if (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino):
            return target, None, False, 'target-changed'
        chunks = []
        remaining = file_cap + 1
        while remaining > 0:
            chunk = os.read(file_fd, min(16384, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b''.join(chunks)
        truncated = len(raw) > file_cap
        return target, raw[:file_cap], truncated, None
    except FileNotFoundError:
        return target, None, False, 'target-missing-or-raced'
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            reason = 'symlink-race'
        elif exc.errno in {errno.EACCES, errno.EPERM}:
            reason = 'permission-denied'
        else:
            reason = 'read-failed:' + str(exc.errno or 'unknown')
        return target, None, False, reason
    except Exception:
        return target, None, False, 'read-failed'
    finally:
        # 只做尽力关闭：内容已经读出来了，关 fd 失败（EBADF/EINTR）不该把它丢掉。
        # 这里也绝不能 return —— finally 里的 return 会覆盖正常结果并吞掉异常。
        for fd in (file_fd, parent_fd):
            if fd is None:
                continue
            try:
                os.close(fd)
            except OSError:
                pass

def adopt(scope, root, visible_root, discovered):
    global content_total
    try:
        target, raw, truncated, reason = safe_read(discovered, root)
        row = {
            'discovered_path': str(discovered),
            'resolved_target': str(target) if target is not None else None,
            'agent_visible_path': visible_path(root, visible_root, discovered),
            'scope': scope,
            'adopted': False,
            'rejection_reason': reason,
            'content': None,
            'truncated': truncated,
        }
        if reason is not None:
            rows.append(row)
            return
        identity = str(target)
        if identity in seen:
            row['rejection_reason'] = 'duplicate-canonical-target'
            rows.append(row)
            return
        seen.add(identity)
        if raw is None:
            row['rejection_reason'] = 'read-failed'
            rows.append(row)
            return
        content = raw.decode('utf-8', errors='ignore').strip()
        if not content:
            row['content'] = ''
            rows.append(row)
            return
        remaining = max(0, overall_cap - content_total)
        if remaining <= 0:
            row['rejection_reason'] = 'overall-byte-limit'
            row['truncated'] = True
            rows.append(row)
            return
        encoded = content.encode('utf-8')
        if len(encoded) > remaining:
            content = encoded[:remaining].decode('utf-8', errors='ignore')
            row['truncated'] = True
        content_total += len(content.encode('utf-8'))
        row['content'] = content
        row['adopted'] = bool(content)
        rows.append(row)
    except Exception:
        rows.append({
            'discovered_path': str(discovered),
            'resolved_target': None,
            'agent_visible_path': str(discovered),
            'scope': scope,
            'adopted': False,
            'rejection_reason': 'read-failed',
            'content': None,
            'truncated': False,
        })

home_root = request.get('home_root')
if home_root:
    selected = select_one(pathlib.Path(home_root) / '.agents')
    if selected is not None:
        adopt('home', home_root, request['home_visible_root'], selected)

workspace_root = request.get('workspace_root')
cwd = request.get('workspace_cwd')
if workspace_root and cwd:
    root = pathlib.Path(workspace_root)
    current = pathlib.Path(cwd)
    try:
        current.relative_to(root)
    except ValueError:
        errors.append('workspace-cwd-out-of-root')
    except Exception:
        errors.append('workspace-cwd-check-failed')
    else:
        project_root = None
        while True:
            if any(os.path.lexists(current / marker) for marker in markers):
                project_root = current
                break
            if current == root:
                break
            current = current.parent
        if project_root is None:
            project_root = root
        directories = [project_root]
        cursor = project_root
        try:
            project_relative = pathlib.Path(cwd).relative_to(project_root)
        except Exception:
            errors.append('workspace-cwd-check-failed')
            project_relative = None
        if project_relative is not None:
            for part in project_relative.parts:
                cursor = cursor / part
                directories.append(cursor)
        for directory_path in directories:
            selected = select_one(directory_path)
            if selected is not None:
                adopt(
                    'workspace',
                    workspace_root,
                    request['workspace_visible_root'],
                    selected,
                )

print(json.dumps({'ok': True, 'rows': rows, 'errors': errors}, ensure_ascii=False))
"""


class LocalInstructionFileSystem:
    """Local/runtime adapter using descriptor-relative no-follow opens."""

    def __init__(self, *, open_file: Callable[..., int] | None = None) -> None:
        self._open_file = open_file or os.open

    def lexists(self, path: Path) -> bool:
        return os.path.lexists(path)

    def canonical_path(self, path: Path) -> Path:
        return path.resolve(strict=True)

    def read_file_no_follow(
        self,
        path: Path,
        *,
        authorized_root: Path,
        max_bytes: int,
    ) -> SafeFileRead:
        try:
            relative = path.relative_to(authorized_root)
        except ValueError:
            return SafeFileRead(content=None, rejection_reason="out-of-root")
        if not relative.parts:
            return SafeFileRead(content=None, rejection_reason="non-regular-target")

        no_follow = getattr(os, "O_NOFOLLOW", 0)
        directory = getattr(os, "O_DIRECTORY", 0)
        nonblock = getattr(os, "O_NONBLOCK", 0)
        parent_fd: int | None = None
        file_fd: int | None = None
        try:
            parent_fd = self._open_file(
                authorized_root,
                os.O_RDONLY | directory | no_follow,
            )
            for part in relative.parts[:-1]:
                next_fd = self._open_file(
                    part,
                    os.O_RDONLY | directory | no_follow,
                    dir_fd=parent_fd,
                )
                os.close(parent_fd)
                parent_fd = next_fd

            leaf = relative.parts[-1]
            before = os.stat(leaf, dir_fd=parent_fd, follow_symlinks=False)
            if not stat.S_ISREG(before.st_mode):
                return SafeFileRead(
                    content=None,
                    rejection_reason="non-regular-target",
                )
            file_fd = self._open_file(
                leaf,
                os.O_RDONLY | no_follow | nonblock,
                dir_fd=parent_fd,
            )
            opened = os.fstat(file_fd)
            if not stat.S_ISREG(opened.st_mode):
                return SafeFileRead(
                    content=None,
                    rejection_reason="non-regular-target",
                )
            if (before.st_dev, before.st_ino) != (opened.st_dev, opened.st_ino):
                return SafeFileRead(content=None, rejection_reason="target-changed")

            chunks: list[bytes] = []
            remaining = max_bytes + 1
            while remaining > 0:
                chunk = os.read(file_fd, min(_READ_CHUNK_BYTES, remaining))
                if not chunk:
                    break
                chunks.append(chunk)
                remaining -= len(chunk)
            raw = b"".join(chunks)
            truncated = len(raw) > max_bytes
            if truncated:
                raw = raw[:max_bytes]
            return SafeFileRead(
                content=raw.decode("utf-8", errors="ignore").strip(),
                truncated=truncated,
            )
        except OSError as exc:
            return SafeFileRead(
                content=None,
                rejection_reason=_open_error_reason(exc),
            )
        finally:
            if file_fd is not None:
                os.close(file_fd)
            if parent_fd is not None:
                os.close(parent_fd)


class RuntimeInstructionFileSystem:
    """Single-call discovery and reader executed inside the session runtime."""

    def __init__(self, runtime: object) -> None:
        self._runtime = runtime

    async def batch_discover_and_read(
        self,
        *,
        home_root: Path | None,
        home_visible_root: str,
        workspace_root: Path | None,
        workspace_cwd: Path | None,
        workspace_visible_root: str,
        project_root_markers: tuple[str, ...],
        candidate_names: tuple[str, ...],
        max_file_bytes: int,
        max_total_bytes: int,
    ) -> tuple[InstructionReadResult, tuple[str, ...]]:
        response = await self._request_with_script(
            _RUNTIME_BATCH_SCRIPT,
            {
                "home_root": str(home_root) if home_root is not None else None,
                "home_visible_root": home_visible_root,
                "workspace_root": (
                    str(workspace_root) if workspace_root is not None else None
                ),
                "workspace_cwd": (
                    str(workspace_cwd) if workspace_cwd is not None else None
                ),
                "workspace_visible_root": workspace_visible_root,
                "project_root_markers": list(project_root_markers),
                "candidate_names": list(candidate_names),
                "max_file_bytes": max_file_bytes,
                "max_total_bytes": max_total_bytes,
            },
        )
        raw_rows = response.get("rows")
        if response.get("ok") is not True or not isinstance(raw_rows, list):
            raise OSError("runtime instruction batch returned invalid output")
        rows = raw_rows
        diagnostics: list[InstructionDiagnostic] = []
        documents: list[InstructionDocument] = []
        for row in rows:
            if not isinstance(row, dict):
                continue
            scope = str(row.get("scope") or "workspace")
            if scope not in {"home", "solution", "solution-role", "workspace"}:
                continue
            discovered = str(row.get("discovered_path") or "")
            resolved = row.get("resolved_target")
            adopted = bool(row.get("adopted"))
            reason = row.get("rejection_reason")
            diagnostic_index = len(diagnostics)
            diagnostics.append(
                InstructionDiagnostic(
                    discovered_path=discovered,
                    resolved_target=str(resolved) if isinstance(resolved, str) else None,
                    agent_visible_path=str(row.get("agent_visible_path") or ""),
                    scope=scope,  # type: ignore[arg-type]
                    adopted=adopted,
                    rejection_reason=str(reason) if isinstance(reason, str) else None,
                    truncated=bool(row.get("truncated")),
                )
            )
            content = row.get("content")
            visible = row.get("agent_visible_path")
            if not adopted or not isinstance(content, str) or not isinstance(visible, str):
                continue
            documents.append(
                InstructionDocument(
                    discovered_path=Path(discovered),
                    resolved_target=Path(str(resolved or discovered)),
                    agent_visible_path=visible,
                    scope=scope,  # type: ignore[arg-type]
                    content=content,
                    is_template=False,
                    template_context={},
                    diagnostic_index=diagnostic_index,
                )
            )
        raw_errors = response.get("errors")
        errors = tuple(
            str(item) for item in raw_errors if isinstance(item, str)
        ) if isinstance(raw_errors, list) else ()
        return InstructionReadResult(tuple(documents), tuple(diagnostics)), errors

    async def _request_with_script(
        self,
        script: str,
        request: dict[str, object],
    ) -> dict[str, object]:
        encoded = base64.b64encode(
            json.dumps(request, ensure_ascii=False).encode("utf-8")
        ).decode("ascii")
        command = (
            f"python3 -c {shlex.quote(script)} {shlex.quote(encoded)}"
        )
        runner = getattr(self._runtime, "run_command", None)
        if not callable(runner):
            raise RuntimeError("runtime does not support run_command")
        result = await runner(command, cwd="/", timeout=10)
        if getattr(result, "exit_code", None) not in (0, None):
            raise OSError(str(getattr(result, "output", "runtime instruction probe failed")))
        raw = str(getattr(result, "output", "")).strip().splitlines()
        if not raw:
            raise OSError("runtime instruction probe returned no output")
        decoded = json.loads(raw[-1])
        if not isinstance(decoded, dict):
            raise OSError("runtime instruction probe returned invalid output")
        return decoded


def read_instruction_files(
    candidates: Sequence[InstructionCandidate],
    *,
    max_file_bytes: int = MAX_INSTRUCTION_FILE_BYTES,
) -> InstructionReadResult:
    documents: list[InstructionDocument] = []
    diagnostics: list[InstructionDiagnostic] = []
    seen_targets: set[tuple[int, str]] = set()

    for candidate in candidates:
        diagnostic_index = len(diagnostics)
        try:
            root = candidate.file_system.canonical_path(candidate.authorized_root)
            target = candidate.file_system.canonical_path(candidate.discovered_path)
        except FileNotFoundError:
            diagnostics.append(_rejected(candidate, "dangling-link"))
            continue
        except RuntimeError:
            diagnostics.append(_rejected(candidate, "symlink-loop"))
            continue
        except OSError as exc:
            diagnostics.append(
                _rejected(candidate, f"resolve-failed:{exc.errno or 'unknown'}")
            )
            continue
        except Exception:
            diagnostics.append(_rejected(candidate, "resolve-failed"))
            continue

        if not target.is_relative_to(root):
            diagnostics.append(
                _rejected(
                    candidate,
                    "out-of-root",
                    resolved_target=target,
                )
            )
            continue

        identity = (id(candidate.file_system), str(target))
        if identity in seen_targets:
            diagnostics.append(
                _rejected(
                    candidate,
                    "duplicate-canonical-target",
                    resolved_target=target,
                )
            )
            continue

        try:
            read = candidate.file_system.read_file_no_follow(
                target,
                authorized_root=root,
                max_bytes=max_file_bytes,
            )
        except Exception:
            diagnostics.append(
                _rejected(
                    candidate,
                    "read-failed",
                    resolved_target=target,
                )
            )
            continue
        if read.content is None:
            diagnostics.append(
                _rejected(
                    candidate,
                    read.rejection_reason or "read-failed",
                    resolved_target=target,
                )
            )
            continue

        seen_targets.add(identity)
        diagnostics.append(
            InstructionDiagnostic(
                discovered_path=str(candidate.discovered_path),
                resolved_target=str(target),
                agent_visible_path=candidate.agent_visible_path,
                scope=candidate.scope,
                adopted=True,
                rejection_reason=None,
                truncated=read.truncated,
            )
        )
        documents.append(
            InstructionDocument(
                discovered_path=candidate.discovered_path,
                resolved_target=target,
                agent_visible_path=candidate.agent_visible_path,
                scope=candidate.scope,
                content=read.content,
                is_template=candidate.is_template,
                template_context=dict(candidate.template_context),
                diagnostic_index=diagnostic_index,
            )
        )

    return InstructionReadResult(
        documents=tuple(documents),
        diagnostics=tuple(diagnostics),
    )


def _rejected(
    candidate: InstructionCandidate,
    reason: str,
    *,
    resolved_target: Path | None = None,
) -> InstructionDiagnostic:
    return InstructionDiagnostic(
        discovered_path=str(candidate.discovered_path),
        resolved_target=str(resolved_target) if resolved_target is not None else None,
        agent_visible_path=candidate.agent_visible_path,
        scope=candidate.scope,
        adopted=False,
        rejection_reason=reason,
        truncated=False,
    )


def _open_error_reason(exc: OSError) -> str:
    if exc.errno == errno.ELOOP:
        return "symlink-race"
    if exc.errno == errno.ENOENT:
        return "target-missing-or-raced"
    if exc.errno in {errno.EACCES, errno.EPERM}:
        return "permission-denied"
    return f"read-failed:{exc.errno or 'unknown'}"
