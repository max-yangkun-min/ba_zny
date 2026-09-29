"""Server-owned inputs for the Go runner; no existing chat entry calls these routes."""

from __future__ import annotations

import asyncio
import json
from dataclasses import asdict
from pathlib import Path
import tempfile
from typing import Any, cast

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host.orchestrator.tool_registry_setup import build_mode_tool_registry
from blade_agent.host.knowledge_base import KnowledgeBaseSelection
from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.query import user_query
from blade_agent.host.prompting.types import Absent, ContextLoadContext, Present, Unavailable
from blade_agent.host.sessions import ContextBuilder
from blade_agent.host.solutions import build_biz_role_owner, solution_ref_manifest_id
from blade_agent.core.runtime.types import ToolCallContext, ToolSpec, LLMRequestConfig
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
    snapshot = getattr(prompt, "assemble_context", None)
    if snapshot is None:
        return {"atoms": []}
    orchestrator = engine.chat_orchestrator
    history_store = await asyncio.to_thread(engine.session_manager.history_store, lookup.session_id)
    builder = ContextBuilder(history_store)
    prior = await asyncio.to_thread(
        ContextProjector().prior_state,
        context_builder=builder,
        branch_tip=spec["branch_tip"],
        loop_name="root",
    )
    input = lookup.input
    message = spec["message"]
    kb_note = None
    if input and input.kb_note is not None:
        kb_note = KnowledgeBaseSelection(
            kb_ids=tuple(input.kb_note.get("kb_ids", ())),
            content=str(input.kb_note.get("content", "")),
        )
    solution = await asyncio.to_thread(engine.get_session_solution, lookup.session_id)
    session = await asyncio.to_thread(engine.get_session, lookup.session_id)
    registry_token = await deps.get_registry_pat_for_user_async(lookup.user_id)
    _, _, channel_context = await asyncio.to_thread(
        engine.session_manager.read_chat_runtime,
        lookup.session_id,
        spec["client_request_id"] or "",
    )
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
        runtime_notes_active=spec["start_reason"] not in {"ask-user-resume", "parent-continuation"},
        channel_context=channel_context,
    )
    load = ContextLoadContext(
        snapshot=snapshot,
        session_id=lookup.session_id,
        user_id=lookup.user_id,
        loop_name="root",
        start_reason=spec["start_reason"],
        branch_tip=spec["branch_tip"],
        user_message=message,
        user_query=user_query(message),
        prior=prior.values,
        services=services,
        shared=snapshot.shared,
    )
    assembly = await orchestrator._complete_prompt_assembly(prompt, load)
    atoms = []
    for item in assembly.contexts:
        result = item.result
        if isinstance(result, Present):
            status, value, error_code = "present", asdict(result.value), None
        elif isinstance(result, Unavailable):
            status, value, error_code = "unavailable", None, result.error_code
        else:
            assert isinstance(result, Absent)
            status, value, error_code = "absent", None, None
        atoms.append({
            "name": item.name,
            "order": item.order,
            "status": status,
            "value": value,
            "error_code": error_code,
            "update_format": item.update_format,
            "injection_policy": item.injection_policy,
            "retained_value": asdict(item.retained_value) if item.retained_value else None,
        })
    return {"atoms": atoms}


@router.post("/run-spec")
async def get_run_spec(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    return await asyncio.to_thread(_run_spec, engine, lookup)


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
        session_id=payload.session_id, loop_name="root", cwd=workspace.tool_cwd,
        workspace_root=str(workspace.host_path), runtime_home=workspace.runtime_home,
        path_namespace=workspace.path_namespace, tool_call_id=payload.tool_call_id,
    )
    if local == "CD":
        result = await orchestrator._tool_registry.call_tool_for_runner(
            payload.name, payload.arguments, context=context,
        )
        change = (result.metadata or {}).get("workspace_change")
        records = ([{"kind": "workspace_change", "loop_name": "root", "data": change}]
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
