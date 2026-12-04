"""Import/export helpers for agent board projects."""

from __future__ import annotations

import asyncio
import gzip
import json
import logging
import os
import posixpath
import queue as queue_mod
import re
import secrets
import shutil
import tarfile
import tempfile
import threading
import time
import zlib
from collections.abc import AsyncIterator, Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import asdict, dataclass
from io import BytesIO
from pathlib import Path, PurePosixPath
from typing import Any

from fastapi import HTTPException, UploadFile
from starlette.responses import StreamingResponse

from blade_agent.host.agent_board.models import (
    AgentBoardTaskStatus,
)
from blade_agent.host.llm.errors import safe_error_summary
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CreateFromSessionSnapshot,
    HubSolutionRef,
    SolutionNotFound,
    SolutionRefError,
    solution_ref_from_external_id,
    solution_ref_manifest_id,
    validate_session_solution_skills,
)
from blade_agent.host.solutions.manifest import SolutionLoadError
from blade_agent.host.solutions.constants import BUILTIN_SOLUTION_IDS

from ._agent_board_uploads import PROJECT_RUNTIME_IGNORED_NAMES
from ._session_import_export import (
    _ARCHIVED_SKILL_SNAPSHOT_DIR,
    _SessionExportRoot,
    _build_archived_session_input,
    _load_archived_session_solution,
    _pin_export_history,
    _resolve_archived_solution_ref,
)

logger = logging.getLogger(__name__)

_EXPORT_IGNORED_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "__pycache__",
} | PROJECT_RUNTIME_IGNORED_NAMES
_MANIFEST_VERSION = 1
_LOCAL_GIT_CHANGE_EVENT_KINDS = frozenset(
    {
        "change_revision",
        "merge_requested",
        "merge_dispatched",
        "change_closed",
        "change_restored",
    }
)


_TOKEN_TTL_SECONDS = 300
_MAX_ARCHIVE_BYTES = 2 * 1024**3
_MAX_EXPANDED_BYTES = 8 * 1024**3
_MAX_ARCHIVE_MEMBERS = 100_000
_MAX_METADATA_BYTES = 16 * 1024**2


def _export_dir() -> Path:
    return Path(tempfile.gettempdir()) / "blade-project-exports"


def _try_lock_export(file) -> bool:
    try:
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, PermissionError):
        return False
    return True


def sweep_project_exports() -> None:
    """Only the primary worker sweeps this shared directory."""
    cutoff = time.time() - _TOKEN_TTL_SECONDS
    for path in _export_dir().glob("blade_export_*"):
        try:
            if path.stat().st_mtime >= cutoff:
                continue
            if path.suffix == ".partial":
                with path.open("r+b") as file:
                    if not _try_lock_export(file):
                        continue
                    if os.fstat(file.fileno()).st_mtime >= cutoff:
                        continue
            elif path.suffixes[-2:] != [".tar", ".gz"]:
                continue
            path.unlink(missing_ok=True)
        except FileNotFoundError:
            continue
        except OSError:
            logger.warning("无法回收过期项目导出包：%s", path, exc_info=True)


class _ProjectTarInfo(tarfile.TarInfo):
    def _proc_gnusparse_00(self, *args):
        # GNU sparse maps are parsed before a member reaches the size guard.
        raise HTTPException(400, "项目归档不支持稀疏文件")

    _proc_gnusparse_01 = _proc_gnusparse_00
    _proc_gnusparse_10 = _proc_gnusparse_00

    def _proc_member(self, tf):
        # Bound raw headers too, before tarfile reads hidden PAX/GNU bodies.
        if self.size < 0:
            raise HTTPException(400, "归档文件大小无效")
        tf._project_member_count = getattr(tf, "_project_member_count", 0) + 1
        if (
            tf._project_member_count > _MAX_ARCHIVE_MEMBERS
            or tf.fileobj.tell() + self.size > _MAX_EXPANDED_BYTES
        ):
            raise HTTPException(413, "归档解压规模超过上限")
        if self.type == tarfile.GNUTYPE_SPARSE:
            raise HTTPException(400, "项目归档不支持稀疏文件")
        if (
            self.type
            in {
                tarfile.XHDTYPE,
                tarfile.XGLTYPE,
                tarfile.GNUTYPE_LONGNAME,
                tarfile.GNUTYPE_LONGLINK,
            }
            and self.size > _MAX_METADATA_BYTES
        ):
            raise HTTPException(413, "归档元数据过大")
        return super()._proc_member(tf)  # type: ignore[attr-defined]  # stdlib hook missing from stubs


@contextmanager
def _open_project_archive(file: UploadFile) -> Iterator[tarfile.TarFile]:
    stream = file.file
    stream.seek(0, os.SEEK_END)
    if stream.tell() > _MAX_ARCHIVE_BYTES:
        stream.seek(0)
        raise HTTPException(413, "项目归档超过 2 GB 上限")
    stream.seek(0)
    try:
        with tarfile.open(fileobj=stream, mode="r:gz", tarinfo=_ProjectTarInfo) as tf:
            for member in tf:
                if member.size < 0:
                    raise HTTPException(400, "归档文件大小无效")
                if member.offset_data + member.size > _MAX_EXPANDED_BYTES:
                    raise HTTPException(413, "归档解压规模超过上限")
                if member.issparse() or not (member.isfile() or member.isdir()):
                    raise HTTPException(400, "项目归档包含不支持的文件类型")
                if (
                    member.name.startswith("/")
                    or "\\" in member.name
                    or ".." in PurePosixPath(member.name).parts
                ):
                    raise HTTPException(400, "归档包含越界路径")
            yield tf
    except (
        tarfile.TarError,
        gzip.BadGzipFile,
        zlib.error,
        EOFError,
        UnicodeError,
        ValueError,
        RecursionError,
    ) as exc:
        raise HTTPException(400, "无效的项目归档") from exc
    finally:
        stream.seek(0)


_token_store: dict[str, tuple[Path, str, float]] = {}
_token_lock = threading.Lock()


def _casefolded_names(names: set[str] | frozenset[str]) -> frozenset[str]:
    return frozenset(name.casefold() for name in names)


def _register_download(tmp_path: Path, filename: str) -> str:
    token = secrets.token_urlsafe(32)
    with _token_lock:
        _register_download_cleanup()
        _token_store[token] = (tmp_path, filename, time.monotonic())
    return token


def _consume_download(token: str) -> tuple[Path, str] | None:
    with _token_lock:
        entry = _token_store.pop(token, None)
    if entry is None:
        return None
    path, filename, created_at = entry
    if time.monotonic() - created_at > _TOKEN_TTL_SECONDS:
        path.unlink(missing_ok=True)
        return None
    return path, filename


def _register_download_cleanup() -> None:
    """Remove expired tokens. Called under lock."""
    now = time.monotonic()
    expired = [
        t for t, (p, _, ts) in _token_store.items() if now - ts > _TOKEN_TTL_SECONDS
    ]
    for t in expired:
        entry = _token_store.pop(t)
        entry[0].unlink(missing_ok=True)


def _is_deploy_archive(path: PurePosixPath | Path) -> bool:
    return (
        path.parent.name == "deploy"
        and re.fullmatch(r"app-.+-[0-9a-f]{6}\.zip", path.name) is not None
    )


def _count_files(directory: Path) -> int:
    if not directory.is_dir():
        return 0
    count = 0
    ignored_dir_names = _casefolded_names(_EXPORT_IGNORED_DIRS)
    runtime_names = _casefolded_names(PROJECT_RUNTIME_IGNORED_NAMES)
    for root, dirnames, filenames in os.walk(directory):
        dirnames[:] = [d for d in dirnames if d.casefold() not in ignored_dir_names]
        for name in filenames:
            file_path = Path(root, name)
            if name.casefold() in runtime_names or _is_deploy_archive(file_path):
                continue
            try:
                if not file_path.is_symlink() and file_path.is_file():
                    count += 1
            except OSError:
                continue
    return count


@dataclass
class _DirAddResult:
    """打包一个目录的结果：成功文件数、被跳过文件的明细、被剪枝目录列表。"""

    file_count: int
    skipped: list[dict[str, Any]]
    pruned_dirs: list[str]
    readable: bool = True


def _file_access_error(exc: Exception) -> str:
    if isinstance(exc, FileNotFoundError):
        return "目录或文件不存在"
    if isinstance(exc, PermissionError):
        return "没有读取权限"
    if isinstance(exc, NotADirectoryError):
        return "路径不是目录"
    message = exc.strerror if isinstance(exc, OSError) and exc.strerror else str(exc)
    return safe_error_summary(message) or "无法读取目录或文件"


def _describe_skipped(
    file_path: Path, rel: Path, arcname_prefix: str, exc: OSError
) -> dict[str, Any]:
    """为无法访问的文件生成可追踪记录；用不跟随链接的方式取符号链接目标。"""
    rec: dict[str, Any] = {
        "path": f"{arcname_prefix}/{rel.as_posix()}",
        "reason": "unreadable",
        "error": _file_access_error(exc),
    }
    try:
        if file_path.is_symlink():
            rec["reason"] = "symlink_unreadable"
            rec["symlink_target"] = os.readlink(file_path)
    except OSError:
        pass
    return rec


def _add_dir_to_tar(
    tf: tarfile.TarFile,
    source_dir: Path,
    arcname_prefix: str,
    *,
    project_files: bool = True,
) -> _DirAddResult:
    """Add directory contents to tar.

    依赖目录和 PocketBase 运行态目录在遍历阶段剪枝，永不进入；无法被宿主访问的文件
    （如容器创建的 Linux 符号链接，原生 Windows Python 跟不动 → WinError 1920）跳过但
    记录到 skipped，而非中断整个导出。
    """
    count = 0
    walked = False
    skipped: list[dict[str, Any]] = []
    pruned: list[str] = []
    runtime_names = PROJECT_RUNTIME_IGNORED_NAMES if project_files else {".pb", "pb_data"}
    ignored_dir_names = _casefolded_names(
        (_EXPORT_IGNORED_DIRS - PROJECT_RUNTIME_IGNORED_NAMES) | runtime_names
    )
    def record_walk_error(exc: OSError) -> None:
        failed = Path(exc.filename) if exc.filename else source_dir
        rel = failed.relative_to(source_dir).as_posix() if failed.is_relative_to(source_dir) else "."
        skipped.append({
            "path": arcname_prefix if rel == "." else f"{arcname_prefix}/{rel}",
            "reason": "unreadable_directory",
            "error": _file_access_error(exc),
        })

    for root, dirnames, filenames in os.walk(source_dir, onerror=record_walk_error):
        walked = True
        root_path = Path(root)
        kept: list[str] = []
        for d in dirnames:
            if d.casefold() in ignored_dir_names:
                rel_dir = (root_path / d).relative_to(source_dir)
                pruned.append(f"{arcname_prefix}/{rel_dir.as_posix()}")
            else:
                kept.append(d)
        dirnames[:] = kept
        for name in sorted(filenames):
            file_path = root_path / name
            rel = file_path.relative_to(source_dir)
            if name.casefold() in runtime_names or (project_files and _is_deploy_archive(file_path)):
                pruned.append(f"{arcname_prefix}/{rel.as_posix()}")
                continue
            arcname = f"{arcname_prefix}/{rel.as_posix()}"
            archive_offset = tf.offset
            try:
                if file_path.is_symlink():
                    skipped.append({
                        "path": arcname,
                        "reason": "symlink",
                        "symlink_target": os.readlink(file_path),
                    })
                    continue
                if not file_path.is_file():
                    continue
                tf.add(str(file_path), arcname=arcname, filter=_regular_tar_member)
                count += 1
            except OSError as exc:
                if tf.offset != archive_offset:
                    raise tarfile.TarError("打包文件时读取中断，无法生成完整归档") from exc
                skipped.append(_describe_skipped(file_path, rel, arcname_prefix, exc))
                continue
    readable = walked and (count > 0 or not any(item["reason"] != "symlink" for item in skipped))
    return _DirAddResult(count, skipped, pruned, readable)


def _add_required_snapshot_dir_to_tar(
    tf: tarfile.TarFile,
    source_dir: Path,
    arcname_prefix: str,
) -> _DirAddResult:
    """Archive a runtime snapshot completely or fail the whole export."""
    if not source_dir.is_dir():
        raise RuntimeError(f"会话运行快照目录不存在：{source_dir}")
    result = _add_dir_to_tar(tf, source_dir, arcname_prefix, project_files=False)
    if result.skipped or result.pruned_dirs:
        problem_paths = [
            *(str(item.get("path") or "") for item in result.skipped),
            *result.pruned_dirs,
        ]
        details = "、".join(path for path in problem_paths if path) or str(source_dir)
        raise RuntimeError(f"会话运行快照无法完整导出：{details}")
    return result


class _UnreadableWorkspaceExport(Exception):
    def __init__(self, failures: list[dict[str, Any]]) -> None:
        self.failures = failures
        super().__init__("工作空间无法读取，项目导出失败")


_SENTINEL = object()


def _normalize_container_path(path: str) -> str:
    return path.rstrip("/")


def _archived_workspace_dir_names(tf: tarfile.TarFile, ws_prefix: str) -> set[str]:
    """归档 tar 里 workspace_files/ 下实际存在的顶层目录名。"""
    return {
        m.name[len(ws_prefix) :].split("/", 1)[0]
        for m in tf.getmembers()
        if m.name.startswith(ws_prefix)
        and m.isfile()
        and "/" in m.name[len(ws_prefix) :]
    }


def _resolve_archived_workspace_dirs(
    manifest: dict[str, Any], archived_dir_names: set[str]
) -> list[tuple[str, str, str]]:
    """归档里每个实际存在的额外工作空间目录名，解析出它的原始路径（精确
    映射或 basename 反猜，都没有就是空串）和默认落地路径，排除掉项目自己
    的目录，按目录名升序返回 (dir_name, original_path, default_container_path)。

    预览接口和真正导入必须用同一份逻辑判断"归档里有哪些额外工作空间目录、
    默认落到哪个路径"。如果预览只看 manifest.workspace_paths 里登记过的
    路径，导入却对 workspace_files/ 下所有实际存在的目录一视同仁（manifest
    没登记过的孤儿目录照样导入，落到 /root/{dir_name}），用户在预览界面看到
    的东西就会和实际导入结果对不上：孤儿目录会在用户毫不知情、也没法重新
    指定目标路径的情况下悄悄落地。两处共用这一份函数，从根上保证不会分叉。
    """
    manifest_workspace_paths = [
        _normalize_container_path(str(p))
        for p in manifest.get("workspace_paths", [])
        if isinstance(p, str)
    ]
    original_project_dir = _normalize_container_path(
        str(manifest.get("project", {}).get("workspace_path", ""))
    )
    original_project_name = (
        original_project_dir.rsplit("/", 1)[-1] if original_project_dir else ""
    )
    archived_path_by_dir_name: dict[str, str] = {}
    raw_dir_name_map = manifest.get("workspace_dir_names")
    if isinstance(raw_dir_name_map, dict):
        for path, name in raw_dir_name_map.items():
            if isinstance(path, str) and isinstance(name, str):
                archived_path_by_dir_name[name] = _normalize_container_path(path)

    result: list[tuple[str, str, str]] = []
    for dir_name in sorted(archived_dir_names):
        original_ws_path = archived_path_by_dir_name.get(dir_name) or next(
            (p for p in manifest_workspace_paths if p.rsplit("/", 1)[-1] == dir_name),
            "",
        )
        if original_ws_path == original_project_dir or (
            not original_ws_path and dir_name == original_project_name
        ):
            continue
        default_container_path = original_ws_path or f"/root/{dir_name}"
        result.append((dir_name, original_ws_path, default_container_path))
    return result


def _merge_paths(paths: list[Path]) -> list[Path]:
    """去除有包含关系的路径，只保留最外层的祖先路径。"""
    resolved = sorted({p.resolve() for p in paths})
    result: list[Path] = []
    for p in resolved:
        if any(p != ancestor and p.is_relative_to(ancestor) for ancestor in result):
            continue
        result.append(p)
    return result


def _assign_workspace_dir_names(
    paths: list[str], *, reserved: set[str] | None = None
) -> dict[str, str]:
    """给每个额外工作空间路径分配一个归档目录名（workspace_files/<name>/）。

    直接用序号（0、1、2……），不从 basename 派生。这条路上先后踩过：basename
    撞车、撞车生成的候选后缀又跟另一个路径的 basename 撞车、生成的候选名撞上
    项目自己的 basename、项目路径带尾部斜杠导致预占落空——每修一个都在同一类
    "从人类可读名字派生标识符"的根上继续长新的边界情况。序号天然跟任何路径、
    项目名都不会撞，从根上消掉整个这一类问题：人类可读的原始路径只留在
    manifest 的 workspace_dir_names 映射里给预览界面展示用，不参与任何"名字
    是否相等"的判断。

    `reserved`：跳过这些字符串形式的序号。导入预览页（ProjectImportExport.tsx
    的 isProjectWorkspaceDir）目前还靠"归档目录名是否等于项目自身目录的
    basename"这条兼容旧归档格式的启发式规则，判断某个 workspace_dirs 条目是不是
    项目自己的目录。项目原始容器路径本身可能是纯数字 basename（比如
    `/root/0`）——如果额外工作空间序号也从 0 开始分配，纯属巧合的字符串相等
    会让这条启发式误判，把额外工作空间的条目当成项目自己的目录过滤掉，
    用户没法在导入界面给它选新路径。传入项目自身 basename 到这里，序号分配
    时直接跳过它，从根上避免这次巧合。
    """
    reserved = reserved or set()
    result: dict[str, str] = {}
    next_index = 0
    for path in paths:
        while str(next_index) in reserved:
            next_index += 1
        result[path] = str(next_index)
        next_index += 1
    return result


def _export_in_thread(
    engine,
    store,
    project,
    include_sessions: bool,
    workspace_paths: list[str],
    resolve_dir_path_fn,
    queue: queue_mod.Queue,
) -> None:
    """Run the blocking tar packaging in a worker thread, pushing SSE events to queue."""
    try:
        project_id = project.id
        user_id = project.user_id
        safe_root = re.sub(r"[/\\]+", "-", (project.name or "").strip()).strip("-") or "project"
        root_name = f"{safe_root}-export"

        queue.put(
            _sse(
                "progress", {"step": "project_meta", "message": "正在导出项目元数据..."}
            )
        )

        sessions = store.list_sessions(project_id)
        agent_configs = store.list_agent_configs(project_id)
        tasks = store.list_tasks(project_id)
        task_events = store.list_all_task_events(project_id)

        queue.put(
            _sse("progress", {"step": "board_data", "message": "正在导出看板数据..."})
        )

        _export_dir().mkdir(parents=True, exist_ok=True)
        tmp = tempfile.NamedTemporaryFile(
            suffix=".partial",
            delete=False,
            prefix=f"blade_export_{os.getpid()}_",
            dir=_export_dir(),
        )
        tmp_path = Path(tmp.name)

        try:
            if not _try_lock_export(tmp):
                raise RuntimeError("无法锁定项目导出文件")
            user_home = resolve_dir_path_fn(user_id)
            project_host_dir = _resolve_project_dir(project.workspace_path, user_home)
            ws_host_dirs: list[tuple[str, Path]] = []
            effective_ws: list[tuple[str, Path]] = []
            if workspace_paths:
                for wp in workspace_paths:
                    ws_host_dirs.append((wp, _resolve_project_dir(wp, user_home)))

                merged = _merge_paths([d for _, d in ws_host_dirs])
                merged_set = {p.resolve() for p in merged}

                for wp, host_dir in ws_host_dirs:
                    if host_dir.resolve() in merged_set:
                        effective_ws.append((wp, host_dir))

            project_basename = project.workspace_path.rstrip("/").rsplit("/", 1)[-1]
            workspace_dir_names = _assign_workspace_dir_names(
                [wp for wp, _ in effective_ws],
                reserved={project_basename},
            )

            manifest: dict[str, Any] = {
                "version": _MANIFEST_VERSION,
                "exported_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "include_sessions": include_sessions,
                "workspace_paths": workspace_paths,
                "workspace_dir_names": workspace_dir_names,
                "project": {
                    "name": project.name,
                    "description": project.description,
                    "workspace_path": project.workspace_path,
                    "create_mode": project.create_mode,
                },
            }

            all_skipped: list[dict[str, Any]] = []
            all_pruned: list[str] = []
            workspace_failures: list[dict[str, Any]] = []

            with tarfile.open(fileobj=tmp, mode="w:gz", dereference=True) as tf:
                _add_json_to_tar(tf, manifest, f"{root_name}/manifest.json")
                _add_json_to_tar(
                    tf,
                    [_sanitize_record(asdict(c)) for c in agent_configs],
                    f"{root_name}/agent_configs.json",
                )
                _add_json_to_tar(
                    tf,
                    [_sanitize_record(asdict(s)) for s in sessions],
                    f"{root_name}/board_sessions.json",
                )
                _add_json_to_tar(
                    tf,
                    [_sanitize_record(asdict(t)) for t in tasks],
                    f"{root_name}/tasks.json",
                )
                _add_json_to_tar(
                    tf,
                    [_sanitize_record(asdict(e)) for e in task_events],
                    f"{root_name}/task_events.json",
                )

                queue.put(
                    _sse(
                        "progress",
                        {"step": "project_files", "message": "正在打包项目文件..."},
                    )
                )
                res = _add_dir_to_tar(
                    tf, project_host_dir, f"{root_name}/project_files"
                )
                all_skipped += res.skipped
                all_pruned += res.pruned_dirs
                workspace_readable = res.readable
                project_failure = next((item for item in res.skipped if item.get("error")), None)
                if project_failure is not None:
                    workspace_failures.append({
                        "directory": project_basename,
                        "error": project_failure["error"],
                    })
                queue.put(
                    _sse(
                        "progress",
                        {
                            "step": "project_files",
                            "message": f"项目文件打包完成（{res.file_count} 个文件）",
                            "file_count": res.file_count,
                        },
                    )
                )

                if include_sessions and sessions:
                    total = len(sessions)
                    for i, bs in enumerate(sessions, 1):
                        queue.put(
                            _sse(
                                "progress",
                                {
                                    "step": "session",
                                    "message": f"正在打包会话 {i}/{total}...",
                                    "current": i,
                                    "total": total,
                                },
                            )
                        )
                        solution_snapshot = engine.get_session_solution_snapshot(
                            bs.session_id
                        )
                        session_meta = engine.session_manager.blade_meta_dir(
                            bs.session_id
                        )
                        session_meta_arcname = (
                            f"{root_name}/sessions/{bs.session_id}/.blade"
                        )
                        _add_session_history_to_tar(tf, session_meta, session_meta_arcname)
                        if solution_snapshot is None:
                            continue
                        setup = session_meta / "session-setup.json"
                        if not setup.is_symlink() and setup.is_file():
                            tf.add(setup, arcname=f"{session_meta_arcname}/session-setup.json")
                        package_dir = session_meta / "session-solution"
                        if package_dir.exists() or not isinstance(
                            solution_snapshot.solution_identity.source_ref, BuiltinSolutionRef
                        ):
                            _add_required_snapshot_dir_to_tar(
                                tf, package_dir, f"{session_meta_arcname}/session-solution",
                            )
                        _add_required_snapshot_dir_to_tar(
                            tf,
                            solution_snapshot.skill_snapshot_root,
                            f"{root_name}/sessions/{bs.session_id}/{_ARCHIVED_SKILL_SNAPSHOT_DIR}",
                        )

                if effective_ws:
                    total_wp = len(effective_ws)
                    for i, (wp, host_dir) in enumerate(effective_ws, 1):
                        dir_name = workspace_dir_names[wp]
                        queue.put(
                            _sse(
                                "progress",
                                {
                                    "step": "workspace_files",
                                    "message": f"正在打包工作空间目录 {i}/{total_wp}: {dir_name}...",
                                },
                            )
                        )
                        logical_name = PurePosixPath(wp).name
                        arcname = f"{root_name}/workspace_files/{dir_name}"
                        try:
                            wres = _add_dir_to_tar(tf, host_dir, arcname)
                        except tarfile.TarError:
                            raise
                        except Exception as exc:
                            logger.warning("导出工作空间目录 %s 失败", wp, exc_info=True)
                            wres = _DirAddResult(0, [{
                                "path": arcname,
                                "reason": "unreadable_directory",
                                "error": _file_access_error(exc),
                            }], [], readable=False)
                        all_skipped.extend(
                            {**item, "directory": logical_name} for item in wres.skipped
                        )
                        all_pruned += wres.pruned_dirs
                        workspace_readable |= wres.readable
                        if wres.skipped:
                            failure = next((item for item in wres.skipped if item.get("error")), None)
                            if failure is not None:
                                workspace_failures.append({
                                    "directory": logical_name, "error": failure["error"],
                                })
                        queue.put(_sse("progress", {
                            "step": "workspace_files",
                            "message": f"工作空间目录 {logical_name} 已打包 {wres.file_count} 个文件",
                        }))

                if not workspace_readable:
                    raise _UnreadableWorkspaceExport(workspace_failures)

                _add_json_to_tar(
                    tf,
                    {
                        "skipped_files": all_skipped,
                        "pruned_dirs": sorted(set(all_pruned)),
                        "note": "skipped_files：因无法访问被跳过的文件（常见于容器创建的 Linux 符号链接，"
                        "宿主 Windows Python 无法跟随）；pruned_dirs：按规则忽略的目录。"
                        "依赖目录可重新安装，PocketBase 运行态须由迁移和安全 seed 重建。",
                    },
                    f"{root_name}/export_report.json",
                )

            if all_skipped:
                queue.put(
                    _sse(
                        "progress",
                        {
                            "step": "skipped",
                            "message": f"{len(all_skipped)} 个文件或目录已跳过（详见包内 export_report.json）",
                            "skipped_count": len(all_skipped),
                            "workspace_failures": workspace_failures,
                        },
                    )
                )

            filename = f"{project.name}.BASW.tar.gz"
            tmp.flush()
            size_bytes = tmp_path.stat().st_size
            published = tmp_path.with_suffix(".tar.gz")
            os.utime(tmp_path, None)
            tmp.close()
            os.replace(tmp_path, published)
            tmp_path = published
            token = _register_download(tmp_path, filename)
            queue.put(
                _sse(
                    "done",
                    {
                        "download_token": token,
                        "filename": filename,
                        "size_bytes": size_bytes,
                        "skipped_count": len(all_skipped),
                        "workspace_failures": workspace_failures,
                    },
                )
            )

        except Exception:
            tmp.close()
            tmp_path.unlink(missing_ok=True)
            raise
        finally:
            tmp.close()

    except _UnreadableWorkspaceExport as exc:
        queue.put(_sse("error", {"message": str(exc), "workspace_failures": exc.failures}))
    except Exception as exc:
        logger.exception("项目导出失败")
        detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
        queue.put(_sse("error", {"message": f"导出失败：{safe_error_summary(detail) or '无法打包项目文件'}"}))
    finally:
        queue.put(_SENTINEL)


async def export_project_sse(
    engine,
    store,
    project_id: int,
    user_id: str,
    include_sessions: bool,
    resolve_dir_path_fn,
    workspace_paths: list[str] | None = None,
) -> AsyncIterator[str]:
    """SSE generator for project export. Packaging runs in a thread."""
    project = store.get_for_member(project_id, user_id)
    if not project:
        yield _sse("error", {"message": "项目不存在"})
        return

    q: queue_mod.Queue = queue_mod.Queue()
    loop = asyncio.get_running_loop()
    loop.run_in_executor(
        None,
        _export_in_thread,
        engine,
        store,
        project,
        include_sessions,
        workspace_paths or [],
        resolve_dir_path_fn,
        q,
    )

    while True:
        item = await loop.run_in_executor(None, q.get)
        if item is _SENTINEL:
            break
        yield item


def build_download_response(token: str) -> StreamingResponse:
    result = _consume_download(token)
    if result is None:
        raise HTTPException(404, "下载链接已过期或不存在")
    tmp_path, filename = result

    def _iter_file():
        try:
            with open(tmp_path, "rb") as f:
                while True:
                    chunk = f.read(256 * 1024)
                    if not chunk:
                        break
                    yield chunk
        finally:
            tmp_path.unlink(missing_ok=True)

    import urllib.parse

    utf8_name = urllib.parse.quote(filename)
    safe_name = filename.encode("ascii", "replace").decode("ascii")
    return StreamingResponse(
        _iter_file(),
        media_type="application/gzip",
        headers={
            "Content-Disposition": (
                f"attachment; filename=\"{safe_name}\"; filename*=UTF-8''{utf8_name}"
            ),
            "Content-Length": str(tmp_path.stat().st_size),
        },
    )


def _read_project_manifest(tf: tarfile.TarFile, prefix: str) -> dict[str, Any]:
    manifest = _read_tar_json(tf, f"{prefix}manifest.json")
    if not isinstance(manifest, dict) or not manifest:
        raise HTTPException(400, "归档缺少 manifest.json")
    version = manifest.get("version", 0)
    if version != _MANIFEST_VERSION:
        raise HTTPException(400, f"不支持的归档版本: {version}")
    return manifest


def preview_project_import(file: UploadFile, user_home: Path | None = None) -> dict[str, Any]:
    with _open_project_archive(file) as tf:
        prefix = _tar_strip_prefix(tf)
        manifest = _read_project_manifest(tf, prefix)

        project_meta = manifest.get("project", {})
        sessions = _read_tar_json(tf, f"{prefix}board_sessions.json") or []
        tasks = _read_tar_json(tf, f"{prefix}tasks.json") or []
        agent_configs = _read_tar_json(tf, f"{prefix}agent_configs.json") or []
        ws_prefix = f"{prefix}workspace_files/"
        archived_dir_names = _archived_workspace_dir_names(tf, ws_prefix)
        resolved_dirs = _resolve_archived_workspace_dirs(manifest, archived_dir_names)
        for _, _, default_path in resolved_dirs:
            if user_home is None:
                _validate_transfer_path(default_path)
            else:
                _resolve_project_dir(default_path, user_home)
        workspace_dir_names = [dir_name for dir_name, _, _ in resolved_dirs]
        workspace_paths = [
            original_path or default_path
            for _, original_path, default_path in resolved_dirs
        ]

    return {
        "project_name": project_meta.get("name", ""),
        "description": project_meta.get("description", ""),
        "original_dir_path": project_meta.get("workspace_path", ""),
        "include_sessions": manifest.get("include_sessions", False),
        "session_count": len(sessions) if isinstance(sessions, list) else 0,
        "task_count": len(tasks) if isinstance(tasks, list) else 0,
        "agent_config_count": len(agent_configs)
        if isinstance(agent_configs, list)
        else 0,
        "workspace_dirs": workspace_dir_names,
        "workspace_paths": workspace_paths,
    }


def import_project(
    engine,
    store,
    file: UploadFile,
    workspace_path: str,
    user_id: str,
    resolve_dir_path_fn,
    workspace_dir_mapping: dict[str, str] | None = None,
    created_session_ids: list[str] | None = None,
) -> dict[str, Any]:
    with _open_project_archive(file) as tf:
        return _import_from_tar(
            engine,
            store,
            tf,
            workspace_path,
            user_id,
            resolve_dir_path_fn,
            workspace_dir_mapping,
            created_session_ids,
        )


def _import_from_tar(
    engine,
    store,
    tf: tarfile.TarFile,
    workspace_path: str,
    user_id: str,
    resolve_dir_path_fn,
    workspace_dir_mapping: dict[str, str] | None = None,
    created_session_ids: list[str] | None = None,
) -> dict[str, Any]:
    backup_dir = Path(tempfile.mkdtemp(prefix="blade-project-rollback-"))
    rollback = ExitStack()
    cleanup = True
    try:
        try:
            result = _restore_project_from_tar(
                engine,
                store,
                tf,
                workspace_path,
                user_id,
                resolve_dir_path_fn,
                workspace_dir_mapping,
                created_session_ids,
                rollback,
                backup_dir,
            )
        except BaseException:
            try:
                rollback.close()
            except BaseException:
                cleanup = False
                logger.exception("项目导入回滚失败，原文件备份保留在 %s", backup_dir)
                raise
            raise
        else:
            rollback.pop_all()
            return result
    finally:
        if cleanup:
            shutil.rmtree(backup_dir, ignore_errors=True)


def _restore_project_from_tar(
    engine,
    store,
    tf,
    workspace_path,
    user_id,
    resolve_dir_path_fn,
    workspace_dir_mapping,
    created_session_ids,
    rollback,
    backup_dir,
) -> dict[str, Any]:
    prefix = _tar_strip_prefix(tf)

    manifest = _read_project_manifest(tf, prefix)

    project_meta = manifest.get("project", {})

    agent_configs_data = _read_tar_json(tf, f"{prefix}agent_configs.json") or []
    board_sessions_data = _read_tar_json(tf, f"{prefix}board_sessions.json") or []
    tasks_data = _read_tar_json(tf, f"{prefix}tasks.json") or []
    raw_task_events = _read_tar_json(tf, f"{prefix}task_events.json") or []
    solution_id_migrations = _collect_archived_solution_id_migrations(
        tf,
        prefix,
        board_sessions_data,
    )
    (
        task_events_data,
        tasks_with_unavailable_changes,
        dropped_change_event_count,
    ) = _filter_importable_task_events(raw_task_events)

    _preflight_reusable_solution_ids(
        agent_configs_data,
        tasks_data,
        solution_id_migrations,
    )
    archived_session_ids = _archived_project_session_ids(tf, prefix)
    _validate_archived_session_snapshots(
        engine,
        tf,
        prefix,
        board_sessions_data,
        archived_session_ids,
    )

    _validate_transfer_path(workspace_path)
    for mapped_path in (workspace_dir_mapping or {}).values():
        _validate_transfer_path(mapped_path)
    user_home = resolve_dir_path_fn(user_id)
    host_dir = _resolve_project_dir(workspace_path, user_home)
    for mapped_path in (workspace_dir_mapping or {}).values():
        _resolve_project_dir(mapped_path, user_home)
    extra_dirs = []
    for dir_name, _, default_path in _resolve_archived_workspace_dirs(
        manifest, _archived_workspace_dir_names(tf, f"{prefix}workspace_files/")
    ):
        target = _resolve_project_dir(
            (workspace_dir_mapping or {}).get(dir_name, default_path), user_home
        )
        extra_dirs.append((dir_name, target))

    _mkdir_import_dir(host_dir, rollback)
    imported_project_name = str(project_meta.get("name", "导入的项目")).strip() or "导入的项目"
    if "/" in imported_project_name or "\\" in imported_project_name:
        raise HTTPException(400, "项目名称不能包含斜杠（/ 或 \\）")
    project = store.create(
        user_id=user_id,
        name=imported_project_name,
        description=project_meta.get("description", ""),
        workspace_path=workspace_path,
        create_mode=project_meta.get("create_mode", "blank"),
    )
    new_project_id = project.id
    rollback.callback(lambda: store.delete_for_user(new_project_id, user_id))

    _extract_tar_dir(
        tf,
        f"{prefix}project_files/",
        host_dir,
        project_files=True,
        rollback=rollback,
        backup_dir=backup_dir,
    )
    old_config_to_new: dict[int, int] = {}
    for cfg in agent_configs_data:
        old_id = cfg.get("id")
        if cfg.get("agent_key") == "default":
            existing = store.list_agent_configs(new_project_id)
            default_cfg = next((c for c in existing if c.agent_key == "default"), None)
            if default_cfg and old_id is not None:
                old_config_to_new[old_id] = default_cfg.id
            continue
        new_cfg = store.add_agent_config(
            project_id=new_project_id,
            agent_key=cfg.get("agent_key", ""),
            alias=cfg.get("alias", ""),
            solution_id=_normalize_imported_solution_id(
                cfg.get("solution_id", ""),
                solution_id_migrations,
                "agent_configs.json",
            ),
            biz_role_id=cfg.get("biz_role_id", ""),
            sort_order=cfg.get("sort_order", 0),
        )
        if old_id is not None:
            old_config_to_new[old_id] = new_cfg.id

    old_session_to_new: dict[str, str] = {}
    imported_session_solution_ids: dict[str, str | None] = {}
    if archived_session_ids:
        sessions_prefix = f"{prefix}sessions/"
        for old_sid in sorted(archived_session_ids):
            bs_entry = next(
                (s for s in board_sessions_data if s.get("session_id") == old_sid),
                None,
            )
            solution_id = (bs_entry or {}).get("solution_id", "app-dev")
            biz_role_id = (bs_entry or {}).get("biz_role_id") or None
            label = (bs_entry or {}).get("label", "")

            archived_session_prefix = f"{sessions_prefix}{old_sid}/"
            with tempfile.TemporaryDirectory(
                prefix="blade-imported-solution-"
            ) as temp_dir:
                archived_solution_input = _load_project_session_solution_input(
                    engine,
                    tf,
                    archived_session_prefix,
                    solution_id,
                    Path(temp_dir),
                )
                imported_solution_id = _restored_session_solution_id(
                    archived_solution_input,
                    solution_id,
                    solution_id_migrations,
                )
                new_sid = engine.create_session(
                    label or "导入的会话",
                    user_id=user_id,
                    solution_id=(
                        None
                        if archived_solution_input is not None
                        else imported_solution_id
                    ),
                    biz_role_id=biz_role_id,
                    solution_input=archived_solution_input,
                    defer_solution_init=archived_solution_input is not None,
                )
            rollback.callback(
                lambda sid=new_sid: engine.session_manager.delete_session(sid)
            )
            old_session_to_new[old_sid] = new_sid
            if created_session_ids is not None:
                created_session_ids.append(new_sid)
            imported_session_solution_ids[old_sid] = imported_solution_id

            _import_session_history(engine, tf, archived_session_prefix, new_sid)

    old_task_to_new: dict[int, int] = {}
    imported_task_count = 0
    for t in tasks_data:
        old_task_id = t.get("id")
        old_config_id = t.get("agent_config_id")
        old_sid = t.get("session_id")

        status = AgentBoardTaskStatus.from_db(t.get("status", "not_started"))
        if status == AgentBoardTaskStatus.RUNNING or (
            status == AgentBoardTaskStatus.ENDED
            and old_task_id in tasks_with_unavailable_changes
        ):
            status = AgentBoardTaskStatus.TODO
            old_sid = None

        new_task = store.create_task(
            project_id=new_project_id,
            title=t.get("title", ""),
            description=t.get("description", ""),
            status=status,
            assignee_type=t.get("assignee_type", "user"),
            assignee_name=t.get("assignee_name", ""),
            agent_config_id=old_config_to_new.get(old_config_id)
            if old_config_id
            else None,
            session_id=old_session_to_new.get(old_sid) if old_sid else None,
            solution_id=_normalize_imported_solution_id(
                t.get("solution_id"),
                solution_id_migrations,
                "tasks.json",
            ),
            biz_role_id=t.get("biz_role_id"),
        )
        if old_task_id is not None:
            old_task_to_new[old_task_id] = new_task.id
        imported_task_count += 1

    imported_session_count = 0
    for bs in board_sessions_data:
        old_sid = bs.get("session_id", "")
        new_sid = old_session_to_new.get(old_sid)
        if not new_sid:
            continue
        old_board_task_id = bs.get("board_task_id")
        old_origin_sid = bs.get("board_task_origin_session_id")
        store.add_session(
            project_id=new_project_id,
            session_id=new_sid,
            session_type=bs.get("session_type", ""),
            label=bs.get("label", ""),
            solution_id=imported_session_solution_ids.get(old_sid),
            biz_role_id=bs.get("biz_role_id", ""),
            board_task_id=(
                old_task_to_new.get(old_board_task_id)
                if isinstance(old_board_task_id, int)
                else None
            ),
            board_task_origin_session_id=(
                old_session_to_new.get(old_origin_sid)
                if isinstance(old_origin_sid, str) and old_origin_sid
                else None
            ),
        )
        engine.session_manager.clear_standalone_workspace_path(new_sid)
        imported_session_count += 1

    for evt in task_events_data:
        old_task_id = evt.get("task_id")
        if not isinstance(old_task_id, int):
            continue
        new_task_id = old_task_to_new.get(old_task_id)
        if new_task_id is None:
            continue
        old_sid = evt.get("session_id", "")
        new_sid = old_session_to_new.get(old_sid, old_sid)
        store.add_task_event(
            project_id=new_project_id,
            task_id=new_task_id,
            session_id=new_sid,
            source_id=evt.get("source_id", ""),
            kind=evt.get("kind", ""),
            description=evt.get("description", ""),
            err_msg=evt.get("err_msg", ""),
            payload_json=evt.get("payload_json", ""),
            actor=evt.get("actor"),
            created_at=evt.get("created_at"),
        )

    for dir_name, target in extra_dirs:
        _mkdir_import_dir(target, rollback)
        _extract_tar_dir(
            tf,
            f"{prefix}workspace_files/{dir_name}/",
            target,
            project_files=True,
            rollback=rollback,
            backup_dir=backup_dir,
        )

    return {
        "project_id": new_project_id,
        "session_count": imported_session_count,
        "task_count": imported_task_count,
        "dropped_change_event_count": dropped_change_event_count,
    }


def _sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _sanitize_record(d: dict[str, Any]) -> dict[str, Any]:
    """Remove fields that should not be exported."""
    d.pop("user_id", None)
    return d


def _filter_importable_task_events(
    events: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], set[int], int]:
    """Drop events whose Git objects are not carried by a project-files export."""
    retained: list[dict[str, Any]] = []
    tasks_with_unavailable_changes: set[int] = set()
    dropped = 0
    for event in events:
        if event.get("kind") not in _LOCAL_GIT_CHANGE_EVENT_KINDS:
            retained.append(event)
            continue
        dropped += 1
        if isinstance(event.get("task_id"), int):
            tasks_with_unavailable_changes.add(event["task_id"])
    return retained, tasks_with_unavailable_changes, dropped


def _add_json_to_tar(tf: tarfile.TarFile, data: Any, arcname: str) -> None:
    raw = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
    info = tarfile.TarInfo(name=arcname)
    info.size = len(raw)
    info.mtime = int(time.time())
    tf.addfile(info, BytesIO(raw))


def _resolve_project_dir(workspace_path: str, user_home: Path) -> Path:
    """Map container path /root/... to host path under user_home."""
    _validate_transfer_path(workspace_path)
    if not workspace_path.startswith("/root/"):
        raise HTTPException(400, "路径必须以 /root 开头")
    rel = workspace_path[len("/root/") :]
    resolved = (user_home / rel).resolve()
    if not resolved.is_relative_to(user_home.resolve()):
        raise HTTPException(403, "路径越界")
    _validate_transfer_path("/root/" + resolved.relative_to(user_home.resolve()).as_posix())
    if any(resolved.is_relative_to((user_home / name).resolve()) for name in (".blade", ".agents")):
        raise HTTPException(400, "不能导入或导出平台运行目录")
    return resolved


def _validate_transfer_path(path: str) -> None:
    normalized = posixpath.normpath("/" + path.lstrip("/"))
    normalized = normalized.casefold()
    if normalized == "/root" or any(
        normalized == base or normalized.startswith(base + "/")
        for base in ("/root/.blade", "/root/.agents")
    ):
        raise HTTPException(400, "不能导入或导出平台运行目录")


def _tar_strip_prefix(tf: tarfile.TarFile) -> str:
    names = tf.getnames()
    top_dirs = {Path(n).parts[0] for n in names if len(Path(n).parts) > 1}
    if len(top_dirs) == 1:
        return top_dirs.pop() + "/"
    return ""


def _read_tar_json(tf: tarfile.TarFile, name: str) -> Any:
    try:
        member = tf.getmember(name)
        f = tf.extractfile(member)
        if f is None:
            return None
        with f:
            if member.size > _MAX_METADATA_BYTES:
                raise HTTPException(413, "归档 JSON 元数据过大")
            raw = f.read(_MAX_METADATA_BYTES + 1)
            if len(raw) > _MAX_METADATA_BYTES:
                raise HTTPException(413, "归档 JSON 元数据过大")
            value = json.loads(raw.decode("utf-8"))
        leaf = PurePosixPath(name).name
        if leaf in {
            "board_sessions.json",
            "tasks.json",
            "agent_configs.json",
            "task_events.json",
        }:
            valid = isinstance(value, list) and all(
                isinstance(item, dict) for item in value
            )
        else:
            valid = isinstance(value, dict)
        if not valid:
            raise HTTPException(400, f"归档元数据结构无效：{leaf}")
        if leaf == "manifest.json" and isinstance(value, dict):
            project = value.get("project", {})
            if not isinstance(project, dict) or any(
                not isinstance(project.get(key, ""), str)
                for key in ("name", "description", "workspace_path", "create_mode")
            ):
                raise HTTPException(400, "归档项目信息无效")
            paths = value.get("workspace_paths", [])
            names = value.get("workspace_dir_names", {})
            if not isinstance(paths, list) or not all(
                isinstance(path, str) for path in paths
            ):
                raise HTTPException(400, "归档目录列表无效")
            if not isinstance(names, dict) or not all(
                isinstance(path, str) and isinstance(directory, str)
                for path, directory in names.items()
            ):
                raise HTTPException(400, "归档目录映射无效")
        return value
    except KeyError:
        return None
    except (json.JSONDecodeError, UnicodeError) as exc:
        raise HTTPException(400, f"归档元数据无效：{name}") from exc


def _collect_archived_solution_id_migrations(
    tf: tarfile.TarFile,
    prefix: str,
    board_sessions: list[dict[str, Any]],
) -> dict[str, str]:
    """Recover legacy basename -> Hub coordinate mappings from session snapshots."""
    migrations: dict[str, str] = {}
    for session in board_sessions:
        session_id = session.get("session_id")
        raw_solution_id = session.get("solution_id")
        if not isinstance(session_id, str) or not session_id:
            continue
        if not isinstance(raw_solution_id, str) or not raw_solution_id.strip():
            continue
        old_id = raw_solution_id.strip()
        setup = _read_tar_json(
            tf,
            f"{prefix}sessions/{session_id}/.blade/session-setup.json",
        )
        ref = _resolve_archived_solution_ref(
            old_id,
            setup if isinstance(setup, dict) else None,
        )
        if not isinstance(ref, HubSolutionRef):
            continue
        if "/" not in old_id and old_id != ref.name:
            raise HTTPException(
                400,
                "归档中的 Solution 坐标与方案 ID 不一致；"
                "请在原环境修正方案关联后重新导出。",
            )
        canonical_id = solution_ref_manifest_id(ref)
        previous = migrations.get(old_id)
        if previous is not None and previous != canonical_id:
            raise HTTPException(
                400,
                f"归档中的旧 Solution ID {old_id!r} 同时对应多个 Hub 坐标；"
                "请在原环境将 Agent 和任务改为完整的 '组织/名称' 后重新导出。",
            )
        migrations[old_id] = canonical_id
    return migrations


def _normalize_imported_solution_id(
    value: object,
    migrations: dict[str, str],
    source_file: str,
) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise HTTPException(400, f"归档 {source_file} 中的 solution_id 必须是字符串")
    raw = value.strip()
    if not raw:
        return ""
    candidate = migrations.get(raw, raw)
    try:
        ref = solution_ref_from_external_id(
            candidate,
            builtin_names=BUILTIN_SOLUTION_IDS,
        )
    except SolutionRefError as exc:
        raise HTTPException(
            400,
            f"归档 {source_file} 中的 Solution ID {raw!r} 无法自动迁移。"
            "请先在原环境把方案发布到 Hub，并改用完整的 '组织/名称' 后重新导出。"
            f"详情：{exc}",
        ) from exc
    return solution_ref_manifest_id(ref)


def _restored_session_solution_id(
    archived_solution_input: CreateFromSessionSnapshot | None,
    archived_solution_id: object,
    migrations: dict[str, str],
) -> str | None:
    if archived_solution_input is not None:
        return archived_solution_input.solution_identity.solution_id
    return _normalize_imported_solution_id(
        archived_solution_id,
        migrations,
        "board_sessions.json",
    )


def _archived_project_session_ids(
    tf: tarfile.TarFile,
    prefix: str,
) -> set[str]:
    sessions_prefix = f"{prefix}sessions/"
    session_ids: set[str] = set()
    for member in tf.getmembers():
        if not member.isfile() or not member.name.startswith(sessions_prefix):
            continue
        relative_name = member.name[len(sessions_prefix) :]
        session_id, separator, _ = relative_name.partition("/")
        if separator and session_id:
            session_ids.add(session_id)
    return session_ids


def _validate_archived_session_snapshots(
    engine,
    tf: tarfile.TarFile,
    prefix: str,
    board_sessions: list[dict[str, Any]],
    archived_session_ids: set[str],
) -> None:
    """Fully validate every archived runtime snapshot before mutating project state."""
    sessions_prefix = f"{prefix}sessions/"
    board_sessions_by_id: dict[str, dict[str, Any]] = {}
    for board_session in board_sessions:
        session_id = board_session.get("session_id")
        if isinstance(session_id, str) and session_id:
            board_sessions_by_id[session_id] = board_session
    for old_session_id in sorted(archived_session_ids):
        board_session = board_sessions_by_id.get(old_session_id)
        solution_id = (board_session or {}).get("solution_id", "app-dev")
        biz_role_id = (board_session or {}).get("biz_role_id") or None
        with tempfile.TemporaryDirectory(
            prefix="blade-project-import-preflight-"
        ) as temp_dir:
            solution_input = _load_project_session_solution_input(
                engine,
                tf,
                f"{sessions_prefix}{old_session_id}/",
                solution_id,
                Path(temp_dir),
            )
            if solution_input is not None:
                try:
                    if isinstance(
                        solution_input.solution_identity.source_ref,
                        BuiltinSolutionRef,
                    ):
                        engine.upgrade_builtin_solution_skill_snapshot(
                            target_root=solution_input.skill_snapshot_root,
                            solution=solution_input.solution,
                            biz_role_id=biz_role_id,
                        )
                    validate_session_solution_skills(
                        target_root=solution_input.skill_snapshot_root,
                        solution=solution_input.solution,
                        biz_role_id=biz_role_id,
                    )
                except (KeyError, SolutionLoadError) as exc:
                    raise HTTPException(
                        400,
                        f"归档会话 {old_session_id!r} 的运行快照无效：{exc}",
                    ) from exc


def _load_project_session_solution_input(
    engine,
    tf: tarfile.TarFile,
    archived_session_prefix: str,
    solution_id: object,
    temp_root: Path,
) -> CreateFromSessionSnapshot | None:
    normalized_solution_id = (
        solution_id.strip()
        if isinstance(solution_id, str) and solution_id.strip()
        else None
    )
    snapshot_dir = temp_root / "session-solution"
    skill_snapshot_dir = temp_root / "session-skills"
    _extract_tar_dir(
        tf,
        f"{archived_session_prefix}.blade/session-solution/",
        snapshot_dir,
    )
    _extract_tar_dir(
        tf,
        f"{archived_session_prefix}{_ARCHIVED_SKILL_SNAPSHOT_DIR}/",
        skill_snapshot_dir,
    )
    setup = _read_tar_json(
        tf,
        f"{archived_session_prefix}.blade/session-setup.json",
    )
    try:
        archived_solution = _load_archived_session_solution(
            engine,
            normalized_solution_id,
            snapshot_dir,
            setup if isinstance(setup, dict) else None,
        )
        return _build_archived_session_input(
            archived_solution,
            normalized_solution_id,
            setup if isinstance(setup, dict) else None,
            skill_snapshot_dir,
        )
    except HTTPException:
        raise
    except (SolutionLoadError, SolutionNotFound, SolutionRefError, ValueError) as exc:
        raise HTTPException(
            400,
            f"归档中的会话运行快照无效。请从原环境重新导出项目。详情：{exc}",
        ) from exc


def _preflight_reusable_solution_ids(
    agent_configs: list[dict[str, Any]],
    tasks: list[dict[str, Any]],
    migrations: dict[str, str],
) -> None:
    """Reject unusable future-session references before import mutates state."""
    for config in agent_configs:
        if config.get("agent_key") == "default":
            continue
        _normalize_imported_solution_id(
            config.get("solution_id", ""),
            migrations,
            "agent_configs.json",
        )
    for task in tasks:
        _normalize_imported_solution_id(
            task.get("solution_id"),
            migrations,
            "tasks.json",
        )


def _extract_tar_dir(
    tf: tarfile.TarFile,
    prefix: str,
    target_dir: Path,
    *,
    excluded_prefixes: tuple[str, ...] = (),
    project_files: bool = False,
    rollback: ExitStack | None = None,
    backup_dir: Path | None = None,
) -> None:
    """Extract files under a prefix in the tar to target_dir."""
    target_resolved = target_dir.resolve()
    for member in tf.getmembers():
        if not member.name.startswith(prefix):
            continue
        rel = member.name[len(prefix) :]
        if not rel or member.isdir():
            continue
        if not member.isfile():
            raise HTTPException(400, "项目归档包含不支持的文件类型")
        relative_path = PurePosixPath(rel)
        if project_files and (
            any(part.casefold() in PROJECT_RUNTIME_IGNORED_NAMES for part in relative_path.parts)
            or _is_deploy_archive(relative_path)
        ):
            continue
        if any(
            rel == excluded.rstrip("/") or rel.startswith(excluded)
            for excluded in excluded_prefixes
        ):
            continue
        target_path = (target_resolved / rel).resolve()
        if not target_path.is_relative_to(target_resolved):
            raise HTTPException(400, "归档包含越界路径")
        if project_files and any(
            part.casefold() in PROJECT_RUNTIME_IGNORED_NAMES
            for part in target_path.relative_to(target_resolved).parts
        ):
            raise HTTPException(400, "归档目标指向平台运行目录")
        if rollback is not None:
            _mkdir_import_dir(target_path.parent, rollback)
            if target_path.exists():
                assert backup_dir is not None
                with tempfile.NamedTemporaryFile(
                    dir=backup_dir, delete=False
                ) as backup:
                    saved_path = Path(backup.name)
                shutil.copy2(target_path, saved_path)
                rollback.callback(shutil.copy2, saved_path, target_path)
            else:
                rollback.callback(target_path.unlink, missing_ok=True)
        else:
            target_path.parent.mkdir(parents=True, exist_ok=True)
        src = tf.extractfile(member)
        if src is None:
            continue
        with src, open(target_path, "wb") as dst:
            shutil.copyfileobj(src, dst)


def _add_session_history_to_tar(tf: tarfile.TarFile, meta: Path, archive_path: str) -> None:
    history = meta / "history"
    if meta.is_symlink() or history.is_symlink():
        return
    files = [
        path
        for path in history.rglob("*")
        if _is_session_history_file(path.relative_to(history).as_posix())
        and not path.is_symlink()
        and path.is_file()
    ]
    snapshots = _pin_export_history([(_SessionExportRoot(meta, archive_path), files)])
    try:
        for path in files:
            arcname = f"{archive_path}/{path.relative_to(meta).as_posix()}"
            snapshot = snapshots.get(path)
            if snapshot is None:
                tf.add(path, arcname=arcname, filter=_regular_tar_member)
                continue
            info = tarfile.TarInfo(arcname)
            info.size = os.fstat(snapshot.fileno()).st_size
            info.mtime = int(time.time())
            tf.addfile(info, snapshot)
    finally:
        for snapshot in snapshots.values():
            snapshot.close()


def _regular_tar_member(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
    return info if info.isfile() else None


def _is_session_history_file(relative: str) -> bool:
    path = PurePosixPath(relative)
    parts = path.parts
    if not parts or any(part.startswith(".") for part in parts) or path.suffix == ".lock":
        return False
    if relative == "session.jsonl":
        return True
    if parts[0] == "subagents":
        return len(parts) == 2 and path.name.startswith("agent-") and path.suffix == ".jsonl"
    return len(parts) > 1 and parts[0] in {"media", "tool-results", "run-spec-fields"}


def _import_session_history(engine, tf: tarfile.TarFile, session_prefix: str, session_id: str) -> None:
    prefix = f"{session_prefix}.blade/history/"
    with ExitStack() as sources:
        history = None
        children = {}
        assets = {}
        for member in tf.getmembers():
            if not member.isfile() or not member.name.startswith(prefix):
                continue
            relative = member.name.removeprefix(prefix)
            if not _is_session_history_file(relative):
                continue
            stream = sources.enter_context(tf.extractfile(member))
            if relative == "session.jsonl":
                history = stream
            elif relative.startswith("subagents/"):
                children[relative.removeprefix("subagents/")] = stream
            else:
                assets[relative] = stream
        if history is not None:
            try:
                engine.session_manager.import_history(session_id, history, children=children, assets=assets)
            except Exception as exc:
                response = getattr(exc, "response", None)
                if isinstance(exc, ValueError) or (response is not None and getattr(response, "status_code", None) == 400):
                    raise HTTPException(400, "归档中的会话历史无效或不完整") from exc
                raise


def _mkdir_import_dir(path: Path, rollback: ExitStack) -> None:
    if path.exists():
        if not path.is_dir():
            raise HTTPException(400, f"目标不是目录：{path.name}")
        return
    _mkdir_import_dir(path.parent, rollback)
    try:
        path.mkdir()
    except FileExistsError:
        if not path.is_dir():
            raise
    else:
        rollback.callback(path.rmdir)
