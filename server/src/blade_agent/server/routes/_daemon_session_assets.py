"""Materialize Session runtime assets on a desktop daemon."""

from __future__ import annotations

import asyncio
import base64
import os
import stat
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from blade_agent.host.sandbox.daemon_provider import daemon_native_path
from blade_agent.host.sessions import is_daemon_backed

from ._agent_board_runtime_binding import (
    ProjectRuntime,
    _daemon_runtime,
    daemon_request,
    scope_daemon_session,
)
from ._session_daemon_files import daemon_rpc_file_size_limit


class DaemonAssetTooLargeError(Exception):
    """单个运行资产文件超过 daemon RPC 大小上限。

    ``_sync_directory`` 抛出的领域异常，不绑定 HTTP。请求上下文的调用方
    （如 ``materialize_daemon_session_assets``）自行映射为 413；provisioning
    与 skill-sync 等非请求上下文按各自语义处理。
    """


def _read_regular_file_no_follow(root: Path, relative: Path, max_bytes: int) -> tuple[bytes, int]:
    """Read one plugin file through no-follow descriptors rooted at ``root``."""
    parts = relative.parts
    if not parts or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("插件文件路径无效")
    directory_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    descriptors: list[int] = []
    file_descriptor: int | None = None
    try:
        # Opening ``root`` by its absolute pathname would still follow a
        # replaced ancestor. Walk from the filesystem anchor so no descriptor
        # in the package path is reached through a symlink.
        root = root.absolute()
        if not root.is_absolute():
            raise ValueError("插件根目录必须是绝对路径")
        descriptors.append(os.open(root.anchor, directory_flags))
        for part in root.parts[1:]:
            descriptors.append(os.open(part, directory_flags, dir_fd=descriptors[-1]))
        for part in parts[:-1]:
            descriptors.append(os.open(part, directory_flags, dir_fd=descriptors[-1]))
        file_descriptor = os.open(
            parts[-1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=descriptors[-1]
        )
        info = os.fstat(file_descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("插件文件不是普通文件")
        if info.st_size > max_bytes:
            raise DaemonAssetTooLargeError("插件文件超过 daemon 单文件传输上限")
        chunks: list[bytes] = []
        remaining = max_bytes + 1
        while remaining:
            chunk = os.read(file_descriptor, min(64 * 1024, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        content = b"".join(chunks)
        if len(content) > max_bytes:
            raise DaemonAssetTooLargeError("插件文件超过 daemon 单文件传输上限")
        return content, stat.S_IMODE(info.st_mode)
    finally:
        if file_descriptor is not None:
            os.close(file_descriptor)
        for descriptor in reversed(descriptors):
            os.close(descriptor)


async def _remove_directory_if_present(
    runtime: ProjectRuntime,
    path: str,
) -> None:
    info = await daemon_request(runtime, "path_info", {"path": path})
    if isinstance(info, dict) and info.get("exists"):
        await daemon_request(runtime, "remove_directory", {"path": path})


async def _sync_directory(
    runtime: ProjectRuntime,
    source: Path,
    target: str,
    *, replace_existing: bool = False,
) -> None:
    if replace_existing:
        await _remove_directory_if_present(runtime, target)
    await daemon_request(
        runtime,
        "create_directory",
        {"path": target, "exclusive": False},
    )
    limit = daemon_rpc_file_size_limit()
    for path in sorted(source.rglob("*")):
        if path.is_symlink() or "__pycache__" in path.parts:
            continue
        relative = path.relative_to(source)
        native_path = daemon_native_path(target, *relative.parts)
        if path.is_dir():
            await daemon_request(
                runtime,
                "create_directory",
                {"path": native_path, "exclusive": False},
            )
            continue
        size = path.stat().st_size
        if size > limit:
            raise DaemonAssetTooLargeError(
                f"Session 运行资产中的 {relative.as_posix()} "
                f"超过 daemon 单文件 {limit // (1024 * 1024)} MB 限制"
            )
        content = await asyncio.to_thread(path.read_bytes)
        await daemon_request(
            runtime,
            "write_file",
            {
                "path": native_path,
                "content_base64": base64.b64encode(content).decode("ascii"),
                "exclusive": not replace_existing,
                "mode": path.stat().st_mode & 0o111,
            },
        )


async def sync_session_skills_to_daemon(engine: Any, session_id: str) -> None:
    """把会话 skill_root 增量同步到绑定的 daemon（供 SkillUseService 安装/使用后调用）。

    非 daemon 会话为无副作用空操作（沙盒沿用容器内同步）。目标路径与建会话时
    ``materialize_daemon_session_assets`` 及 ``_session_skill_display_root`` 一致，
    确保智能体本次就能读取服务端刚登记的技能。失败向上抛，由
    ``SkillUseService._sync_materialized_skills`` 包成 ``SkillExecutionError``。
    """
    # 延迟导入，避免与 deps 的模块级循环
    from ..deps import get_session_runtime_index

    binding = get_session_runtime_index().get_including_closed(session_id)
    if binding is None or not is_daemon_backed(binding.runtime_type) or not binding.daemon_id:
        return
    if binding.runtime_state != "active":
        raise RuntimeError("会话正在关闭或已删除")
    info = engine.session_manager.index.get(session_id)
    user_id = getattr(info, "user_id", None)
    if not user_id:
        return
    runtime = _daemon_runtime(user_id, binding.daemon_id)
    runtime = await scope_daemon_session(runtime, session_id)
    await _sync_directory(
        runtime,
        engine.session_manager.sandbox_skill_root(session_id),
        daemon_native_path(
            runtime.home_path, ".blade", "runtime", session_id, "skills"
        ),
    )


async def sync_daemon_session_skill(
    runtime: ProjectRuntime,
    session_id: str,
    skill_root: Path,
    skill_dir: Path,
) -> None:
    """Copy one newly uploaded Skill to an already-materialized daemon session.

    目标目录必须与建会话时 ``materialize_daemon_session_assets()`` 铺设的技能根
    一致，否则智能体在 daemon 上找不到服务端已经登记的技能。
    """
    runtime = await scope_daemon_session(runtime, session_id)
    await _sync_directory(
        runtime,
        skill_dir,
        daemon_native_path(
            runtime.home_path,
            ".blade",
            "runtime",
            session_id,
            "skills",
            *skill_dir.relative_to(skill_root).parts,
        ),
        replace_existing=True,
    )


async def materialize_daemon_session_assets(
    engine: Any,
    session_id: str,
    runtime: ProjectRuntime,
) -> None:
    """Copy skills and optional Solution init assets before the first prompt."""
    runtime = await scope_daemon_session(runtime, session_id)
    skill_target = daemon_native_path(
        runtime.home_path,
        ".blade",
        "runtime",
        session_id,
        "skills",
    )
    solution_target: str | None = None
    try:
        # Built-in Solution access may atomically upgrade the server-side Skill
        # snapshot. Complete that blocking mutation before copying the tree.
        solution = await asyncio.to_thread(engine.get_session_solution, session_id)
        await _sync_directory(
            runtime,
            engine.session_manager.sandbox_skill_root(session_id),
            skill_target,
        )
        if solution is not None:
            role = solution.role(
                engine.session_manager.index.get(session_id).biz_role_id
            )
            init_script = role.setup_dir / "init" / "run.sh"
            if init_script.is_file():
                solution_target = daemon_native_path(
                    runtime.home_path,
                    ".blade",
                    "runtime",
                    session_id,
                    "solution",
                )
                await _sync_directory(
                    runtime,
                    Path(solution.source_dir),
                    solution_target,
                )
        await engine.run_deferred_solution_init(session_id)
    except Exception as exc:
        # Atomic create-only writes leave earlier assets intact. Successful
        # files can be reused by a retry; never clear an existing runtime tree.
        # 请求上下文：保持原有 413 行为
        if isinstance(exc, DaemonAssetTooLargeError):
            raise HTTPException(413, str(exc)) from exc
        raise


async def prepare_plugin_on_daemon(
    engine: Any, session_id: str, plugin: str, package: Path
) -> None:
    """Copy a newly selected plugin without replacing existing daemon files."""
    import hashlib
    import json
    import uuid

    from blade_agent.host.resources.plugin_mcp_runtime import runtime_command, runtime_python
    from blade_agent.host.resources.limits import LIMITS

    from ..deps import get_session_runtime_index

    binding = get_session_runtime_index().get(session_id)
    if binding is None or not is_daemon_backed(binding.runtime_type) or not binding.daemon_id:
        return
    info = engine.session_manager.index.get(session_id)
    if info is None or not info.user_id:
        raise ValueError("会话归属不可用")
    runtime = _daemon_runtime(info.user_id, binding.daemon_id)
    session_root = daemon_native_path(runtime.home_path, ".blade", "runtime", session_id)
    target = daemon_native_path(session_root, "plugins", plugin)
    marker = daemon_native_path(session_root, "mcp-prepared", hashlib.sha256(plugin.encode()).hexdigest())
    ready = await daemon_request(runtime, "path_info", {"path": marker})
    if isinstance(ready, dict) and ready.get("exists"):
        return
    stage = daemon_native_path(session_root, ".mcp-stage-" + uuid.uuid4().hex)
    files = []
    directories = []
    limit = daemon_rpc_file_size_limit()
    root = package.resolve()
    total = 0
    count = 0
    try:
        for path in package.rglob("*"):
            count += 1
            if count > LIMITS.files_per_package:
                raise DaemonAssetTooLargeError("插件超过文件数量或总大小上限")
            # Archive extraction rejects links; reject user-modified links too.
            # The no-follow read below binds containment and contents to the
            # same descriptors instead of checking a path then reopening it.
            if path.is_symlink():
                raise ValueError("插件文件不允许符号链接")
            path.resolve().relative_to(root)
            relative = path.relative_to(package).as_posix()
            if path.is_dir():
                directories.append(relative)
                continue
            if not path.is_file():
                continue
            content, mode = await asyncio.to_thread(
                _read_regular_file_no_follow,
                package,
                path.relative_to(package),
                min(limit, LIMITS.unpacked_bytes - total),
            )
            if total + len(content) > LIMITS.unpacked_bytes:
                raise DaemonAssetTooLargeError("插件超过文件数量或总大小上限")
            total += len(content)
            await daemon_request(runtime, "write_file", {
                "path": daemon_native_path(stage, "package", *path.relative_to(package).parts),
                "content_base64": base64.b64encode(content).decode("ascii"),
            })
            files.append([relative, mode])
        # Publish complete files with hard links. Existing user content wins even
        # when it appears between inspection and publication; no remove/overwrite.
        descriptor = json.dumps([session_root, daemon_native_path(stage, "package"), target, marker, directories, files])
        script = '''import json, os, stat
from pathlib import Path
boundary, stage, target, marker, directories, files = json.loads(DESCRIPTOR)
boundary = Path(boundary).absolute()
if os.name == "nt":
    # CPython on Windows does not support dir_fd for os.open. Do not silently
    # downgrade this untrusted publication to pathname operations.
    raise ValueError("Windows daemon 暂不支持安全插件发布")
directory_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)

def open_absolute_directory(path):
    path = Path(path).absolute()
    descriptor = os.open(path.anchor, directory_flags)
    try:
        for part in path.parts[1:]:
            child = os.open(part, directory_flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise

def parts_under_boundary(path):
    parts = Path(path).relative_to(boundary).parts
    if not parts or any(part in {"", ".", ".."} for part in parts):
        raise ValueError("插件发布路径无效")
    return parts

boundary_fd = open_absolute_directory(boundary)

def open_descendant(base_fd, parts, create=False):
    descriptor = os.dup(base_fd)
    try:
        for part in parts:
            try:
                child = os.open(part, directory_flags, dir_fd=descriptor)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, 0o755, dir_fd=descriptor)
                child = os.open(part, directory_flags, dir_fd=descriptor)
            except OSError as exc:
                raise ValueError("插件发布目录不允许符号链接或非目录") from exc
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise

try:
    root_fd = None
    root_fd = open_descendant(boundary_fd, parts_under_boundary(target), create=True)
    for relative in directories:
        descriptor = open_descendant(root_fd, Path(relative).parts, create=True)
        os.close(descriptor)
    for relative, mode in files:
        parts = Path(relative).parts
        parent_fd = open_descendant(root_fd, parts[:-1], create=True)
        try:
            src = Path(stage) / relative
            os.chmod(src, mode & 0o777)
            try:
                os.link(src, parts[-1], dst_dir_fd=parent_fd, follow_symlinks=False)
            except FileExistsError:
                pass
        finally:
            os.close(parent_fd)
    marker_parts = parts_under_boundary(marker)
    marker_parent = open_descendant(boundary_fd, marker_parts[:-1], create=True)
    try:
        try:
            marker_fd = os.open(
                marker_parts[-1],
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0),
                0o600,
                dir_fd=marker_parent,
            )
        except FileExistsError:
            marker_fd = os.open(
                marker_parts[-1], os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0), dir_fd=marker_parent
            )
            if not stat.S_ISREG(os.fstat(marker_fd).st_mode):
                raise ValueError("插件准备标记不是普通文件")
        os.close(marker_fd)
    finally:
        os.close(marker_parent)
finally:
    if root_fd is not None:
        os.close(root_fd)
    os.close(boundary_fd)
'''.replace("DESCRIPTOR", repr(descriptor), 1)
        publisher = daemon_native_path(stage, ".publish.py")
        await daemon_request(runtime, "write_file", {
            "path": publisher,
            "content_base64": base64.b64encode(script.encode("utf-8")).decode("ascii"),
        })
        execution = engine._instruction_runtime_for_session(session_id)
        result = await execution.run_command(runtime_command(session_root, [runtime_python(session_root), publisher]), timeout=75)
        if result.exit_code != 0 or result.timed_out:
            raise ValueError("插件文件准备失败")
    finally:
        # Only the private upload stage is temporary; never remove plugin files.
        try:
            await _remove_directory_if_present(runtime, stage)
        except Exception:
            pass
