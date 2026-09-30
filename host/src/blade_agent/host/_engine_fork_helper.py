"""spawn_fork_agent extracted from _engine_helpers.py to stay within PyArmor trial size budget."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult
from blade_agent.core.tracing import (
    TRACE_SOURCE_HEADER,
    build_trace_headers,
    extract_trace_context,
)

from .fork_pause import ChildPauseState, build_child_pause_entry
from .memory import MemoryInjectionCoordinator, MemoryStore
from .knowledge_base import KnowledgeBaseSelection
from .topic_assets import TopicAssetSelection, load_topic_asset_directory
from .orchestrator.port_context import build_access_origin, build_sandbox_port_mappings
from .orchestrator.prompt import DEFAULT_CHILD_AGENT_BASE_PROMPT
from .orchestrator.run_timing import record_run_timing
from .orchestrator.chat_solution_setup import (
    apply_session_setup_snapshot,
    build_virtual_solution_from_session_setup_snapshot,
)
from .paths import with_home_alias
from .prompting.diagnostics import assembly_trace_as_dict
from .prompting.diagnostics import context_projection_trace_as_dict
from .prompting.context_projector import ContextProjector, PriorContextState
from .prompting.query import user_query
from .prompting.types import ContextLoadContext, ContextServices
from .projections._context import emit_context_entry
from .sessions import TEMPLATES, TemplateId
from .solutions import resolve_for_db
from .user_profile import UserProfileProvider, resolve_user_profile_prompt
from ._engine_helpers import (
    _find_session_skill,
    _with_parent_fork_tool_call_id,
    build_loop_turn_id_factory,
)

logger = logging.getLogger(__name__)

_FILTERED_TOOLS = frozenset({"plan", "confirm_plan", "ExitPlanMode"})
_ARGS_PREVIEW_MAX = 200


def _build_parent_history_summary(history: list[dict[str, Any]]) -> str:
    """Build a compact summary of the parent agent's tool call history.

    Instead of passing the full parent history (which wastes child tokens),
    we summarize each tool call as: tool_name(args_preview) → result_preview.
    Read/Write tools only show file paths, not content.
    """
    call_map: dict[str, tuple[str, str]] = {}
    for msg in history:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls") or []:
            fn = tc.get("function") or {}
            call_map[tc["id"]] = (fn.get("name", "?"), fn.get("arguments", "{}"))

    lines: list[str] = []
    seq = 0
    for msg in history:
        if msg.get("role") != "tool":
            continue
        tc_id = msg.get("tool_call_id", "")
        if tc_id not in call_map:
            continue
        tool_name, args_str = call_map[tc_id]
        if tool_name in _FILTERED_TOOLS:
            continue
        seq += 1
        result_raw = msg.get("content", "")

        args_preview = args_str[:_ARGS_PREVIEW_MAX]
        if len(args_str) > _ARGS_PREVIEW_MAX:
            args_preview += "..."

        if tool_name in ("Read", "builtin:Read"):
            try:
                import json as _json

                a = _json.loads(args_str)
                file_path = a.get("file_path") or a.get("path", "?")
            except Exception:
                file_path = "?"
            lines.append(f"{seq}. `Read` 读取了文件 `{file_path}`")
        elif tool_name in ("Write", "builtin:Write", "Edit", "builtin:Edit"):
            try:
                import json as _json

                a = _json.loads(args_str)
                file_path = a.get("file_path") or a.get("path", "?")
            except Exception:
                file_path = "?"
            verb = "写入" if "Write" in tool_name else "编辑"
            lines.append(f"{seq}. `{tool_name}` {verb}了文件 `{file_path}`")
        elif tool_name in ("Agent", "fork:Agent"):
            try:
                import json as _json

                a = _json.loads(args_str)
                desc = a.get("description", "")
                skill = a.get("skill_id", "")
            except Exception:
                desc, skill = "", ""
            label = f"技能 [{skill}]" if skill else f"任务「{desc}」"
            result_preview = (
                result_raw[:300] + "..." if len(result_raw) > 300 else result_raw
            )
            lines.append(f"{seq}. `Agent` 派生子智能体执行{label}")
            lines.append(f"   结果摘要：{result_preview}")
        else:
            result_preview = (
                result_raw[:200] + "..." if len(result_raw) > 200 else result_raw
            )
            lines.append(f"{seq}. `{tool_name}({args_preview})`")
            lines.append(f"   → {result_preview}")

    if not lines:
        return ""
    return (
        "# 父智能体操作历史\n\n"
        "以下是父智能体在派生你之前已完成的操作摘要。"
        "如需查看详细内容，可用 `Read` 工具读取相关文件。\n\n" + "\n".join(lines)
    )


async def spawn_fork_agent(
    *,
    request: Any,
    session_manager: Any,
    skill_registry: Any,
    builtin_skills: list[Any] | None = None,
    solution_registry: Any | None = None,
    session_solution_resolver: Callable[[str], Any | None] | None = None,
    prompt_builder: Any,
    llm: LLMClientProtocol,
    event_handler: EventHandler | None,
    tracing_provider: TracingProvider | None = None,
    memory_store: MemoryStore | None = None,
    on_entry: Callable[[str, dict[str, Any]], None] | None = None,
    on_child_pause: Callable[[ChildPauseState], None] | None = None,
    session_access_host_resolver: Callable[[str], Any | None] | None = None,
    tool_registry_token: str | None = None,
    user_profile_provider: UserProfileProvider | None = None,
    user_profile_subject_resolver: Callable[[str], str | None] | None = None,
    instruction_runtime_resolver: Callable[[str], Any] | None = None,
    sandbox_agents_md_resolver: Callable[[str], Any] | None = None,
    hook_runner_resolver: Callable[[str, str], Any] | None = None,
    group_instruction_resolver: Callable[[str], tuple[str, str] | None] | None = None,
    plugin_mcp_capabilities_resolver: Callable[[str], str | None] | None = None,
    plugin_skill_names_resolver: Callable[[str], set[str]] | None = None,
    pending_plugin_config_resolver: Callable[[str], set[str]] | None = None,
) -> ToolResult:
    """Run a fork agent loop — extracted from Engine for file-size reasons."""
    if request.tool_registry is None:
        return ToolResult(output="fork tool registry is not available", is_error=True)

    session_id = request.context.session_id
    session_info = session_manager.index.get(session_id)
    if session_info is None:
        return ToolResult(output="session not found", is_error=True)

    loop_name = f"agent:{uuid.uuid4().hex[:8]}"
    session_config = await asyncio.to_thread(session_manager.get_session_config, session_id)
    # 持久 session 在容器里的 cwd 必须与运行期 root resolver 保持一致，
    # 否则 sandbox runtime 会拒绝 cwd outside root。
    user_workspace = session_manager.sandbox_workspace_for_session(session_id)
    context_builder = await asyncio.to_thread(session_manager.context_builder, session_id)
    parent_llm_history = context_builder.build_llm_context()
    parent_history_summary = _build_parent_history_summary(parent_llm_history)
    context_builder = await asyncio.to_thread(session_manager.context_builder, session_id)
    root_prior = (
        await asyncio.to_thread(
            ContextProjector().prior_state,
            context_builder=context_builder,
            branch_tip=None,
            loop_name="root",
        )
        if callable(getattr(context_builder, "build_llm_context_entries", None))
        else None
    )
    root_kb_prior = (
        root_prior.values.get("knowledge-base-notes")
        if root_prior is not None
        else None
    )
    root_kb_value = root_kb_prior.value if root_kb_prior is not None else None
    root_kb_selection: KnowledgeBaseSelection | None = None
    if root_kb_value is not None and isinstance(root_kb_value.content, str):
        raw_ids = root_kb_value.source.data.get("kb_ids")
        if isinstance(raw_ids, list) and all(
            isinstance(item, int) and not isinstance(item, bool) and item > 0
            for item in raw_ids
        ):
            root_kb_selection = KnowledgeBaseSelection(
                kb_ids=tuple(raw_ids),
                content=root_kb_value.content,
            )

    resolved = resolve_for_db(
        solution_id=getattr(session_info, "solution_id", None),
        template_id=getattr(session_info, "template_id", None),
    )
    resolved_kind = resolved.kind
    resolved_id = resolved.id
    template = None
    solution = None
    prompt_biz_role_id = getattr(session_info, "biz_role_id", None)
    if resolved_kind == "solution":
        if solution_registry is None:
            return ToolResult(
                output="solution registry is not available", is_error=True
            )
        else:
            solution = (
                session_solution_resolver(session_id)
                if session_solution_resolver is not None
                else solution_registry.get(resolved_id)
            )
            if solution is None:
                return ToolResult(
                    output=f"solution '{resolved_id}' is not available for this session",
                    is_error=True,
                )
            solution = apply_session_setup_snapshot(
                session_manager, session_id, solution
            )
    else:
        template = TEMPLATES[TemplateId(resolved_id)]
    virtual_solution, virtual_biz_role_id = (
        build_virtual_solution_from_session_setup_snapshot(
            session_manager,
            session_id,
        )
    )
    if virtual_solution is not None:
        template = None
        solution = virtual_solution
        resolved_kind = "solution"
        if virtual_biz_role_id:
            prompt_biz_role_id = virtual_biz_role_id

    skill_layer = None
    active_skill_id = request.skill_id or None
    active_skill_aliases = (request.skill_id,) if request.skill_id else ()
    if request.skill_id:
        if resolved_kind == "solution":
            meta = _find_session_skill(
                skill_registry,
                session_manager.sandbox_skill_root(session_id),
                request.skill_id,
            )
            if meta is None:
                return ToolResult(
                    output=f"skill '{request.skill_id}' is not available in this solution",
                    is_error=True,
                )
            active_skill_id = meta.skill_id
            active_skill_aliases = meta.aliases()
            skill_body = await asyncio.to_thread(
                Path(meta.md_path).read_text, encoding="utf-8"
            )
        else:
            try:
                skill_body = skill_registry.get_body(request.skill_id)
            except Exception:
                skill_body = ""
        skill_layer = (
            f"<skill-context>\n{skill_body}\n</skill-context>" if skill_body else None
        )

    # 会话关掉记忆后，子 agent 也不该再拿到记忆——主对话与 use_skill 都按这个开关
    # 判断，这里漏掉的话用户在界面上关了记忆，子 agent 照样注入。
    memory_enabled = bool(getattr(session_info, "memory_enabled", True))

    async def _load_child_memory(_ctx: Any) -> Any:
        coordinator = MemoryInjectionCoordinator(memory_store)
        return await asyncio.to_thread(
            coordinator.inject,
            user_id=session_info.user_id,
            skill_name=request.skill_id or None,
        )

    access_host = (
        session_access_host_resolver(session_id)
        if session_access_host_resolver is not None
        else None
    )
    sandbox_ports = build_sandbox_port_mappings(
        session_manager,
        session_id,
        lambda _session_id: access_host,
    )
    get_session_skills = getattr(skill_registry, "get_session_skills", None)
    get_skill_root = getattr(session_manager, "sandbox_skill_root", None)
    skills = (
        get_session_skills(get_skill_root(session_id))
        if callable(get_session_skills) and callable(get_skill_root)
        else []
    )
    seen_skill_ids = {meta.skill_id for meta in (builtin_skills or [])}
    skills = list(builtin_skills or []) + [
        meta for meta in skills if meta.skill_id not in seen_skill_ids
    ]
    if pending_plugin_config_resolver is not None and callable(get_skill_root):
        from .orchestrator.chat import _is_plugin_projected_skill

        pending = pending_plugin_config_resolver(session_id)
        pending_root = get_skill_root(session_id)
        if pending and isinstance(pending_root, (str, Path)):
            skills = [meta for meta in skills if not _is_plugin_projected_skill(meta, Path(pending_root), pending)]
    # Native/daemon child agents cannot execute plugin MCP. Keep their prompt
    # truthful by omitting plugin-owned projections, just like the parent chat.
    if request.context.path_namespace == "native":
        session_root = get_skill_root(session_id) if callable(get_skill_root) else None
        if session_root is not None:
            trusted_plugin_names = (
                plugin_skill_names_resolver(session_id)
                if plugin_skill_names_resolver is not None
                else None
            )
            filtered = []
            for meta in skills:
                try:
                    relative = Path(meta.md_path).resolve().relative_to(Path(session_root).resolve())
                    namespace = Path(session_root) / relative.parts[0]
                    if relative.parts and (
                        relative.parts[0] in trusted_plugin_names
                        if trusted_plugin_names is not None
                        else any(namespace.rglob(".plugin-owner"))
                    ):
                        continue
                except (OSError, RuntimeError, ValueError, AttributeError):
                    pass
                filtered.append(meta)
            skills = filtered
    child_cwd = (
        request.context.cwd
        if request.context.path_namespace == "native"
        else str(user_workspace)
    )
    from blade_agent.host.instructions.prompt_contribution import (
        build_instruction_inputs,
    )

    instruction_config, instruction_inline_sources = build_instruction_inputs(
        session_id=session_id,
        session_manager=session_manager,
        workspace=request.context,
        runtime=(
            instruction_runtime_resolver(session_id)
            if instruction_runtime_resolver is not None
            else None
        ),
    )
    sandbox_agents_md = (
        await sandbox_agents_md_resolver(session_id)
        if sandbox_agents_md_resolver is not None
        else None
    )

    async def _load_child_profile(_ctx: Any) -> str:
        return await asyncio.to_thread(
            resolve_user_profile_prompt,
            user_profile_provider,
            user_profile_subject_resolver,
            session_id,
        )

    async def _load_child_group_instruction(_ctx: Any) -> tuple[str, str] | None:
        return await asyncio.to_thread(group_instruction_resolver, session_id)

    async def _load_child_plugin_mcp(_ctx: Any) -> str | None:
        # 子智能体与父级在同一会话沙盒里，已启用插件的 MCP 工具索引同样投影。
        return await asyncio.to_thread(plugin_mcp_capabilities_resolver, session_id)

    async def _load_child_agents_md(_ctx: Any) -> str | None:
        return sandbox_agents_md

    async def _load_child_topic_assets(_ctx: Any) -> str | None:
        if request.context.path_namespace != "sandbox":
            return None
        return await asyncio.to_thread(load_topic_asset_directory, session_manager.workspace, session_id, session_info.user_id)

    async def _load_child_topic_asset_refs(_ctx: Any) -> TopicAssetSelection:
        if request.context.path_namespace != "sandbox":
            return TopicAssetSelection()
        value = root_prior.values.get("topic-asset-references") if root_prior else None
        if value and value.value:
            return TopicAssetSelection.from_dict({"refs": value.value.source.data.get("refs"), "content": value.value.content})
        return TopicAssetSelection()

    async def _load_child_knowledge_bases(_ctx: Any) -> KnowledgeBaseSelection:
        assert root_kb_selection is not None
        return root_kb_selection

    child_services = ContextServices(
        topic_assets=_load_child_topic_assets,
        topic_asset_references=_load_child_topic_asset_refs,
        memory_recall=(
            _load_child_memory
            if memory_store is not None and memory_enabled
            else None
        ),
        user_profile=_load_child_profile if user_profile_provider is not None else None,
        sandbox_agents_md=(
            _load_child_agents_md if sandbox_agents_md_resolver is not None else None
        ),
        group_instruction=(
            _load_child_group_instruction
            if group_instruction_resolver is not None
            else None
        ),
        plugin_mcp_capabilities=(
            _load_child_plugin_mcp
            if plugin_mcp_capabilities_resolver is not None
            else None
        ),
        knowledge_base_notes=(
            _load_child_knowledge_bases if root_kb_selection is not None else None
        ),
    )

    def _build_child_prompt() -> Any:
        return prompt_builder.build_prompt(
            template=template,
            solution=solution,
            biz_role_id=prompt_biz_role_id,
            session_id=session_id,
            user_id=getattr(session_info, "user_id", None),
            mode=session_manager.mode_manager.get_spec(request.context.mode),
            base_prompt=DEFAULT_CHILD_AGENT_BASE_PROMPT,
            tools=request.tool_registry.list_tools(),
            skills=skills,
            cwd=with_home_alias(
                child_cwd
                if request.context.path_namespace == "native"
                else session_manager.workspace_display_path(session_id)
            ),
            runtime_home=request.context.runtime_home,
            path_namespace=request.context.path_namespace,
            user_workspace=user_workspace,
            session_skill_root=(
                Path(get_skill_root(session_id)) if callable(get_skill_root) else None
            ),
            sandbox_ports=sandbox_ports,
            request_origin=build_access_origin(access_host),
            is_child_agent=True,
            loop_name=loop_name,
            child_skill_layer=skill_layer,
            active_skill_id=active_skill_id,
            active_skill_aliases=active_skill_aliases,
            instruction_config=instruction_config,
            instruction_inline_sources=instruction_inline_sources,
        )

    prompt = await asyncio.to_thread(_build_child_prompt)
    assemble_context = getattr(prompt, "assemble_context", None)
    assemble_contexts = getattr(prompt_builder, "assemble_contexts", None)
    assembly = getattr(prompt, "assembly", None)
    if (
        assemble_context is not None
        and assembly is not None
        and callable(assemble_contexts)
    ):
        child_load_context = ContextLoadContext(
            snapshot=assemble_context,
            session_id=session_id,
            user_id=getattr(session_info, "user_id", None),
            loop_name=loop_name,
            start_reason="child-start",
            user_message=request.prompt,
            user_query=user_query(request.prompt),
            services=child_services,
            shared=assemble_context.shared,
        )
        assembly = await assemble_contexts(child_load_context, system=assembly)
    projection = None
    child_context_messages: list[dict[str, Any]] = []
    if assembly is not None:
        projection = await asyncio.to_thread(
            ContextProjector().project,
            session_id=session_id,
            context_builder=context_builder,
            expected=assembly.contexts,
            branch_tip=None,
            loop_name=loop_name,
            prior=PriorContextState(),
        )
        child_context_messages = [
            item.message for item in projection.projected if item.message is not None
        ]
    system_prompt = (
        assembly.system_prompt if assembly is not None else prompt.system_prompt
    )

    async def _resolve_child_system_prompt() -> str:
        # 子智能体的系统提示词在派生时冻结；用户偏好等动态来源由 Context 承载，
        # 不在这里每个工具往返重新读取。
        return system_prompt

    child_decision_trace: dict[str, Any] = {}
    if assembly is not None:
        child_decision_trace["assembly"] = assembly_trace_as_dict(assembly.trace)
    if projection is not None:
        child_decision_trace["projection"] = context_projection_trace_as_dict(
            projection
        )

    user_prompt_parts: list[str] = []
    if parent_history_summary:
        user_prompt_parts.append(parent_history_summary)
    user_prompt_parts.append(f"# 你的任务\n\n{request.prompt}")
    user_prompt = "\n\n---\n\n".join(user_prompt_parts)

    handler = request.context.event_handler or event_handler
    ok = True
    error: str | None = None
    # 子运行的真实区间：起点与 agent:start 同一执行边界采样，finally 结算。
    run_id = uuid.uuid4().hex
    run_started_monotonic = time.monotonic()
    run_started_at = datetime.now(timezone.utc).isoformat()
    run_status = "completed"
    first_child_entry_id: str = ""
    _, parent_chat_run_id, _ = extract_trace_context(request.context.trace_context)
    child_trace_context = (
        build_trace_headers(
            session_id,
            parent_chat_run_id,
            loop_name,
            source=str(request.context.trace_context.get(TRACE_SOURCE_HEADER, "ui")),
        )
        if parent_chat_run_id
        else None
    )
    # 评测可观测性：fork 子 agent 是独立 agent 实例（agent_id = loop_name）
    # 父 agent_id 取自 request.context.loop_name；call_role 仍是 "main"（在 fork 视角它就是 main）。
    from .eval_headers import agent_id_from_loop_name, merge_eval_headers

    child_agent_id = agent_id_from_loop_name(loop_name)
    parent_agent_id = agent_id_from_loop_name(
        getattr(request.context, "loop_name", None)
    )
    eval_extra = merge_eval_headers(
        child_trace_context,
        session_id,
        agent_id=child_agent_id,
        parent_agent_id=parent_agent_id,
        agent_kind="fork",
        call_role="main",
    )
    llm_config = LLMRequestConfig(
        model=session_config.model,
        enable_thinking=session_config.enable_thinking,
        extra_headers=eval_extra,
    )
    turn_id_factory = build_loop_turn_id_factory(loop_name)
    emit(
        handler,
        "agent:start",
        session_id,
        loop_name=loop_name,
        skill_id=request.skill_id,
        description=request.description,
        prompt=request.prompt,
        parent_fork_tool_call_id=str(request.parent_tool_call_id or ""),
        started_at=run_started_at,
        run_id=run_id,
    )
    # 会话级 hook 对子智能体同样生效——否则任何被 hook 拦截的操作,换成
    # fork/工作流步骤来做就能绕过。解析失败不阻断 fork,记日志继续。
    # cwd 传 callable:子智能体保留了工作区切换工具,同一次 fork 里切了项目,
    # 后续 hook 必须在新目录里执行,构造时抓死初始值会查/改错项目。
    def _child_hook_cwd() -> str:
        if request.context.path_namespace == "native":
            # native/daemon 也要动态:父上下文若带 cwd_resolver 就现取,
            # 冻结快照会让子体 workspace:CD 之后的工具/hook 留在旧项目
            if request.context.cwd_resolver is not None:
                return request.context.cwd_resolver()
            return request.context.cwd
        return str(session_manager.sandbox_workspace_for_session(session_id))

    child_hook_runner = None
    if hook_runner_resolver is not None:
        try:
            child_hook_runner = await asyncio.to_thread(
                hook_runner_resolver, session_id, _child_hook_cwd
            )
        except Exception:
            logger.warning("fork hook runner 解析失败,子智能体本次无 hook", exc_info=True)

    def _capture_child_entry(entry: dict[str, Any]) -> str:
        nonlocal first_child_entry_id
        persisted_entry = _with_parent_fork_tool_call_id(
            entry, request.parent_tool_call_id
        )
        entry_id = on_entry(  # type: ignore[misc]
            loop_name,
            persisted_entry,
        )
        if entry.get("kind") == "context" and isinstance(entry_id, str) and entry_id:
            emit_context_entry(
                handler,
                session_id=session_id,
                entry_id=entry_id,
                entry={**persisted_entry, "loop_name": loop_name},
            )
        if not first_child_entry_id and isinstance(entry_id, str) and entry_id:
            first_child_entry_id = entry_id
        return entry_id

    if projection is not None and on_entry is not None:
        for entry in projection.history_entries:
            _capture_child_entry(entry)

    try:
        result = await agent_loop(
            llm=llm,
            llm_config=llm_config,
            system_prompt=system_prompt,
            history=[*child_context_messages, {"role": "user", "content": user_prompt}],
            get_tool_specs=request.tool_registry.to_llm_schema,
            call_tool=request.tool_registry.call_tool,
            resolve_tool_name=request.tool_registry.resolve_from_llm,
            context=ToolCallContext(
                session_id=session_id,
                loop_name=loop_name,
                cwd=child_cwd,
                # 工具与 hook 用同一个动态 cwd:子智能体切了项目后,不能出现
                # hook 查新目录、Bash/文件工具却仍在旧目录执行的分裂
                cwd_resolver=_child_hook_cwd,
                runtime_home=request.context.runtime_home,
                path_namespace=request.context.path_namespace,
                max_turns=request.max_turns,
                trace_context=child_trace_context,
                event_handler=handler,
                mode=request.context.mode,
                tool_registry=request.tool_registry,
                turn_id_factory=turn_id_factory,
                take_background_notifications=request.context.take_background_notifications,
                confirm_background_notified=request.context.confirm_background_notified,
                wait_for_background_completion=request.context.wait_for_background_completion,
                on_background_task_completed=request.context.on_background_task_completed,
                model=request.context.model,
            ),
            pause_on_tools={"builtin:AskUserQuestion"},
            max_turns=request.max_turns,
            hook_runner=child_hook_runner,
            event_handler=handler,
            on_entry=_capture_child_entry
            if on_entry is not None
            else None,
            plan_progress_tracker=request.plan_progress_tracker,
            tracing_provider=tracing_provider,
            system_prompt_resolver=_resolve_child_system_prompt,
            decision_trace_resolver=lambda: child_decision_trace,
        )
        if result.finish_reason == "paused" and result.pause_tool is not None:
            run_status = "paused"
            child_pause_tool = dict(result.pause_tool)
            child_pause_tool_call_id = str(child_pause_tool.get("tool_call_id") or "")
            child_pause_entry = build_child_pause_entry(
                parent_loop_name=request.context.loop_name,
                parent_tool_call_id=str(request.parent_tool_call_id or ""),
                child_loop_name=loop_name,
                description=request.description,
                pause_tool_data=child_pause_tool,
            )
            if request.context.persist_entry is not None:
                request.context.persist_entry(
                    request.context.loop_name, child_pause_entry
                )
            else:
                history_store = await asyncio.to_thread(session_manager.history_store, session_id)
                history_store.append(child_pause_entry)
            if child_pause_tool_call_id and on_child_pause is not None:
                dynamic_entries: tuple[Any, ...] = ()
                dynamic_snapshot = getattr(
                    request.tool_registry,
                    "dynamic_tool_entries",
                    None,
                )
                if callable(dynamic_snapshot):
                    dynamic_entries = tuple(dynamic_snapshot())
                pause_prompt = await asyncio.to_thread(_build_child_prompt)
                on_child_pause(
                    ChildPauseState(
                        session_id=session_id,
                        child_loop_name=loop_name,
                        child_pause_tool_call_id=child_pause_tool_call_id,
                        parent_loop_name=request.context.loop_name,
                        parent_tool_call_id=str(request.parent_tool_call_id or ""),
                        description=request.description,
                        skill_id=request.skill_id,
                        system_prompt=pause_prompt.system_prompt,
                        tool_registry_token=tool_registry_token,
                        llm_config=llm_config,
                        mode=request.context.mode,
                        cwd=child_cwd,
                        max_turns_remaining=max(
                            request.max_turns - result.turns_used, 0
                        ),
                        parent_trace_context=(
                            dict(request.context.trace_context)
                            if request.context.trace_context is not None
                            else None
                        ),
                        initial_user_prompt=user_prompt,
                        parent_llm_history_snapshot=[
                            dict(message)
                            for message in parent_llm_history
                            if not message.get("_context")
                        ],
                        pause_tool=child_pause_tool,
                        runtime_tool_names=frozenset(
                            request.tool_registry.list_runtime_names()
                        ),
                        dynamic_tool_entries=dynamic_entries,
                        include_providers=request.include_providers,
                        exclude_tools=request.exclude_tools,
                    )
                )
            pause_payload = {
                **child_pause_tool,
                "parent_fork_tool_call_id": str(request.parent_tool_call_id or ""),
                "source_loop": {
                    "name": loop_name,
                    "description": request.description,
                },
            }
            emit(
                handler,
                "loop:child_pause",
                session_id,
                loop_name=loop_name,
                child_loop_name=loop_name,
                child_pause_tool_call_id=child_pause_tool_call_id,
                parent_loop_name=request.context.loop_name,
                parent_fork_tool_call_id=str(request.parent_tool_call_id or ""),
                description=request.description,
                pause_tool_data=pause_payload,
            )
            return ToolResult(
                output=result.output,
                metadata={"finish_reason": result.finish_reason},
                pause=pause_payload,
            )
        metadata: dict[str, Any] | None = None
        if result.finish_reason != "completed":
            metadata = {"finish_reason": result.finish_reason}
        return ToolResult(output=result.output, metadata=metadata)
    except asyncio.CancelledError:
        # 用户停止：子运行被真实中断，不能记成 completed。
        run_status = "cancelled"
        raise
    except Exception as exc:
        ok = False
        run_status = "failed"
        error = str(exc)
        return ToolResult(output=error, is_error=True)
    finally:
        run_duration_ms = int((time.monotonic() - run_started_monotonic) * 1000)
        emit(
            handler,
            "agent:end",
            session_id,
            loop_name=loop_name,
            skill_id=request.skill_id,
            description=request.description,
            parent_fork_tool_call_id=str(request.parent_tool_call_id or ""),
            ok=ok,
            error=error,
            # 子运行区间走既有事件种类，只补时序字段（#2581 I4/A3）。
            run_started_at=run_started_at,
            run_duration_ms=run_duration_ms,
            run_status=run_status,
        )
        try:
            record_run_timing(
                (await asyncio.to_thread(session_manager.history_store, session_id)),
                run_id=run_id,
                scope="subagent",
                loop_name=loop_name,
                started_at=run_started_at,
                duration_ms=run_duration_ms,
                status=run_status,  # type: ignore[arg-type]
                anchor_entry_id=first_child_entry_id,
                parent_fork_tool_call_id=str(request.parent_tool_call_id or ""),
            )
        except Exception:
            # 时序是诊断数据，落盘失败不能影响子智能体的返回结果。
            logger.warning("记录子智能体运行区间失败", exc_info=True)
