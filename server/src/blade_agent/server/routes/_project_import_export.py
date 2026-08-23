"""Import/export helpers for agent board projects."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import queue as queue_mod
import secrets
import shutil
import tarfile
import tempfile
import threading
import time
from collections.abc import AsyncIterator
from dataclasses import asdict, dataclass
from io import BytesIO
from pathlib import Path
from typing import Any

from fastapi import HTTPException, UploadFile
from starlette.responses import StreamingResponse

from blade_agent.host.agent_board.models import (
    AgentBoardTaskStatus,
)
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

from ._session_import_export import (
    _ARCHIVED_SKILL_SNAPSHOT_DIR,
    _build_archived_session_input,
    _load_archived_session_solution,
    _resolve_archived_solution_ref,
)

logger = logging.getLogger(__name__)

PROJECT_RUNTIME_IGNORED_NAMES = frozenset({".pb", "pb_data"})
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

# ── Download token store ───────────────────────────────────────────────────

_TOKEN_TTL_SECONDS = 300  # 5 minutes
_token_store: dict[
    str, tuple[Path, str, float]
] = {}  # token -> (path, filename, created_at)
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


# ── Export ─────────────────────────────────────────────────────────────────


def _count_files(directory: Path) -> int:
    if not directory.is_dir():
        return 0
    count = 0
    ignored_dir_names = _casefolded_names(_EXPORT_IGNORED_DIRS)
    runtime_names = _casefolded_names(PROJECT_RUNTIME_IGNORED_NAMES)
    for root, dirnames, filenames in os.walk(directory):
        # 在下钻前剪掉忽略目录（node_modules 等），避免遍历巨大依赖树
        dirnames[:] = [d for d in dirnames if d.casefold() not in ignored_dir_names]
        for name in filenames:
            if name.casefold() in runtime_names:
                continue
            try:
                if (Path(root) / name).is_file():
                    count += 1
            except OSError:
                # 宿主无法访问的文件（如容器创建的 Linux 符号链接），统计时直接跳过
                continue
    return count


@dataclass
class _DirAddResult:
    """打包一个目录的结果：成功文件数、被跳过文件的明细、被剪枝目录列表。"""

    file_count: int
    skipped: list[dict[str, Any]]
    pruned_dirs: list[str]


def _describe_skipped(
    file_path: Path, rel: Path, arcname_prefix: str, exc: OSError
) -> dict[str, Any]:
    """为无法访问的文件生成可追踪记录；用不跟随链接的方式取符号链接目标。"""
    rec: dict[str, Any] = {
        "path": f"{arcname_prefix}/{rel.as_posix()}",
        "reason": "unreadable",
        "error": str(exc),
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
) -> _DirAddResult:
    """Add directory contents to tar.

    依赖目录和 PocketBase 运行态目录在遍历阶段剪枝，永不进入；无法被宿主访问的文件
    （如容器创建的 Linux 符号链接，原生 Windows Python 跟不动 → WinError 1920）跳过但
    记录到 skipped，而非中断整个导出。
    """
    if not source_dir.is_dir():
        return _DirAddResult(0, [], [])
    count = 0
    skipped: list[dict[str, Any]] = []
    pruned: list[str] = []
    ignored_dir_names = _casefolded_names(_EXPORT_IGNORED_DIRS)
    runtime_names = _casefolded_names(PROJECT_RUNTIME_IGNORED_NAMES)
    for root, dirnames, filenames in os.walk(source_dir):
        root_path = Path(root)
        kept: list[str] = []
        for d in dirnames:
            if d.casefold() in ignored_dir_names:
                rel_dir = (root_path / d).relative_to(source_dir)
                pruned.append(f"{arcname_prefix}/{rel_dir.as_posix()}")
            else:
                kept.append(d)
        dirnames[:] = kept  # 阻止 os.walk 进入忽略目录
        for name in sorted(filenames):
            file_path = root_path / name
            rel = file_path.relative_to(source_dir)
            if name.casefold() in runtime_names:
                pruned.append(f"{arcname_prefix}/{rel.as_posix()}")
                continue
            arcname = f"{arcname_prefix}/{rel.as_posix()}"
            try:
                if not file_path.is_file():
                    continue
                tf.add(str(file_path), arcname=arcname)
                count += 1
            except OSError as exc:
                skipped.append(_describe_skipped(file_path, rel, arcname_prefix, exc))
                continue
    return _DirAddResult(count, skipped, pruned)


def _add_required_snapshot_dir_to_tar(
    tf: tarfile.TarFile,
    source_dir: Path,
    arcname_prefix: str,
) -> _DirAddResult:
    """Archive a runtime snapshot completely or fail the whole export."""
    if not source_dir.is_dir():
        raise RuntimeError(f"会话运行快照目录不存在：{source_dir}")
    result = _add_dir_to_tar(tf, source_dir, arcname_prefix)
    if result.skipped or result.pruned_dirs:
        problem_paths = [
            *(str(item.get("path") or "") for item in result.skipped),
            *result.pruned_dirs,
        ]
        details = "、".join(path for path in problem_paths if path) or str(source_dir)
        raise RuntimeError(f"会话运行快照无法完整导出：{details}")
    return result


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
            (
                p
                for p in manifest_workspace_paths
                if p.rsplit("/", 1)[-1] == dir_name
            ),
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
        root_name = f"{project.name}-export"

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

        tmp = tempfile.NamedTemporaryFile(
            suffix=".tar.gz", delete=False, prefix="blade_export_"
        )
        tmp_path = Path(tmp.name)
        tmp.close()

        try:
            # 解析并合并有嵌套关系的工作空间路径（仅去重嵌套，不去掉与项目目录重叠的）
            user_home = resolve_dir_path_fn(user_id)
            project_host_dir = _resolve_project_dir(project.workspace_path, user_home)
            ws_host_dirs: list[tuple[str, Path]] = []
            effective_ws: list[tuple[str, Path]] = []
            if workspace_paths:
                for wp in workspace_paths:
                    try:
                        ws_host_dirs.append((wp, _resolve_project_dir(wp, user_home)))
                    except Exception:
                        logger.warning(
                            "解析工作空间路径 %s 失败，跳过", wp, exc_info=True
                        )

                merged = _merge_paths([d for _, d in ws_host_dirs])
                merged_set = {p.resolve() for p in merged}

                for wp, host_dir in ws_host_dirs:
                    if host_dir.resolve() in merged_set:
                        effective_ws.append((wp, host_dir))

            # 每个实际要打包的工作空间路径分配到的归档目录名（workspace_files/<name>/，
            # 用序号，见 _assign_workspace_dir_names 的说明）。这份映射写进
            # manifest，导入时直接按它还原路径，不用再靠名字反猜。
            # reserved 传项目自身目录的 basename：避免分配到的序号巧合等于它，
            # 导致导入预览页那条兼容旧格式的 basename 启发式误判。
            project_basename = project.workspace_path.rstrip("/").rsplit("/", 1)[-1]
            workspace_dir_names = _assign_workspace_dir_names(
                [wp for wp, _ in effective_ws],
                reserved={project_basename},
            )

            # manifest 记录用户选中的所有原始路径（导入时用于还原目录映射）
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

            with tarfile.open(tmp_path, "w:gz") as tf:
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
                        if solution_snapshot is None:
                            if session_meta.is_dir():
                                sres = _add_dir_to_tar(
                                    tf,
                                    session_meta,
                                    session_meta_arcname,
                                )
                                all_skipped += sres.skipped
                                all_pruned += sres.pruned_dirs
                            continue
                        _add_required_snapshot_dir_to_tar(
                            tf,
                            session_meta,
                            session_meta_arcname,
                        )
                        _add_required_snapshot_dir_to_tar(
                            tf,
                            solution_snapshot.skill_snapshot_root,
                            f"{root_name}/sessions/{bs.session_id}/{_ARCHIVED_SKILL_SNAPSHOT_DIR}",
                        )

                # 导出合并后的工作空间目录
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
                        try:
                            if host_dir.is_dir():
                                wres = _add_dir_to_tar(
                                    tf,
                                    host_dir,
                                    f"{root_name}/workspace_files/{dir_name}",
                                )
                                all_skipped += wres.skipped
                                all_pruned += wres.pruned_dirs
                                queue.put(
                                    _sse(
                                        "progress",
                                        {
                                            "step": "workspace_files",
                                            "message": f"工作空间目录 {dir_name} 打包完成（{wres.file_count} 个文件）",
                                        },
                                    )
                                )
                        except Exception:
                            logger.warning(
                                "导出工作空间目录 %s 失败，跳过", wp, exc_info=True
                            )

                # 导出报告：留下跳过文件与剪枝目录的可追踪记录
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
                            "message": f"{len(all_skipped)} 个文件无法访问已跳过（详见包内 export_report.json）",
                            "skipped_count": len(all_skipped),
                        },
                    )
                )

            filename = f"{project.name}.tar.gz"
            size_bytes = tmp_path.stat().st_size
            token = _register_download(tmp_path, filename)
            queue.put(
                _sse(
                    "done",
                    {
                        "download_token": token,
                        "filename": filename,
                        "size_bytes": size_bytes,
                        "skipped_count": len(all_skipped),
                    },
                )
            )

        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    except Exception as exc:
        logger.exception("项目导出失败")
        queue.put(_sse("error", {"message": f"导出失败: {exc}"}))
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
        # Poll the queue without blocking the event loop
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


# ── Import ─────────────────────────────────────────────────────────────────


def preview_project_import(file: UploadFile) -> dict[str, Any]:
    content = file.file.read()
    file.file.seek(0)
    try:
        tf = tarfile.open(fileobj=BytesIO(content), mode="r:gz")
    except (tarfile.TarError, EOFError) as exc:
        raise HTTPException(400, f"无效的归档文件: {exc}") from exc

    try:
        prefix = _tar_strip_prefix(tf)
        manifest = _read_tar_json(tf, f"{prefix}manifest.json")
        if not manifest:
            raise HTTPException(400, "归档缺少 manifest.json")

        project_meta = manifest.get("project", {})
        sessions = _read_tar_json(tf, f"{prefix}board_sessions.json") or []
        tasks = _read_tar_json(tf, f"{prefix}tasks.json") or []
        agent_configs = _read_tar_json(tf, f"{prefix}agent_configs.json") or []
        # 提取 workspace_files/ 中实际存在的顶层目录名，跟 _import_from_tar
        # 共用同一份解析逻辑（_resolve_archived_workspace_dirs）：归档里
        # 实际有、但 manifest.workspace_paths 没登记过的孤儿目录，也会像
        # 真正导入时一样出现在预览列表里（默认路径 /root/{dir_name}），
        # 不会让用户在预览里看不到、导入却悄悄落地。
        ws_prefix = f"{prefix}workspace_files/"
        archived_dir_names = _archived_workspace_dir_names(tf, ws_prefix)
        resolved_dirs = _resolve_archived_workspace_dirs(manifest, archived_dir_names)
        workspace_dir_names = [dir_name for dir_name, _, _ in resolved_dirs]
        workspace_paths = [
            original_path or default_path
            for _, original_path, default_path in resolved_dirs
        ]
    finally:
        tf.close()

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
    content = file.file.read()
    try:
        tf = tarfile.open(fileobj=BytesIO(content), mode="r:gz")
    except (tarfile.TarError, EOFError) as exc:
        raise HTTPException(400, f"无效的归档文件: {exc}") from exc

    try:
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
    finally:
        tf.close()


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
    # Find root prefix
    prefix = _tar_strip_prefix(tf)

    # Read manifest
    manifest = _read_tar_json(tf, f"{prefix}manifest.json")
    if not manifest:
        raise HTTPException(400, "归档缺少 manifest.json")
    version = manifest.get("version", 0)
    if version != _MANIFEST_VERSION:
        raise HTTPException(400, f"不支持的归档版本: {version}")

    project_meta = manifest.get("project", {})

    # Read board data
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

    # Agent and task Solution references can create new sessions after import,
    # so validate them before creating either the project row or its files.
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

    # 1. Create project
    user_home = resolve_dir_path_fn(user_id)
    host_dir = _resolve_project_dir(workspace_path, user_home)
    host_dir.mkdir(parents=True, exist_ok=True)

    project = store.create(
        user_id=user_id,
        name=project_meta.get("name", "导入的项目"),
        description=project_meta.get("description", ""),
        workspace_path=workspace_path,
        create_mode=project_meta.get("create_mode", "blank"),
    )
    new_project_id = project.id

    # 2. Extract project files
    _extract_tar_dir(tf, f"{prefix}project_files/", host_dir)
    # 3. Import agent configs (ID remap)
    old_config_to_new: dict[int, int] = {}
    for cfg in agent_configs_data:
        old_id = cfg.get("id")
        # Skip the default agent that was already seeded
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

    # 4. Import sessions (if present in archive)
    old_session_to_new: dict[str, str] = {}
    imported_session_solution_ids: dict[str, str | None] = {}
    if archived_session_ids:
        sessions_prefix = f"{prefix}sessions/"
        for old_sid in sorted(archived_session_ids):
            # Find metadata from board_sessions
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
            old_session_to_new[old_sid] = new_sid
            if created_session_ids is not None:
                created_session_ids.append(new_sid)
            imported_session_solution_ids[old_sid] = imported_solution_id

            # Extract session metadata (.blade/ etc.)
            session_root = engine.session_manager.session_root(new_sid)
            session_root.mkdir(parents=True, exist_ok=True)
            preserved_snapshot_paths = (f"{_ARCHIVED_SKILL_SNAPSHOT_DIR}/",)
            if archived_solution_input is not None:
                preserved_snapshot_paths += (
                    ".blade/session-setup.json",
                    ".blade/session-solution/",
                )
            _extract_tar_dir(
                tf,
                archived_session_prefix,
                session_root,
                excluded_prefixes=preserved_snapshot_paths,
            )

    # 5. Import tasks (ID remap)
    old_task_to_new: dict[int, int] = {}
    imported_task_count = 0
    for t in tasks_data:
        old_task_id = t.get("id")
        old_config_id = t.get("agent_config_id")
        old_sid = t.get("session_id")

        status = AgentBoardTaskStatus.from_db(t.get("status", "not_started"))
        # Imported sessions are not executing. Unmerged local Git objects are not
        # part of the project-files archive, so their review tasks must be redone.
        if status == AgentBoardTaskStatus.RUNNING or (
            status == AgentBoardTaskStatus.REVIEW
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

    # 6. Import board sessions
    #
    # 必须排在任务之后：看板会话链接上记着它属于哪个任务、从哪次对话发起，两个
    # ID 在导入时都会重编号，得等 old_task_to_new 建好才能改写。这层关系导出后
    # 无法从别处倒推（运行记录不进归档），这里丢了就永远回不来。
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
        # 导入的会话共用项目文件夹，必须清掉建会话时写入的独立 workspace 路径，
        # 否则它会盖过项目路径，打开会话看到的是空目录。
        engine.session_manager.clear_standalone_workspace_path(new_sid)
        imported_session_count += 1

    # 7. Import task events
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

    # 8. Import workspace files (if present in archive)
    ws_prefix = f"{prefix}workspace_files/"
    archived_ws_dirs = _archived_workspace_dir_names(tf, ws_prefix)
    if archived_ws_dirs:
        mapping = workspace_dir_mapping or {}
        # 跟 preview_project_import 共用同一份解析逻辑
        # （_resolve_archived_workspace_dirs），保证预览界面展示的额外工作
        # 空间目录跟真正导入时处理的完全一致，不会有预览没显示、导入却悄悄
        # 落地的孤儿目录。
        #
        # 没传 workspace_dir_mapping（这个表单字段本来就是可选的，直接调
        # API 导入时常常不传）时，新归档的 dir_name 现在是无意义的序号
        # （"0"、"1"……），不能直接拼 /root/{dir_name} 当默认目标路径——
        # 那样 /root/proj-a/shared 会被还原到 /root/0 这种不知所云的位置。
        # 优先用已经精确还原出来的原始路径本身做默认值——直接落回原来的
        # 位置最符合直觉，也不会有问题：只取 basename 的话，两个不同父目录
        # 但 basename 相同的额外工作空间（/root/a/shared、/root/b/shared）
        # 会被同时默认导到同一个 /root/shared，在宿主文件系统上真的撞车，
        # 这正是当初把归档目录名从 basename 改成序号要解决的那类问题，
        # 默认落地路径不能重蹈覆辙。一点线索都没有（老归档且反猜也没猜出来）
        # 才退回 /root/{dir_name}。
        for dir_name, _original_ws_path, default_container_path in (
            _resolve_archived_workspace_dirs(manifest, archived_ws_dirs)
        ):
            target_container_path = mapping.get(dir_name, default_container_path)
            target_host_dir = _resolve_project_dir(target_container_path, user_home)
            target_host_dir.mkdir(parents=True, exist_ok=True)
            _extract_tar_dir(tf, f"{ws_prefix}{dir_name}/", target_host_dir)

    return {
        "project_id": new_project_id,
        "session_count": imported_session_count,
        "task_count": imported_task_count,
        "dropped_change_event_count": dropped_change_event_count,
    }


# ── Helpers ────────────────────────────────────────────────────────────────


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
    tf.addfile(info, BytesIO(raw))


def _resolve_project_dir(workspace_path: str, user_home: Path) -> Path:
    """Map container path /root/... to host path under user_home."""
    if workspace_path == "/root":
        return user_home
    if not workspace_path.startswith("/root/"):
        raise HTTPException(400, "路径必须以 /root 开头")
    rel = workspace_path[len("/root/") :]
    resolved = (user_home / rel).resolve()
    if not resolved.is_relative_to(user_home.resolve()):
        raise HTTPException(403, "路径越界")
    return resolved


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
        return json.loads(f.read().decode("utf-8"))
    except (KeyError, json.JSONDecodeError):
        return None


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
) -> None:
    """Extract files under a prefix in the tar to target_dir."""
    target_resolved = target_dir.resolve()
    for member in tf.getmembers():
        if not member.name.startswith(prefix):
            continue
        rel = member.name[len(prefix) :]
        if not rel or member.isdir():
            continue
        if any(
            rel == excluded.rstrip("/") or rel.startswith(excluded)
            for excluded in excluded_prefixes
        ):
            continue
        # Security: prevent path traversal
        target_path = (target_resolved / rel).resolve()
        if not target_path.is_relative_to(target_resolved):
            continue
        target_path.parent.mkdir(parents=True, exist_ok=True)
        src = tf.extractfile(member)
        if src is None:
            continue
        with open(target_path, "wb") as dst:
            shutil.copyfileobj(src, dst)
