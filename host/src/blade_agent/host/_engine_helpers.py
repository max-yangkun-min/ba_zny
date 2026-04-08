"""Internal helpers extracted from engine.py to stay within PyArmor trial limits."""

from __future__ import annotations

import os
import re
import shutil
import string
import uuid
import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult
from blade_agent.core.tracing import build_trace_headers, extract_trace_context

from .memory import MemoryInjectionCoordinator, MemoryStore
from .orchestrator.prompt import DEFAULT_BASE_PROMPT

logger = logging.getLogger(__name__)

_SESSION_TITLE_SYSTEM_PROMPT = (
    "你是一个会话标题生成器。"
    "请根据第一次用户输入和第一次助手输出，生成一个简短的中文标题。"
    "标题的生成要更多地考虑用户输入的内容和意图，而不是助手输出的细节。"
    "只输出标题本身，不要解释，不要换行，不要引号，不要前缀。"
    "标题尽量控制在 25 个中文字符以内。"
)


def resolve_builtin_skills_dir() -> Path | None:
    """Locate the builtin_skills directory shipped with core."""
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / ".git").exists():
            candidate = current / "core" / "builtin_skills"
            return candidate if candidate.is_dir() else None
        current = current.parent
    return None


def sync_builtin_skills(session_dir: Path) -> None:
    """Sync builtin skills into session's .agent/skills/ directory."""
    builtin_dir = resolve_builtin_skills_dir()
    if builtin_dir is None:
        return

    target_dir = session_dir / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)
    for entry in builtin_dir.iterdir():
        if entry.is_dir() and not entry.name.startswith("."):
            dest = target_dir / entry.name
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(entry, dest)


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
    trace_context: dict[str, str] | None = None,
) -> str | None:
    fallback_title = fallback_session_title(first_user_input)
    prompt = (
        "第一次用户输入：\n"
        f"{first_user_input.strip() or '(空)'}\n\n"
        "第一次助手输出：\n"
        f"{first_assistant_output.strip() or '(空)'}\n\n"
        "请生成标题。"
    )

    config = LLMRequestConfig(model=profile.model, enable_thinking=False)
    trace_session_id, chat_run_id, _ = extract_trace_context(trace_context)
    if trace_session_id and chat_run_id:
        config = config.with_extra_headers(
            build_trace_headers(trace_session_id, chat_run_id, "meta:title")
        )

    try:
        response = await llm.complete(
            [
                {"role": "system", "content": _SESSION_TITLE_SYSTEM_PROMPT},
                {"role": "user", "content": prompt},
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
    title = title[:16].strip()
    return title or fallback_title


async def spawn_fork_agent(
    *,
    request: Any,
    session_manager: Any,
    skill_registry: Any,
    prompt_builder: Any,
    llm: LLMClientProtocol,
    event_handler: EventHandler | None,
    tracing_provider: TracingProvider | None = None,
    memory_store: MemoryStore | None = None,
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
    llm_history = session_manager.context_builder(session_id).build_llm_context()

    skill_layer = None
    if request.skill_id:
        try:
            skill_body = skill_registry.get_body(request.skill_id)
        except Exception:
            skill_body = ""
        skill_layer = prompt_builder.layer(
            "fork_skill_context",
            f"<skill-context>\n{skill_body}\n</skill-context>" if skill_body else "",
            priority=35,
        )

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

    prompt = prompt_builder.build(
        base_prompt=DEFAULT_BASE_PROMPT,
        tool_guidance=prompt_builder.build_tool_guidance(
            request.tool_registry.list_tools()
        ),
        memory=memories_text,
        date_reminder=prompt_builder.build_date_reminder(),
        extra_layers=[skill_layer],
    )

    handler = request.context.event_handler or event_handler
    emit(
        handler,
        "agent:start",
        session_id,
        loop_name=loop_name,
        skill_id=request.skill_id,
        description=request.description,
        prompt=request.prompt,
    )

    ok = True
    error: str | None = None
    _, parent_chat_run_id, _ = extract_trace_context(request.context.trace_context)
    child_trace_context = (
        build_trace_headers(session_id, parent_chat_run_id, loop_name)
        if parent_chat_run_id
        else None
    )
    try:
        result = await agent_loop(
            llm=llm,
            llm_config=LLMRequestConfig(
                model=session_config.model,
                enable_thinking=session_config.enable_thinking,
                extra_headers=child_trace_context,
            ),
            system_prompt=prompt.system_prompt,
            history=[*llm_history, {"role": "user", "content": request.prompt}],
            tool_specs=request.tool_registry.to_llm_schema(),
            call_tool=request.tool_registry.call_tool,
            resolve_tool_name=request.tool_registry.resolve_from_llm,
            context=ToolCallContext(
                session_id=session_id,
                loop_name=loop_name,
                cwd=request.context.cwd,
                trace_context=child_trace_context,
                event_handler=handler,
                mode=request.context.mode,
                drain_background_tasks=request.context.drain_background_tasks,
                on_background_task_completed=request.context.on_background_task_completed,
            ),
            event_handler=handler,
            plan_progress_tracker=request.plan_progress_tracker,
            tracing_provider=tracing_provider,
        )
        return ToolResult(output=result.output)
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
            ok=ok,
            error=error,
        )
