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
from .tasks import TaskTracker
from .tools import (
    CHILD_SYSTEM_PROMPT,
    make_bash_tools,
    make_builtin_tools,
    make_skill_tool_tools,
    make_task_tools,
)

if TYPE_CHECKING:
    from ..session import ConversationLog

MAX_FORK_DEPTH = 3


_FILTERED_TOOLS = {"plan", "confirm_plan", "AskUserQuestion"}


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
    skill_id: str, task: str, plan_content: str, tool_summaries: list[dict[str, str]]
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
    lines.append(f"你被派生出来执行技能 [{skill_id}]。请只专注于这个技能。")
    lines.append("")

    if task:
        lines.extend(["## 任务说明", "", task, ""])

    if plan_content.strip():
        lines.extend(["## 计划", "", plan_content])

    return "\n".join(lines)


def make_fork_impl(
    profile: LLMProfile,
    registry: SkillRegistry,
    mcp_registry: McpRegistry,
    skills_path: Path,
    sandbox_root: Path,
    depth: int = 0,
    current_skill_dir: str | None = None,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "Agent",
    conversation_log: ConversationLog | None = None,
    task_tracker: TaskTracker | None = None,
    bg_manager: BackgroundManager | None = None,
) -> tuple[ToolDef, Any]:
    """Create fork tool definition and implementation."""

    async def fork_impl(args: dict, parent_history: list[dict[str, Any]]) -> str:
        skill_id = args.get("skill_id", "")
        task = args.get("task", "")
        fork_loop_name = f"{skill_id}:{uuid.uuid4().hex[:6]}"

        if depth >= MAX_FORK_DEPTH:
            return f"[FORK] Max depth ({MAX_FORK_DEPTH}) reached."

        # Materialize skill into session dir (copy local or download remote)
        skills_dir = sandbox_root / ".agent" / "skills"
        skill_meta = registry.resolve_skill(skill_id, skills_dir)
        if not skill_meta:
            return f"Skill '{skill_id}' not found."

        if skill_meta.dir_name == current_skill_dir:
            return f"[FORK] Cannot fork yourself ('{skill_id}')."

        emit(event_handler, "skill:start", session_id, skill_id=skill_id, task=task)

        child_session_path = f"{session_path}/skill:{skill_meta.dir_name}"
        agent_id = f"fork-{skill_meta.dir_name}-{uuid.uuid4().hex[:6]}"

        child_log: ConversationLog | None = None
        if conversation_log:
            child_log = conversation_log.create_subagent(agent_id, skill_id)

        # Save parent context to files
        ctx_dir = sandbox_root / ".agent" / "fork_ctx" / skill_meta.dir_name
        ctx_dir.mkdir(parents=True, exist_ok=True)
        tool_summaries = _dump_tool_results_to_files(
            parent_history, ctx_dir, sandbox_root
        )

        skill_content = Path(skill_meta.md_path).read_text(encoding="utf-8")

        # Connect MCP client for this skill's tools
        mcp_client: McpClient | None = None
        mcp_tool_defs: list[ToolDef] = []
        mcp_url = await mcp_registry.ensure_server(skill_meta.dir_name)
        if mcp_url:
            mcp_client = McpClient()
            await mcp_client.connect(mcp_url)
            mcp_tool_defs = mcp_client.list_tools()

        # Child gets recursive fork + builtins + task + bg tools
        child_fork_def, child_fork_impl = make_fork_impl(
            profile,
            registry,
            mcp_registry,
            skills_path,
            sandbox_root,
            depth=depth + 1,
            current_skill_dir=skill_meta.dir_name,
            event_handler=event_handler,
            session_id=session_id,
            session_path=child_session_path,
            session_name=session_name,
            conversation_log=child_log,
            task_tracker=task_tracker,
            bg_manager=bg_manager,
        )

        builtin_defs, builtin_impls = make_builtin_tools(
            skills_path,
            sandbox_root,
            event_handler=event_handler,
            session_id=session_id,
            exclude={"AskUserQuestion"},
        )
        skill_tool_defs, skill_tool_impls = make_skill_tool_tools(
            registry,
            skills_path,
            sandbox_root,
        )
        all_tool_defs = (
            mcp_tool_defs + [child_fork_def] + skill_tool_defs + builtin_defs
        )
        all_builtins = {**builtin_impls, "Agent": child_fork_impl, **skill_tool_impls}

        # Register task tools if tracker available
        if task_tracker:
            task_defs, task_impls = make_task_tools(
                task_tracker,
                event_handler=event_handler,
                session_id=session_id,
            )
            all_tool_defs.extend(task_defs)
            all_builtins.update(task_impls)

        # Register bash/task-output/task-stop tools if manager available
        if bg_manager:
            bash_defs, bash_impls = make_bash_tools(
                bg_manager,
                event_handler=event_handler,
                session_id=session_id,
                cwd=str(sandbox_root),
            )
            all_tool_defs.extend(bash_defs)
            all_builtins.update(bash_impls)

        # Dynamically read PLAN.yaml content
        plan_file = sandbox_root / "PLAN.yaml"
        plan_content = (
            plan_file.read_text(encoding="utf-8") if plan_file.exists() else ""
        )

        # Build child messages with pre-injected SKILL.md
        summary_msg = _build_summary_message(
            skill_id, task, plan_content, tool_summaries
        )
        init_call_id = f"call_{uuid.uuid4().hex[:24]}"

        # Pre-inject SKILL.md via a synthetic Read call (sandbox-relative to
        # avoid leaking absolute host paths to the child model)
        try:
            skill_file_path = str(Path(skill_meta.md_path).relative_to(sandbox_root))
        except ValueError:
            # Local skill outside sandbox -- use a safe display name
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
                                {"file_path": skill_file_path}, ensure_ascii=False
                            ),
                        },
                    }
                ],
            },
            {"role": "tool", "tool_call_id": init_call_id, "content": skill_content},
        ]

        if child_log:
            for msg in child_messages:
                child_log.append_message(msg)

        t0 = time.monotonic()
        try:
            output, _, _, _ = await agent_loop(
                profile,
                CHILD_SYSTEM_PROMPT,
                child_messages,
                all_tool_defs,
                max_turns=20,
                builtin_tools=all_builtins,
                mcp_client=mcp_client,
                event_handler=event_handler,
                session_id=session_id,
                session_path=child_session_path,
                session_name=session_name,
                loop_name=fork_loop_name,
                conversation_log=child_log,
                stream_id=f"fork:{skill_id}",
            )
            output = output or "(no output)"
            duration_ms = int((time.monotonic() - t0) * 1000)
            emit(
                event_handler,
                "skill:end",
                session_id,
                skill_id=skill_id,
                ok=True,
                duration_ms=duration_ms,
            )
            return output
        except Exception as e:
            duration_ms = int((time.monotonic() - t0) * 1000)
            emit(
                event_handler,
                "skill:end",
                session_id,
                skill_id=skill_id,
                ok=False,
                duration_ms=duration_ms,
                error=str(e),
            )
            return f"[FORK] '{skill_id}' failed: {e}"
        finally:
            if mcp_client:
                await mcp_client.close()

    tool_def = ToolDef(
        name="Agent",
        description="Spawn a child agent to execute a specific skill.",
        parameters={
            "type": "object",
            "properties": {
                "skill_id": {
                    "type": "string",
                    "description": "Skill ID (e.g. org/skill_id)",
                },
                "task": {
                    "type": "string",
                    "description": "Task instructions for the child agent",
                },
            },
            "required": ["skill_id"],
        },
    )

    return tool_def, fork_impl
