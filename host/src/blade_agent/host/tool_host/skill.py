"""Skill 内核：解析、读取、工具执行的共享实现。

不再是 ToolProvider——本地技能由系统提示词发现并直接读取；Hub 生命周期走
`blade hub skill`，工具执行走 mcp2cli。旧 tools.py 仅由 MCP 兼容层复用本内核。
planning 模式的只读 `ReadSkill` 工具同样经 `SkillUseService` 复用本内核。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import shlex
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import EnvResolver, SkillRunner
from blade_agent.core.runtime.types import ToolCallContext, ToolResult

from ..memory import MemoryInjectionCoordinator, MemoryStore
from ..skills import (
    SkillMeta,
    SkillRegistry,
    canonical_to_disk,
    read_host_skill_md,
)
from ._skill_sandbox_tools import (
    install_skill_deps,
    scrub_sandbox_error,
)
from .langchain import LangChainToolAdapter
from ._util import json_error

if TYPE_CHECKING:
    from ..execution.local import LocalExecutionRuntime

logger = logging.getLogger(__name__)

RuntimeResolver = Callable[[str], "LocalExecutionRuntime | None"]
PathResolver = Callable[[str], Path]

_SKILL_NAME_WHITESPACE_RE = re.compile(r"\s+")
_REGISTRY_TOKEN_UNSET = object()


def _is_validation_error(parsed_output: Any) -> bool:
    if not isinstance(parsed_output, dict):
        return False
    error_text = str(parsed_output.get("error", ""))
    return "validation error" in error_text.lower() or "Field required" in error_text


def _compact_skill_name(value: str) -> str:
    return _SKILL_NAME_WHITESPACE_RE.sub("", value)


class AmbiguousSkillNameError(Exception):
    def __init__(self, requested_name: str, skill_ids: list[str]) -> None:
        self.requested_name = requested_name
        self.skill_ids = skill_ids
        super().__init__(requested_name)


class SkillKernel:
    def __init__(
        self,
        skill_registry: SkillRegistry,
        skill_runner: SkillRunner,
        *,
        runtime_resolver: RuntimeResolver | None = None,
        session_workspace_resolver: PathResolver | None = None,
        session_skill_root_resolver: PathResolver | None = None,
        adapter_cls: type[LangChainToolAdapter] = LangChainToolAdapter,
        memory_store: MemoryStore | None = None,
        user_id_resolver: Callable[[str], str | None] | None = None,
        memory_enabled_resolver: Callable[[str], bool] | None = None,
        registry_token_resolver: Callable[[str], str | None] | None = None,
        # 回调返回值约定：
        #   - None = 本次没有发生绑定（已绑定 / 非 ship-attack / skill 未知 / 异常）
        #   - str  = 本次为首次成功绑定，返回绑定后的 intent（用于 emit session:updated）
        on_first_skill_use: Callable[[str, str], str | None] | None = None,
        env_resolver: EnvResolver | None = None,
        builtin_skills: list[SkillMeta] | None = None,
        hook_runner_resolver: Callable[[str, str], Any] | None = None,
    ) -> None:
        self._skill_registry = skill_registry
        self._skill_runner = skill_runner
        self._runtime_resolver = runtime_resolver
        self._session_workspace_resolver = session_workspace_resolver
        self._session_skill_root_resolver = session_skill_root_resolver
        self._adapter_cls = adapter_cls
        self._adapter_cache: dict[Path, LangChainToolAdapter] = {}
        self._memory_store = memory_store
        self._user_id_resolver = user_id_resolver
        self._memory_enabled_resolver = memory_enabled_resolver
        self._registry_token_resolver = registry_token_resolver
        self._on_first_skill_use = on_first_skill_use
        self._env_resolver = env_resolver
        self._builtin_skills = list(builtin_skills or [])
        # (session_id, cwd) → HookRunner|None:SkillStart/SkillEnd 派发点
        self._hook_runner_resolver = hook_runner_resolver

    def _notify_first_skill_use(
        self, context: ToolCallContext, canonical_skill_id: str
    ) -> None:
        """ship-attack v2：触发 on_first_skill_use 回调。best-effort，任何异常
        只 warning 不中断工具本身。调用方保证传入的 skill_id 已是 canonical
        （即 SkillMeta.skill_id），以保证 Engine 里存的值规范。

        若回调返回 True（本次为首次成功绑定），随即 emit `session:updated` 事件
        通知前端同步 SessionInfo（intent / bound_skill_id）——否则前端 sessions
        缓存里的旧 intent 直到页面刷新才更新，成果表看不出改名。
        """
        if self._on_first_skill_use is None or not canonical_skill_id:
            return
        try:
            new_intent = self._on_first_skill_use(
                context.session_id, canonical_skill_id
            )
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(
                "on_first_skill_use 回调失败: session=%s, skill=%s, error=%s",
                context.session_id,
                canonical_skill_id,
                exc,
            )
            return
        if new_intent is not None:
            emit(
                context.event_handler,
                "session:updated",
                context.session_id,
                loop_name=context.loop_name,
                bound_skill_id=canonical_skill_id,
                intent=new_intent,
            )

    def _resolve_skill(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
        *,
        registry_allowed: bool = True,
        registry_token: str | None | object = _REGISTRY_TOKEN_UNSET,
    ) -> SkillMeta | None:
        local_skill = self._resolve_local_skill(skill_name, session_skill_root)
        if local_skill is not None:
            return local_skill
        if not registry_allowed:
            return None
        matches = self._compact_skill_matches(
            self._skill_registry.all_unique(),
            _compact_skill_name(skill_name),
        )
        if len(matches) == 1:
            skill_name = matches[0].skill_id
        elif len(matches) > 1:
            raise AmbiguousSkillNameError(
                skill_name,
                [meta.skill_id for meta in matches if meta.skill_id],
            )
        session_skill_root.mkdir(parents=True, exist_ok=True)
        if registry_token is _REGISTRY_TOKEN_UNSET:
            registry_token = (
                self._registry_token_resolver(context.session_id)
                if self._registry_token_resolver
                else None
            )
        if registry_token is not None and not isinstance(registry_token, str):
            raise TypeError("registry_token must be a string or None")
        return self._skill_registry.resolve_skill(
            skill_name,
            session_skill_root,
            registry_token=registry_token,
            installed_only=True,
        )

    async def _resolve_skill_async(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
        *,
        registry_allowed: bool = True,
    ) -> SkillMeta | None:
        if self._builtin_skills:
            match = self._match_in(skill_name, self._builtin_skills)
            if match is not None:
                return match
        session = self._match_in(
            skill_name,
            self._skill_registry.get_session_skills(session_skill_root),
        )
        if session is not None:
            return session
        return self._resolve_skill(
            skill_name,
            session_skill_root,
            context,
            registry_allowed=registry_allowed,
        )

    async def _get_skill_content(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
        *,
        registry_allowed: bool = True,
    ) -> tuple[SkillMeta | None, str | None, bool]:
        if self._builtin_skills:
            match = self._match_in(skill_name, self._builtin_skills)
            if match is not None:
                return (
                    match,
                    await self._read_skill_md(context.session_id, match),
                    False,
                )
        session = self._match_in(
            skill_name,
            self._skill_registry.get_session_skills(session_skill_root),
        )
        if session is not None:
            return (
                session,
                await self._read_skill_md(context.session_id, session),
                False,
            )
        if not registry_allowed:
            return None, None, False
        cached = self._resolve_local_skill(skill_name, session_skill_root)
        if cached is not None:
            return cached, await self._read_skill_md(context.session_id, cached), False
        meta = self._resolve_skill(skill_name, session_skill_root, context)
        if meta is None:
            return None, None, False
        return meta, await self._read_skill_md(context.session_id, meta), True

    def _attach_skill_memories(
        self,
        payload: dict[str, Any],
        skill_name: str,
        *,
        canonical_name: str = "",
        session_id: str = "",
    ) -> None:
        """Attach skill-scoped memories to a use_skill result."""
        if self._memory_store is None:
            return
        if (
            self._memory_enabled_resolver
            and session_id
            and not self._memory_enabled_resolver(session_id)
        ):
            return
        user_id = (
            self._user_id_resolver(session_id)
            if self._user_id_resolver and session_id
            else None
        )
        coordinator = MemoryInjectionCoordinator(self._memory_store)
        # Try requested name first, without auto-incrementing hit_count
        result = coordinator.inject(
            user_id=user_id,
            skill_name=skill_name,
            update_hit_count=False,
            include_general=False,
        )
        # Fallback: try canonical name if different and no skill-specific memories
        if (
            not result["skill_memories"]
            and canonical_name
            and canonical_name != skill_name
        ):
            result = coordinator.inject(
                user_id=user_id,
                skill_name=canonical_name,
                update_hit_count=False,
                include_general=False,
            )
        if result["text"]:
            payload["workspace_memory"] = result["text"]
            # Commit hit_count only once, for the final chosen result
            coordinator.commit_hit_count(result)

    def _match_in(
        self,
        skill_name: str,
        metas: list[SkillMeta],
    ) -> SkillMeta | None:
        """在给定 meta 列表里按别名/紧凑名匹配；唯一命中返回，多个抛 Ambiguous。"""
        for meta in metas:
            if skill_name in meta.aliases():
                return meta
        matches = self._compact_skill_matches(metas, _compact_skill_name(skill_name))
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise AmbiguousSkillNameError(
                skill_name,
                [m.skill_id for m in matches if m.skill_id],
            )
        return None

    def _resolve_local_skill(
        self,
        skill_name: str,
        session_skill_root: Path,
    ) -> SkillMeta | None:
        return self._match_in(
            skill_name,
            self._skill_registry.get_session_skills(session_skill_root),
        )

    @staticmethod
    def _compact_skill_matches(
        metas: list[SkillMeta],
        compact_name: str,
    ) -> list[SkillMeta]:
        matches: list[SkillMeta] = []
        seen: set[int] = set()
        for meta in metas:
            if id(meta) in seen:
                continue
            if not any(
                _compact_skill_name(alias) == compact_name
                for alias in SkillKernel._skill_alias_candidates(meta)
            ):
                continue
            seen.add(id(meta))
            matches.append(meta)
        return matches

    @staticmethod
    def _skill_alias_candidates(meta: SkillMeta) -> list[str]:
        aliases: list[str] = []
        for alias in meta.aliases():
            aliases.append(alias)
            if alias.startswith("default/"):
                aliases.append(alias.split("/", 1)[1])
        return aliases

    def _skill_not_found_error(
        self,
        skill_id: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> ToolResult:
        available_skills = self._available_local_skill_ids(
            session_skill_root, context=context
        )
        payload: dict[str, Any] = {
            "error": f"Skill '{skill_id}' not found",
        }
        if available_skills:
            payload["available_skills"] = available_skills
            payload["hint"] = (
                "当前已加载的本地技能见 available_skills。"
                "如果需要其它技能，请用 blade hub skill search 搜索。"
            )
        else:
            payload["hint"] = (
                "当前没有已加载的本地技能。"
                "如果需要其它技能，请用 blade hub skill search 搜索。"
            )
        return ToolResult(output=json.dumps(payload, ensure_ascii=False), is_error=True)

    def _skill_ambiguous_error(self, exc: AmbiguousSkillNameError) -> ToolResult:
        payload = {
            "error": f"Skill '{exc.requested_name}' matches multiple local skills",
            "matching_skill_ids": sorted(exc.skill_ids),
            "hint": "技能名称去掉空白后命中多个本地技能，请改用 matching_skill_ids 中的完整 skill_id。",
        }
        return ToolResult(output=json.dumps(payload, ensure_ascii=False), is_error=True)

    def _available_local_skill_ids(
        self,
        session_skill_root: Path,
        *,
        limit: int = 30,
    ) -> list[str]:
        skill_ids = {
            meta.skill_id
            for meta in self._skill_registry.get_session_skills(session_skill_root)
            if meta.skill_id
        }
        skill_ids.update(
            meta.skill_id for meta in self._skill_registry.all_unique() if meta.skill_id
        )
        skill_ids.update(
            meta.skill_id for meta in self._builtin_skills if meta.skill_id
        )
        return sorted(skill_ids)[:limit]

    def _skill_state_dir(
        self,
        meta: SkillMeta,
        *,
        requested_skill_id: str,
        session_skill_root: Path,
    ) -> Path:
        session_skill_root = session_skill_root.resolve()
        skill_dir = Path(meta.md_path).parent.resolve()
        try:
            skill_dir.relative_to(session_skill_root)
        except ValueError:
            canonical_id = meta.skill_id or requested_skill_id
            return session_skill_root / canonical_to_disk(canonical_id)
        return skill_dir

    def _session_workspace(self, context: ToolCallContext) -> Path:
        """Resolve stable user workspace directory.

        Primary path: use SessionManager.user_workspace(session_id).
        Secondary path: use runtime.workspace_root (session_id driven).
        Fallback: walk up from cwd to find .agent directory (deprecated, cwd
        dependent — only used when runtime_resolver is not configured).
        """
        if self._session_workspace_resolver is not None:
            return self._session_workspace_resolver(context.session_id)

        rt = self._resolve_runtime(context.session_id)
        if rt is not None:
            return rt.workspace_root

        logger.debug(
            "runtime_resolver 未配置，回退到 cwd 路径遍历 (session_id=%s, cwd=%s)",
            context.session_id,
            context.cwd,
        )
        current = Path(context.workspace_root or context.cwd).resolve()
        for candidate in (current, *current.parents):
            if (candidate / ".agent").exists() or (candidate / ".agents").exists():
                return candidate
        return current

    def _session_skill_root(
        self,
        context: ToolCallContext,
        session_workspace: Path,
    ) -> Path:
        if self._session_skill_root_resolver is not None:
            return self._session_skill_root_resolver(context.session_id)
        return session_workspace / ".agents" / "skills"

    def _resolve_runtime(self, session_id: str) -> "LocalExecutionRuntime | None":
        if self._runtime_resolver is None:
            return None
        return self._runtime_resolver(session_id)

    def _container_exec_fn(self, session_id: str):
        """返回在该会话沙盒里执行命令的回调，无 runtime 时返回 None。"""
        rt = self._resolve_runtime(session_id)
        if rt is None:
            return None

        async def _exec(cmd: str) -> tuple[int, str]:
            res = await rt.run_command(cmd, timeout=20)
            exit_code = 0 if res.exit_code is None else res.exit_code
            return exit_code, res.output

        return _exec

    async def _read_skill_md(self, session_id: str, meta: SkillMeta) -> str:
        """读 SKILL.md：container skill 经运行时 exec 读，host skill 交给 skills 模块。

        两条分支读的是不同的文件系统，这由 ``source_kind`` 决定而不是由运行时
        决定：container 来源的 md_path 是容器 / daemon 内路径，host 来源的
        md_path 是服务端路径。所以 host 分支不能改走 file_system——那会把路径
        当成运行时路径解析，daemon 会话下直接读不到。
        """
        if getattr(meta, "source_kind", "host") == "container":
            exec_fn = self._container_exec_fn(session_id)
            if exec_fn is not None:
                _, out = await exec_fn(f"cat {shlex.quote(meta.md_path)}")
                return out
            return ""
        return await read_host_skill_md(meta.md_path)

    async def _invoke_skill_tool(
        self,
        *,
        meta: SkillMeta,
        skill_dir: Path,
        requested_skill_id: str,
        tool_local_name: str,
        tool_args: dict[str, Any],
        context: ToolCallContext,
    ) -> ToolResult:
        session_workspace = self._session_workspace(context)
        session_skill_root = self._session_skill_root(context, session_workspace)
        rt = self._resolve_runtime(context.session_id)

        # SkillStart 必须先于依赖安装:策略 hook 要拦的调用,不能先替它联网装完
        # requirements 再问 hook——被拒的调用不应留下任何安装副作用
        hook_runner = (
            await asyncio.to_thread(
                self._hook_runner_resolver, context.session_id, context.cwd
            )
            if self._hook_runner_resolver is not None
            else None
        )
        skill_name = meta.skill_id or requested_skill_id
        hook_ctx = None
        if hook_runner is not None and hook_runner.has_hooks:
            from blade_agent.core.hooks import HookContext

            hook_ctx = HookContext(history=[], session_id=context.session_id, cwd=context.cwd,
                                   _event_handler=context.event_handler)
            start = await hook_runner.check_skill_start(hook_ctx, skill_name, dict(tool_args))
            if start.decision == "deny":
                return json_error(start.reason or f"技能 {skill_name} 被 hook 拦截")
            if isinstance(start.tool_input, dict):
                tool_args = start.tool_input

        # SkillStart 已通过:此后任何出口(普通异常、CancelledError、adapter/状态目录/
        # env 解析等准备步骤的失败)都必须配平 SkillEnd,依赖成对事件做审计/清理/
        # 在役记账的 hook 不能被留在半开状态。
        end_balanced = False

        async def _balance_skill_end() -> bool:
            """返回配平期间是否有取消打进来——调用方必须把它重新抛出去,
            不能吞掉唯一一次 CancelledError 让 stop_and_wait 里的会话删除挂死。"""
            nonlocal end_balanced
            if end_balanced or hook_runner is None or hook_ctx is None:
                end_balanced = True
                return False
            end_balanced = True
            fut = asyncio.ensure_future(
                hook_runner.check_skill_end(hook_ctx, skill_name, dict(tool_args), "")
            )
            interrupted = False
            while not fut.done():  # 取消风暴中也把这次通知发完
                try:
                    await asyncio.wait({fut})
                except asyncio.CancelledError:
                    interrupted = True
            with contextlib.suppress(BaseException):
                fut.result()
            return interrupted

        try:
            try:
                await install_skill_deps(meta, skill_dir, rt)
            except Exception as exc:
                logger.warning(
                    "skill 依赖安装失败: skill=%s, error=%s", requested_skill_id, exc
                )
                if await _balance_skill_end():
                    raise asyncio.CancelledError
                return json_error(
                    f"技能依赖安装失败: "
                    f"{scrub_sandbox_error(str(exc), session_workspace, rt)}"
                )

            adapter = self._adapter_for(skill_dir)
            skill_state_dir = self._skill_state_dir(
                meta,
                requested_skill_id=requested_skill_id,
                session_skill_root=session_skill_root,
            )
            skill_state_dir.mkdir(parents=True, exist_ok=True)
            skill_injections: dict[str, Any] = {
                "_sandbox_type": meta.sandbox_type,
                "session_dir": str(session_workspace),
                "skill_state_dir": str(skill_state_dir),
            }
            skill_env = (
                await asyncio.to_thread(
                    self._env_resolver, context.session_id, meta.skill_id
                )
                if self._env_resolver is not None
                else {}
            )
            result = await adapter.call_tool(
                tool_local_name,
                tool_args,
                context=context,
                injections=skill_injections,
                env=skill_env or None,
            )
        except BaseException as exc:
            if await _balance_skill_end() and not isinstance(exc, asyncio.CancelledError):
                raise asyncio.CancelledError from exc
            raise
        if hook_runner is not None and hook_ctx is not None:
            # 成功路径的 SkillEnd 也要取消安全:慢 hook 执行途中来一发取消,
            # 直接 await 会把通知掐断,而 end_balanced 已置位让配平助手无从重试。
            # drain 完再把期间到达的取消重新抛出。
            fut = asyncio.ensure_future(
                hook_runner.check_skill_end(hook_ctx, skill_name, dict(tool_args), result.output)
            )
            interrupted = False
            while not fut.done():
                try:
                    await asyncio.wait({fut})
                except asyncio.CancelledError:
                    interrupted = True
            end_balanced = True
            try:
                end = fut.result()
            except BaseException:  # noqa: BLE001 — hook 内部失败按无改写处理
                end = None
            if end is not None and end.tool_result is not None:
                result = ToolResult(output=str(end.tool_result), is_error=result.is_error,
                                    metadata=result.metadata, pause=result.pause,
                                    extra_content=result.extra_content)
            if interrupted:
                raise asyncio.CancelledError
        if rt is not None and rt.sandbox.supports_deps_install():
            result = ToolResult(
                output=scrub_sandbox_error(result.output, session_workspace, rt),
                is_error=result.is_error,
                metadata=result.metadata,
                pause=result.pause,
                extra_content=result.extra_content,
            )

        parsed_output: Any
        try:
            parsed_output = json.loads(result.output)
        except (TypeError, json.JSONDecodeError):
            parsed_output = result.output

        if not (result.is_error and _is_validation_error(parsed_output)):
            self._notify_first_skill_use(context, meta.skill_id)

        metadata = dict(result.metadata or {})
        metadata["workspace_changed"] = True
        metadata["skill_origin"] = {
            "skill_id": meta.skill_id or requested_skill_id,
            "tool_name": tool_local_name,
            "invocation_mode": "cli",
        }

        payload: dict[str, Any] = {
            "skill_id": meta.skill_id or requested_skill_id,
            "tool_name": tool_local_name,
            "result": parsed_output,
        }
        return ToolResult(
            output=json.dumps(payload, ensure_ascii=False),
            is_error=result.is_error,
            metadata=metadata,
            pause=result.pause,
            extra_content=result.extra_content,
        )

    def _adapter_for(self, skill_dir: Path) -> LangChainToolAdapter:
        key = skill_dir.resolve()
        adapter = self._adapter_cache.get(key)
        if adapter is None:
            adapter = self._adapter_cls(key, self._skill_runner)
            self._adapter_cache[key] = adapter
        return adapter
