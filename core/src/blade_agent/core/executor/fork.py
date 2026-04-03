"""Fork tool: spawns a child agent_loop with summarized parent context."""

from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ..config import LLMProfile
from ..events import EventHandler, emit
from ..mcp_client import McpClient
from ..mcp_registry import McpRegistry
from ..memory import MemoryStore, format_for_injection
from ..sandbox import Sandbox
from ..skill_registry import SkillRegistry
from ..tool_loader import ToolDef
from .agent_loop import agent_loop
from .background import BackgroundManager
from .tools import (
    CHILD_SYSTEM_PROMPT,
    make_bash_tools,
    make_builtin_tools,
    make_finish_task_tool,
    make_skill_search_tools,
    make_skill_tool_tools,
)

if TYPE_CHECKING:
    from ..session import ConversationLog

logger = logging.getLogger(__name__)

_FILTERED_TOOLS = {"plan", "confirm_plan", "ExitPlanMode"}


def _wrap_system_reminder(content: str) -> str:
    return f"<system-reminder>\n{content}\n</system-reminder>"


def _dump_tool_results_to_files(
    parent_history: list[dict[str, Any]],
    ctx_dir: Path,
    sandbox_root: Path,
) -> list[dict[str, str]]:
    call_map: dict[str, tuple[str, str]] = {}
    for msg in parent_history:
        if msg.get("role") != "assistant":
            continue
        for tc in msg.get("tool_calls", []):
            call_map[tc["id"]] = (
                tc["function"]["name"],
                tc["function"].get("arguments", "{}"),
            )

    summaries: list[dict[str, str]] = []
    seq = 0
    for msg in parent_history:
        if msg.get("role") != "tool":
            continue
        tc_id = msg.get("tool_call_id", "")
        if tc_id not in call_map:
            continue
        tool_name, args_str = call_map[tc_id]
        # Skip plan-related tool results
        if tool_name in _FILTERED_TOOLS:
            continue
        content = msg.get("content", "")
        seq += 1
        filename = f"{seq:03d}_{tool_name}.txt"
        filepath = ctx_dir / filename
        filepath.write_text(content, encoding="utf-8")
        # Use path relative to sandbox_root for clarity
        rel_path = str(filepath.relative_to(sandbox_root))
        summaries.append(
            {"tool_name": tool_name, "arguments": args_str, "result_file": rel_path}
        )
    return summaries


def _build_summary_message(
    prompt: str,
    plan_content: str,
    tool_summaries: list[dict[str, str]],
    skill_id: str = "",
) -> str:
    fork_summaries = [s for s in tool_summaries if s["tool_name"] == "Agent"]
    regular_summaries = [s for s in tool_summaries if s["tool_name"] != "Agent"]

    lines: list[str] = []

    if fork_summaries or regular_summaries:
        lines.extend(
            [
                "# 上下文",
                "",
                "父智能体在派生你之前已经完成了一些操作。"
                "相关结果已保存为文件，可通过 `read_file` 读取。"
                "下面列出的路径都相对于工作区根目录，可直接传给 `read_file`。",
                "",
            ]
        )

    if fork_summaries:
        lines.append("## 已完成的技能")
        lines.append("")
        for s in fork_summaries:
            try:
                fork_args = json.loads(s["arguments"])
                forked_skill = fork_args.get("skill_id", "unknown")
            except (json.JSONDecodeError, AttributeError):
                forked_skill = "unknown"
            lines.append(f"- [{forked_skill}] 已完成，输出文件：`{s['result_file']}`")
        lines.append("")

    if regular_summaries:
        lines.append("## 其他工具调用")
        lines.append("")
        for i, s in enumerate(regular_summaries, 1):
            args_display = s["arguments"][:200]
            lines.append(f"{i}. `{s['tool_name']}({args_display})`")
            lines.append(f"   结果文件：`{s['result_file']}`")
        lines.append("")

    if lines:
        lines.extend(["---", ""])

    lines.extend(["# 你的任务", ""])
    if skill_id:
        lines.append(f"你被派生出来执行技能 [{skill_id}]。请只专注于这个技能。")
    else:
        lines.append("你被派生出来完成以下任务。")
    lines.append("")

    if prompt:
        lines.extend(["## 任务说明", "", prompt, ""])

    if plan_content.strip():
        lines.extend(["## 计划", "", plan_content])

    return "\n".join(lines)


def _extract_tool_result(history: list[dict], tool_name: str) -> str | None:
    """Extract the result of the last call to a specific tool from history."""
    last_tc_id = None
    for msg in reversed(history):
        if msg.get("role") != "assistant":
            continue
        for tc in reversed(msg.get("tool_calls", [])):
            if tc["function"]["name"] == tool_name:
                last_tc_id = tc["id"]
                break
        if last_tc_id:
            break
    if not last_tc_id:
        return None
    for msg in reversed(history):
        if msg.get("role") == "tool" and msg.get("tool_call_id") == last_tc_id:
            return msg.get("content", "")
    return None


def make_fork_impl(
    profile: LLMProfile,
    registry: SkillRegistry,
    mcp_registry: McpRegistry,
    skills_path: Path,
    sandbox: Sandbox,
    local_skills_prompt: str = "",
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "Agent",
    conversation_log: ConversationLog | None = None,
    bg_manager: BackgroundManager | None = None,
    max_turns: int = 100,
    pending_questions: dict[str, tuple[str, asyncio.Future[str]]] | None = None,
    ask_lock: asyncio.Lock | None = None,
    exclude_tools: set[str] | None = None,
    memory_store: MemoryStore | None = None,
    memory_user_id: str | None = None,
) -> tuple[ToolDef, Any]:
    """Create fork tool definition and implementation."""
    sandbox_root = sandbox.root

    async def fork_impl(args: dict, parent_history: list[dict[str, Any]]) -> str:
        tool_call_id = args.pop("_tool_call_id", "")
        skill_id = args.get("skill_id", "")
        prompt = args["prompt"]
        description = args.get("description", "")
        fork_loop_name = f"{skill_id or 'agent'}:{uuid.uuid4().hex[:6]}"

        # Resolve skill if provided
        skill_meta = None
        mcp_client: McpClient | None = None
        mcp_tool_defs: list[ToolDef] = []

        if skill_id:
            skills_dir = sandbox_root / ".agent" / "skills"
            skill_meta = registry.resolve_skill(skill_id, skills_dir)
            if not skill_meta:
                return f"Skill '{skill_id}' not found."

        emit(
            event_handler,
            "agent:start",
            session_id,
            skill_id=skill_id,
            prompt=prompt,
            description=description,
            tool_call_id=tool_call_id,
            loop_name=fork_loop_name,
        )

        if skill_meta:
            child_session_path = f"{session_path}/skill:{skill_meta.dir_name}"
            agent_id = f"fork-{skill_meta.dir_name}-{uuid.uuid4().hex[:6]}"
        else:
            child_session_path = f"{session_path}/agent:{uuid.uuid4().hex[:6]}"
            agent_id = f"fork-agent-{uuid.uuid4().hex[:6]}"

        child_log: ConversationLog | None = None
        if conversation_log:
            child_log = conversation_log.create_subagent(agent_id, skill_id or "agent")

        # Save parent context to files (use agent_id to avoid collisions between parallel forks)
        ctx_name = skill_meta.dir_name if skill_meta else agent_id
        ctx_dir = sandbox_root / ".agent" / "fork_ctx" / ctx_name
        ctx_dir.mkdir(parents=True, exist_ok=True)
        tool_summaries = _dump_tool_results_to_files(
            parent_history, ctx_dir, sandbox_root
        )

        # Build child tool set: same as parent minus Agent, BgTask* + FinishTask
        builtin_defs, builtin_impls = make_builtin_tools(
            skills_path,
            sandbox,
            event_handler=event_handler,
            session_id=session_id,
        )
        skill_search_defs, skill_search_impls = make_skill_search_tools(
            registry, sandbox_root
        )
        skill_tool_defs, skill_tool_impls = make_skill_tool_tools(
            registry,
            skills_path,
            sandbox,
        )

        # Add FinishTask tool for sub-agents
        finish_def, finish_impl = make_finish_task_tool()

        _exclude = exclude_tools or set()
        all_tool_defs = [
            td
            for td in skill_search_defs + skill_tool_defs + builtin_defs + [finish_def]
            if td.name not in _exclude
        ]
        all_builtins = {
            k: v
            for k, v in {
                **builtin_impls,
                **skill_search_impls,
                **skill_tool_impls,
                "FinishTask": finish_impl,
            }.items()
            if k not in _exclude
        }

        # Bash only (exclude BgTaskOutput/BgTaskStop, disable run_in_background)
        if bg_manager:
            bash_defs, bash_impls = make_bash_tools(
                bg_manager,
                sandbox=sandbox,
                event_handler=event_handler,
                session_id=session_id,
                cwd=str(sandbox_root),
                loop_name=fork_loop_name,
            )
            # Only include the Bash tool, with run_in_background removed
            for d in bash_defs:
                if d.name == "Bash":
                    params = d.parameters.copy()
                    props = params.get("properties", {}).copy()
                    props.pop("run_in_background", None)
                    params["properties"] = props
                    all_tool_defs.append(
                        ToolDef(
                            name=d.name, description=d.description, parameters=params
                        )
                    )
                    break
            # Wrap bash_impl to force run_in_background=False
            _original_bash = bash_impls["Bash"]

            async def _fg_only_bash(args: dict, history: list) -> str:
                args = {**args, "run_in_background": False}
                return await _original_bash(args, history)

            all_builtins["Bash"] = _fg_only_bash

        # Add skill-specific MCP tools if skill is resolved
        if skill_meta:
            mcp_url = await mcp_registry.ensure_server(skill_meta.dir_name)
            if mcp_url:
                mcp_client = McpClient()
                await mcp_client.connect(mcp_url)
                mcp_tool_defs = mcp_client.list_tools()
            all_tool_defs = mcp_tool_defs + all_tool_defs

        # Dynamically read PLAN.yaml content
        plan_file = sandbox_root / "PLAN.yaml"
        plan_content = (
            plan_file.read_text(encoding="utf-8") if plan_file.exists() else ""
        )

        # Build child messages
        summary_msg = _wrap_system_reminder(
            _build_summary_message(
                prompt, plan_content, tool_summaries, skill_id=skill_id
            )
        )

        if skill_meta:
            # Pre-inject SKILL.md via a synthetic Read call
            skill_content = Path(skill_meta.md_path).read_text(encoding="utf-8")
            init_call_id = f"call_{uuid.uuid4().hex[:24]}"
            try:
                skill_file_path = str(
                    Path(skill_meta.md_path).relative_to(sandbox_root)
                )
            except ValueError:
                skill_file_path = f".agent/skills/{skill_meta.dir_name}/SKILL.md"
            child_messages = [
                {"role": "user", "content": summary_msg},
                {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {
                            "id": init_call_id,
                            "type": "function",
                            "function": {
                                "name": "Read",
                                "arguments": json.dumps(
                                    {"file_path": skill_file_path},
                                    ensure_ascii=False,
                                ),
                            },
                        }
                    ],
                },
                {
                    "role": "tool",
                    "tool_call_id": init_call_id,
                    "content": skill_content,
                },
            ]
        else:
            child_messages = [{"role": "user", "content": summary_msg}]

        if child_log:
            for msg in child_messages:
                child_log.append_message(msg)

        t0 = time.monotonic()
        try:
            child_system = CHILD_SYSTEM_PROMPT
            if local_skills_prompt:
                child_system = f"{child_system}\n\n{local_skills_prompt}"

            # Inject memories for child agent:
            # - With skill_id: skill-scoped + general, trying both raw and canonical names
            # - Without skill_id: general (NULL) memories only
            if memory_store:
                skill_memories = memory_store.list_recent(
                    user_id=memory_user_id,
                    skill_name=skill_id or None,
                )
                if skill_id:
                    canon_name = skill_meta.name if skill_meta else ""
                    if canon_name and canon_name != skill_id:
                        canon_memories = memory_store.list_recent(
                            user_id=memory_user_id,
                            skill_name=canon_name,
                        )
                        seen = {m["id"] for m in skill_memories}
                        for m in canon_memories:
                            if m["id"] not in seen:
                                skill_memories.append(m)
                if skill_memories:
                    child_system += "\n\n" + format_for_injection(skill_memories)
                    memory_store.increment_hit_count(
                        [m["id"] for m in skill_memories]
                    )
                    logger.info(
                        "[Memory:召回] fork skill=%s 注入 %d 条记忆（技能+通用）",
                        skill_id, len(skill_memories),
                    )
                else:
                    logger.info("[Memory:召回] fork skill=%s 无可用记忆", skill_id)

            remaining_turns = max_turns
            loop_messages = child_messages  # messages without system prefix
            finished_normally = False

            while True:
                output, child_history, turns_used, pause_tool = await agent_loop(
                    profile,
                    child_system,
                    loop_messages,
                    all_tool_defs,
                    max_turns=remaining_turns,
                    builtin_tools=all_builtins,
                    mcp_client=mcp_client,
                    event_handler=event_handler,
                    session_id=session_id,
                    session_path=child_session_path,
                    session_name=session_name,
                    loop_name=fork_loop_name,
                    conversation_log=child_log,
                    stream_id=f"fork:{skill_id or 'agent'}",
                    require_tool_exit=True,
                )
                remaining_turns -= turns_used

                if pause_tool == "FinishTask":
                    summary = _extract_tool_result(child_history, "FinishTask")
                    output = summary or output or "(no output)"
                    finished_normally = True
                    break

                if pause_tool == "AskUserQuestion" and pending_questions is not None:
                    question_data = _extract_tool_result(
                        child_history, "AskUserQuestion"
                    )

                    future: asyncio.Future[str] = (
                        asyncio.get_running_loop().create_future()
                    )
                    pq = pending_questions
                    pq[agent_id] = (session_id, future)

                    async def _wait_for_response() -> str:
                        emit(
                            event_handler,
                            "agent:ask_user",
                            session_id,
                            agent_id=agent_id,
                            question=question_data,
                            loop_name=fork_loop_name,
                        )
                        try:
                            return await asyncio.wait_for(future, timeout=600)
                        except (asyncio.TimeoutError, asyncio.CancelledError):
                            return "(用户未回复，超时)"
                        finally:
                            pq.pop(agent_id, None)

                    if ask_lock:
                        async with ask_lock:
                            user_response = await _wait_for_response()
                    else:
                        user_response = await _wait_for_response()

                    # Inject user response and continue loop
                    user_msg = {"role": "user", "content": user_response}
                    child_history.append(user_msg)
                    if child_log:
                        child_log.append_message(user_msg, loop_name=fork_loop_name)

                    # For next iteration, strip system message prefix from history
                    loop_messages = child_history[1:]
                    continue

                # No pause_tool — check if turns exhausted
                if remaining_turns <= 0:
                    output = output or "(no output)"
                    break

                # No pause and turns remaining — shouldn't normally happen
                output = output or "(no output)"
                break

            duration_ms = int((time.monotonic() - t0) * 1000)
            emit(
                event_handler,
                "agent:end",
                session_id,
                skill_id=skill_id,
                description=description,
                ok=finished_normally,
                error=not finished_normally,
                duration_ms=duration_ms,
                loop_name=fork_loop_name,
            )
            return output
        except Exception as e:
            # Clean up any pending question Future on crash
            if pending_questions:
                pending_questions.pop(agent_id, None)
            duration_ms = int((time.monotonic() - t0) * 1000)
            emit(
                event_handler,
                "agent:end",
                session_id,
                skill_id=skill_id,
                description=description,
                ok=False,
                duration_ms=duration_ms,
                error=str(e),
                loop_name=fork_loop_name,
            )
            return f"[FORK] '{skill_id or 'agent'}' failed: {e}"
        finally:
            if mcp_client:
                await mcp_client.close()

    tool_def = ToolDef(
        name="Agent",
        description=(
            "Spawn a child agent to execute a task. "
            "Optionally specify a skill_id for skill-specific tools."
        ),
        parameters={
            "type": "object",
            "properties": {
                "description": {
                    "type": "string",
                    "description": "5 词以内的简短摘要",
                },
                "prompt": {
                    "type": "string",
                    "description": "子智能体要执行的任务描述",
                },
                "skill_id": {
                    "type": "string",
                    "description": "推荐使用的 Skill ID（可选，如 org/skill_id）",
                },
            },
            "required": ["description", "prompt"],
        },
    )

    return tool_def, fork_impl
