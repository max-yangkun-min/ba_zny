"""Session-scoped skill CLI backend service."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shlex
import shutil
import uuid
from collections.abc import Awaitable, Callable
from itertools import islice
from pathlib import Path
from typing import Any
from xml.sax.saxutils import quoteattr

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.execution import EnvResolver, SkillRunner
from blade_agent.core.runtime.types import ToolCallContext, ToolResult

from ..memory import MemoryStore
from ..sandbox.daemon_provider import DaemonSandboxProvider
from ..sandbox.sandbox_service_provider import SandboxServiceProvider
from ..tool_host.langchain import LangChainToolAdapter
from ..tool_host._skill_sandbox_tools import install_skill_deps, scrub_sandbox_error
from ..tool_host.skill import (
    AmbiguousSkillNameError,
    PathResolver,
    RuntimeResolver,
    SkillKernel,
    _is_validation_error,
)
from . import SkillMeta, SkillRegistry
from ..paths import session_workspace_display_path
from .mcp_runtime import build_mcp_runtime, ensure_local_mcp_executable
from .path_display import session_skill_display_path
from .registry import _matches_query
from .tools_ast import summarize_skill_tools, summarize_tools_entry

logger = logging.getLogger(__name__)

_RESULT_INLINE_LIMIT = 10 * 1024
_SKILL_RESULTS_CACHE_REL = ".blade/skill_results"
_REGISTRY_TOKEN_UNSET = object()
_SKILL_TREE_MAX_DEPTH = 2
_SKILL_TREE_MAX_ENTRIES = 200
_SKILL_TREE_MAX_CHARS = 20_000
_XML_TEXT_ESCAPES = {"&": "&amp;", "<": "&lt;", ">": "&gt;"}

# 容器技能读取 .py 时的文件分隔标记，几乎不会和真实源码冲突。
_PYFILE_MARKER = "===BLADE_PYFILE:"


async def _read_container_py_files(
    exec_fn: Callable[[str], Any], skill_dir: Path
) -> dict[str, str]:
    """一次 exec 把容器内技能目录下所有 .py 文件读回来。

    返回 ``相对技能根的 POSIX 路径 -> 源码``，供 summarize_tools_entry 跟随
    re-export。任何失败都返回空 dict（best-effort，不阻断 use）。
    """
    quoted = shlex.quote(str(skill_dir))
    script = (
        f"cd {quoted} 2>/dev/null && "
        'find . -name "*.py" -type f -print0 2>/dev/null | '
        'while IFS= read -r -d "" f; do '
        f'printf "\\n{_PYFILE_MARKER}%s===\\n" "${{f#./}}"; '
        'cat "$f"; done'
    )
    try:
        exit_code, output = await exec_fn(script)
    except Exception:
        logger.debug("read container py files failed", exc_info=True)
        return {}
    if exit_code != 0 or not output:
        return {}
    files: dict[str, str] = {}
    for chunk in output.split(_PYFILE_MARKER)[1:]:
        header, sep, body = chunk.partition("===\n")
        if not sep:
            continue
        rel = header.strip()
        if rel:
            files[rel] = body
    return files


class SkillUseError(Exception):
    status_code = 400


class SkillNotFoundError(SkillUseError):
    status_code = 404

    def __init__(self, skill: str, available_skills: list[str]) -> None:
        self.skill = skill
        self.available_skills = available_skills
        super().__init__(skill)


class SkillAmbiguousError(SkillUseError):
    status_code = 200

    def __init__(self, candidates: list[dict[str, str]]) -> None:
        self.candidates = candidates
        super().__init__("ambiguous skill")


class SkillArgumentError(SkillUseError):
    status_code = 422

    def __init__(self, message: str, schema: dict[str, Any] | None = None) -> None:
        self.message = message
        self.schema = schema or {}
        super().__init__(message)


class SkillExecutionError(SkillUseError):
    status_code = 500

    def __init__(self, message: str) -> None:
        self.message = message
        super().__init__(message)


class SkillMcpUnsupportedRuntimeError(SkillUseError):
    """Plugin MCP is only available in a session sandbox."""

    status_code = 409
    message = "plugin_mcp_unsupported_runtime"

    def __init__(self) -> None:
        super().__init__(self.message)


class SkillNotInstalledError(SkillUseError):
    """模型点名用一个未安装(未 star)的市场 skill：registry 回「未安装」占位，download
    短路不落盘，抛此异常 → 各 dispatcher 的 ``except SkillUseError`` 统一转成提示，
    引导去能力中心安装。继承 SkillUseError 让所有调用点(含 REST)自动处理。"""

    status_code = 403

    def __init__(self, skill: str) -> None:
        self.skill = skill
        self.message = (
            f"Skill '{skill}' 尚未安装。请先执行 "
            f"`blade hub skill install {skill}`，再执行 "
            f"`blade hub skill use {skill}`。"
        )
        super().__init__(self.message)


def _spill_skill_result(result_path: Path, encoded: str) -> None:
    """把超长技能结果写到会话缓存目录（同步，调用方负责开线程）。"""
    result_path.parent.mkdir(parents=True, exist_ok=True)
    result_path.write_text(encoded, encoding="utf-8")


def _host_skill_directory_tree(skill_dir: Path, display_dir: str) -> str:
    """Render the visible skill files without following links out of the skill."""
    lines = [display_dir]
    remaining = _SKILL_TREE_MAX_ENTRIES
    truncated = False

    def walk(directory: Path, prefix: str, depth: int) -> None:
        nonlocal remaining, truncated
        if depth >= _SKILL_TREE_MAX_DEPTH:
            return
        with os.scandir(directory) as entries:
            sampled = list(islice(entries, remaining + 1))
        children = sorted(
            (entry for entry in sampled if not entry.name.startswith(".")),
            key=lambda entry: entry.name.lower(),
        )
        if len(sampled) > remaining:
            children = children[:remaining]
            truncated = True
        for index, entry in enumerate(children):
            if remaining == 0:
                truncated = True
                return
            remaining -= 1
            last = index == len(children) - 1
            lines.append(f"{prefix}{'└──' if last else '├──'} {entry.name}")
            if entry.is_dir(follow_symlinks=False):
                walk(Path(entry.path), prefix + ("    " if last else "│   "), depth + 1)
            if remaining == 0:
                if index < len(children) - 1:
                    truncated = True
                return

    walk(skill_dir, "", 0)
    if truncated:
        lines.append("... (目录树已截断)")
    return "\n".join(lines)


def _skill_tree_xml(display_dir: str, output: str) -> str:
    command = shlex.join(["tree", "-L", str(_SKILL_TREE_MAX_DEPTH), display_dir])
    prefix = f"<command_result command={quoteattr(command)}>\n"
    suffix = "\n</command_result>"
    marker = "\n... (目录树已截断)"
    budget = _SKILL_TREE_MAX_CHARS - len(prefix) - len(suffix) - len(marker)
    escaped_output: list[str] = []
    used = 0
    for char in output:
        escaped_char = _XML_TEXT_ESCAPES.get(char, char)
        if used + len(escaped_char) > budget:
            escaped_output.append(marker)
            break
        escaped_output.append(escaped_char)
        used += len(escaped_char)
    return prefix + "".join(escaped_output) + suffix


class SkillUseService:
    def __init__(
        self,
        skill_registry: SkillRegistry,
        skill_runner: SkillRunner,
        *,
        runtime_resolver: RuntimeResolver | None = None,
        session_workspace_resolver: PathResolver | None = None,
        session_skill_root_resolver: PathResolver | None = None,
        session_skill_display_root_resolver: Callable[[str], str] | None = None,
        adapter_cls: type[LangChainToolAdapter] = LangChainToolAdapter,
        memory_store: MemoryStore | None = None,
        user_id_resolver: Callable[[str], str | None] | None = None,
        memory_enabled_resolver: Callable[[str], bool] | None = None,
        registry_token_resolver: Callable[[str], str | None] | None = None,
        registry_allowed_resolver: Callable[[str], bool] | None = None,
        env_resolver: EnvResolver | None = None,
        event_handler_resolver: Callable[[str], EventHandler | None] | None = None,
        builtin_skills: list[SkillMeta] | None = None,
        builtin_skills_resolver: Callable[[str], list[SkillMeta]] | None = None,
        session_skill_sync: Callable[[str], Awaitable[None]] | None = None,
        session_skill_mutation: (
            Callable[[str, Callable[[], Any]], Awaitable[Any]] | None
        ) = None,
        hook_runner_resolver: Callable[[str, str], Any] | None = None,
    ) -> None:
        self._kernel = SkillKernel(
            skill_registry,
            skill_runner,
            runtime_resolver=runtime_resolver,
            session_workspace_resolver=session_workspace_resolver,
            session_skill_root_resolver=session_skill_root_resolver,
            adapter_cls=adapter_cls,
            memory_store=memory_store,
            user_id_resolver=user_id_resolver,
            memory_enabled_resolver=memory_enabled_resolver,
            registry_token_resolver=registry_token_resolver,
            env_resolver=env_resolver,
            builtin_skills=builtin_skills,
            hook_runner_resolver=hook_runner_resolver,
        )
        self._skill_registry = skill_registry
        self._builtin_skills = list(builtin_skills or [])
        self._builtin_skills_resolver = builtin_skills_resolver
        self._registry_allowed_resolver = registry_allowed_resolver
        self._event_handler_resolver = event_handler_resolver
        self._session_skill_sync = session_skill_sync
        self._session_skill_mutation = session_skill_mutation
        self._session_skill_display_root_resolver = session_skill_display_root_resolver

    def _builtin_skills_for(self, session_id: str) -> list[SkillMeta]:
        """该会话实际可用的 builtin skill 集合。

        有 resolver（Engine 按 daemon/sandbox 运行时过滤）就用它，没有（比如
        测试直接构造 SkillUseService 不传）就退回构造时的静态列表——保持向后
        兼容，不强制所有调用方都得传 resolver。
        """
        if self._builtin_skills_resolver is not None:
            return self._builtin_skills_resolver(session_id)
        return self._builtin_skills

    def set_session_skill_sync(
        self,
        sync: Callable[[str], Awaitable[None]] | None,
    ) -> None:
        self._session_skill_sync = sync

    @staticmethod
    def _has_mcp_runtime(meta: SkillMeta) -> bool:
        if getattr(meta, "source_kind", "host") != "host":
            return False
        skill_dir = Path(meta.md_path).parent
        return (
            (skill_dir / "mcp.json").is_file()
            or (skill_dir / "tools.py").is_file()
            or (skill_dir / "tools" / "__init__.py").is_file()
        )

    async def _sync_materialized_skills(
        self,
        session_id: str,
        meta: SkillMeta,
    ) -> None:
        has_mcp_runtime = self._has_mcp_runtime(meta)
        if has_mcp_runtime and not self._plugin_mcp_supported(session_id):
            return
        if has_mcp_runtime:
            try:
                await asyncio.to_thread(
                    ensure_local_mcp_executable, Path(meta.md_path).parent
                )
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                raise SkillExecutionError(f"Skill MCP 入口准备失败：{exc}") from exc
        await self.sync_session_skills(session_id)

    async def sync_session_skills(self, session_id: str) -> None:
        """Publish a materialized tree for Hub, uploads and resource changes."""
        # Document-only Skills remain readable on daemon sessions, so their
        # existing mirror sync stays intact. Plugin MCP is sandbox-only: do not
        # send even its files through the daemon callback before reporting the
        # unsupported runtime.
        try:
            runtime = self._kernel._resolve_runtime(session_id)
            provider = getattr(getattr(runtime, "sandbox", None), "provider", None)
            if isinstance(provider, SandboxServiceProvider):
                # Go tools call BSS directly, so no Python execution follows
                # use/update to publish the newly materialized files for us.
                await provider.sync_session_skills()
            if self._session_skill_sync is not None:
                await self._session_skill_sync(session_id)
        except Exception as exc:
            raise SkillExecutionError(f"同步 Skill 到运行环境失败：{exc}") from exc

    def _plugin_mcp_supported(self, session_id: str) -> bool:
        """Whether plugin MCP may execute through this session's runtime.

        A daemon-backed runtime still implements the generic execution protocol,
        but 2270 deliberately does not make it a plugin execution backend. Keep
        this guard beside the MCP service so legacy REST/stdio adapters cannot
        accidentally bypass the sandbox-only prompt projection.
        """
        if self._kernel._runtime_resolver is None:
            # Lightweight callers/tests without a runtime resolver retain the
            # historical descriptor-only behavior; no command is executed here.
            return True
        try:
            runtime = self._kernel._resolve_runtime(session_id)
        except Exception:
            # A disconnected or expired daemon must fail closed. Do not let a
            # transient runtime lookup error turn into a host-side MCP command.
            return False
        if runtime is None:
            return False
        provider = getattr(getattr(runtime, "sandbox", None), "provider", None)
        return not isinstance(provider, DaemonSandboxProvider)

    async def _mutate_session_skills(
        self,
        session_id: str,
        mutation: Callable[[], Any],
    ) -> Any:
        if self._session_skill_mutation is not None:
            return await self._session_skill_mutation(session_id, mutation)
        return await asyncio.to_thread(mutation)

    async def _resolve_session_skill(
        self,
        session_id: str,
        requested: str,
        session_root: Path,
        context: ToolCallContext,
        registry_token: str | None,
    ) -> tuple[SkillMeta | None, bool]:
        def resolve() -> tuple[SkillMeta | None, bool]:
            registry_allowed = self._is_registry_allowed(session_id)
            builtin_skills = self._builtin_skills_for(session_id)
            if builtin_skills:
                builtin = self._kernel._match_in(requested, builtin_skills)
                if builtin is not None:
                    return builtin, False
            session = self._kernel._match_in(
                requested,
                self._skill_registry.get_session_skills(session_root),
            )
            if session is not None:
                return session, False
            if not registry_allowed:
                return None, False
            meta = self._kernel._resolve_skill(
                requested,
                session_root,
                context,
                registry_allowed=True,
                registry_token=registry_token,
            )
            return meta, meta is not None

        return await self._mutate_session_skills(session_id, resolve)

    def search(
        self,
        session_id: str,
        query: str,
        *,
        limit: int = 10,
        _registry_token: str | None | object = _REGISTRY_TOKEN_UNSET,
    ) -> dict[str, Any]:
        q = query.strip()
        if not q:
            raise SkillArgumentError("q is required")
        context = self._context(session_id)
        session_workspace = self._kernel._session_workspace(context)
        session_skill_root = self._kernel._session_skill_root(
            context, session_workspace
        )
        registry_allowed = self._is_registry_allowed(session_id)
        if _registry_token is _REGISTRY_TOKEN_UNSET:
            registry_token = (
                self._kernel._registry_token_resolver(session_id)
                if self._kernel._registry_token_resolver and registry_allowed
                else None
            )
        elif _registry_token is None or isinstance(_registry_token, str):
            registry_token = _registry_token if registry_allowed else None
        else:
            raise TypeError("_registry_token must be a string or None")
        results = [
            meta
            for meta in self._builtin_skills_for(session_id)
            if _matches_query(
                q,
                meta.skill_id,
                meta.display_name,
                meta._parsed_name,
                meta.description,
            )
        ]
        seen = {meta.skill_id for meta in results}
        results.extend(
            meta
            for meta in self._skill_registry.search(
                q,
                top_k=limit + len(seen),
                session_dir=session_skill_root,
                registry_token=registry_token,
                session_only=not registry_allowed,
            )
            if meta.skill_id not in seen
        )
        payload: dict[str, Any] = {
            "results": [
                {
                    "skill_id": item.skill_id,
                    "display_name": item.display_name,
                    "description": item.description,
                }
                for item in results[:limit]
            ]
        }
        if not registry_allowed:
            payload["hint"] = "当前方案不允许搜索技能商店，只能使用会话内已有的技能。"
        return payload

    def search_hub(
        self, session_id: str, query: str, *, limit: int = 10
    ) -> dict[str, Any]:
        q = query.strip()
        if not q:
            raise SkillArgumentError("q is required")
        if not self._is_registry_allowed(session_id):
            raise SkillArgumentError("当前 Solution 不允许访问 Blade Hub Skill")
        token = (
            self._kernel._registry_token_resolver(session_id)
            if self._kernel._registry_token_resolver is not None
            else None
        )
        results = self._skill_registry.search_hub(
            q,
            top_k=limit,
            registry_token=token,
        )
        return {
            "results": [
                {
                    "skill_id": item.skill_id,
                    "display_name": item.display_name,
                    "description": item.description,
                    "installed": item.installed is True,
                }
                for item in results
            ]
        }

    async def install_hub_skill(self, session_id: str, skill: str) -> dict[str, Any]:
        requested = skill.strip()
        if not requested:
            raise SkillArgumentError("skill is required")
        registry_token = (
            self._kernel._registry_token_resolver(session_id)
            if self._kernel._registry_token_resolver is not None
            else None
        )

        def install() -> None:
            if not self._is_registry_allowed(session_id):
                raise SkillArgumentError("当前 Solution 不允许安装 Blade Hub Skill")
            self._skill_registry.install_hub_skill(
                requested,
                registry_token=registry_token,
            )

        try:
            await self._mutate_session_skills(session_id, install)
        except SkillArgumentError:
            raise
        except Exception as exc:
            raise SkillExecutionError(f"安装 Blade Hub Skill 失败：{exc}") from exc
        return {
            "installed": True,
            "skill_id": requested,
            "next": f"blade hub skill use {requested}",
        }

    async def use_hub_skill(self, session_id: str, skill: str) -> dict[str, Any]:
        """Materialize one installed Hub Skill into the current session."""
        requested = skill.strip()
        if not requested:
            raise SkillArgumentError("skill is required")
        context = self._context(session_id)
        workspace = self._kernel._session_workspace(context)
        session_root = self._kernel._session_skill_root(context, workspace)
        registry_token = (
            self._kernel._registry_token_resolver(session_id)
            if self._kernel._registry_token_resolver is not None
            else None
        )

        def materialize() -> tuple[SkillMeta | None, bool]:
            if not self._is_registry_allowed(session_id):
                raise SkillArgumentError("当前 Solution 不允许使用 Blade Hub Skill")
            try:
                meta = self._kernel._match_in(
                    requested,
                    self._skill_registry.get_session_skills(session_root),
                )
            except AmbiguousSkillNameError as exc:
                raise SkillAmbiguousError(self._candidates(exc.skill_ids)) from exc
            if meta is not None:
                return meta, False
            meta = self._skill_registry.download_skill(
                requested,
                session_root,
                registry_token=registry_token,
                installed_only=True,
            )
            return meta, meta is not None

        meta, downloaded = await self._mutate_session_skills(
            session_id, materialize
        )
        if meta is None:
            raise SkillNotFoundError(requested, [])

        if not Path(meta.md_path).is_file():
            raise SkillNotFoundError(requested, [])
        if downloaded:
            emit(
                context.event_handler,
                "skills:changed",
                context.session_id,
                loop_name=context.loop_name,
                skill_ids=[meta.skill_id],
            )
        await self._sync_materialized_skills(session_id, meta)
        try:
            return await self._use_payload(
                session_id=session_id,
                requested=requested,
                meta=meta,
                content="",
                workspace=workspace,
                include_mcp=True,
            )
        except Exception:
            if downloaded and meta.source_dir is not None:
                source_dir = Path(meta.source_dir)

                def rollback_download() -> None:
                    shutil.rmtree(source_dir, ignore_errors=True)
                    self._skill_registry.invalidate_session_skills(session_root)

                await self._mutate_session_skills(session_id, rollback_download)
            raise

    async def update_skill(self, session_id: str, skill: str) -> dict[str, Any]:
        """Explicitly update one already-installed Skill in this session."""
        requested = skill.strip()
        if not requested:
            raise SkillArgumentError("skill is required")
        context = self._context(session_id)
        workspace = self._kernel._session_workspace(context)
        session_root = self._kernel._session_skill_root(context, workspace)
        registry_token = (
            self._kernel._registry_token_resolver(session_id)
            if self._kernel._registry_token_resolver is not None
            else None
        )

        def update() -> SkillMeta | None:
            if not self._is_registry_allowed(session_id):
                raise SkillArgumentError("当前 Solution 不允许更新 Blade Hub Skill")
            try:
                if (
                    self._kernel._match_in(requested, self._builtin_skills_for(session_id))
                    is not None
                ):
                    raise SkillArgumentError(
                        "平台内置 Skill 随 Blade Agent 版本更新，不能在会话中单独更新"
                    )
                current = self._kernel._match_in(
                    requested,
                    self._skill_registry.get_session_skills(session_root),
                )
            except AmbiguousSkillNameError as exc:
                raise SkillAmbiguousError(self._candidates(exc.skill_ids)) from exc
            if current is None:
                raise SkillNotFoundError(
                    requested,
                    self._kernel._available_local_skill_ids(session_root),
                )
            return self._skill_registry.update_session_skill(
                current,
                session_root,
                registry_token=registry_token,
            )

        try:
            updated = await self._mutate_session_skills(session_id, update)
        except (SkillAmbiguousError, SkillArgumentError, SkillNotFoundError):
            raise
        except ValueError as exc:
            raise SkillArgumentError(str(exc)) from exc
        except Exception as exc:
            raise SkillExecutionError(f"更新 Skill 失败：{exc}") from exc
        if updated is None:
            raise SkillExecutionError(
                f"无法从 Blade Hub 获取 Skill '{requested}' 的最新版本"
            )

        await self._sync_materialized_skills(session_id, updated)

        emit(
            context.event_handler,
            "skills:changed",
            context.session_id,
            loop_name=context.loop_name,
            skill_ids=[updated.skill_id],
        )
        payload = await self._use_payload(
            session_id=session_id,
            requested=requested,
            meta=updated,
            content="",
            workspace=workspace,
            include_mcp=True,
        )
        payload["updated"] = True
        return payload

    async def use_skill(
        self,
        session_id: str,
        skill: str,
        *,
        _search_fallback: bool = True,
        _registry_token: str | None | object = _REGISTRY_TOKEN_UNSET,
    ) -> dict[str, Any]:
        requested = skill.strip()
        if not requested:
            raise SkillArgumentError("skill is required")
        if _registry_token is _REGISTRY_TOKEN_UNSET:
            registry_token = (
                self._kernel._registry_token_resolver(session_id)
                if self._kernel._registry_token_resolver is not None
                else None
            )
        elif _registry_token is None or isinstance(_registry_token, str):
            registry_token = _registry_token
        else:
            raise TypeError("_registry_token must be a string or None")
        context = self._context(session_id)
        session_workspace = self._kernel._session_workspace(context)
        session_skill_root = self._kernel._session_skill_root(
            context, session_workspace
        )
        try:
            meta, downloaded = await self._resolve_session_skill(
                session_id,
                requested,
                session_skill_root,
                context,
                registry_token,
            )
        except AmbiguousSkillNameError as exc:
            raise SkillAmbiguousError(self._candidates(exc.skill_ids)) from exc
        content = (
            await self._kernel._read_skill_md(session_id, meta)
            if meta is not None
            else None
        )
        if meta is None or content is None:
            available = self._kernel._available_local_skill_ids(session_skill_root)
            if not _search_fallback:
                raise SkillNotFoundError(requested, available)
            search_result = (
                await asyncio.to_thread(
                    self.search,
                    session_id,
                    requested,
                    limit=5,
                    _registry_token=registry_token,
                )
            )["results"]
            exact = next((r for r in search_result if r["skill_id"] == requested), None)
            if exact is not None:
                return await self.use_skill(
                    session_id,
                    exact["skill_id"],
                    _search_fallback=False,
                    _registry_token=registry_token,
                )
            if len(search_result) == 1:
                return await self.use_skill(
                    session_id,
                    search_result[0]["skill_id"],
                    _search_fallback=False,
                    _registry_token=registry_token,
                )
            if search_result:
                raise SkillAmbiguousError(search_result)
            raise SkillNotFoundError(requested, available)

        if downloaded:
            emit(
                context.event_handler,
                "skills:changed",
                context.session_id,
                loop_name=context.loop_name,
                skill_ids=[meta.skill_id],
            )

        payload = await self._use_payload(
            session_id=session_id,
            requested=requested,
            meta=meta,
            content=content,
            workspace=session_workspace,
            include_mcp=False,
        )
        return payload

    async def _use_payload(
        self,
        *,
        session_id: str,
        requested: str,
        meta: SkillMeta,
        content: str,
        workspace: Path,
        include_mcp: bool,
    ) -> dict[str, Any]:
        skill_dir = Path(meta.md_path).parent
        runtime = self._kernel._resolve_runtime(session_id)
        source_kind = getattr(meta, "source_kind", "host")
        display_path = meta.md_path if source_kind == "container" else ""
        if source_kind == "host":
            session_root = self._kernel._session_skill_root(
                self._context(session_id), workspace
            )
            display_root = (
                self._session_skill_display_root_resolver(session_id)
                if self._session_skill_display_root_resolver is not None
                else None
            )
            display_path = session_skill_display_path(
                meta.md_path,
                session_skill_root=session_root.resolve(),
                session_skill_display_root=display_root,
            ) or ""
            if not display_path:
                try:
                    relative_md = Path(meta.md_path).resolve().relative_to(
                        workspace.resolve()
                    )
                except (OSError, RuntimeError, ValueError):
                    pass
                else:
                    workspace_path = session_workspace_display_path(session_id, workspace)
                    display_path = f"{workspace_path}/{relative_md.as_posix()}"
        runtime_skill_dir = None
        if runtime is not None and self._plugin_mcp_supported(session_id) and source_kind == "host":
            _, runtime_skill_dir = runtime.container_skill_location(skill_dir)
            if not display_path:
                display_path = f"{runtime_skill_dir}/{Path(meta.md_path).name}"
        payload: dict[str, Any] = {
            "skill_id": meta.skill_id,
            "description": meta.description,
            "path": display_path,
        }
        if include_mcp:
            if getattr(meta, "source_kind", "host") != "host":
                return payload
            has_mcp = (skill_dir / "mcp.json").is_file() or (
                (skill_dir / "tools.py").is_file()
                or (skill_dir / "tools" / "__init__.py").is_file()
            )
            if not has_mcp:
                return payload
            if not self._plugin_mcp_supported(session_id):
                payload["mcp"] = {
                    "type": "unsupported",
                    "error": "plugin_mcp_unsupported_runtime",
                }
                return payload
            if (skill_dir / "mcp.json").is_file():
                try:
                    await install_skill_deps(meta, skill_dir, runtime)
                except Exception as exc:
                    raise SkillExecutionError(
                        "Skill MCP 依赖安装失败："
                        f"{scrub_sandbox_error(str(exc), workspace, runtime)}"
                    ) from exc
            try:
                mcp_runtime = await asyncio.to_thread(
                    build_mcp_runtime,
                    session_id=session_id,
                    skill_id=meta.skill_id,
                    workspace=workspace,
                    skill_dir=skill_dir,
                    runtime_skill_dir=runtime_skill_dir,
                )
            except (OSError, ValueError, json.JSONDecodeError) as exc:
                raise SkillExecutionError(f"Skill MCP 运行配置无效：{exc}") from exc
            if mcp_runtime is not None:
                payload["mcp"] = mcp_runtime
            # Hub use only needs to materialize the Skill and register its MCP
            # server. The agent reads SKILL.md from ``path``; returning its full
            # body and parsing tools here wastes bandwidth and context.
            return payload

        payload["content"] = content
        payload["tools"] = await self._tool_summaries(session_id, meta, skill_dir)
        display_dir = str(Path(display_path or meta.md_path).parent)
        try:
            is_daemon = isinstance(
                getattr(getattr(runtime, "sandbox", None), "provider", None),
                DaemonSandboxProvider,
            )
            if not is_daemon and source_kind == "container":
                exec_fn = self._kernel._container_exec_fn(session_id)
                if exec_fn is not None:
                    _, tree_output = await exec_fn(
                        f"{shlex.join(['tree', '-L', str(_SKILL_TREE_MAX_DEPTH), '--filelimit', str(_SKILL_TREE_MAX_ENTRIES), str(skill_dir)])} "
                        f"| head -n {_SKILL_TREE_MAX_ENTRIES + 2}"
                    )
                    if tree_output:
                        tree_lines = tree_output.splitlines()
                        if len(tree_lines) > _SKILL_TREE_MAX_ENTRIES + 1:
                            tree_output = "\n".join(
                                tree_lines[: _SKILL_TREE_MAX_ENTRIES + 1]
                            ) + "\n... (目录树已截断)"
                        payload["directory_tree"] = _skill_tree_xml(
                            display_dir, tree_output.rstrip()
                        )
            elif not is_daemon:
                tree_output = await asyncio.to_thread(
                    _host_skill_directory_tree, skill_dir, display_dir
                )
                payload["directory_tree"] = _skill_tree_xml(display_dir, tree_output)
        except Exception:
            logger.debug("failed to list skill directory: %s", skill_dir, exc_info=True)
        skill_tree = self._skill_registry.build_skill_tree(meta.skill_id)
        if skill_tree:
            payload["skill_tree"] = skill_tree
        self._kernel._attach_skill_memories(
            payload,
            requested,
            canonical_name=meta.skill_id,
            session_id=session_id,
        )
        return payload

    async def list_mcp_tools(self, session_id: str, skill: str) -> dict[str, Any]:
        requested = skill.strip()
        if not requested:
            raise SkillArgumentError("skill is required")
        context = self._context(session_id)
        workspace = self._kernel._session_workspace(context)
        session_root = self._kernel._session_skill_root(context, workspace)
        try:
            meta = self._kernel._match_in(
                requested,
                [
                    *self._builtin_skills_for(session_id),
                    *self._skill_registry.get_session_skills(session_root),
                ],
            )
        except AmbiguousSkillNameError as exc:
            raise SkillAmbiguousError(self._candidates(exc.skill_ids)) from exc
        if meta is None:
            raise SkillNotFoundError(requested, [])
        if self._has_mcp_runtime(meta) and not self._plugin_mcp_supported(session_id):
            raise SkillMcpUnsupportedRuntimeError
        tools = await self._tool_summaries(
            session_id, meta, Path(meta.md_path).parent
        )
        return {
            "skill_id": meta.skill_id,
            "tools": [
                {
                    "name": item["name"],
                    "description": item["description"],
                    "input_schema": item["signature"],
                }
                for item in tools
            ],
        }

    async def run_skill_tool(
        self,
        session_id: str,
        skill: str,
        tool_name: str,
        args: dict[str, Any],
    ) -> dict[str, Any]:
        if not skill.strip():
            raise SkillArgumentError("skill is required")
        if not tool_name.strip():
            raise SkillArgumentError("tool is required")
        if not isinstance(args, dict):
            raise SkillArgumentError("args must be an object")

        context = self._context(session_id)
        session_workspace = self._kernel._session_workspace(context)
        session_skill_root = self._kernel._session_skill_root(
            context, session_workspace
        )
        registry_token = (
            self._kernel._registry_token_resolver(session_id)
            if self._kernel._registry_token_resolver is not None
            else None
        )
        try:
            meta, _downloaded = await self._resolve_session_skill(
                session_id,
                skill,
                session_skill_root,
                context,
                registry_token,
            )
        except AmbiguousSkillNameError as exc:
            raise SkillAmbiguousError(self._candidates(exc.skill_ids)) from exc
        if meta is None:
            available = self._kernel._available_local_skill_ids(session_skill_root)
            raise SkillNotFoundError(skill, available)
        skill_dir = Path(meta.md_path).parent
        if self._has_mcp_runtime(meta) and not self._plugin_mcp_supported(session_id):
            raise SkillMcpUnsupportedRuntimeError
        result = await self._kernel._invoke_skill_tool(
            meta=meta,
            skill_dir=skill_dir,
            requested_skill_id=skill,
            tool_local_name=tool_name,
            tool_args=args,
            context=context,
        )
        return await self._format_run_result(
            result,
            session_id=session_id,
            skill_id=meta.skill_id or skill,
            tool_name=tool_name,
            session_workspace=session_workspace,
            schema=await self._tool_schema(session_id, meta, skill_dir, tool_name),
        )

    def _is_registry_allowed(self, session_id: str) -> bool:
        if self._registry_allowed_resolver is None:
            return True
        return bool(self._registry_allowed_resolver(session_id))

    def _context(self, session_id: str) -> ToolCallContext:
        session_workspace = (
            self._kernel._session_workspace_resolver(session_id)
            if self._kernel._session_workspace_resolver
            else Path(".")
        )
        event_handler: EventHandler | None = (
            self._event_handler_resolver(session_id)
            if self._event_handler_resolver is not None
            else None
        )
        return ToolCallContext(
            session_id=session_id,
            loop_name="cli",
            cwd=str(session_workspace),
            event_handler=event_handler,
            mode="executing",
        )

    async def _tool_summaries(
        self,
        session_id: str,
        meta: Any,
        skill_dir: Path,
    ) -> list[dict[str, Any]]:
        summaries = await self._static_tool_summaries(session_id, meta, skill_dir)
        return [
            {
                "name": item.name,
                "description": item.description,
                "signature": item.signature,
            }
            for item in summaries
        ]

    async def _static_tool_summaries(self, session_id: str, meta: Any, skill_dir: Path):
        if getattr(meta, "source_kind", "host") != "container":
            return summarize_skill_tools(skill_dir)
        exec_fn = self._kernel._container_exec_fn(session_id)
        if exec_fn is None:
            return []
        # 容器技能在沙盒里，无法直接读文件系统。一次性把技能目录下所有 .py 抓回来
        # 构造内存读取器，让 AST 摘要能跟随 tools.py 的 re-export 到子模块。
        files = await _read_container_py_files(exec_fn, skill_dir)
        if not files:
            return []
        return summarize_tools_entry(files.get)

    def _candidates(self, skill_ids: list[str]) -> list[dict[str, str]]:
        return [
            {"skill_id": skill_id, "display_name": skill_id, "description": ""}
            for skill_id in skill_ids
        ]

    async def _tool_schema(
        self,
        session_id: str,
        meta: Any,
        skill_dir: Path,
        tool_name: str,
    ) -> dict[str, Any]:
        if getattr(meta, "source_kind", "host") == "container":
            for item in await self._static_tool_summaries(session_id, meta, skill_dir):
                if item.name == tool_name:
                    return item.signature
            return {}
        try:
            for spec in self._kernel._adapter_for(skill_dir).list_tools():
                if spec.name == tool_name:
                    return spec.parameters
        except Exception:
            logger.debug("failed to load tool schema for %s", tool_name, exc_info=True)
        return {}

    async def _format_run_result(
        self,
        result: ToolResult,
        *,
        session_id: str,
        skill_id: str,
        tool_name: str,
        session_workspace: Path,
        schema: dict[str, Any],
    ) -> dict[str, Any]:
        parsed: Any
        try:
            parsed = json.loads(result.output)
        except json.JSONDecodeError:
            parsed = result.output

        validation_payload = parsed
        if isinstance(parsed, dict) and "result" in parsed:
            validation_payload = parsed["result"]
        if result.is_error and _is_validation_error(validation_payload):
            message = (
                validation_payload.get("error")
                if isinstance(validation_payload, dict)
                else str(validation_payload)
            )
            raise SkillArgumentError(str(message), schema=schema)
        if result.is_error:
            raise SkillExecutionError(str(parsed))

        payload = {
            "skill_id": skill_id,
            "tool_name": tool_name,
            "result": parsed.get("result")
            if isinstance(parsed, dict) and "result" in parsed
            else parsed,
        }
        encoded = json.dumps(payload["result"], ensure_ascii=False)
        if len(encoded.encode("utf-8")) <= _RESULT_INLINE_LIMIT:
            return payload

        result_dir = session_workspace / _SKILL_RESULTS_CACHE_REL
        filename = (
            f"{skill_id.replace('/', '__')}-{tool_name}-{uuid.uuid4().hex[:8]}.json"
        )
        result_path = result_dir / filename
        # 超过内联上限才落盘，正好是内容最大的那一批，不能在事件循环上写。
        await asyncio.to_thread(_spill_skill_result, result_path, encoded)
        rt = self._kernel._resolve_runtime(session_id)
        return {
            "skill_id": skill_id,
            "tool_name": tool_name,
            "result_file": scrub_sandbox_error(str(result_path), session_workspace, rt),
            "preview": encoded[:_RESULT_INLINE_LIMIT],
        }
