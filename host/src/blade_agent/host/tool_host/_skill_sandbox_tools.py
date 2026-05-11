"""Sandbox helpers for skill tool discovery and invocation."""

from __future__ import annotations

import hashlib
import json
import logging
import shlex
import shutil
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from blade_agent.core.runtime.types import ToolSpec

from .file_ops import scrub_host_path

if TYPE_CHECKING:
    from ..execution.local import LocalExecutionRuntime
    from ..skills import SkillMeta

logger = logging.getLogger(__name__)


def scrub_sandbox_error(
    message: str,
    session_workspace: Path,
    rt: LocalExecutionRuntime | None,
) -> str:
    if rt is None or not rt.sandbox.supports_deps_install():
        return message
    return scrub_host_path(message, str(session_workspace), True)


def deps_cache_key(
    source_root: str,
    skill_dir: Path,
    requirements_path: Path,
    pyproject_path: Path,
) -> str:
    """Generate a cache key that includes dependency manifest content hash."""
    h = hashlib.md5()
    h.update(f"{source_root}:{skill_dir.resolve()}".encode())
    for dep_file in (requirements_path, pyproject_path):
        if dep_file.exists():
            h.update(dep_file.read_bytes())
    return f"{source_root}:{skill_dir.name}:{h.hexdigest()[:12]}"


async def install_skill_deps(
    meta: SkillMeta,
    skill_dir: Path,
    rt: LocalExecutionRuntime | None,
) -> None:
    """Docker 模式下，在 skill 执行前安装依赖。"""
    if rt is None:
        return
    sandbox = rt.sandbox
    if not sandbox.supports_deps_install():
        return

    source_root, container_skill_dir = rt.container_skill_location(skill_dir)
    requirements_path = skill_dir / "requirements.txt"
    pyproject_path = skill_dir / "pyproject.toml"
    cache_key = deps_cache_key(source_root, skill_dir, requirements_path, pyproject_path)

    kwargs: dict[str, Any] = {
        "cache_key": cache_key,
        "sandbox_type": meta.sandbox_type,
    }
    if requirements_path.exists():
        kwargs["requirements_path"] = f"{container_skill_dir}/requirements.txt"
    if pyproject_path.exists():
        kwargs["pyproject_path"] = f"{container_skill_dir}/pyproject.toml"
    if "requirements_path" not in kwargs and "pyproject_path" not in kwargs:
        return

    logger.debug(
        "安装 skill 依赖: skill=%s, sandbox_type=%s, cache_key=%s",
        meta.skill_id, meta.sandbox_type, cache_key,
    )
    await sandbox.install_requirements(**kwargs)


async def list_tools_via_sandbox(
    meta: SkillMeta,
    skill_dir: Path,
    rt: LocalExecutionRuntime | None,
) -> list[ToolSpec]:
    """Docker 模式下通过 runner describe action 在容器内获取 tool schemas。"""
    if rt is None or not rt.sandbox.supports_deps_install():
        raise RuntimeError("当前运行环境不支持沙盒读取工具定义")

    sandbox = rt.sandbox
    workspace_root = rt.workspace_root
    container_session_dir = sandbox.container_session_dir
    _, container_skill_dir = rt.container_skill_location(skill_dir)
    container_tool_path = rt.container_tool_path(skill_dir)

    try:
        await install_skill_deps(meta, skill_dir, rt)
    except Exception as exc:
        raise RuntimeError(f"技能依赖安装失败: {exc}") from exc

    runner_dir = workspace_root / ".agent" / "runner"
    runner_dir.mkdir(parents=True, exist_ok=True)
    host_runner = Path(__file__).parent.parent / "execution" / "langchain_runner.py"
    dest_runner = runner_dir / "langchain_runner.py"
    shutil.copy2(host_runner, dest_runner)

    safe_name = skill_dir.name.replace(" ", "_")
    request_name = f"{safe_name}-describe-{uuid.uuid4().hex[:8]}.json"
    request_path = runner_dir / request_name
    request_path.write_text(
        json.dumps({
            "action": "describe",
            "tool_path": container_tool_path,
            "tool_name": "",
            "arguments": {},
            "injections": {},
        }, ensure_ascii=False),
        encoding="utf-8",
    )
    result_path = Path(f"{request_path}.result.json")

    container_runner = f"{container_session_dir}/.agent/runner/langchain_runner.py"
    container_request = f"{container_session_dir}/.agent/runner/{request_name}"

    try:
        exec_result = await sandbox.execute(
            f"python3 {shlex.quote(container_runner)} {shlex.quote(container_request)}",
            cwd=".",
            timeout=60,
            sandbox_type=meta.sandbox_type,
        )
        if not result_path.exists():
            detail = exec_result.output.strip()
            if detail:
                raise RuntimeError(f"沙盒未生成工具定义结果: {detail}")
            raise RuntimeError("沙盒未生成工具定义结果")
        payload = json.loads(result_path.read_text(encoding="utf-8"))
        if exec_result.exit_code != 0:
            raise RuntimeError(payload.get("error") or exec_result.output or "沙盒执行失败")
        if payload.get("status") != "ok":
            raise RuntimeError(payload.get("error") or "沙盒读取工具定义失败")
        return [
            ToolSpec(
                name=t["name"],
                display_name=t.get("display_name") or t["name"],
                description=t.get("description", ""),
                parameters=t.get("args_schema", {}),
            )
            for t in payload.get("tools", [])
        ]
    except RuntimeError:
        raise
    except Exception as exc:
        raise RuntimeError(f"沙盒执行失败: {exc}") from exc
    finally:
        for p in (request_path, result_path):
            try:
                p.unlink()
            except FileNotFoundError:
                pass
