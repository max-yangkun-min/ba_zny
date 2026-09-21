"""Materialize Session runtime assets on a desktop daemon."""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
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


def _marker_plugin_skill_names(skill_root: Path) -> set[str]:
    """Legacy marker lookup for callers without a ResourceRuntime.

    The Engine path below always uses the server-owned publication inventory;
    this fallback exists only for small embedders and old unit-test doubles.
    """
    if not skill_root.is_dir():
        return set()
    return {
        child.name
        for child in skill_root.iterdir()
        if child.is_dir() and any(child.rglob(".plugin-owner"))
    }


def _trusted_plugin_skill_names(engine: Any, session_id: str, skill_root: Path) -> set[str]:
    """Return plugin namespaces from server-owned metadata.

    ``skills/`` is sandbox-visible and may be edited by the agent, so its
    marker files are not an ownership boundary.  ResourceRuntime's metadata
    root is host-only and is the authoritative source for daemon exclusion.
    """
    resources = getattr(engine, "resources", None)
    resolver = getattr(resources, "plugin_skill_names", None)
    if callable(resolver):
        resolved = resolver(session_id)
        if isinstance(resolved, (set, frozenset, list, tuple)):
            return {name for name in resolved if isinstance(name, str)}
        return set()
    return _marker_plugin_skill_names(skill_root)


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
    *,
    excluded_top_levels: set[str] | frozenset[str] = frozenset(),
    replace_existing: bool = False,
) -> None:
    if replace_existing:
        await _remove_directory_if_present(runtime, target)
    await daemon_request(
        runtime,
        "create_directory",
        {"path": target, "exclusive": False},
    )
    limit = daemon_rpc_file_size_limit()
    # 整棵树的遍历和 stat 先在线程里走完，循环体里只剩 await（#2055）。
    entries = await asyncio.to_thread(
        _plan_directory_entries, source, target, excluded_top_levels, limit
    )
    for entry in entries:
        if entry.is_dir:
            await daemon_request(
                runtime,
                "create_directory",
                {"path": entry.native_path, "exclusive": False},
            )
            continue
        content = await asyncio.to_thread(entry.path.read_bytes)
        await daemon_request(
            runtime,
            "write_file",
            {
                "path": entry.native_path,
                "content_base64": base64.b64encode(content).decode("ascii"),
                "exclusive": not replace_existing,
                "mode": entry.mode,
            },
        )


@dataclass(frozen=True, slots=True)
class _DirectoryEntry:
    path: Path
    native_path: str
    is_dir: bool
    mode: int


def _plan_directory_entries(
    source: Path,
    target: str,
    excluded_top_levels: set[str] | frozenset[str],
    limit: int,
) -> list[_DirectoryEntry]:
    """遍历整棵树并一次性取齐每个条目的元信息。

    原来这段和 ``daemon_request`` 交织在一个 async 循环里：``rglob`` 走全树、
    每个文件还 ``stat`` 两次（一次取 size、一次取 mode），全压在事件循环上。
    体积上限在这里就判，免得把超限文件读进内存再失败。
    """
    entries: list[_DirectoryEntry] = []
    for path in sorted(source.rglob("*")):
        relative = path.relative_to(source)
        if relative.parts and relative.parts[0] in excluded_top_levels:
            continue
        if path.is_symlink() or "__pycache__" in path.parts:
            continue
        native_path = daemon_native_path(target, *relative.parts)
        if path.is_dir():
            entries.append(
                _DirectoryEntry(path=path, native_path=native_path, is_dir=True, mode=0)
            )
            continue
        stat = path.stat()
        if stat.st_size > limit:
            raise DaemonAssetTooLargeError(
                f"Session 运行资产中的 {relative.as_posix()} "
                f"超过 daemon 单文件 {limit // (1024 * 1024)} MB 限制"
            )
        entries.append(
            _DirectoryEntry(
                path=path,
                native_path=native_path,
                is_dir=False,
                mode=stat.st_mode & 0o111,
            )
        )
    return entries


async def sync_session_skills_to_daemon(engine: Any, session_id: str) -> None:
    """把会话 skill_root 增量同步到绑定的 daemon（供 SkillUseService 安装/使用后调用）。

    非 daemon 会话为无副作用空操作（沙盒沿用容器内同步）。目标路径与建会话时
    ``materialize_daemon_session_assets`` 及 ``_session_skill_display_root`` 一致，
    确保智能体本次就能读取服务端刚登记的技能。失败向上抛，由
    ``SkillUseService._sync_materialized_skills`` 包成 ``SkillExecutionError``。
    """
    # 延迟导入，避免与 deps 的模块级循环
    from ..deps import get_session_runtime_index

    index = get_session_runtime_index()
    binding = index.get_including_closed(session_id)
    if binding is None or not is_daemon_backed(binding.runtime_type) or not binding.daemon_id:
        return
    if getattr(binding, "runtime_state", "active") != "active":
        raise RuntimeError("会话正在关闭或已删除")
    info = engine.session_manager.index.get(session_id)
    user_id = getattr(info, "user_id", None)
    if not user_id:
        return
    runtime = _daemon_runtime(user_id, binding.daemon_id)
    runtime = await scope_daemon_session(runtime, session_id)
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    # Resource projections are marked inside their top-level namespace with
    # `.plugin-owner`. Keep ordinary/session skills eligible for the existing
    # daemon mirror, but never publish plugin-owned MCP files to daemon.
    plugin_names = _trusted_plugin_skill_names(engine, session_id, skill_root)
    target = daemon_native_path(runtime.home_path, ".blade", "runtime", session_id, "skills")
    # A previous ordinary/session Skill may have occupied the same namespace
    # before the plugin was activated.  Full-tree exclusion alone would leave
    # that old MCP file executable on daemon; remove only reserved namespaces.
    for plugin_name in sorted(plugin_names):
        await _remove_directory_if_present(
            runtime,
            daemon_native_path(target, plugin_name),
        )
    if plugin_names:
        await _sync_directory(runtime, skill_root, target, excluded_top_levels=plugin_names)
    else:
        await _sync_directory(runtime, skill_root, target)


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
    skill_root = engine.session_manager.sandbox_skill_root(session_id)
    try:
        # Built-in Solution access may atomically upgrade the server-side Skill
        # snapshot. Complete that blocking mutation before copying the tree.
        solution = await asyncio.to_thread(engine.get_session_solution, session_id)
        plugin_names = _trusted_plugin_skill_names(engine, session_id, skill_root)
        for plugin_name in sorted(plugin_names):
            await _remove_directory_if_present(
                runtime,
                daemon_native_path(skill_target, plugin_name),
            )
        await _sync_directory(
            runtime,
            skill_root,
            skill_target,
            excluded_top_levels=plugin_names,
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
        for target in (solution_target, skill_target):
            if target is None:
                continue
            try:
                await _remove_directory_if_present(runtime, target)
            except Exception:
                pass
        # 请求上下文：保持原有 413 行为
        if isinstance(exc, DaemonAssetTooLargeError):
            raise HTTPException(413, str(exc)) from exc
        raise
