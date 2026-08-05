"""Materialize Session runtime assets on a desktop daemon."""

from __future__ import annotations

import asyncio
import base64
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from blade_agent.host.sandbox.daemon_provider import daemon_native_path

from ._agent_board_runtime_binding import (
    ProjectRuntime,
    daemon_request,
)
from ._session_daemon_files import daemon_rpc_file_size_limit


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
) -> None:
    await _remove_directory_if_present(runtime, target)
    await daemon_request(
        runtime,
        "create_directory",
        {"path": target, "exclusive": True},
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
            raise HTTPException(
                413,
                f"Session 运行资产中的 {relative.as_posix()} "
                f"超过 daemon 单文件 {limit // (1024 * 1024)} MB 限制",
            )
        content = await asyncio.to_thread(path.read_bytes)
        await daemon_request(
            runtime,
            "write_file",
            {
                "path": native_path,
                "content_base64": base64.b64encode(content).decode("ascii"),
            },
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
    )


async def materialize_daemon_session_assets(
    engine: Any,
    session_id: str,
    runtime: ProjectRuntime,
) -> None:
    """Copy skills and optional Solution init assets before the first prompt."""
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
    except Exception:
        for target in (solution_target, skill_target):
            if target is None:
                continue
            try:
                await _remove_directory_if_present(runtime, target)
            except Exception:
                pass
        raise
