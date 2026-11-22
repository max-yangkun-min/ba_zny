"""Host prompt and Context services retained independently of agent loops."""

from __future__ import annotations
import asyncio
import inspect
from dataclasses import dataclass
import logging
from collections.abc import Callable, Awaitable, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any, cast
from ..topic_assets import TopicAssetSelection, load_topic_asset_directory, normalize_topic_asset_refs, resolve_topic_asset_refs
from ..memory import (
    MemoryInjectionCoordinator,
    MemoryStore,
    MemoryService,
)
from ..paths import with_home_alias
from ..prompting.assembler import load_context_for_snapshot
from ..prompting.context_projector import (
    frozen_contexts_from_values,
)
from ..prompting.types import (
    AssemblyTrace,
    AssembledContext,
    AssembleContext,
    AssembledPrompt,
    ContextLoadContext,
    ContextServices,
)
from ..sessions import (
    ModeSpec,
    SessionManager,
)
from ..sessions.channel_context import ChannelContext
from ..solutions import (
    Solution,
)
from ..skills import SkillRegistry, SkillMeta
from ..tool_host import ToolRegistry
from blade_agent.core.protocols.execution import EnvResolver, ExecutionRuntime
from .chat_types import WorkspaceRuntimeContext
from .port_context import build_access_origin
from .port_context import build_sandbox_port_mappings as build_ports
from .prompt import (
    PromptBuildResult,
    PromptBuilder,
    WorkspaceTreeScanError,
    bind_instruction_snapshot,
    build_base_prompt,
    build_workspace_tree,
)

logger = logging.getLogger(__name__)
_MODE_MAX_TURNS_DEFAULT = int(ModeSpec.__dataclass_fields__["max_turns"].default)
_CONTINUATION_START_REASONS = frozenset({"ask-user-resume", "parent-continuation"})


def _is_plugin_projected_skill(
    meta: Any,
    session_skill_root: Path,
    trusted_plugin_names: set[str] | frozenset[str] | None = None,
) -> bool:
    """Whether a session Skill belongs to a plugin projection.

    Production callers pass the server-owned plugin inventory.  The marker
    fallback is retained only for isolated legacy callers that do not have a
    session inventory (and is never used by the Engine wiring).
    """
    if getattr(meta, "source_kind", "host") != "host":
        return False
    try:
        relative = (
            Path(meta.md_path).resolve().relative_to(session_skill_root.resolve())
        )
    except (OSError, RuntimeError, ValueError):
        return False
    if not relative.parts:
        return False
    namespace = session_skill_root / relative.parts[0]
    if trusted_plugin_names is not None:
        return relative.parts[0] in trusted_plugin_names
    try:
        return any(namespace.rglob(".plugin-owner"))
    except OSError:
        return False


@dataclass(frozen=True, slots=True)
class WorkspaceTreeScan:
    """一次扫描的完整结果。

    收成一个值是必要的：`tree=None` 既可能是"确认工作区为空"，也可能是"根本
    没扫"，分开传就分不出来——空工作区会被当成没扫过，在每个工具往返里重扫一遍。
    """

    tree: str | None
    scan_failed: bool


def _scan_workspace_tree(session_dir: Any) -> WorkspaceTreeScan:
    """扫描一次工作区目录树。

    扫描失败不能当成"工作区为空"：那会让目录树原子返回 Absent，投影器据此追加
    一条 removed，等于告诉模型之前那份目录结构不再适用，而实际上只是挂载短暂
    不可用或权限抖动，下一轮扫描成功后又要重新发布一遍。
    """
    try:
        return WorkspaceTreeScan(build_workspace_tree(Path(session_dir)), False)
    except WorkspaceTreeScanError:
        logger.warning("工作区目录树扫描失败，本轮保留上一版", exc_info=True)
        return WorkspaceTreeScan(None, True)


def _reuses_frozen_run_context(load_context: ContextLoadContext) -> bool:
    return load_context.start_reason in _CONTINUATION_START_REASONS


@dataclass(frozen=True, slots=True)
class RuntimeQueryConfig:
    """Current model settings captured when a query starts."""

    default_model: str
    max_turns: int
    compaction_ratio: float


class RuntimeQueryServices:
    """Prompt queries use domain services, never an Engine object."""

    def __init__(
        self,
        *,
        config: RuntimeQueryConfig,
        session_manager: SessionManager,
        tool_registry: ToolRegistry,
        prompt_builder: PromptBuilder,
        workspace_context_resolver: Callable[[str], WorkspaceRuntimeContext] | None = None,
        session_skill_display_root_resolver: Callable[[str], str] | None = None,
        pending_plugin_config_resolver: Callable[[str], set[str]] | None = None,
        skill_registry: SkillRegistry | None = None,
        user_profile_resolver: Callable[[str], str] | None = None,
        agent_customization_resolver: Callable[[], dict[str, Any]] | None = None,
        instruction_runtime_resolver: Callable[[str], ExecutionRuntime | None] | None = None,
        group_instruction_resolver: Callable[[str], tuple[str, str] | None] | None = None,
        connected_computers_resolver: Callable[[str], str | None] | None = None,
        connected_phones_resolver: Callable[[str], str | None] | None = None,
        mcp_app_context_resolver: Callable[[str], str | None] | None = None,
        env_resolver: EnvResolver | None = None,
        sandbox_agents_md_resolver: Callable[[str], Awaitable[str | None]] | None = None,
        browser_capability_resolver: Callable[[str], Awaitable[dict[str, object] | None]] | None = None,
        memory_store: MemoryStore | None = None,
        memory_service: MemoryService | None = None,
        session_access_host_resolver: Callable[[str], str | None] | None = None,
        builtin_skills: Sequence[SkillMeta] = (),
        platform_capabilities_resolver: Callable[[str], dict[str, Any]] | None = None,
    ) -> None:
        self.config = config
        self._session_manager = session_manager
        self._tool_registry = tool_registry
        self._prompt_builder = prompt_builder
        self._workspace_context_resolver = workspace_context_resolver
        self._session_skill_display_root_resolver = session_skill_display_root_resolver

        self._pending_plugin_config_resolver = pending_plugin_config_resolver
        self._skill_registry = skill_registry
        self._user_profile_resolver = user_profile_resolver
        self._agent_customization_resolver = agent_customization_resolver
        self._instruction_runtime_resolver = instruction_runtime_resolver
        self._group_instruction_resolver = group_instruction_resolver
        self._connected_computers_resolver = connected_computers_resolver
        self._connected_phones_resolver = connected_phones_resolver
        self._mcp_app_context_resolver = mcp_app_context_resolver
        self._env_resolver = env_resolver
        self._sandbox_agents_md_resolver = sandbox_agents_md_resolver
        self._browser_capability_resolver = browser_capability_resolver
        self._memory_store = memory_store
        self._memory_service = memory_service
        self._session_access_host_resolver = session_access_host_resolver
        self._platform_capabilities_resolver = platform_capabilities_resolver
        self._builtin_skills = builtin_skills

        self._session_skill_root_resolver = session_manager.sandbox_skill_root

    def _workspace_context(self, session_id: str) -> WorkspaceRuntimeContext:
        if self._workspace_context_resolver is not None:
            return self._workspace_context_resolver(session_id)
        host_path = self._session_manager.sandbox_workspace_for_session(session_id)
        return WorkspaceRuntimeContext(
            host_path=host_path,
            tool_cwd=str(host_path),
            lease_binding="sandbox",
            validate_host_path=True,
        )

    def _build_context_services(
        self,
        *,
        session_id: str,
        user_workspace: Any,
        user_id: str | None = None,
        message: Any | None = None,
        memory_enabled: bool = False,
        biz_role_owner: str | None = None,
        registry_token: str | None = None,
        registry_allowed: bool = True,
        memory_state: dict[str, Any] | None = None,
        memory_commit_ref: list[Callable[[], None]] | None = None,
        app_runtime_note: str | None = None,
        topic_asset_refs: list[dict[str, str]] | None = None,
        topic_asset_note: TopicAssetSelection | None = None,
        room_note: str | None = None,
        runtime_notes_active: bool = False,
        channel_context: ChannelContext | None = None,
    ) -> ContextServices:
        """Expose the host's domain reads to Context loaders, once per run.

        Loaders never reach into the orchestrator; they call exactly one
        fetcher from this bag. Blocking reads are offloaded so the parallel
        gather stays on the event loop.
        """

        async def load_profile(_ctx: ContextLoadContext) -> str:
            if self._user_profile_resolver is None:
                return ""
            return await asyncio.to_thread(self._user_profile_resolver, session_id)

        async def load_customization(_ctx: ContextLoadContext) -> dict[str, Any]:
            if self._agent_customization_resolver is None:
                return {}
            return await asyncio.to_thread(self._agent_customization_resolver)

        async def load_env_keys(_ctx: ContextLoadContext) -> list[str]:
            return await asyncio.to_thread(self._resolve_env_keys, session_id)

        async def load_tree(_ctx: ContextLoadContext) -> WorkspaceTreeScan:
            return await asyncio.to_thread(_scan_workspace_tree, user_workspace)

        async def load_group_workspace(_ctx: ContextLoadContext) -> str | None:
            return await asyncio.to_thread(
                self._session_manager.group_workspace_context, session_id
            )

        async def load_assets(_ctx: ContextLoadContext) -> str | None:
            return await asyncio.to_thread(load_topic_asset_directory, self._session_manager.workspace, session_id, user_id)

        async def load_asset_refs(ctx: ContextLoadContext) -> TopicAssetSelection:
            if topic_asset_note is not None:
                return topic_asset_note
            if not runtime_notes_active:
                previous = ctx.prior.get("topic-asset-references")
                if previous and previous.value:
                    return TopicAssetSelection.from_dict({"refs": previous.value.source.data.get("refs"), "content": previous.value.content})
                return TopicAssetSelection()
            if not topic_asset_refs:
                return TopicAssetSelection()
            try:
                return await asyncio.to_thread(resolve_topic_asset_refs, self._session_manager.workspace, session_id, user_id, topic_asset_refs)
            except Exception:
                refs = normalize_topic_asset_refs(topic_asset_refs)
                return TopicAssetSelection(refs, "该资产已不可访问" if refs else "")

        async def load_scheduled_task(_ctx: ContextLoadContext) -> dict[str, Any] | None:
            return await asyncio.to_thread(self._session_manager.index.scheduled_task_context, session_id)

        services = ContextServices(
            scheduled_task=load_scheduled_task,
            topic_assets=load_assets,
            topic_asset_references=load_asset_refs,
            group_workspace=load_group_workspace,
            user_profile=load_profile,
            agent_customization=load_customization,
            environment_keys=load_env_keys,
            workspace_tree=load_tree,
        )

        async def load_channel_context(
            _ctx: ContextLoadContext,
        ) -> ChannelContext | None:
            return channel_context

        services = replace(services, channel_context=load_channel_context)
        connected = self._connected_computers_resolver
        if connected is not None:

            async def load_connected(_ctx: ContextLoadContext) -> str | None:
                return await asyncio.to_thread(connected, session_id)

            services = replace(services, connected_computers=load_connected)

        # getattr 而不是直接取属性：RuntimeQueryServices 也接受鸭子类型的 runtime
        # （测试和嵌入方用自己的对象），缺这个属性不该让整条上下文组装失败。
        phones = getattr(self, "_connected_phones_resolver", None)
        if phones is not None:

            async def load_connected_phones(_ctx: ContextLoadContext) -> str | None:
                # 注入的 resolver 可能是同步的（server 侧查库），也可能是 async
                # （要顺带问一次沙盒拿 adb 地址）。直接 to_thread 包 async 函数
                # 只会拿到一个没被 await 的 coroutine，最后在序列化时炸成
                # "Object of type coroutine is not JSON serializable"。
                if inspect.iscoroutinefunction(phones):
                    return await phones(session_id)
                result = await asyncio.to_thread(phones, session_id)
                if inspect.isawaitable(result):
                    return await result
                return result

            services = replace(services, connected_phones=load_connected_phones)

        mcp_app_context = self._mcp_app_context_resolver
        if mcp_app_context is not None:

            async def load_mcp_app_context(
                _ctx: ContextLoadContext,
            ) -> str | None:
                return await asyncio.to_thread(mcp_app_context, session_id)

            services = replace(services, mcp_app_context=load_mcp_app_context)
        browser_capability = getattr(self, "_browser_capability_resolver", None)
        if browser_capability is not None:
            async def load_browser_capability(_ctx: ContextLoadContext) -> dict[str, object] | None:
                return await browser_capability(session_id)
            services = replace(services, browser_capability=load_browser_capability)
        agents_md = self._sandbox_agents_md_resolver
        if agents_md is not None:

            async def load_agents_md(_ctx: ContextLoadContext) -> str | None:
                return await agents_md(session_id)

            services = replace(services, sandbox_agents_md=load_agents_md)
        group_instruction = self._group_instruction_resolver
        if group_instruction is not None:

            async def load_group_instruction(
                _ctx: ContextLoadContext,
            ) -> tuple[str, str] | None:
                return await asyncio.to_thread(group_instruction, session_id)

            services = replace(services, group_instruction=load_group_instruction)
        if memory_enabled and message is not None and self._memory_store is not None:

            async def load_memory(ctx: ContextLoadContext) -> Any:
                coordinator = MemoryInjectionCoordinator(
                    self._memory_store, self._memory_service
                )
                query = ctx.user_query or ""
                result = await asyncio.to_thread(
                    coordinator.inject_for_chat,
                    user_id=user_id,
                    query=query,
                    biz_role_owner=biz_role_owner,
                    update_hit_count=False,
                )
                if memory_state is not None:
                    memory_state["injection_result"] = result
                if memory_commit_ref is not None and result["injected"]:
                    memory_commit_ref[:] = [
                        lambda: coordinator.commit_hit_count(result)
                    ]
                return result

            services = replace(services, memory_recall=load_memory)
        if (
            self._skill_registry is not None
            and message is not None
            and registry_allowed
        ):

            async def load_skill_recommendations(
                ctx: ContextLoadContext,
            ) -> list[Any]:
                if ctx.user_query is None:
                    return []
                results = await asyncio.to_thread(
                    self._skill_registry.auto_search,
                    message,
                    session_dir=user_workspace,
                    registry_token=registry_token,
                )
                return [item for item in results if not item.local]

            services = replace(
                services, skill_recommendations=load_skill_recommendations
            )
        if runtime_notes_active:

            async def load_app_runtime(_ctx: ContextLoadContext) -> str | None:
                return app_runtime_note

            services = replace(services, application_runtime=load_app_runtime)

        if room_note is not None:

            async def load_chat_room(_ctx: ContextLoadContext) -> str | None:
                return room_note

            services = replace(services, chat_room=load_chat_room)
        return services

    def _resolve_env_keys(self, session_id: str) -> list[str]:
        """仅暴露 Bash 作用域的变量名（global 桶 + 会话 runtime_env）。"""
        if self._env_resolver is not None:
            try:
                keys = list(self._env_resolver(session_id, None).keys())
                keys.insert(0, "__FULL_BASELINE__")
                return keys
            except Exception:
                logger.warning(
                    "env resolver failed while building prompt", exc_info=True
                )
                return ["__UNAVAILABLE__"]
        return []

    async def _complete_prompt_assembly(
        self,
        prompt: PromptBuildResult,
        load_context: ContextLoadContext | None = None,
    ) -> AssembledPrompt:
        context = prompt.assemble_context
        system = prompt.assembly
        if context is None or system is None:
            if system is not None:
                return system
            return AssembledPrompt(
                system_prompt=prompt.system_prompt,
                contexts=(),
                trace=AssemblyTrace(system_sections=(), contexts=()),
            )
        reuse_frozen = load_context is not None and _reuses_frozen_run_context(
            load_context
        )
        if reuse_frozen and load_context is not None:
            from blade_agent.host.prompting.builtin.runtime import load_group_workspace
            from blade_agent.host.prompting.types import Present

            current_group = await load_group_workspace(load_context)
            previous_group = load_context.prior.get("chat-group-workspace")
            if isinstance(current_group, Present) and (
                previous_group is None
                or previous_group.value is None
                or current_group.value.content != previous_group.value.content
            ):
                reuse_frozen = False
        if reuse_frozen and load_context is not None:
            frozen = list(frozen_contexts_from_values(load_context.prior))
            from blade_agent.host.prompting.builtin.topic_assets import load_topic_assets
            frozen = [item for item in frozen if item.name != "chat-group-assets"]
            frozen.append(AssembledContext(name="chat-group-assets", order=346,
                result=await load_topic_assets(load_context), update_format="diff"))
            frozen.sort(key=lambda item: (item.order, item.name))
            return AssembledPrompt(
                system_prompt=system.system_prompt,
                contexts=tuple(frozen),
                contexts_frozen=True,
                trace=AssemblyTrace(
                    system_sections=system.trace.system_sections,
                    contexts=(),
                ),
            )
        if prompt.load_context_inputs is not None:
            context = await asyncio.to_thread(prompt.load_context_inputs, context)
            if load_context is not None:
                load_context = replace(load_context, snapshot=context)
        assemble_contexts = getattr(self._prompt_builder, "assemble_contexts", None)
        if callable(assemble_contexts):
            from blade_agent.host.prompting.builtin.topic_assets import clear_failed_selection

            assembly = await cast(Any, assemble_contexts)(
                load_context or load_context_for_snapshot(context),
                system=system,
            )
            return clear_failed_selection(assembly)
        assemble = getattr(self._prompt_builder, "assemble", None)
        if callable(assemble):
            return await cast(Awaitable[AssembledPrompt], assemble(context))
        return system

    def _resolve_max_turns(self, mode: ModeSpec) -> int:
        if mode.max_turns == _MODE_MAX_TURNS_DEFAULT:
            return self.config.max_turns
        return mode.max_turns

    def resolve_prompt_capabilities(self, user_id: str) -> dict[str, Any] | None:
        if self._platform_capabilities_resolver is None:
            return None
        try:
            return self._platform_capabilities_resolver(user_id)
        except Exception:
            logger.warning("platform capability lookup failed; hiding browser skill")
            return {"status": "unknown", "capabilities": []}

    def _build_prompt(
        self,
        *,
        message: Any | None,
        solution: Solution | None,
        session_id: str,
        biz_role_id: str | None = None,
        mode: ModeSpec,
        session_user_id: str | None,
        session_dir: Any,
        tools: list[Any],
        registry_allowed: bool = True,
        disable_tools: Sequence[str] = (),
        builtin_skills: list | None = None,
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        compaction_enabled: bool = False,
        child_agent: bool = False,
        loop_name: str = "root",
        child_skill_layer: str | None = None,
        active_skill_id: str | None = None,
        active_skill_aliases: tuple[str, ...] = (),
        defer_context: bool = False,
        render_system: bool = True,
        capabilities: dict[str, Any] | None = None,
    ) -> PromptBuildResult:
        workspace_context = self._workspace_context(session_id)
        bash_disabled = any(
            item in {"bash:Bash", "Bash", "builtin:Bash"} for item in disable_tools
        )
        effective_registry_allowed = registry_allowed and not bash_disabled
        prompt = self._prompt_builder.build_prompt(
            solution=solution,
            biz_role_id=biz_role_id,
            session_id=session_id,
            user_id=session_user_id,
            mode=mode,
            base_prompt=build_base_prompt(
                child_agent=child_agent,
                registry_allowed=effective_registry_allowed,
                disable_tools=disable_tools,
            ) if render_system else None,
            tools=tools,
            cwd=with_home_alias(workspace_context.tool_cwd),
            runtime_home=workspace_context.runtime_home,
            user_workspace=Path(session_dir),
            compaction_enabled=compaction_enabled,
            headless=headless,
            is_child_agent=child_agent,
            loop_name=loop_name,
            child_skill_layer=child_skill_layer,
            active_skill_id=active_skill_id,
            active_skill_aliases=active_skill_aliases,
            disable_tools=disable_tools,
            registry_allowed=effective_registry_allowed,
            output_schema=output_schema,
            render_system=render_system,
        )
        def load_inputs(snapshot: AssembleContext) -> AssembleContext:
            return self._load_prompt_context(snapshot, workspace_context, builtin_skills, capabilities)

        if prompt.assemble_context is None:
            return prompt
        if defer_context:
            return replace(prompt, load_context_inputs=load_inputs)
        return replace(prompt, assemble_context=load_inputs(prompt.assemble_context))

    def _load_prompt_context(
        self,
        snapshot: AssembleContext,
        workspace_context: WorkspaceRuntimeContext,
        builtin_skills: list | None,
        capabilities: dict[str, Any] | None,
    ) -> AssembleContext:
        from blade_agent.host.solutions.prompt_contribution import normalize_sandbox_ports

        session_id = snapshot.session_id
        session_dir = workspace_context.host_path
        session_skill_root = (
            self._session_skill_root_resolver(session_id)
            if self._session_skill_root_resolver is not None
            else Path(session_dir)
        )
        session_skill_display_root = (
            self._session_skill_display_root_resolver(session_id)
            if self._session_skill_display_root_resolver is not None
            else Path(session_dir)
        )
        session_skills = (
            self._skill_registry.get_session_skills(session_skill_root)
            if self._skill_registry is not None
            else []
        )
        if builtin_skills:
            seen_ids = {m.skill_id for m in builtin_skills}
            session_skills = list(builtin_skills) + [
                m for m in session_skills if m.skill_id not in seen_ids
            ]
        if capabilities is None:
            capabilities = self.resolve_prompt_capabilities(snapshot.user_id or "")
        if capabilities is not None and not (
            capabilities.get("status") == "known" and "browser.use" in capabilities.get("capabilities", [])
        ):
            session_skills = [meta for meta in session_skills if meta.skill_id != "sandbox-browser"]
        pending = (
            self._pending_plugin_config_resolver(session_id)
            if self._pending_plugin_config_resolver
            else set()
        )
        if pending:
            session_skills = [
                meta
                for meta in session_skills
                if not _is_plugin_projected_skill(meta, session_skill_root, pending)
            ]
        resolver = self._session_access_host_resolver
        access_host = resolver(session_id) if resolver is not None else None
        sandbox_ports = build_ports(
            self._session_manager,
            session_id,
            lambda _session_id: access_host,
        )
        from blade_agent.host.instructions.prompt_contribution import (
            build_instruction_inputs,
        )

        instruction_config, instruction_inline_sources = build_instruction_inputs(
            session_id=session_id,
            session_manager=self._session_manager,
            workspace=workspace_context,
            runtime=(
                self._instruction_runtime_resolver(session_id)
                if self._instruction_runtime_resolver is not None
                else None
            ),
        )
        return bind_instruction_snapshot(replace(
            snapshot,
            skills=tuple(session_skills),
            session_skill_root=session_skill_root,
            session_skill_display_root=session_skill_display_root,
            sandbox_ports=normalize_sandbox_ports(sandbox_ports),
            request_origin=(build_access_origin(access_host) or "").strip(),
            instruction_config=instruction_config,
            instruction_inline_sources=tuple(instruction_inline_sources),
        ))
