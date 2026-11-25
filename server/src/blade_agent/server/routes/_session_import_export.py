"""Import/export helpers for session routes."""

from __future__ import annotations

import io
import hashlib
import logging
import json
import os
import re
import shutil
import tempfile
import urllib.parse
import zipfile
from collections.abc import Iterator
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import HTTPException, UploadFile
from pydantic_core import ValidationError
from starlette.responses import StreamingResponse

from blade_agent.host.sessions import SessionManager
from blade_agent.host.sessions.frozen_fields import (
    history_export_refs_json,
    read_frozen_field,
    read_tool_result,
)
from blade_agent.host.solutions import (
    BuiltinSolutionRef,
    CreateFromSessionSnapshot,
    HubSolutionRef,
    SessionSolutionIdentity,
    SolutionNotFound,
    SolutionRef,
    SolutionRefError,
    hub_solution_ref_from_id,
    session_solution_identity_from_dict,
    solution_ref_from_dict,
    solution_ref_from_external_id,
    solution_ref_manifest_id,
    validate_session_solution_skills,
)
from blade_agent.host.solutions.constants import BUILTIN_SOLUTION_IDS
from blade_agent.host.solutions.manifest import SolutionLoadError

from blade_agent.host.skills.use_service import _SKILL_RESULTS_CACHE_REL

from ._session_office_preview import _CACHE_REL as _OFFICE_PREVIEW_CACHE_REL

_PLATFORM_BLADE_CACHE_RELS = (
    _OFFICE_PREVIEW_CACHE_REL,
    _SKILL_RESULTS_CACHE_REL,
)

logger = logging.getLogger(__name__)


_EXPORT_IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}
_ARCHIVED_SKILL_SNAPSHOT_DIR = ".blade/session-skills"
_SKILL_FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)\n---", re.DOTALL)

_RESERVED_SANDBOX_TOP_LEVEL_NAMES = frozenset({".blade", "session_metadata.json"})

_STORED_EXTENSIONS = {
    ".mp4",
    ".webm",
    ".mov",
    ".mkv",
    ".avi",
    ".wmv",
    ".flv",
    ".m4v",
    ".ogv",
    ".mp3",
    ".wav",
    ".flac",
    ".m4a",
    ".aac",
    ".ogg",
    ".oga",
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",
    ".heic",
    ".zip",
    ".gz",
    ".xz",
    ".bz2",
    ".7z",
    ".rar",
    ".pdf",
}


class _ZipStreamBuffer:
    """zipfile 把字节 write() 到这里；生成器每次 drain() 取走后清空。

    不持有整个 zip——每写入一小段就被生成器 yield 出去，内存占用恒定，
    不会因为 1.3GB 的会话把内存或磁盘撑爆。
    """

    def __init__(self) -> None:
        self._chunks: list[bytes] = []

    def write(self, data: bytes) -> int:
        self._chunks.append(bytes(data))
        return len(data)

    def flush(self) -> None:
        pass

    def close(self) -> None:
        pass

    def drain(self) -> bytes:
        if not self._chunks:
            return b""
        data = b"".join(self._chunks)
        self._chunks.clear()
        return data


@dataclass(frozen=True, slots=True)
class _SessionExportRoot:
    source: Path
    archive_path: str
    required: bool = False


def _collect_session_export_files(export_root: _SessionExportRoot) -> list[Path]:
    source_root = export_root.source
    try:
        if source_root.is_symlink() or not source_root.is_dir():
            if export_root.required:
                raise RuntimeError(f"会话运行快照目录不存在：{source_root}")
            return []
    except OSError as exc:
        if export_root.required:
            raise RuntimeError(f"会话运行快照无法读取：{source_root}") from exc
        return []

    files: list[Path] = []
    pending_directories = [source_root]
    while pending_directories:
        directory = pending_directories.pop()
        try:
            with os.scandir(directory) as directory_entries:
                entries = sorted(directory_entries, key=lambda entry: entry.name)
        except OSError as exc:
            if export_root.required:
                raise RuntimeError(f"会话运行快照无法读取：{directory}") from exc
            continue
        for entry in entries:
            file_path = Path(entry.path)
            if (directory.name == "run-spec-fields" and directory.parent.name == "history"
                    and entry.name.startswith(".image-") and entry.name.endswith(".tmp")):
                continue
            if (directory == source_root and export_root.archive_path.endswith("/.blade")
                    and entry.name.startswith(".history-import-") and entry.name.endswith(".zip")):
                continue
            if entry.name in _EXPORT_IGNORED_DIRS:
                if export_root.required:
                    raise RuntimeError(
                        f"会话运行快照包含无法导出的目录：{file_path}"
                    )
                continue
            try:
                if entry.is_symlink():
                    if export_root.required:
                        raise RuntimeError(
                            f"会话运行快照包含不允许的符号链接：{file_path}"
                        )
                    continue
                if entry.is_dir(follow_symlinks=False):
                    pending_directories.append(file_path)
                elif entry.is_file(follow_symlinks=False):
                    files.append(file_path)
            except OSError as exc:
                if export_root.required:
                    raise RuntimeError(
                        f"会话运行快照无法读取：{file_path}"
                    ) from exc
    return sorted(files)


def _prepare_session_export(
    session_root: Path,
    root_name: str,
    *,
    session_metadata_root: Path | None = None,
    skill_snapshot_root: Path | None = None,
    require_solution_snapshot: bool = False,
) -> tuple[list[tuple[_SessionExportRoot, list[Path]]], tuple[Path, ...]]:
    """收集并校验导出用到的完整文件列表——必须在构造 StreamingResponse 之前、
    以普通函数（不是生成器）身份提前跑完。

    生成器函数体内的代码只有真正被迭代时才会执行；而 Starlette 发送
    StreamingResponse 时是先把 200 状态码和响应头发给客户端，再开始迭代
    生成器取字节。如果校验放在生成器里做，等它执行到失败那一步，响应头早就
    发出去了，FastAPI 没法把这里的报错转成带错误信息的 HTTP 响应——客户端
    只会看到下载中断，看不到任何报错文案。所以校验必须挪到生成器外面、
    构造响应之前完成。
    """
    export_roots = [_SessionExportRoot(session_root, root_name)]
    if session_metadata_root is not None:
        export_roots.append(
            _SessionExportRoot(
                source=session_metadata_root,
                archive_path=f"{root_name}/.blade",
                required=require_solution_snapshot,
            )
        )
    if skill_snapshot_root is not None:
        export_roots.append(
            _SessionExportRoot(
                source=skill_snapshot_root,
                archive_path=f"{root_name}/{_ARCHIVED_SKILL_SNAPSHOT_DIR}",
                required=require_solution_snapshot,
            )
        )

    try:
        files_by_root = [
            (export_root, _collect_session_export_files(export_root))
            for export_root in export_roots
        ]

        sandbox_export_root, sandbox_files = files_by_root[0]
        platform_cache_parts_list = [
            Path(rel).parts for rel in _PLATFORM_BLADE_CACHE_RELS
        ]
        sandbox_files = [
            file_path
            for file_path in sandbox_files
            if not any(
                file_path.relative_to(sandbox_export_root.source).parts[
                    : len(cache_parts)
                ]
                == cache_parts
                for cache_parts in platform_cache_parts_list
            )
        ]
        files_by_root[0] = (sandbox_export_root, sandbox_files)

        for file_path in sandbox_files:
            top_level_name = file_path.relative_to(
                sandbox_export_root.source
            ).parts[0]
            if top_level_name in _RESERVED_SANDBOX_TOP_LEVEL_NAMES:
                raise RuntimeError(
                    f"会话工作区顶层存在名为 {top_level_name} 的文件或目录"
                    f"（{file_path}），这个名字被平台保留，无法导出，请重命名后重试。"
                )
    except RuntimeError as exc:
        raise HTTPException(400, str(exc)) from exc

    explicit_sources = tuple(root.source.resolve() for root in export_roots[1:])
    return files_by_root, explicit_sources


def _pin_export_history(files_by_root):
    """Freeze log prefixes, then include their immutable reference closure."""
    snapshots = {}
    try:
        for export_root, files in files_by_root:
            if not export_root.archive_path.endswith("/.blade"):
                continue
            history_root = export_root.source / "history"
            for path in tuple(files):
                rel = path.relative_to(export_root.source).as_posix()
                if rel != "history/session.jsonl" and not (
                    rel.startswith("history/subagents/") and rel.endswith(".jsonl")
                ):
                    continue
                snapshot = tempfile.TemporaryFile()
                snapshots[path] = snapshot
                with path.open("rb") as source:
                    remaining = os.fstat(source.fileno()).st_size
                    length = remaining
                    first = hashlib.sha256()
                    while remaining:
                        block = source.read(min(remaining, 1 << 20))
                        if not block:
                            raise RuntimeError("history changed while preparing export")
                        first.update(block)
                        snapshot.write(block)
                        remaining -= len(block)
                    source.seek(0)
                    second = hashlib.sha256()
                    while length:
                        block = source.read(min(length, 1 << 20))
                        if not block:
                            raise RuntimeError("history changed while preparing export")
                        second.update(block)
                        length -= len(block)
                    if first.digest() != second.digest():
                        raise RuntimeError("history changed while preparing export")
                snapshot.seek(0)
                committed = 0
                for line in snapshot:
                    try:
                        refs, tool_result_name = history_export_refs_json(line)
                    except ValidationError:
                        if not line.endswith(b"\n"):
                            break
                        committed += len(line)
                        continue
                    for digest in refs.values():
                        asset = history_root / "run-spec-fields" / (digest + ".json")
                        if asset not in snapshots:
                            raw = read_frozen_field(history_root, digest)
                            pinned = tempfile.TemporaryFile()
                            snapshots[asset] = pinned
                            pinned.write(raw)
                            pinned.seek(0)
                        if asset not in files:
                            files.append(asset)
                    if tool_result_name is not None:
                        asset = history_root / "tool-results" / tool_result_name
                        if asset not in snapshots:
                            raw = read_tool_result(history_root, tool_result_name)
                            pinned = tempfile.TemporaryFile()
                            snapshots[asset] = pinned
                            pinned.write(raw)
                            pinned.seek(0)
                        if asset not in files:
                            files.append(asset)
                    committed += len(line)
                snapshot.truncate(committed)
                snapshot.seek(0)
        return snapshots
    except BaseException:
        for snapshot in snapshots.values():
            snapshot.close()
        raise


def _iter_session_export_zip(
    root_name: str,
    metadata: dict[str, Any],
    files_by_root: list[tuple[_SessionExportRoot, list[Path]]],
    explicit_sources: tuple[Path, ...],
) -> Iterator[bytes]:
    # This wrapper executes before the response headers are sent.
    snapshots = _pin_export_history(files_by_root)

    def stream():
        try:
            yield from _stream_session_export_zip(root_name, metadata, files_by_root, explicit_sources, snapshots)
        finally:
            for snapshot in snapshots.values():
                snapshot.close()
    return stream()


def _stream_session_export_zip(
    root_name: str,
    metadata: dict[str, Any],
    files_by_root: list[tuple[_SessionExportRoot, list[Path]]],
    explicit_sources: tuple[Path, ...],
    snapshots: dict,
) -> Iterator[bytes]:
    """边打包边产出 zip 字节流。

    用 zf.open(zinfo, "w") 拿到单个条目的写入流，自己按块读源文件、写一块产出一块，
    内存占用恒定；响应头能立即发出，浏览器点击后马上弹下载，不用干等整包打完。
    文件列表和前置校验（保留名撞名、平台缓存排除等）已经在 _prepare_session_export
    里做完，这里只管流式写入。真正打包过程中如果文件被并发改动/删除（罕见的
    竞态），仍然可能中途报错——这是流式响应本身的固有限制，没法提前校验掉。
    """
    buf = _ZipStreamBuffer()
    read_chunk = 1024 * 256
    sandbox_export_root = files_by_root[0][0]
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for export_root, file_paths in files_by_root:
            source_root = export_root.source
            for file_path in file_paths:
                try:
                    resolved_file = file_path.resolve(strict=False)
                except OSError as exc:
                    if export_root.required:
                        raise RuntimeError(
                            f"会话运行快照无法读取：{file_path}"
                        ) from exc
                    continue
                if export_root is sandbox_export_root and any(
                    resolved_file.is_relative_to(explicit_source)
                    for explicit_source in explicit_sources
                ):
                    continue
                rel = file_path.relative_to(source_root)
                try:
                    src = snapshots.get(file_path)
                    if src is None:
                        src = file_path.open("rb")
                    else:
                        src.seek(0)
                except OSError as exc:
                    if export_root.required:
                        raise RuntimeError(
                            f"会话运行快照文件无法读取：{file_path}"
                        ) from exc
                    continue
                try:
                    zinfo = zipfile.ZipInfo.from_file(
                        file_path,
                        f"{export_root.archive_path}/{rel}",
                    )
                    zinfo.compress_type = (
                        zipfile.ZIP_STORED
                        if file_path.suffix.lower() in _STORED_EXTENSIONS
                        else zipfile.ZIP_DEFLATED
                    )
                    with zf.open(zinfo, "w") as dest:
                        while True:
                            block = src.read(read_chunk)
                            if not block:
                                break
                            dest.write(block)
                            chunk = buf.drain()
                            if chunk:
                                yield chunk
                except OSError as exc:
                    if export_root.required:
                        raise RuntimeError(
                            f"会话运行快照文件无法完整导出：{file_path}"
                        ) from exc
                    raise
                finally:
                    if file_path not in snapshots:
                        src.close()
                chunk = buf.drain()
                if chunk:
                    yield chunk

        zf.writestr(
            f"{root_name}/session_metadata.json",
            json.dumps(metadata, ensure_ascii=False, indent=2),
        )
    yield buf.drain()


def build_session_export_response(
    engine, session_id: str, *, is_project_session: bool = False
) -> StreamingResponse:
    """打包单个会话为 zip。

    `is_project_session` 标记这个会话是否挂在某个项目下（由调用方查
    `AgentBoardStore.get_by_session()` 得出）。普通对话和草稿都不挂项目，
    这两种会话的 `solution_identity` 现在也非空（内置 Solution），但不需要
    像项目会话那样强制要求完整技能快照——快照缺失时降级为尽力打包，不报错。
    """
    session_root = engine.get_session_sandbox(session_id)
    session_metadata_root = engine.session_manager.blade_meta_dir(session_id)
    session_info = engine.get_session(session_id)
    solution_snapshot = (
        engine.get_session_solution_snapshot(session_id)
        if is_project_session
        and getattr(session_info, "solution_identity", None) is not None
        else None
    )
    root_name = session_id

    metadata: dict[str, Any] = {
        "archive_layout": "flat",
        "solution_snapshot_required": is_project_session,
    }
    if session_info:
        metadata["intent"] = session_info.intent
        metadata["solution_id"] = session_info.solution_id
        metadata["biz_role_id"] = getattr(session_info, "biz_role_id", None)

    files_by_root, explicit_sources = _prepare_session_export(
        session_root,
        root_name,
        session_metadata_root=session_metadata_root,
        skill_snapshot_root=(
            solution_snapshot.skill_snapshot_root
            if solution_snapshot is not None
            else engine.session_manager.sandbox_skill_root(session_id)
        ),
        require_solution_snapshot=solution_snapshot is not None,
    )

    raw_name = (session_info.intent if session_info else None) or session_id
    safe_name = raw_name.encode("ascii", "replace").decode("ascii") + ".zip"
    utf8_name = urllib.parse.quote(raw_name + ".zip")
    return StreamingResponse(
        _iter_session_export_zip(
            root_name,
            metadata,
            files_by_root,
            explicit_sources,
        ),
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f"attachment; filename=\"{safe_name}\"; filename*=UTF-8''{utf8_name}"
            ),
        },
    )


def preview_session_import(file: UploadFile) -> dict[str, Any]:
    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    try:
        prefix = _zip_strip_prefix(zf)
        _read_session_export_metadata(zf, prefix)
        user_messages = _extract_user_messages_from_zip(zf, prefix)
        skills = _extract_skills_from_zip(zf, prefix)
    finally:
        zf.close()

    return {
        "user_messages": user_messages,
        "turn_count": len(user_messages),
        "skills": skills,
        "scenario": None,
    }


def import_session_archive(
    engine,
    file: UploadFile,
    name: str,
    user_id: str,
    solution_id: str | None = None,
    solution_snapshot: CreateFromSessionSnapshot | None = None,
    solution_snapshot_biz_role_id: str | None = None,
    registry_token: str | None = None,
) -> dict[str, str]:
    try:
        zf = zipfile.ZipFile(file.file)
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc
    try:
        return _import_session_zip_file(
            engine,
            zf,
            name=name,
            user_id=user_id,
            solution_id=solution_id,
            solution_snapshot=solution_snapshot,
            solution_snapshot_biz_role_id=solution_snapshot_biz_role_id,
            registry_token=registry_token,
        )
    except Exception:
        zf.close()
        raise


def import_session_zip(
    engine,
    zip_path: Path,
    *,
    user_id: str,
    name: str | None = None,
    solution_id: str | None = None,
    solution_snapshot: CreateFromSessionSnapshot | None = None,
    solution_snapshot_biz_role_id: str | None = None,
    registry_token: str | None = None,
) -> dict[str, str]:
    try:
        zf = zipfile.ZipFile(zip_path)
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc
    try:
        return _import_session_zip_file(
            engine,
            zf,
            name=name,
            user_id=user_id,
            solution_id=solution_id,
            solution_snapshot=solution_snapshot,
            solution_snapshot_biz_role_id=solution_snapshot_biz_role_id,
            registry_token=registry_token,
        )
    except Exception:
        zf.close()
        raise


def _import_session_zip_file(
    engine,
    zf: zipfile.ZipFile,
    *,
    name: str | None,
    user_id: str,
    solution_id: str | None = None,
    solution_snapshot: CreateFromSessionSnapshot | None = None,
    solution_snapshot_biz_role_id: str | None = None,
    registry_token: str | None = None,
) -> dict[str, str]:
    if solution_id is not None and solution_snapshot is not None:
        raise HTTPException(422, "导入时不能同时指定正式 Solution 和会话快照")
    all_names = zf.namelist()
    top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
    strip_prefix = list(top_dirs)[0] + "/" if len(top_dirs) == 1 else ""

    metadata = _read_session_export_metadata(zf, strip_prefix)

    legacy_nested_workspace = not _archive_layout_is_flat(
        metadata
    ) and _archive_has_legacy_nested_workspace(all_names, strip_prefix)

    metadata_solution_id = metadata.get("solution_id")
    setup_snapshot = _read_zip_json(
        zf,
        f"{strip_prefix}.blade/session-setup.json",
    )
    archived_identity = _archived_solution_identity(setup_snapshot)
    imported_solution_id = (
        solution_snapshot.solution_identity.solution_id
        if solution_snapshot is not None
        else solution_id
    ) or (
        metadata_solution_id
        if isinstance(metadata_solution_id, str)
        else (archived_identity.solution_id if archived_identity is not None else None)
    )
    metadata_biz_role_id = metadata.get("biz_role_id")
    archived_solution_marker = (setup_snapshot or {}).get("snapshot_manifest_id")
    archive_has_solution = (
        imported_solution_id is not None
        or archived_identity is not None
        or (
            isinstance((setup_snapshot or {}).get("solution_ref"), dict)
            or (
                isinstance(archived_solution_marker, str)
                and bool(archived_solution_marker.strip())
            )
        )
    )
    imported_biz_role_id = (
        solution_snapshot_biz_role_id
        if solution_snapshot
        else (
            metadata_biz_role_id
            if isinstance(metadata_biz_role_id, str)
            and archive_has_solution
            and _should_preserve_archived_biz_role(
                solution_id,
                metadata_solution_id,
                setup_snapshot,
            )
            else None
        )
    )
    metadata_intent = metadata.get("intent")
    imported_name = name if name is not None else metadata_intent
    with tempfile.TemporaryDirectory(prefix="blade-imported-solution-") as temp_dir:
        snapshot_dir = Path(temp_dir) / "session-solution"
        archived_skill_snapshot_dir = Path(temp_dir) / "session-skills"
        _extract_zip_dir(
            zf,
            f"{strip_prefix}.blade/session-solution/",
            snapshot_dir,
        )
        _extract_zip_dir(
            zf,
            f"{strip_prefix}{_ARCHIVED_SKILL_SNAPSHOT_DIR}/",
            archived_skill_snapshot_dir,
        )
        snapshot_required = bool(metadata.get("solution_snapshot_required", True))
        archived_solution = _load_archived_session_solution(
            engine,
            imported_solution_id,
            snapshot_dir,
            setup_snapshot,
            enabled=solution_id is None and solution_snapshot is None,
            required=snapshot_required,
        )
        archived_solution_input = _build_archived_session_input(
            archived_solution,
            imported_solution_id,
            setup_snapshot,
            archived_skill_snapshot_dir,
            required=snapshot_required,
            biz_role_id=(
                metadata_biz_role_id
                if isinstance(metadata_biz_role_id, str)
                else None
            ),
        )
        restored_solution_input = solution_snapshot or archived_solution_input
        session_id = engine.create_session(
            imported_name if isinstance(imported_name, str) else "",
            user_id=user_id,

            solution_id=(
                imported_solution_id if restored_solution_input is None else None
            ),
            biz_role_id=imported_biz_role_id,
            solution_input=restored_solution_input,
            defer_solution_init=restored_solution_input is not None,
            registry_token=registry_token,
        )
        if (
            restored_solution_input is None
            and imported_solution_id is None
            and archived_skill_snapshot_dir.is_dir()
        ):
            restored_skill_root = engine.session_manager.sandbox_skill_root(session_id)
            if restored_skill_root.exists():
                shutil.rmtree(restored_skill_root)
            restored_skill_root.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(archived_skill_snapshot_dir, restored_skill_root)
            engine.skill_registry.invalidate_session_skills(restored_skill_root)

    imported_history: str | None = None
    imported_children: dict[str, str] = {}
    imported_assets: dict[str, str] = {}
    session_root: Path | None = None

    try:
        session_root = engine.get_session_sandbox(session_id).resolve()
        session_root.mkdir(parents=True, exist_ok=True)
        session_metadata_root = engine.session_manager.blade_meta_dir(session_id)
        for member in all_names:
            rel = (
                member[len(strip_prefix) :]
                if strip_prefix and member.startswith(strip_prefix)
                else member
            )
            rel = rel.replace("\\", "/")
            if not rel or rel.endswith("/"):
                continue
            if rel in {"session_metadata.json", "replay_manifest.json"}:
                continue
            if rel == _ARCHIVED_SKILL_SNAPSHOT_DIR or rel.startswith(
                f"{_ARCHIVED_SKILL_SNAPSHOT_DIR}/"
            ):
                continue
            if (
                solution_id is not None
                or solution_snapshot is not None
                or archived_solution_input is not None
                or imported_solution_id is not None
            ) and (
                rel == ".blade/session-setup.json"
                or rel.startswith(".blade/session-solution/")
            ):
                continue
            if _EXPORT_IGNORED_DIRS.intersection(Path(rel).parts):
                continue
            if legacy_nested_workspace and (
                rel == ".runtime" or rel.startswith(".runtime/")
            ):
                continue
            if rel == ".blade" or rel.startswith(".blade/"):
                blade_rel = rel[len(".blade/") :]
                if not blade_rel:
                    continue
                if "/" not in blade_rel and blade_rel.startswith(".history-import-") and blade_rel.endswith(".zip"):
                    continue
                target = _resolve_import_target(session_metadata_root, blade_rel)
                if blade_rel.startswith("history/"):
                    history_rel = blade_rel[len("history/"):]
                    history_parts = Path(history_rel).parts
                    if (
                        history_rel == "window-checkpoint.json"
                        or (len(history_parts) == 1 and history_rel.startswith(".storage-compact-"))
                        or any(
                            part.startswith(".") and (part.endswith(".lock") or part.endswith(".tmp"))
                            for part in history_parts
                        )
                    ):
                        continue
                    if history_rel == "session.jsonl":
                        imported_history = member
                    elif history_rel.startswith("subagents/") and history_rel.endswith(".jsonl"):
                        child = history_rel[len("subagents/"):]
                        if "/" in child or not child.startswith("agent-"):
                            raise HTTPException(400, "zip 包含非法子会话历史路径")
                        imported_children[child] = member
                    else:
                        imported_assets[history_rel] = member
                    continue
            else:
                workspace_rel = rel
                if legacy_nested_workspace:
                    if workspace_rel == "workspace":
                        continue
                    workspace_rel = workspace_rel[len("workspace/") :]
                    if not workspace_rel:
                        continue
                target = _resolve_import_target(session_root, workspace_rel)
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(member) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)
        if imported_history is not None:
            with ExitStack() as sources:
                try:
                    engine.session_manager.import_history(
                        session_id, sources.enter_context(zf.open(imported_history)),
                        children={name: sources.enter_context(zf.open(member)) for name, member in imported_children.items()},
                        assets={name: sources.enter_context(zf.open(member)) for name, member in imported_assets.items()},
                    )
                except Exception as import_exc:
                    response = getattr(import_exc, "response", None)
                    if isinstance(import_exc, ValueError) or (
                        response is not None and getattr(response, "status_code", None) == 400
                    ):
                        raise HTTPException(400, "归档中的会话历史无效或不完整") from import_exc
                    raise
    except Exception as exc:
        try:
            workspace = engine.session_manager.default_workspace_for_session(session_id)
            if (
                workspace is not None
                and not workspace.is_symlink()
                and workspace.is_dir()
                and workspace.resolve() == session_root
            ):
                shutil.rmtree(workspace)
        except Exception:
            logger.exception("Could not clean up workspace for failed session import %s", session_id)
        try:
            engine.session_manager.delete_session(session_id)
        except Exception:
            logger.exception("Could not clean up failed session import %s", session_id)
        if isinstance(exc, HTTPException):
            raise
        if isinstance(exc, zipfile.BadZipFile):
            raise HTTPException(400, "会话归档损坏，无法导入") from exc
        logger.exception("Could not import session archive")
        raise HTTPException(500, "导入会话失败") from exc
    finally:
        zf.close()

    try:
        from ..deps import get_search_index_runtime

        get_search_index_runtime().request_session(session_id)
    except Exception:
        logger.debug("failed to enqueue imported session search index", exc_info=True)
    return {"session_id": session_id}


def _should_preserve_archived_biz_role(
    requested_solution_id: str | None,
    metadata_solution_id: object,
    setup_snapshot: dict[str, Any] | None,
) -> bool:
    if requested_solution_id is None:
        return True
    try:
        requested_ref = solution_ref_from_external_id(
            requested_solution_id,
            builtin_names=BUILTIN_SOLUTION_IDS,
        )
    except SolutionRefError:
        return False
    identity = _archived_solution_identity(setup_snapshot)
    if identity is not None:
        return identity.source_ref == requested_ref
    archived_solution_id = (
        metadata_solution_id if isinstance(metadata_solution_id, str) else None
    )
    return (
        _resolve_archived_solution_ref(
            archived_solution_id,
            setup_snapshot,
        )
        == requested_ref
    )


def _read_zip_json(zf: zipfile.ZipFile, name: str) -> dict[str, Any] | None:
    try:
        payload = json.loads(zf.read(name).decode("utf-8"))
    except (KeyError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None


def _extract_zip_dir(zf: zipfile.ZipFile, prefix: str, target_dir: Path) -> None:
    for member in zf.namelist():
        if not member.startswith(prefix):
            continue
        rel = member[len(prefix) :].replace("\\", "/")
        if not rel or rel.endswith("/"):
            continue
        target = _resolve_import_target(target_dir, rel)
        target.parent.mkdir(parents=True, exist_ok=True)
        with zf.open(member) as src, target.open("wb") as dst:
            shutil.copyfileobj(src, dst)


def _load_archived_session_solution(
    engine,
    solution_id: str | None,
    snapshot_dir: Path,
    setup_snapshot: dict[str, Any] | None,
    *,
    enabled: bool = True,
    required: bool = True,
):
    if not enabled:
        return None
    setup = setup_snapshot or {}
    identity = _archived_solution_identity(setup_snapshot)
    ref = (
        identity.source_ref
        if identity is not None
        else _resolve_archived_solution_ref(solution_id, setup)
    )
    if not snapshot_dir.is_dir():
        if isinstance(ref, BuiltinSolutionRef):
            return engine.solution_registry.get(ref.name)
        if _archived_solution_requires_snapshot(solution_id, setup_snapshot):
            if not required:
                return None
            raise HTTPException(
                400,
                "归档声明了非内置 Solution，但缺少 Solution 快照，无法原样恢复。"
                "请从原会话重新导出，或在会话导入时选择 Hub 最新方案。",
            )
        return None
    registry_id = setup.get("solution_registry_id")
    normalized_registry_id = (
        registry_id.strip()
        if isinstance(registry_id, str) and registry_id.strip()
        else None
    )
    snapshot_manifest_id = setup.get("snapshot_manifest_id")
    package_name = (
        identity.solution_id
        if identity is not None
        else (
            ref.name
            if isinstance(ref, HubSolutionRef)
            else (
                snapshot_manifest_id.strip()
                if isinstance(snapshot_manifest_id, str)
                and snapshot_manifest_id.strip()
                else solution_id
            )
        )
    )
    if not isinstance(package_name, str) or not package_name:
        return None
    if isinstance(ref, HubSolutionRef):
        normalized_registry_id = solution_ref_manifest_id(ref)
        if (
            isinstance(solution_id, str)
            and "/" not in solution_id
            and ref.name != solution_id
        ):
            raise HTTPException(
                400,
                "归档中的 Solution 坐标与方案 ID 不一致",
            )
    try:
        if isinstance(ref, HubSolutionRef):
            SessionManager.upgrade_legacy_solution_snapshot_manifest(
                snapshot_dir,
                ref,
                "import",
            )
        return engine.load_solution_snapshot(
            package_name,
            snapshot_dir,
            registry_id=normalized_registry_id,
            validate_imported_skills=False,
        )
    except (KeyError, OSError, SolutionLoadError, SolutionNotFound, ValueError):
        if not required:
            return None
        raise


def _archived_solution_requires_snapshot(
    solution_id: str | None,
    setup_snapshot: dict[str, Any] | None,
) -> bool:
    identity = _archived_solution_identity(setup_snapshot)
    if identity is not None:
        return not isinstance(identity.source_ref, BuiltinSolutionRef)
    source_ref = _resolve_archived_solution_ref(solution_id, setup_snapshot)
    if source_ref is not None:
        return not isinstance(source_ref, BuiltinSolutionRef)
    marker = (setup_snapshot or {}).get("snapshot_manifest_id")
    if isinstance(marker, str) and marker.strip():
        return True
    return bool(solution_id and solution_id.strip() not in BUILTIN_SOLUTION_IDS)


def _build_archived_session_input(
    archived_solution: Any | None,
    archived_solution_id: str | None,
    setup_snapshot: dict[str, Any] | None,
    archived_skill_snapshot_dir: Path,
    *,
    required: bool = True,
    biz_role_id: str | None = None,
) -> CreateFromSessionSnapshot | None:
    if archived_solution is None:
        return None
    if not archived_skill_snapshot_dir.is_dir():
        if not required:
            return None
        raise HTTPException(
            400,
            "归档缺少会话 Skill 快照，无法原样恢复。"
            "请从原会话重新导出，或在导入时选择 Hub 最新方案。",
        )
    if not required:
        try:
            validate_session_solution_skills(
                target_root=archived_skill_snapshot_dir,
                solution=archived_solution,
                biz_role_id=biz_role_id,
            )
        except (KeyError, SolutionLoadError):
            return None
    identity = _archived_solution_identity(setup_snapshot)
    if identity is None:
        source_ref = _resolve_archived_solution_ref(
            archived_solution_id,
            setup_snapshot,
        )
        identity = (
            SessionSolutionIdentity.from_source_ref(source_ref)
            if source_ref is not None
            else SessionSolutionIdentity.from_snapshot(archived_solution.id)
        )
    try:
        return CreateFromSessionSnapshot(
            solution=archived_solution,
            solution_identity=identity,
            skill_snapshot_root=archived_skill_snapshot_dir,
        )
    except (SolutionRefError, ValueError) as exc:
        raise HTTPException(400, f"归档中的 Solution 运行快照无效：{exc}") from exc


def _resolve_archived_solution_ref(
    solution_id: str | None,
    setup_snapshot: dict[str, Any] | None,
) -> SolutionRef | None:
    setup = setup_snapshot or {}
    identity = _archived_solution_identity(setup_snapshot)
    if identity is not None:
        return identity.source_ref
    ref = None
    raw_ref = setup.get("solution_ref")
    if isinstance(raw_ref, dict):
        try:
            ref = solution_ref_from_dict(raw_ref)
        except SolutionRefError as exc:
            raise HTTPException(400, f"归档包含非法 SolutionRef: {exc}") from exc
    registry_id = setup.get("solution_registry_id")
    normalized_registry_id = (
        registry_id.strip()
        if isinstance(registry_id, str) and registry_id.strip()
        else None
    )
    if ref is None and normalized_registry_id is not None:
        try:
            ref = hub_solution_ref_from_id(normalized_registry_id)
        except SolutionRefError as exc:
            raise HTTPException(400, f"归档包含非法 Solution 坐标: {exc}") from exc
    if ref is None and solution_id in BUILTIN_SOLUTION_IDS:
        ref = BuiltinSolutionRef(name=solution_id)
    return ref


def _archived_solution_identity(
    setup_snapshot: dict[str, Any] | None,
) -> SessionSolutionIdentity | None:
    raw_identity = (setup_snapshot or {}).get("solution_identity")
    if not isinstance(raw_identity, dict):
        return None
    try:
        return session_solution_identity_from_dict(raw_identity)
    except SolutionRefError as exc:
        raise HTTPException(400, f"归档包含非法 Solution 身份: {exc}") from exc


def _zip_strip_prefix(zf: zipfile.ZipFile) -> str:
    all_names = zf.namelist()
    top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
    if len(top_dirs) == 1:
        return top_dirs.pop() + "/"
    return ""


def _zip_rel(name: str, prefix: str) -> str:
    rel = name[len(prefix) :] if prefix and name.startswith(prefix) else name
    return rel.replace("\\", "/")


def _read_session_export_metadata(zf: zipfile.ZipFile, prefix: str) -> dict[str, Any]:
    """读取归档根下的 session_metadata.json（导出侧写的清单，含 archive_layout
    等标记）。预览和正式导入都要看它判断归档布局，抽成一个函数避免两处各自
    读一遍、逻辑慢慢分叉。"""
    metadata_path = f"{prefix}session_metadata.json"
    if metadata_path not in zf.namelist():
        return {}
    try:
        payload = json.loads(zf.read(metadata_path).decode("utf-8"))
    except Exception:
        return {}
    return payload if isinstance(payload, dict) else {}


def _archive_layout_is_flat(metadata: dict[str, Any]) -> bool:
    return metadata.get("archive_layout") == "flat"


def _archive_has_legacy_nested_workspace(all_names: list[str], strip_prefix: str) -> bool:
    """旧版导出把工作区内容整体嵌套在一层 workspace/ 子目录下；新版直接放在
    归档根下。只在归档没有 `archive_layout: "flat"` 标记时才会走到这里
    （更老的归档没有这个字段），退而通过"除 .blade/、技能快照、.runtime/
    这些平台运行期元数据外，内容是否清一色都在 workspace/ 前缀下"来猜测——
    这个猜测本身并不可靠：如果项目自己就有一个叫 workspace 的顶层目录会被
    误判，所以新归档一律靠上面的显式标记跳过这个函数，不依赖它。
    .runtime/ 是更早期版本用来存无 user_home 场景运行期状态的目录（早于
    .blade 元数据路由改造），个别很老的归档可能把它跟 workspace/ 并列打包在
    一起；不排除它的话，这类归档会因为"不是清一色 workspace/"而被误判成
    新版扁平布局，导入时漏掉展平，workspace 下的内容会多套一层目录。
    """
    has_workspace_member = False
    for name in all_names:
        rel = _zip_rel(name, strip_prefix)
        if not rel or rel.endswith("/"):
            continue
        if rel in {"session_metadata.json", "replay_manifest.json"}:
            continue
        if rel == _ARCHIVED_SKILL_SNAPSHOT_DIR or rel.startswith(
            f"{_ARCHIVED_SKILL_SNAPSHOT_DIR}/"
        ):
            continue
        if rel == ".blade" or rel.startswith(".blade/"):
            continue
        if rel == ".runtime" or rel.startswith(".runtime/"):
            continue
        if rel != "workspace" and not rel.startswith("workspace/"):
            return False
        has_workspace_member = True
    return has_workspace_member


def _resolve_import_target(session_root: Path, rel: str) -> Path:
    normalized_rel = rel.replace("\\", "/")
    rel_path = Path(normalized_rel)
    if rel_path.is_absolute():
        raise HTTPException(400, "zip 包含非法路径")

    session_root_resolved = session_root.resolve()
    target = (session_root_resolved / rel_path).resolve()
    try:
        target.relative_to(session_root_resolved)
    except ValueError as exc:
        raise HTTPException(400, "zip 包含非法路径") from exc
    return target


def _extract_user_messages_from_zip(zf: zipfile.ZipFile, prefix: str) -> list[str]:
    jsonl_content: str | None = None
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if rel.endswith(".blade/history/session.jsonl"):
            jsonl_content = zf.read(name).decode("utf-8", errors="replace")
            break
    if jsonl_content is None:
        return []

    messages: list[str] = []
    for line in jsonl_content.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if entry.get("kind") != "message":
            continue
        msg = entry.get("message", {})
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content", "")
        if isinstance(content, str):
            text = content.strip()
        elif isinstance(content, list):
            text = "".join(
                p.get("text", "")
                for p in content
                if isinstance(p, dict) and p.get("type") == "text"
            ).strip()
        else:
            text = ""
        if text:
            messages.append(text[:200] + ("..." if len(text) > 200 else ""))
    return messages


_ARCHIVED_SKILL_PREFIXES = (
    f"{_ARCHIVED_SKILL_SNAPSHOT_DIR}/",
    "workspace/.agents/skills/",
)


def _archived_skill_relative_path(rel: str) -> str | None:
    """返回归档条目在技能根目录下的相对路径；不是技能文件则返回 None。"""
    for marker in _ARCHIVED_SKILL_PREFIXES:
        index = rel.find(marker)
        if index >= 0:
            return rel[index + len(marker) :].rsplit("/SKILL.md", 1)[0]
    return None


def _extract_skills_from_zip(zf: zipfile.ZipFile, prefix: str) -> list[dict[str, str]]:
    skills: list[dict[str, str]] = []
    seen_paths: set[str] = set()
    for name in zf.namelist():
        rel = _zip_rel(name, prefix)
        if not rel.endswith("SKILL.md"):
            continue
        skill_path = _archived_skill_relative_path(rel)
        if skill_path is None:
            continue
        if rel in seen_paths:
            continue
        seen_paths.add(rel)
        try:
            raw = zf.read(name).decode("utf-8", errors="replace")
        except Exception:
            continue
        match = _SKILL_FRONTMATTER_RE.match(raw)
        if not match:
            continue
        skill_name = ""
        skill_desc = ""
        for fm_line in match.group(1).splitlines():
            if fm_line.startswith("name:"):
                skill_name = fm_line[5:].strip()
            elif fm_line.startswith("description:"):
                skill_desc = fm_line[12:].strip()
        if skill_name:
            skills.append(
                {
                    "name": skill_name,
                    "description": skill_desc[:200] if skill_desc else "",
                    "path": skill_path,
                }
            )
    return skills
