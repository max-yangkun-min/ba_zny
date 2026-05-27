"""Internal helpers extracted from engine.py to stay within PyArmor trial limits."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import string
import uuid
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

import yaml

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult
from blade_agent.core.tracing import build_trace_headers, extract_trace_context

from .fork_pause import ChildPauseState, build_child_pause_entry
from .projections import ProjectionBuilder
from .memory import (
    MemoryInjectionCoordinator,
    MemoryStore,
    _MULTI_SKILL,
    detect_skill_from_messages,
    has_explicit_memory_request,
    is_low_value_session,
)
from .orchestrator import load_tasks_from_plan_yaml
from .orchestrator.chat_history import (
    _emit_and_persist_tool_bridge,
    _emit_and_persist_tool_ui,
    normalize_runtime_entry_in_place,
)
from .orchestrator.prompt import DEFAULT_BASE_PROMPT
from .paths import to_display_cwd
from .sandbox import SandboxConfig
from .sessions import TEMPLATES, TemplateId
from .sessions.templates import DEFAULT_TEMPLATE
from .sessions.compaction.token_budget import estimate_tokens
from .solutions import BizRole, Solution, compile_template, resolve_for_db
from .skills.registry import copy_skill_common

logger = logging.getLogger(__name__)

_SESSION_TITLE_SYSTEM_PROMPT = (
    "你是一个会话标题生成器。"
    "请根据第一次用户输入和第一次助手输出，生成一个简短的中文标题。"
    "标题的生成要更多地考虑用户输入的内容和意图，而不是助手输出的细节。"
    "只输出标题本身，不要解释，不要换行，不要引号，不要前缀。"
    "标题尽量控制在 25 个中文字符以内。"
)

_SESSION_TITLE_SYSTEM_PROMPT_MULTI = (
    "你是一个会话标题生成器。"
    "请根据下方前几轮用户与助手的对话摘录，概括用户的主要意图，生成一个简短的中文标题。"
    "只输出标题本身，不要解释，不要换行，不要引号，不要前缀。"
    "标题尽量控制在 25 个中文字符以内。"
)

# 在第 N 条用户消息写入后的该轮对话结束时，若 intent 仍为空，则触发一次自动标题（仅一次）
AUTO_TITLE_AFTER_USER_MESSAGES = 3


def parse_network_online_env() -> bool:
    """Parse BLADE_NETWORK_ONLINE; default False (offline)."""
    raw = os.environ.get("BLADE_NETWORK_ONLINE", "").strip().lower()
    return raw in {"true", "1", "yes"}


def count_user_message_entries(entries: list[dict[str, Any]]) -> int:
    n = 0
    for entry in entries:
        if entry.get("kind") != "message":
            continue
        msg = entry.get("message")
        if isinstance(msg, dict) and msg.get("role") == "user":
            n += 1
    return n


def _apply_session_setup_snapshot(session_manager: Any, session_id: str, solution: Solution) -> Solution:
    read_snapshot = getattr(session_manager, "read_session_setup_snapshot", None)
    if read_snapshot is None:
        return solution
    snapshot = read_snapshot(session_id)
    if not isinstance(snapshot, dict) or snapshot.get("solution_id") != solution.id:
        return solution
    biz_role_id = snapshot.get("biz_role_id")
    prompt_source = snapshot.get("prompt_source")
    if not isinstance(biz_role_id, str) or not isinstance(prompt_source, str):
        return solution
    setup_dir_value = snapshot.get("role_setup_dir")
    setup_dir = Path(setup_dir_value) if isinstance(setup_dir_value, str) else solution.source_dir
    role = BizRole(
        id=biz_role_id,
        name=str(snapshot.get("biz_role_name") or biz_role_id),
        version=str(snapshot.get("biz_role_version") or ""),
        setup_dir=setup_dir,
        layout_type=str(snapshot.get("layout_type")) if isinstance(snapshot.get("layout_type"), str) else None,
        initial_mode=str(snapshot.get("initial_mode")) if isinstance(snapshot.get("initial_mode"), str) else None,
        initial_message=(
            str(snapshot.get("initial_message"))
            if isinstance(snapshot.get("initial_message"), str)
            else None
        ),
        compiled_template=compile_template(
            prompt_source,
            name=f"session:{session_id}:setup",
        ),
    )
    return replace(solution, roles=(role,))


def _with_parent_fork_tool_call_id(
    entry: dict[str, Any],
    parent_tool_call_id: str | None,
) -> dict[str, Any]:
    parent_id = str(parent_tool_call_id or "")
    message = entry.get("message")
    if not parent_id:
        return entry
    if not isinstance(message, dict) and isinstance(entry.get("role"), str):
        enriched = dict(entry)
        enriched["_parent_fork_tool_call_id"] = parent_id
        return enriched
    if not isinstance(message, dict):
        return entry
    enriched = dict(entry)
    enriched_message = dict(message)
    enriched_message["_parent_fork_tool_call_id"] = parent_id
    enriched["message"] = enriched_message
    return enriched


def build_auto_title_conversation_excerpt(
    entries: list[dict[str, Any]],
    *,
    max_rounds: int = 3,
    max_chars_per_turn: int = 450,
) -> str:
    """从 history entries 抽取前几轮 user/assistant 文本，供自动标题 LLM 使用。"""
    message_entries: list[dict[str, Any]] = [
        e
        for e in entries
        if e.get("kind") == "message" and isinstance(e.get("message"), dict)
    ]
    parts: list[str] = []
    i = 0
    rounds = 0
    while i < len(message_entries) and rounds < max_rounds:
        msg = message_entries[i]["message"]
        if msg.get("role") != "user":
            i += 1
            continue
        utext = extract_message_text(msg.get("content", ""))[:max_chars_per_turn]
        parts.append(f"用户：{utext or '（空）'}")
        i += 1
        while i < len(message_entries):
            am = message_entries[i]["message"]
            if am.get("role") == "assistant":
                atext = extract_message_text(am.get("content", ""))[:max_chars_per_turn]
                parts.append(f"助手：{atext or '（空）'}")
                i += 1
                break
            if am.get("role") == "user":
                break
            i += 1
        rounds += 1
    return "\n".join(parts)

_CHILD_AGENT_ASKUSER_INSTRUCTION = (
    "重要说明：你是一个子智能体。你的文本输出只会作为任务结论返回给父智能体，用户不会直接看到。"
    "如果你需要向用户提问、确认信息或请求澄清，必须调用 AskUserQuestion 工具；这是你与用户沟通的唯一渠道。"
    "不要把问题直接写在 assistant 消息里。"
)


def build_sandbox_config(host_config: Any) -> SandboxConfig:
    return SandboxConfig(
        image=host_config.sandbox_image,
        local_registry=host_config.sandbox_local_registry,
        max_pipe_capture_bytes=host_config.sandbox_max_pipe_capture_bytes,
        temp_mem_limit=getattr(host_config, "sandbox_temp_mem_limit", "768m"),
        temp_cpu_shares=getattr(host_config, "sandbox_temp_cpu_shares", 512),
        temp_storage_size=getattr(host_config, "sandbox_temp_storage_size", "5G"),
        persistent_mem_limit=getattr(host_config, "sandbox_persistent_mem_limit", "1g"),
        persistent_cpu_shares=getattr(host_config, "sandbox_persistent_cpu_shares", 1024),
        persistent_storage_size=getattr(host_config, "sandbox_persistent_storage_size", "8G"),
        pids_limit=getattr(host_config, "sandbox_pids_limit", 512),
    )


def resolve_builtin_skills_dir() -> Path | None:
    """Locate the builtin_skills directory shipped with core.

    Search order:
    1. Walk up from this file until we hit a directory that has ``core/builtin_skills/``.
       This works both in dev checkouts (where the matching ancestor also has ``.git``)
       and in installed/containerized layouts (e.g. ``/app/core/builtin_skills``),
       where ``.git`` is absent but the ``core`` tree is shipped alongside the
       installed Python packages.
    """
    current = Path(__file__).resolve().parent
    while current != current.parent:
        candidate = current / "core" / "builtin_skills"
        if candidate.is_dir():
            return candidate
        current = current.parent
    return None


def sync_builtin_skills(user_workspace: Path) -> None:
    """Sync builtin skills into session's .agent/skills/ directory."""
    builtin_dir = resolve_builtin_skills_dir()
    if builtin_dir is None:
        return

    target_dir = user_workspace / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)
    for entry in builtin_dir.iterdir():
        if entry.is_dir() and not entry.name.startswith(".") and entry.name != "_common":
            dest = target_dir / entry.name
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(entry, dest)


def sync_session_skills(user_workspace: Path, registry: Any) -> list[str]:
    """Copy registered skill sources into the session skill directory."""
    target_dir = user_workspace / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)

    written: list[str] = []
    copied_src: set[Path] = set()
    for meta in registry.all_unique():
        src_dir = getattr(meta, "source_dir", None)
        if src_dir is None:
            continue
        src = Path(src_dir).resolve()
        if not src.is_dir() or src in copied_src:
            continue
        dest = target_dir / meta.dir_name
        if dest.exists():
            shutil.rmtree(dest)
        copy_skill_common(src, target_dir, meta.dir_name)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(src, dest)
        written.append(meta.dir_name)
        copied_src.add(src)
    return written


def _llm_visible_message(message: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in message.items() if not key.startswith("_")}


def _memory_visible_message(message: dict[str, Any]) -> dict[str, Any]:
    visible = _llm_visible_message(message)
    display_content = message.get("_display_content")
    if message.get("role") == "user" and isinstance(display_content, str):
        visible["content"] = display_content
    return visible


def write_session_skill_sources_manifest(skill_root: Path, synced_from_sources: list[str]) -> None:
    manifest = {
        "version": 1,
        "synced_from_sources": synced_from_sources,
        "last_sync": datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace(
            "+00:00", "Z"
        ),
    }
    (skill_root / ".sources.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def read_session_skill_sources_manifest(skill_root: Path) -> set[str]:
    manifest_path = skill_root / ".sources.json"
    if not manifest_path.is_file():
        return set()
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        logger.warning("failed to read session skill manifest: %s", manifest_path, exc_info=True)
        return set()

    entries = payload.get("synced_from_sources")
    if not isinstance(entries, list):
        return set()
    return {
        item.strip()
        for item in entries
        if isinstance(item, str) and item.strip()
    }


def _find_session_skill(skill_registry: Any, session_skill_root: Path, skill_id: str) -> Any | None:
    for meta in skill_registry.get_session_skills(session_skill_root):
        if skill_id in meta.aliases():
            return meta
    return None


def prepare_sandbox_skill_mount(
    workspace_root: Path,
    skill_source_paths: tuple[Path, ...],
    registry: Any,
) -> Path | None:
    if not skill_source_paths:
        return None
    if len(skill_source_paths) == 1:
        return skill_source_paths[0]

    mount_root = workspace_root / ".sandbox-skill-sources"
    if mount_root.exists():
        shutil.rmtree(mount_root)
    mount_root.mkdir(parents=True, exist_ok=True)
    copied_src: set[Path] = set()
    for meta in registry.all_unique():
        src_dir = getattr(meta, "source_dir", None)
        if src_dir is None:
            continue
        src = Path(src_dir).resolve()
        if src in copied_src:
            continue
        dest = mount_root / meta.dir_name
        if dest.exists():
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        copy_skill_common(src, mount_root, meta.dir_name)
        # Always copy: Docker sandbox only mounts mount_root, so absolute
        # symlinks to host paths become dangling inside the container.
        shutil.copytree(src, dest)
        copied_src.add(src)
    return mount_root


def short_session_id() -> str:
    chars = string.ascii_lowercase + string.digits
    now = datetime.now(timezone.utc)
    rand = "".join(chars[b % len(chars)] for b in os.urandom(4))
    return f"{now.strftime('%m%d-%H%M')}-{rand}"


def extract_message_text(message: Any) -> str:
    if isinstance(message, str):
        return message.strip()
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if not isinstance(item, dict):
                continue
            if item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return str(message).strip()


def build_loop_turn_id_factory(loop_name: str) -> Callable[[int], str]:
    first_turn_id = str(uuid.uuid4())

    def _factory(turn_number: int) -> str:
        if turn_number == 1:
            return first_turn_id
        return f"turn:{loop_name}:{turn_number}:{uuid.uuid4().hex}"

    return _factory


def fallback_session_title(first_user_input: str) -> str | None:
    title = re.sub(r"\s+", " ", first_user_input).strip()
    title = title[:80].strip()
    return title or None


async def maybe_generate_session_title(
    llm: LLMClientProtocol,
    profile: Any,
    first_user_input: str,
    first_assistant_output: str,
    *,
    conversation_excerpt: str = "",
    trace_context: dict[str, str] | None = None,
) -> str | None:
    excerpt = conversation_excerpt.strip()
    fallback_title = fallback_session_title(first_user_input)
    if excerpt:
        system_prompt = _SESSION_TITLE_SYSTEM_PROMPT_MULTI
        user_content = f"对话摘录：\n{excerpt}\n\n请生成标题。"
    else:
        system_prompt = _SESSION_TITLE_SYSTEM_PROMPT
        user_content = (
            "第一次用户输入：\n"
            f"{first_user_input.strip() or '(空)'}\n\n"
            "第一次助手输出：\n"
            f"{first_assistant_output.strip() or '(空)'}\n\n"
            "请生成标题。"
        )

    config = LLMRequestConfig(model=profile.model)
    trace_session_id, chat_run_id, _ = extract_trace_context(trace_context)
    headers = (
        build_trace_headers(trace_session_id, chat_run_id, "meta:title")
        if trace_session_id and chat_run_id
        else None
    )
    from .eval_headers import ROOT_AGENT_ID, merge_eval_headers
    config = config.with_extra_headers(
        merge_eval_headers(
            headers, trace_session_id,
            agent_id=ROOT_AGENT_ID, agent_kind="main", call_role="meta:title",
        )
    )

    try:
        response = await llm.complete(
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ],
            config=config,
        )
    except Exception:
        return fallback_title

    title = extract_message_text(response.get("content", "")).strip()
    if not title:
        return fallback_title
    title = title.splitlines()[0].strip()
    title = re.sub(r"^\s*(?:标题|title)\s*[:：-]\s*", "", title, flags=re.IGNORECASE)
    title = title.strip("\"'`""''「」『』[]()（）【】<>《》")
    title = re.sub(r"\s+", " ", title).strip().rstrip("。．.!！？?：:;,，；")
    title = title[:28].strip()
    return title or fallback_title


async def spawn_fork_agent(
    *,
    request: Any,
    session_manager: Any,
    skill_registry: Any,
    solution_registry: Any | None = None,
    prompt_builder: Any,
    llm: LLMClientProtocol,
    event_handler: EventHandler | None,
    sandbox_enabled: bool = False,
    tracing_provider: TracingProvider | None = None,
    memory_store: MemoryStore | None = None,
    on_entry: Callable[[str, dict[str, Any]], None] | None = None,
    on_child_pause: Callable[[ChildPauseState], None] | None = None,
    tool_registry_token: str | None = None,
) -> ToolResult:
    """Run a fork agent loop — extracted from Engine for file-size reasons."""
    if request.tool_registry is None:
        return ToolResult(output="fork tool registry is not available", is_error=True)

    session_id = request.context.session_id
    session_info = session_manager.index.get(session_id)
    if session_info is None:
        return ToolResult(output="session not found", is_error=True)

    loop_name = f"agent:{uuid.uuid4().hex[:8]}"
    session_config = session_manager.get_session_config(session_id)
    # 持久 session 在容器里的 cwd 必须与运行期 root resolver 保持一致，
    # 否则 sandbox runtime 会拒绝 cwd outside root。
    user_workspace = session_manager.sandbox_workspace_for_session(session_id)
    llm_history = session_manager.context_builder(session_id).build_llm_context()

    resolved = resolve_for_db(
        solution_id=getattr(session_info, "solution_id", None),
        template_id=getattr(session_info, "template_id", None),
    )
    resolved_kind = resolved.kind
    resolved_id = resolved.id
    template = None
    solution = None
    if resolved_kind == "solution":
        if solution_registry is None:
            if resolved_id != TemplateId.DEFAULT.value:
                return ToolResult(output="solution registry is not available", is_error=True)
            template = DEFAULT_TEMPLATE
        else:
            solution = solution_registry.get(resolved_id)
            solution = _apply_session_setup_snapshot(session_manager, session_id, solution)
    else:
        template = (
            DEFAULT_TEMPLATE
            if resolved_id == TemplateId.DEFAULT.value
            else TEMPLATES[TemplateId(resolved_id)]
        )

    skill_layer = None
    if request.skill_id:
        if resolved_kind == "solution":
            meta = _find_session_skill(
                skill_registry,
                session_manager.sandbox_skill_root(session_id),
                request.skill_id,
            )
            if meta is None:
                return ToolResult(output=f"skill '{request.skill_id}' is not available in this solution", is_error=True)
            skill_body = Path(meta.md_path).read_text(encoding="utf-8")
        else:
            try:
                skill_body = skill_registry.get_body(request.skill_id)
            except Exception:
                skill_body = ""
        skill_layer = f"<skill-context>\n{skill_body}\n</skill-context>" if skill_body else None

    # Inject memories for child agent via Coordinator
    memories_text = ""
    if memory_store is not None:
        coordinator = MemoryInjectionCoordinator(memory_store)
        mem_result = coordinator.inject(
            user_id=session_info.user_id,
            skill_name=request.skill_id or None,
        )
        memories_text = mem_result["text"]
        if mem_result["injected"]:
            logger.info(
                "[Memory:注入] fork skill=%s 注入 %d 条记忆（技能 %d + 通用 %d）",
                request.skill_id, len(mem_result["injected"]),
                len(mem_result["skill_memories"]), len(mem_result["general_memories"]),
            )

    prompt = prompt_builder.build_prompt(
        template=template,
        solution=solution,
        biz_role_id=getattr(session_info, "biz_role_id", None),
        session_id=session_id,
        user_id=getattr(session_info, "user_id", None),
        mode=session_manager.mode_manager.get_spec(request.context.mode),
        base_prompt=DEFAULT_BASE_PROMPT,
        tools=request.tool_registry.list_tools(),
        memory=memories_text,
        cwd=to_display_cwd(user_workspace, sandbox_enabled=sandbox_enabled),
        user_workspace=user_workspace,
        sandbox_enabled=sandbox_enabled,
    )
    system_prompt = prompt.system_prompt
    if skill_layer:
        system_prompt = "\n\n".join(part for part in (system_prompt, skill_layer) if part)
    user_prompt = request.prompt
    prompt_prefix_parts = [item for item in prompt.user_message_injections if item]
    prompt_prefix_parts.append(_CHILD_AGENT_ASKUSER_INSTRUCTION)
    prefix = "\n\n".join(item for item in prompt_prefix_parts if item)
    if prefix:
        user_prompt = f"{prefix}\n\n{request.prompt}"

    handler = request.context.event_handler or event_handler
    ok = True
    error: str | None = None
    _, parent_chat_run_id, _ = extract_trace_context(request.context.trace_context)
    child_trace_context = (
        build_trace_headers(session_id, parent_chat_run_id, loop_name)
        if parent_chat_run_id
        else None
    )
    # 评测可观测性：fork 子 agent 是独立 agent 实例（agent_id = loop_name）
    # 父 agent_id 取自 request.context.loop_name；call_role 仍是 "main"（在 fork 视角它就是 main）。
    from .eval_headers import agent_id_from_loop_name, merge_eval_headers
    child_agent_id = agent_id_from_loop_name(loop_name)
    parent_agent_id = agent_id_from_loop_name(getattr(request.context, "loop_name", None))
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
    )
    try:
        result = await agent_loop(
            llm=llm,
            llm_config=llm_config,
            system_prompt=system_prompt,
            history=[*llm_history, {"role": "user", "content": user_prompt}],
            get_tool_specs=request.tool_registry.to_llm_schema,
            call_tool=request.tool_registry.call_tool,
            resolve_tool_name=request.tool_registry.resolve_from_llm,
            context=ToolCallContext(
                session_id=session_id,
                loop_name=loop_name,
                cwd=str(user_workspace),
                max_turns=request.max_turns,
                trace_context=child_trace_context,
                event_handler=handler,
                mode=request.context.mode,
                tool_registry=request.tool_registry,
                turn_id_factory=turn_id_factory,
                drain_background_tasks=request.context.drain_background_tasks,
                on_background_task_completed=request.context.on_background_task_completed,
            ),
            pause_on_tools={"builtin:AskUserQuestion"},
            max_turns=request.max_turns,
            event_handler=handler,
            on_entry=(
                lambda entry: on_entry(
                    loop_name,
                    _with_parent_fork_tool_call_id(entry, request.parent_tool_call_id),
                )
            )
            if on_entry is not None
            else None,
            plan_progress_tracker=request.plan_progress_tracker,
            tracing_provider=tracing_provider,
        )
        if result.finish_reason == "paused" and result.pause_tool is not None:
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
                request.context.persist_entry(request.context.loop_name, child_pause_entry)
            else:
                history_store = session_manager.history_store(session_id)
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
                on_child_pause(
                    ChildPauseState(
                        session_id=session_id,
                        child_loop_name=loop_name,
                        child_pause_tool_call_id=child_pause_tool_call_id,
                        parent_loop_name=request.context.loop_name,
                        parent_tool_call_id=str(request.parent_tool_call_id or ""),
                        description=request.description,
                        skill_id=request.skill_id,
                        system_prompt=system_prompt,
                        tool_registry_token=tool_registry_token,
                        llm_config=llm_config,
                        mode=request.context.mode,
                        cwd=str(user_workspace),
                        max_turns_remaining=max(request.max_turns - result.turns_used, 0),
                        parent_trace_context=(
                            dict(request.context.trace_context)
                            if request.context.trace_context is not None
                            else None
                        ),
                        initial_user_prompt=request.prompt,
                        parent_llm_history_snapshot=[dict(message) for message in llm_history],
                        pause_tool=child_pause_tool,
                        runtime_tool_names=frozenset(request.tool_registry.list_runtime_names()),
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
    except Exception as exc:
        ok = False
        error = str(exc)
        return ToolResult(output=error, is_error=True)
    finally:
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
        )


class EngineHelperMixin:
    def get_session_sandbox(self, session_id: str) -> Path:
        return self._session_manager.sandbox_workspace_for_session(session_id)

    def _get_existing_modern_session(self, session_id: str):
        session = self.get_session(session_id)
        if session is None:
            raise ValueError(f"Session '{session_id}' not found")
        self._session_manager.assert_modern_layout(session_id)
        return session

    def set_session_example(self, session_id: str, is_example: bool):
        return self._session_manager.index.set_example(session_id, is_example)

    def rename_session(self, session_id: str, intent: str):
        return self._session_manager.index.set_intent(session_id, intent)

    def get_messages(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        self._get_existing_modern_session(session_id)
        # 只读 API：用本地 sequence provider，避免每次 GET /messages 都消耗
        # session 的持久化 sequence，导致同一组 turn 多次读到不同 sequence
        # 并污染流式通道。流式路径仍走持久化 provider，保证全局单调。
        builder = ProjectionBuilder(self.display_name_for_tool)
        store = self._session_manager.history_store(session_id)
        turns = builder.from_history(store, branch_tip)
        return [turn.model_dump(mode="json") for turn in turns]

    def get_context_stats(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> dict[str, Any]:
        history_store = self._session_manager.history_store(session_id)
        context_builder = self._session_manager.context_builder(session_id)
        history_entries = history_store.entries(branch_tip=branch_tip)
        messages = context_builder.build_llm_context(branch_tip=branch_tip)
        context_window = (
            self._profile.context_window if self._profile.context_window > 0 else 128_000
        )
        return {
            "tokens_used": estimate_tokens(
                messages,
                history_entries=history_entries,
                supports_vision=self._profile.supports_vision,
            ),
            "context_window": context_window,
            "compaction_ratio": self._config.compaction_ratio,
        }

    def resync_session_skills(self, session_id: str) -> dict[str, int]:
        session = self._get_existing_modern_session(session_id)
        if getattr(session, "solution_id", None):
            return {"copied": 0, "removed": 0, "preserved": 0}
        skill_root = self._session_manager.sandbox_skill_root(session_id)
        skill_root.parent.mkdir(parents=True, exist_ok=True)

        synced_from_sources = read_session_skill_sources_manifest(skill_root)
        preserved_dirs: list[tuple[Path, str]] = []
        removed = 0
        if skill_root.is_dir():
            for org_dir in sorted(skill_root.iterdir(), key=lambda item: item.name):
                if org_dir.name == ".sources.json" or not org_dir.is_dir():
                    continue
                if org_dir.name == "_common":
                    continue

                common_dir = org_dir / "_common"
                org_has_synced_skill = False
                for entry in sorted(org_dir.iterdir(), key=lambda item: item.name):
                    if not entry.is_dir() or entry.name == "_common":
                        continue
                    dir_name = entry.relative_to(skill_root).as_posix()
                    if dir_name in synced_from_sources:
                        removed += 1
                        org_has_synced_skill = True
                    else:
                        preserved_dirs.append((entry, dir_name))
                if common_dir.is_dir() and not org_has_synced_skill:
                    preserved_dirs.append(
                        (common_dir, common_dir.relative_to(skill_root).as_posix())
                    )

        if not self._skill_source_paths:
            return {
                "copied": 0,
                "removed": 0,
                "preserved": len(preserved_dirs),
            }

        copied_dirs: list[tuple[Path, str]] = []
        copied_src: set[Path] = set()
        for meta in self._skill_registry.all_unique():
            src_dir = getattr(meta, "source_dir", None)
            if src_dir is None:
                continue
            src = Path(src_dir).resolve()
            if not src.is_dir() or src in copied_src:
                continue
            copied_dirs.append((src, meta.dir_name))
            copied_src.add(src)

        if not copied_dirs and not preserved_dirs and not removed:
            return {"copied": 0, "removed": 0, "preserved": 0}

        temp_root = skill_root.with_name(f"{skill_root.name}.new")
        backup_root = skill_root.with_name(f"{skill_root.name}.old")
        if temp_root.exists():
            shutil.rmtree(temp_root, ignore_errors=True)
        if backup_root.exists():
            shutil.rmtree(backup_root, ignore_errors=True)

        temp_root.mkdir(parents=True, exist_ok=False)
        try:
            for preserved_dir, dir_name in preserved_dirs:
                dest = temp_root / dir_name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(preserved_dir, dest)
            synced_dir_names: list[str] = []
            for src_dir, dir_name in copied_dirs:
                copy_skill_common(src_dir, temp_root, dir_name)
                dest = temp_root / dir_name
                if dest.exists():
                    shutil.rmtree(dest)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(src_dir, dest)
                synced_dir_names.append(dir_name)
            write_session_skill_sources_manifest(temp_root, synced_dir_names)
        except Exception:
            shutil.rmtree(temp_root, ignore_errors=True)
            raise

        backup_created = False
        try:
            if skill_root.exists():
                skill_root.rename(backup_root)
                backup_created = True
            temp_root.rename(skill_root)
        except Exception:
            if temp_root.exists():
                shutil.rmtree(temp_root, ignore_errors=True)
            if backup_created and backup_root.exists() and not skill_root.exists():
                try:
                    backup_root.rename(skill_root)
                except Exception:
                    logger.exception(
                        "failed to restore skill root after resync rollback: %s",
                        skill_root,
                    )
            raise

        if backup_root.exists():
            try:
                shutil.rmtree(backup_root)
            except Exception:
                logger.warning("failed to remove resync backup directory: %s", backup_root)

        return {
            "copied": len(copied_dirs),
            "removed": removed,
            "preserved": len(preserved_dirs),
        }

    def _queue_post_chat_tasks(
        self,
        session_id: str,
        *,
        message: Any,
        interaction_start: int,
        should_generate_title: bool,
        interaction_messages: tuple[dict[str, Any], ...] | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> None:
        history = self._session_manager.history_store(session_id)
        if interaction_messages is None:
            interaction_messages_list = [
                _memory_visible_message(entry["message"])
                for entry in history.entries()[interaction_start:]
                if isinstance(entry, dict) and "message" in entry
            ]
        else:
            interaction_messages_list = [
                _memory_visible_message(message) for message in interaction_messages
            ]

        if should_generate_title:
            first_assistant_output = next(
                (
                    extract_message_text(entry.get("content", ""))
                    for entry in interaction_messages_list
                    if entry.get("role") == "assistant"
                ),
                "",
            )
            all_entries = history.entries()
            excerpt = build_auto_title_conversation_excerpt(all_entries)
            first_user_for_fallback = ""
            for entry in all_entries:
                if entry.get("kind") != "message":
                    continue
                msg = entry.get("message")
                if isinstance(msg, dict) and msg.get("role") == "user":
                    first_user_for_fallback = extract_message_text(msg.get("content", ""))
                    break
            if not first_user_for_fallback.strip():
                first_user_for_fallback = extract_message_text(message)
            self._pending_session_titles[session_id] = {
                "first_user_input": first_user_for_fallback,
                "first_assistant_output": first_assistant_output,
                "conversation_excerpt": excerpt,
                "trace_context": dict(trace_context or {}),
            }

        if self._memory_store is None:
            return
        all_messages = [
            _memory_visible_message(entry["message"])
            for entry in history.entries()
            if isinstance(entry, dict) and "message" in entry
        ]
        session = self.get_session(session_id)
        if session is not None and not getattr(session, "memory_enabled", True):
            return
        if is_low_value_session(all_messages):
            return

        detected_skill = detect_skill_from_messages(interaction_messages_list)
        if detected_skill is None:
            detected_skill = detect_skill_from_messages(all_messages)
            if detected_skill == _MULTI_SKILL:
                detected_skill = None
        if detected_skill == _MULTI_SKILL:
            return

        self._pending_memory_extractions[session_id] = {
            "messages": all_messages,
            "user_id": session.user_id if session is not None else None,
            "skill_name": detected_skill,
            "solution_id": session.solution_id if session is not None else None,
            "biz_role_id": session.biz_role_id if session is not None else None,
            "trace_context": dict(trace_context or {}),
            "last_user_message_at": datetime.now(timezone.utc).isoformat(),
            "force_review": has_explicit_memory_request(interaction_messages_list),
        }
        self._schedule_pending_memory_review(session_id)

    @staticmethod
    def _build_plan_summary(plan_yaml: str) -> str:
        if not plan_yaml.strip():
            return "（规划阶段无产出）"
        try:
            data = yaml.safe_load(plan_yaml)
        except yaml.YAMLError as exc:
            return f"计划文件存在 YAML 语法错误：{exc}"
        if not isinstance(data, dict):
            return "计划文件格式无效"
        title = str(data.get("title") or "").strip()
        objective = str(data.get("objective") or "").strip()
        lines = ["## 计划摘要"]
        if title:
            lines.append(f"标题: {title}")
        if objective:
            lines.append(f"目标: {objective}")
        lines.append("已记录 PLAN.yaml，可开始执行。")
        return "\n".join(lines)

    def _remember_session_event_handler(
        self,
        session_id: str,
        event_handler: EventHandler | None,
    ) -> None:
        if event_handler is None:
            return
        self._session_event_handlers[session_id] = event_handler

    def _record_fork_entry(
        self,
        session_id: str,
        loop_name: str,
        entry: dict[str, Any],
        event_handler: EventHandler | None = None,
    ) -> str:
        history_store = self._session_manager.history_store(session_id)
        normalized = normalize_runtime_entry_in_place(entry)
        entry_payload = dict(normalized.entry)
        if isinstance(entry_payload.get("kind"), str):
            payload = dict(entry_payload)
            payload["loop_name"] = loop_name
        else:
            payload = {
                "kind": "message",
                "loop_name": loop_name,
                "message": entry_payload,
            }
        if normalized.turn_id:
            payload["id"] = normalized.turn_id
        entry_id = history_store.append(payload)
        current_branch_tip_ref = [entry_id]
        if normalized.ui is not None:
            _emit_and_persist_tool_ui(
                entry_payload,
                normalized.ui,
                history_store=history_store,
                current_branch_tip_ref=current_branch_tip_ref,
                session_id=session_id,
                event_handler=event_handler,
                loop_name=loop_name,
            )
        if normalized.bridges:
            _emit_and_persist_tool_bridge(
                entry_payload,
                list(normalized.bridges),
                history_store=history_store,
                current_branch_tip_ref=current_branch_tip_ref,
                session_id=session_id,
                event_handler=event_handler,
                loop_name=loop_name,
            )
        return entry_id

    def _set_fork_pause_state(self, state: ChildPauseState) -> None:
        self._fork_pause_registry[state.child_pause_tool_call_id] = state

    def _get_fork_pause_state(self, tool_call_id: str) -> ChildPauseState | None:
        return self._fork_pause_registry.get(tool_call_id)

    def _pop_fork_pause_state(self, tool_call_id: str) -> ChildPauseState | None:
        return self._fork_pause_registry.pop(tool_call_id, None)

    def _clear_fork_pause_states(self, session_id: str) -> None:
        stale_ids = [
            tool_call_id
            for tool_call_id, state in self._fork_pause_registry.items()
            if state.session_id == session_id
        ]
        for tool_call_id in stale_ids:
            self._fork_pause_registry.pop(tool_call_id, None)

    async def finalize_planning(
        self,
        session_id: str,
        history: Any,
        event_handler: EventHandler | None = None,
    ) -> dict[str, Any]:
        session_dir = self._session_manager.sandbox_workspace_for_session(session_id)
        self._remember_session_event_handler(session_id, event_handler)
        plan_path = session_dir / "PLAN.yaml"
        plan_yaml = (
            await asyncio.to_thread(plan_path.read_text, encoding="utf-8")
            if plan_path.exists()
            else ""
        )
        tasks = load_tasks_from_plan_yaml(plan_yaml)
        summary = self._build_plan_summary(plan_yaml)
        history.append(
            {
                "kind": "plan_status",
                "loop_name": "root",
                "data": {
                    "plan_yaml": plan_yaml,
                    "statuses": {},
                },
            }
        )
        history.append(
            {
                "kind": "planning_summary",
                "loop_name": "root",
                "message": {
                    "role": "user",
                    "content": f"<planning-summary>\n{summary}\n</planning-summary>",
                },
            }
        )
        session = self._session_manager.index.get(session_id)
        if session is not None:
            self._session_manager.index.update_status(
                session_id,
                session.status,
                plan_summary=summary,
            )
        emit(
            event_handler or self._event_handler,
            "task:synced",
            session_id,
            tasks=tasks,
        )
        return {"summary_length": len(summary), "task_count": len(tasks)}
