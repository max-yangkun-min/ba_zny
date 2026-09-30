"""Server-owned inputs for the Go runner; no existing chat entry calls these routes."""

from __future__ import annotations

import asyncio
import json
import shlex
import shutil
import uuid
from dataclasses import asdict
from pathlib import Path
import tempfile
from typing import Any, cast

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host.orchestrator.tool_registry_setup import build_mode_tool_registry
from blade_agent.host.knowledge_base import KnowledgeBaseSelection
from blade_agent.host.memory import MemoryInjectionCoordinator
from blade_agent.host.prompting.context_projector import ContextProjector, PriorContextState
from blade_agent.host.prompting.query import user_query
from blade_agent.host.prompting.types import Absent, ContextLoadContext, ContextServices, Present, Unavailable
from blade_agent.host.sessions import ContextBuilder
from blade_agent.host.solutions import build_biz_role_owner, solution_ref_manifest_id
from blade_agent.core.runtime.types import ToolCallContext, ToolSpec, LLMRequestConfig
from blade_agent.host.resources.limits import LIMITS
from blade_agent.host.resources.runtime import _drain
from blade_agent.host.resources.workflow import HARNESS_FILENAME, HARNESS_SOURCE, discover_workflows, read_flow_inputs
from blade_agent.host.llm.client import _reasoning_decision, _resolve_dialect_for
from blade_agent.host.llm.compat import ReasoningLevel
from blade_agent.server import deps, service_auth

router = APIRouter(prefix="/internal/runner", include_in_schema=False)


class ChatInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    message: Any | None = None
    display_message: Any | None = None
    client_request_id: str | None = None
    model_override: str | None = None
    thinking_override: bool | None = None
    reasoning_level_override: str | None = None
    branch_tip: str | None = None
    headless: bool = False
    output_schema: dict[str, Any] | None = None
    compaction_ratio: float | None = None
    start_reason: str = "user"
    app_runtime_note: str | None = None
    kb_note: dict[str, Any] | None = None
    room_note: str | None = None


class RunLookup(BaseModel):
    session_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    input: ChatInput | None = None


def _owned_session(engine: Any, lookup: RunLookup) -> Any:
    session = engine.get_session(lookup.session_id)
    if session is None or session.user_id != lookup.user_id:
        raise HTTPException(404, "找不到会话")
    return session


def _run_spec_and_prompt(engine: Any, lookup: RunLookup) -> tuple[dict[str, Any], Any]:
    session = _owned_session(engine, lookup)
    manager = engine.session_manager
    history = engine.get_messages(lookup.session_id)
    stored = next((entry["message"] for entry in reversed(history)
                    if entry.get("kind") == "message"
                    and isinstance(entry.get("message"), dict)
                    and entry["message"].get("role") == "user"), None)
    input = lookup.input
    message = input.message if input is not None and input.message is not None else (
        stored.get("_runtime_content", stored.get("content")) if stored else None
    )
    if message is None:
        raise HTTPException(409, "会话还没有用户消息")
    mode = manager.mode_manager.get_spec(manager.get_mode(lookup.session_id))
    orchestrator = engine.chat_orchestrator
    tool_registry = build_mode_tool_registry(
        orchestrator._tool_registry, mode.tool_filter,
        disable_tools=getattr(session, "disable_tools", ()),
    )
    solution = engine.get_session_solution(lookup.session_id)
    tool_specs = tool_registry.list_tools()
    prompt = orchestrator._build_prompt(
        message=message, template=None, solution=solution,
        session_id=lookup.session_id,
        biz_role_id=getattr(session, "biz_role_id", None), mode=mode,
        session_user_id=lookup.user_id,
        session_dir=orchestrator._workspace_context(lookup.session_id).host_path,
        tools=tool_specs,
        registry_allowed=solution.skill_tools_enabled if solution else True,
        headless=input.headless if input else bool(getattr(session, "is_headless", False)),
        output_schema=input.output_schema if input else None,
        builtin_skills=(orchestrator._builtin_skills_resolver(lookup.session_id)
                        if orchestrator._builtin_skills_resolver else orchestrator._builtin_skills),
    )
    config = manager.get_session_config(lookup.session_id)
    model = (input.model_override if input else None) or mode.model_override or config.model or orchestrator._llm.default_model
    profile = engine.resolve_model_profile(model)
    effective_thinking = (input.thinking_override if input and input.thinking_override is not None
                          else config.enable_thinking)
    profile = profile.with_request(LLMRequestConfig(
        enable_thinking=effective_thinking,
        reasoning_level=input.reasoning_level_override if input else None,
    ))
    compat = _resolve_dialect_for(profile, supports_vision=profile.supports_vision).compat
    decision = _reasoning_decision(profile, compat)
    if decision.wire_value is not None:
        thinking_extra, thinking_kwargs = compat.build_thinking_params(
            profile.enable_thinking, cast(ReasoningLevel | None, decision.level), decision.wire_value,
        )
    else:
        thinking_extra, thinking_kwargs = compat.build_thinking_params(
            profile.enable_thinking, cast(ReasoningLevel | None, decision.level),
        )
    # Do not freeze headers, URL userinfo or free-form provider body fields:
    # all can carry credentials. GetCredential returns them for run memory only.
    provider = {
        "model": profile.model,
        "enable_thinking": profile.enable_thinking,
        "thinking_params": {**thinking_extra, **thinking_kwargs},
        "requires_reasoning_replay": compat.requires_reasoning_replay,
        "replay_assistant_reasoning_content": compat.replay_assistant_reasoning_content,
        "context_window": profile.context_window,
        "supports_vision": profile.supports_vision,
        "tool_result_image_mode": profile.tool_result_image_mode,
        "max_tokens": profile.max_tokens,
        "temperature": profile.temperature,
        "top_p": profile.top_p,
    }
    runtime = deps.get_session_runtime_index().get(lookup.session_id)
    workspace = orchestrator._workspace_context(lookup.session_id)
    tool_schemas = tool_registry.to_llm_schema()
    spec = {
        "session_id": lookup.session_id,
        "user_id": lookup.user_id,
        "message": message,
        "model": model,
        "provider": provider,
        "system_prompt": prompt.system_prompt,
        "tools": tool_schemas,
        "tool_specs": [asdict(tool) for tool in tool_specs],
        "tool_names": {item["function"]["name"]: tool_registry.resolve_from_llm(item["function"]["name"])
                       for item in tool_schemas},
        "runtime_type": runtime.runtime_type if runtime else "sandbox",
        "daemon_id": runtime.daemon_id if runtime else None,
        # P9 supplies the live sandbox endpoint on the trusted runtime binding.
        # Never accept either value from StartRun input.
        "sandbox_address": getattr(runtime, "sandbox_address", None) if runtime else None,
        "container_id": getattr(runtime, "container_id", None) if runtime else None,
        "bg_host_root": str(manager.bg_logs_dir(lookup.session_id)),
        "bg_container_root": (
            "/var/blade/bg" if getattr(engine, "_uses_home_volume", lambda _user: False)(lookup.user_id)
            else str(manager.runtime_state_display_path(lookup.session_id) / "bg_logs")
        ),
        "cwd": workspace.tool_cwd,
        "runtime_home": workspace.runtime_home,
        "path_namespace": workspace.path_namespace,
        "max_turns": orchestrator._resolve_max_turns(mode),
        "headless": input.headless if input else bool(getattr(session, "is_headless", False)),
        "branch_tip": (input.branch_tip if input and input.branch_tip is not None
                       else manager.history_store(lookup.session_id).active_branch),
        "start_reason": input.start_reason if input else "user",
        "client_request_id": input.client_request_id if input else None,
        "display_message": (input.display_message if input and input.display_message is not None
                            else stored.get("content") if stored else message),
        "model_override": input.model_override if input else None,
        "thinking_override": (input.thinking_override if input and input.thinking_override is not None
                              else config.enable_thinking),
        "reasoning_level_override": input.reasoning_level_override if input else None,
        "tool_approval_override": None,
        "output_schema": input.output_schema if input else None,
        "compaction_ratio": (input.compaction_ratio if input and input.compaction_ratio is not None
                             else getattr(session, "compaction_ratio", None)),
        "app_runtime_note": input.app_runtime_note if input else None,
        "kb_note": input.kb_note if input else None,
        "room_note": input.room_note if input else None,
    }
    return spec, prompt


def _run_spec(engine: Any, lookup: RunLookup) -> dict[str, Any]:
    return _run_spec_and_prompt(engine, lookup)[0]


@router.post("/context-atoms")
async def load_context_atoms(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    spec, prompt = await asyncio.to_thread(_run_spec_and_prompt, engine, lookup)
    assembly, _ = await _assemble_context(
        engine, lookup, prompt, spec["message"], "root", spec["branch_tip"], spec["start_reason"]
    )
    return {"atoms": [_serialize_atom(item) for item in assembly.contexts]}


def _serialize_atom(item: Any) -> dict[str, Any]:
    result = item.result
    if isinstance(result, Present):
        status, value, error_code = "present", asdict(result.value), None
    elif isinstance(result, Unavailable):
        status, value, error_code = "unavailable", None, result.error_code
    else:
        assert isinstance(result, Absent)
        status, value, error_code = "absent", None, None
    return {
        "name": item.name, "order": item.order, "status": status,
        "value": value, "error_code": error_code,
        "update_format": item.update_format,
        "injection_policy": item.injection_policy,
        "retained_value": asdict(item.retained_value) if item.retained_value else None,
    }


async def _assemble_context(
    engine: Any, lookup: RunLookup, prompt: Any, message: Any,
    loop_name: str, branch_tip: str | None, start_reason: str,
) -> tuple[Any, ContextBuilder | None]:
    snapshot = getattr(prompt, "assemble_context", None)
    if snapshot is None:
        return await engine.chat_orchestrator._complete_prompt_assembly(prompt), None
    orchestrator = engine.chat_orchestrator
    def read_session_context() -> tuple[Any, Any, Any, Any]:
        history_store = engine.session_manager.history_store(lookup.session_id)
        return (
            history_store, engine.get_session_solution(lookup.session_id), _owned_session(engine, lookup),
            engine.session_manager.read_chat_runtime(
                lookup.session_id, lookup.input.client_request_id if lookup.input else ""
            )[2] if loop_name == "root" else None,
        )

    history_store, solution, session, channel_context = await asyncio.to_thread(read_session_context)
    builder = ContextBuilder(history_store)
    prior = (
        await asyncio.to_thread(
            ContextProjector().prior_state,
            context_builder=builder, branch_tip=branch_tip, loop_name=loop_name,
        )
        if loop_name == "root" else PriorContextState()
    )
    input = lookup.input
    kb_note = None
    if input and input.kb_note is not None:
        kb_note = KnowledgeBaseSelection(
            kb_ids=tuple(input.kb_note.get("kb_ids", ())),
            content=str(input.kb_note.get("content", "")),
        )
    elif loop_name != "root":
        root_prior = await asyncio.to_thread(
            ContextProjector().prior_state,
            context_builder=builder, branch_tip=None, loop_name="root",
        )
        root_kb = root_prior.values.get("knowledge-base-notes")
        if root_kb and root_kb.value and isinstance(root_kb.value.content, str):
            ids = root_kb.value.source.data.get("kb_ids")
            if isinstance(ids, list) and all(isinstance(item, int) and item > 0 for item in ids):
                kb_note = KnowledgeBaseSelection(kb_ids=cast(tuple[int, ...], tuple(ids)), content=root_kb.value.content)
    registry_token = await deps.get_registry_pat_for_user_async(lookup.user_id) if loop_name == "root" else None
    biz_role_owner = build_biz_role_owner(
        solution_ref_manifest_id(solution.ref) if solution and solution.ref else (
            solution.id if solution else None
        ),
        getattr(session, "biz_role_id", None),
    )
    services = orchestrator._build_context_services(
        session_id=lookup.session_id,
        user_workspace=snapshot.workspace.host_path,
        user_id=lookup.user_id,
        message=message,
        memory_enabled=bool(getattr(session, "memory_enabled", True)),
        biz_role_owner=biz_role_owner,
        registry_token=registry_token,
        registry_allowed=solution.skill_tools_enabled if solution else True,
        app_runtime_note=input.app_runtime_note if input else None,
        kb_note=kb_note,
        room_note=input.room_note if input else None,
        runtime_notes_active=start_reason not in {"ask-user-resume", "parent-continuation"},
        channel_context=channel_context,
    )
    if loop_name != "root":
        memory_store = getattr(orchestrator, "_memory_store", None)

        async def child_memory(_ctx: ContextLoadContext) -> Any:
            if memory_store is None:
                return None
            return await asyncio.to_thread(
                MemoryInjectionCoordinator(memory_store).inject,
                user_id=lookup.user_id,
                skill_name=getattr(lookup, "skill_id", "") or None,
            )

        services = ContextServices(
            memory_recall=(child_memory if memory_store is not None
                           and bool(getattr(session, "memory_enabled", True)) else None),
            user_profile=services.user_profile,
            sandbox_agents_md=services.sandbox_agents_md,
            group_instruction=services.group_instruction,
            plugin_mcp_capabilities=services.plugin_mcp_capabilities,
            knowledge_base_notes=services.knowledge_base_notes,
        )
    load = ContextLoadContext(
        snapshot=snapshot,
        session_id=lookup.session_id,
        user_id=lookup.user_id,
        loop_name=loop_name,
        start_reason=start_reason,
        branch_tip=branch_tip,
        user_message=message,
        user_query=user_query(message),
        prior=prior.values,
        services=services,
        shared=snapshot.shared,
    )
    assembly = await orchestrator._complete_prompt_assembly(prompt, load)
    return assembly, builder


@router.post("/run-spec")
async def get_run_spec(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    return await asyncio.to_thread(_run_spec, engine, lookup)


class ChildSpecLookup(RunLookup):
    loop_name: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    skill_id: str = ""


@router.post("/child-spec")
async def get_child_spec(
    lookup: ChildSpecLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    def build() -> tuple[Any, list[dict[str, Any]], dict[str, str]]:
        session = _owned_session(engine, lookup)
        manager = engine.session_manager
        mode = manager.mode_manager.get_spec(manager.get_mode(lookup.session_id))
        orchestrator = engine.chat_orchestrator
        registry = build_mode_tool_registry(
            orchestrator._tool_registry, mode.tool_filter,
            disable_tools=getattr(session, "disable_tools", ()),
        )
        schemas = registry.to_llm_schema()
        tool_names = {
            item["function"]["name"]: runtime
            for item in schemas
            if (runtime := registry.resolve_from_llm(item["function"]["name"]))
            and runtime.partition(":")[0] not in {"fork", "workflow"}
            and not (lookup.loop_name.startswith("workflow:") and runtime == "builtin:AskUserQuestion")
        }
        tools = [item for item in schemas if item["function"]["name"] in tool_names]
        tool_specs = [item for item in registry.list_tools() if item.name in tool_names.values()]
        solution = engine.get_session_solution(lookup.session_id)
        skill_layer = None
        active_skill_id = None
        aliases: tuple[str, ...] = ()
        if lookup.skill_id:
            skill_registry = orchestrator._skill_registry
            root = manager.sandbox_skill_root(lookup.session_id)
            meta = next((item for item in skill_registry.get_session_skills(root)
                         if lookup.skill_id in item.aliases()), None) if skill_registry else None
            if meta is None:
                raise HTTPException(404, f"skill '{lookup.skill_id}' is not available in this solution")
            skill_layer = f"<skill-context>\n{Path(meta.md_path).read_text(encoding='utf-8')}\n</skill-context>"
            active_skill_id, aliases = meta.skill_id, meta.aliases()
        prompt = orchestrator._build_prompt(
            message=lookup.prompt, template=None, solution=solution,
            session_id=lookup.session_id,
            biz_role_id=getattr(session, "biz_role_id", None), mode=mode,
            session_user_id=lookup.user_id,
            session_dir=orchestrator._workspace_context(lookup.session_id).host_path,
            tools=tool_specs,
            registry_allowed=solution.skill_tools_enabled if solution else True,
            child_agent=True,
            loop_name=lookup.loop_name,
            child_skill_layer=skill_layer,
            active_skill_id=active_skill_id,
            active_skill_aliases=aliases,
            builtin_skills=(orchestrator._builtin_skills_resolver(lookup.session_id)
                            if orchestrator._builtin_skills_resolver else orchestrator._builtin_skills),
        )
        return prompt, tools, tool_names

    prompt, tools, tool_names = await asyncio.to_thread(build)
    assembly, builder = await _assemble_context(
        engine, lookup, prompt, lookup.prompt, lookup.loop_name, None, "child-start"
    )
    context_messages = []
    context_records = []
    if builder is not None:
        projection = await asyncio.to_thread(
            ContextProjector().project, session_id=lookup.session_id,
            context_builder=builder, expected=assembly.contexts,
            branch_tip=None, loop_name=lookup.loop_name, prior=PriorContextState(),
        )
        context_messages = [item.message for item in projection.projected if item.message is not None]
        context_records = list(projection.history_entries)
    return {"system_prompt": assembly.system_prompt, "tools": tools,
            "tool_names": tool_names, "context_messages": context_messages,
            "context_records": context_records}


class WorkflowPrepare(RunLookup):
    name: str = Field(min_length=1)
    inputs: dict[str, Any] | None = None


@router.post("/workflow-prepare")
async def prepare_workflow(
    request: WorkflowPrepare,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    _owned_session(engine, request)
    resources = engine.resources
    if resources._is_daemon_session(request.session_id):
        raise HTTPException(422, "工作流暂不支持在本地电脑(daemon)会话里运行,请在沙盒会话里使用")
    store = resources.store_for(request.session_id)
    info = await asyncio.to_thread(
        lambda: next((w for w in discover_workflows(store) if w.name == request.name), None)
    )
    if info is None:
        try:
            await asyncio.wait_for(asyncio.shield(resources._ensure_synced(request.session_id)), timeout=5)
        except asyncio.TimeoutError:
            pass
        info = await asyncio.to_thread(
            lambda: next((w for w in discover_workflows(store) if w.name == request.name), None)
        )
    if info is None:
        names = await asyncio.to_thread(lambda: ", ".join(w.name for w in discover_workflows(store)) or "(无)")
        raise HTTPException(404, f"工作流「{request.name}」尚未同步到本地。已安装: {names}。若刚在 Hub 安装,请稍候几秒重试。")
    declared = await asyncio.to_thread(read_flow_inputs, info.path)
    provided = {
        key: value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        for key, value in (request.inputs or {}).items() if value is not None
    }
    missing = [item for item in declared if item.get("required") and item.get("default") is None
               and item["name"] not in provided]
    if missing:
        listing = "、".join(f"{item['name']}({item.get('description') or '无说明'})" for item in missing)
        raise HTTPException(422, f"工作流「{request.name}」缺少必填输入: {listing}。请通过 inputs 参数提供后重试。")
    inputs_blob = json.dumps(provided, ensure_ascii=False) if declared or provided else ""
    if len(inputs_blob.encode("utf-8")) > LIMITS.workflow_env_value_bytes:
        raise HTTPException(422, f"工作流「{request.name}」输入过大")
    run_id = "go-" + uuid.uuid4().hex
    snapshot = info.path.parent / f".run-{run_id}"

    def copy() -> None:
        def no_links(src: str, names: list[str]) -> list[str]:
            return [name for name in names if (Path(src) / name).is_symlink()]

        shutil.copytree(info.path, snapshot, symlinks=False, ignore=no_links)
        (snapshot / HARNESS_FILENAME).write_text(HARNESS_SOURCE, "utf-8")

    async def copy_locked() -> None:
        async with resources.sync.state(request.session_id).store_lock:
            await asyncio.to_thread(copy)

    copy_task = asyncio.create_task(copy_locked())
    try:
        await asyncio.shield(copy_task)
    except asyncio.CancelledError:
        await _drain(copy_task)
        await asyncio.to_thread(shutil.rmtree, snapshot, True)
        raise
    except OSError as exc:
        await asyncio.to_thread(shutil.rmtree, snapshot, True)
        raise HTTPException(422, f"工作流「{request.name}」快照失败: {exc}") from exc
    try:
        display = resources._display_path(request.session_id) / "workflows" / snapshot.name
        env = await asyncio.to_thread(resources._env_for, request.session_id)
        env["BLADE_WORKFLOW_RUN_ID"] = run_id
        if inputs_blob:
            env["BLADE_WORKFLOW_INPUTS"] = inputs_blob
        configured = env.get("PYTHONPATH")
        env["PYTHONPATH"] = str(display) + (f":{configured}" if configured else "")
        unprovided = [f"{item['name']}({item.get('description') or '无说明'})"
                      for item in declared if item["name"] not in provided]
        return {"run_id": run_id, "command": f"cd {shlex.quote(str(display))} && python3 main.py",
                "env": env, "unprovided": unprovided}
    except BaseException:
        await _drain(asyncio.create_task(asyncio.to_thread(shutil.rmtree, snapshot, True)))
        raise


class WorkflowFinish(RunLookup):
    run_id: str = Field(pattern=r"^go-[0-9a-f]{32}$")


@router.post("/workflow-finish")
async def finish_workflow(
    request: WorkflowFinish,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, bool]:
    _owned_session(engine, request)
    resources = engine.resources
    root = resources.store_for(request.session_id).root / "workflows"
    snapshot = root / f".run-{request.run_id}"
    cleanup = asyncio.create_task(asyncio.to_thread(shutil.rmtree, snapshot, True))
    try:
        await asyncio.shield(cleanup)
    except asyncio.CancelledError:
        await _drain(cleanup)
        raise
    return {"ok": True}


class SystemSectionsRequest(RunLookup):
    message: Any
    tool_specs: list[dict[str, Any]]
    headless: bool = False
    output_schema: dict[str, Any] | None = None


@router.post("/system-sections")
async def render_system_sections(
    lookup: SystemSectionsRequest,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, str]:
    def render() -> str:
        session = _owned_session(engine, lookup)
        manager = engine.session_manager
        mode = manager.mode_manager.get_spec(manager.get_mode(lookup.session_id))
        orchestrator = engine.chat_orchestrator
        solution = engine.get_session_solution(lookup.session_id)
        prompt = orchestrator._build_prompt(
            message=lookup.message, template=None, solution=solution,
            session_id=lookup.session_id, biz_role_id=getattr(session, "biz_role_id", None),
            mode=mode, session_user_id=lookup.user_id,
            session_dir=orchestrator._workspace_context(lookup.session_id).host_path,
            tools=[ToolSpec(**item) for item in lookup.tool_specs],
            registry_allowed=solution.skill_tools_enabled if solution else True,
            headless=lookup.headless, output_schema=lookup.output_schema,
            builtin_skills=(orchestrator._builtin_skills_resolver(lookup.session_id)
                            if orchestrator._builtin_skills_resolver else orchestrator._builtin_skills),
        )
        return prompt.system_prompt

    return {"system_prompt": await asyncio.to_thread(render)}


@router.post("/credential")
async def get_credential(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    def read() -> dict[str, Any]:
        _owned_session(engine, lookup)
        manager = engine.session_manager
        mode = manager.mode_manager.get_spec(manager.get_mode(lookup.session_id))
        config = manager.get_session_config(lookup.session_id)
        model = ((lookup.input.model_override if lookup.input else None)
                 or mode.model_override or config.model or engine.chat_orchestrator._llm.default_model)
        profile = engine.resolve_model_profile(model)
        env = deps.compose_blade_cli_env(lookup.user_id, session_id=lookup.session_id)
        return {
            "llm_api_key": profile.api_key,
            "llm_api_base": profile.api_base,
            "llm_headers": dict(profile.extra_headers),
            "llm_extra_body": dict(profile.extra_body),
            "blade_api_token": env.get("BLADE_API_TOKEN"),
        }
    return await asyncio.to_thread(read)


@router.post("/tool-env")
async def resolve_tool_env(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, dict[str, str]]:
    def read() -> dict[str, dict[str, str]]:
        _owned_session(engine, lookup)
        resolver = getattr(engine.chat_orchestrator, "_env_resolver", None)
        env = (resolver(lookup.session_id, None) if callable(resolver)
               else deps.compose_blade_cli_env(lookup.user_id, session_id=lookup.session_id))
        return {"env": {str(key): str(value) for key, value in cast(dict[str, str], env).items()}}
    return await asyncio.to_thread(read)


class PlatformToolCall(RunLookup):
    loop_name: str = Field(default="root", min_length=1)
    name: str = Field(min_length=1)
    arguments: dict[str, Any] = Field(default_factory=dict)
    tool_call_id: str | None = None


@router.post("/platform-tool")
async def call_platform_tool(
    payload: PlatformToolCall,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    def scoped_registry() -> Any:
        session = _owned_session(engine, payload)
        manager = engine.session_manager
        mode = manager.mode_manager.get_spec(manager.get_mode(payload.session_id))
        return build_mode_tool_registry(
            engine.chat_orchestrator._tool_registry, mode.tool_filter,
            disable_tools=getattr(session, "disable_tools", ()),
        )

    registry = await asyncio.to_thread(scoped_registry)
    if payload.name not in registry.list_runtime_names():
        message = (f"Tool '{payload.name}' is not registered. "
                   "请先调用加载工具来激活工具，然后再重试。")
        return {"result": {"output": json.dumps({"error": message}, ensure_ascii=False),
                           "is_error": True}, "append_records": []}
    # Execution-environment tools must never fall back to Python/Docker exec.
    local = payload.name.rsplit(":", 1)[-1]
    if local in {"Bash", "BgBash", "Read", "Write", "Edit", "Ls", "Grep"}:
        raise HTTPException(400, "工具必须由执行环境处理")
    orchestrator = engine.chat_orchestrator
    workspace = await asyncio.to_thread(orchestrator._workspace_context, payload.session_id)
    context = ToolCallContext(
        session_id=payload.session_id, loop_name=payload.loop_name, cwd=workspace.tool_cwd,
        workspace_root=str(workspace.host_path), runtime_home=workspace.runtime_home,
        path_namespace=workspace.path_namespace, tool_call_id=payload.tool_call_id,
    )
    if local == "CD":
        result = await orchestrator._tool_registry.call_tool_for_runner(
            payload.name, payload.arguments, context=context,
        )
        change = (result.metadata or {}).get("workspace_change")
        records = ([{"kind": "workspace_change", "loop_name": payload.loop_name, "data": change}]
                   if not result.is_error and isinstance(change, dict) else [])
    else:
        result = await registry.call_tool(
            payload.name, payload.arguments, context=context,
        )
        records = []
    return {"result": asdict(result), "append_records": records}


class WorkspaceCommit(RunLookup):
    record_id: str = Field(min_length=1)


@router.post("/commit-workspace-change")
async def commit_workspace_change(
    payload: WorkspaceCommit,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, bool]:
    def commit() -> dict[str, bool]:
        session = _owned_session(engine, payload)
        if getattr(session, "chat_group_id", None) is not None:
            raise HTTPException(409, "当前会话使用分组共享目录，不能切换工作目录")
        record = next((entry for entry in engine.get_messages(payload.session_id)
                       if entry.get("id") == payload.record_id
                       and entry.get("kind") == "workspace_change"), None)
        change = record.get("data") if record else None
        target = change.get("to") if isinstance(change, dict) else None
        if not isinstance(target, str) or not target:
            raise HTTPException(409, "工作目录变更记录不存在")
        engine.session_manager.update_workspace_path(payload.session_id, target)
        return {"ok": True}
    return await asyncio.to_thread(commit)


@router.post("/convert-rich-file")
async def convert_rich_file(
    request: Request,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    session_id = request.headers.get("X-Runner-Session-ID", "")
    user_id = request.headers.get("X-Runner-User-ID", "")
    pages = request.headers.get("X-Runner-Pages") or None
    image_preview = request.headers.get("X-Runner-Image-Preview") == "true"
    if not session_id or not user_id:
        raise HTTPException(400, "缺少文件转换参数")
    await asyncio.to_thread(_owned_session, engine, RunLookup(session_id=session_id, user_id=user_id))
    if request.headers.get("content-type") != "application/pdf":
        raise HTTPException(400, "只支持 PDF 转换")
    if request.headers.get("content-length") and int(request.headers["content-length"]) > 20 * 1024 * 1024:
        raise HTTPException(413, "PDF 文件过大")
    data = await request.body()
    def convert() -> dict[str, Any]:
        from blade_agent.host.tool_host._artifact_helpers import render_pdf_pages_as_data_urls
        from blade_agent.host.tool_host._document_readers import read_document
        from blade_agent.host.tool_host.file_ops import _pdf_text_effectively_empty

        if len(data) > 20 * 1024 * 1024:
            raise HTTPException(413, "PDF 文件过大")
        with tempfile.TemporaryDirectory(prefix="runner-pdf-") as directory:
            path = Path(directory) / "document.pdf"
            path.write_bytes(data)
            content, metadata = read_document(path, pages=pages)
            if image_preview and pages and _pdf_text_effectively_empty(content):
                urls, total_pages = render_pdf_pages_as_data_urls(path, pages=pages)
                if urls:
                    return {
                        "content": content, "metadata": metadata,
                        "extra_content": [{"type": "image_url", "image_url": {"url": url}}
                                          for url in urls],
                        "total_pages": total_pages, "preview_pages": len(urls),
                    }
            return {"content": content, "metadata": metadata}

    return await asyncio.to_thread(convert)
