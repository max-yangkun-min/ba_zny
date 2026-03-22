"""Fork tool: spawns a child agent_loop with summarized parent context."""

from __future__ import annotations

import json
import time
import uuid
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ..config import LLMProfile
from ..events import EventHandler, emit
from ..mcp_client import McpClient
from ..mcp_registry import McpRegistry
from ..skill_registry import SkillRegistry
from ..tool_loader import ToolDef
from .agent_loop import agent_loop
from .background import BackgroundManager
from .tools import (
    CHILD_GENERIC_SYSTEM_PROMPT,
    CHILD_SYSTEM_PROMPT,
    make_bash_tools,
    make_builtin_tools,
    make_skill_search_tools,
    make_skill_tool_tools,
)

if TYPE_CHECKING:
    from ..session import ConversationLog

_FILTERED_TOOLS = {"plan", "confirm_plan", "ExitPlanMode", "AskUserQuestion"}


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


def make_fork_impl(
    profile: LLMProfile,
    registry: SkillRegistry,
    mcp_registry: McpRegistry,
    skills_path: Path,
    sandbox_root: Path,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "Agent",
    conversation_log: ConversationLog | None = None,
    bg_manager: BackgroundManager | None = None,
    max_turns: int = 100,
) -> tuple[ToolDef, Any]:
    """Create fork tool definition and implementation."""

    async def fork_impl(args: dict, parent_history: list[dict[str, Any]]) -> str:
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

        # Build child tool set: same as parent minus Agent, Task*, AskUserQuestion, BgTask*
        builtin_defs, builtin_impls = make_builtin_tools(
            skills_path,
            sandbox_root,
            event_handler=event_handler,
            session_id=session_id,
            exclude={"AskUserQuestion"},
        )
        skill_search_defs, skill_search_impls = make_skill_search_tools(registry)
        skill_tool_defs, skill_tool_impls = make_skill_tool_tools(
            registry,
            skills_path,
            sandbox_root,
        )
        all_tool_defs = skill_search_defs + skill_tool_defs + builtin_defs
        all_builtins = {**builtin_impls, **skill_search_impls, **skill_tool_impls}

        # Bash only (exclude BgTaskOutput/BgTaskStop, disable run_in_background)
        if bg_manager:
            bash_defs, bash_impls = make_bash_tools(
                bg_manager,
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
        summary_msg = _build_summary_message(
            prompt, plan_content, tool_summaries, skill_id=skill_id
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
            child_system = (
                CHILD_SYSTEM_PROMPT if skill_meta else CHILD_GENERIC_SYSTEM_PROMPT
            )
            output, _, _, _ = await agent_loop(
                profile,
                child_system,
                child_messages,
                all_tool_defs,
                max_turns=max_turns,
                builtin_tools=all_builtins,
                mcp_client=mcp_client,
                event_handler=event_handler,
                session_id=session_id,
                session_path=child_session_path,
                session_name=session_name,
                loop_name=fork_loop_name,
                conversation_log=child_log,
                stream_id=f"fork:{skill_id or 'agent'}",
            )
            output = output or "(no output)"
            duration_ms = int((time.monotonic() - t0) * 1000)
            emit(
                event_handler,
                "agent:end",
                session_id,
                skill_id=skill_id,
                description=description,
                ok=True,
                duration_ms=duration_ms,
                loop_name=fork_loop_name,
            )
            return output
        except Exception as e:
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
                    "description": "10字以内的简短摘要",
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
