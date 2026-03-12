"""Built-in tools available to all agents: plan, task management, background tasks, file I/O."""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any

from ..events import EventHandler, emit
from ..llm import chat_completion
from ..planner import generate_plan
from ..skill_registry import SkillRegistry
from ..tool_loader import ToolDef
from .background import BackgroundManager
from .tasks import Task, TaskStatus, TaskTracker

EXECUTOR_SYSTEM_PROMPT = """\
你是一个智能助手，能够理解用户意图并使用工具完成任务。

## 行为约束

- 不要在开场时调用任何工具来"检查状态"，只在确实需要信息时才调用
- **plan 完成后必须等待用户确认才能开始执行**，不要在同一轮中既生成 plan 又开始调用 Agent
- 任务追踪由你负责，子智能体不创建或更新任务
- 下方 <available_skills> 是自动匹配的候选技能，不一定都需要使用

## 工作流程

1. 理解用户意图，参考 <available_skills> 了解候选技能
2. 判断需要多少个技能:
   - **不需要技能** -> 直接回答
   - **一个技能** -> 直接 Agent 执行，无需 plan
   - **多个技能协作** -> plan 生成规划 -> 文字询问用户确认 -> **等待回复**
3. 用户确认后 -> sync_plan_task 批量创建任务 -> Agent 执行各技能，TaskUpdate 追踪状态
4. 全部完成后，汇总结果回复用户

{matched_skills_section}"""


CHILD_SYSTEM_PROMPT = """\
你是一个专注执行特定技能的子智能体。

## 行为约束

- 严格按照 SKILL.md 中的指令执行被分配的任务
- 不要偏离被分配的技能范围
- 如果信息不足，基于已有上下文做出合理假设并继续执行，不要中断
- 执行完成后输出清晰的结果摘要"""


def build_system_prompt(matched_skills: list[dict[str, str]]) -> str:
    """Build executor system prompt with matched skills injected.

    Args:
        matched_skills: list of {"name": ..., "description": ...}
    """
    if not matched_skills:
        section = (
            "<available_skills>\n"
            "<!-- 未匹配到相关技能。请根据用户意图直接回答或使用通用能力。 -->\n"
            "</available_skills>"
        )
    else:
        lines = ["<available_skills>"]
        for s in matched_skills:
            lines.append("  <skill>")
            lines.append(f"    <name>{s['name']}</name>")
            lines.append(f"    <description>{s['description']}</description>")
            lines.append("  </skill>")
        lines.append("</available_skills>")
        section = "\n".join(lines)
    return EXECUTOR_SYSTEM_PROMPT.replace("{matched_skills_section}", section)


def _resolve_path(file_path: str, sandbox_root: Path) -> Path:
    """Resolve a file path within the sandbox root."""
    p = Path(file_path)
    if p.is_absolute():
        try:
            p.relative_to(sandbox_root)
            return p
        except ValueError:
            pass
        if p.exists():
            return p
        return sandbox_root / file_path.lstrip("/")
    return sandbox_root / file_path


def _checksum(content: str) -> str:
    """MD5 checksum of file content, used for edit_file optimistic locking."""
    return hashlib.md5(content.encode("utf-8")).hexdigest()


def make_plan_tool(
    registry: SkillRegistry,
    profile: Any,
    sandbox_root: Path,
    task_tracker: TaskTracker | None = None,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    session_path: str = "",
    session_name: str = "",
    conversation_log: Any | None = None,
) -> tuple[ToolDef, Any]:
    """Create plan tool definition and implementation."""
    plan_counter = 0

    async def plan_impl(args: dict, _history: list) -> str:
        nonlocal plan_counter
        intent = args.get("intent", "")
        if not intent:
            return "错误: intent 参数必填"

        plan_path = f"{session_path}/root/plan-{plan_counter}"
        plan_counter += 1

        plan_md, matched_skills = await generate_plan(
            intent,
            registry,
            profile,
            event_handler=event_handler,
            session_id=session_id,
            session_path=plan_path,
            session_name=session_name,
            conversation_log=conversation_log,
        )

        # Write to PLAN.md
        plan_file = sandbox_root / "PLAN.md"
        plan_file.write_text(plan_md, encoding="utf-8")

        skills_str = (
            ", ".join(matched_skills) if matched_skills else "无（将使用通用能力）"
        )
        return (
            "执行计划已生成并写入 PLAN.md，内容已通过系统直接展示给用户。\n"
            f"匹配技能: {skills_str}\n\n"
            f"<plan>\n{plan_md}\n</plan>\n\n"
            "用户已看到上述计划。请简要确认关键步骤后询问是否执行，不要重复全文。\n"
            "用户确认后，请调用 sync_plan_task 将计划批量同步到任务列表。"
        )

    tool_def = ToolDef(
        name="plan",
        description="分析用户意图并生成执行计划。当用户需求复杂、需要多步骤或多技能协作时使用。",
        parameters={
            "type": "object",
            "properties": {
                "intent": {"type": "string", "description": "用户的需求描述"},
            },
            "required": ["intent"],
        },
    )

    return tool_def, plan_impl


_SYNC_PLAN_SYSTEM = """\
你是一个任务匹配专家。你的职责是判断 PLAN 中的每个步骤是否与已有任务语义相同。

规则:
1. 对 PLAN 中的每个步骤，判断它是否与某个已有任务描述的是同一件事
2. 如果匹配，输出已有任务的 ID；如果不匹配（新步骤），输出空字符串
3. 已有任务中有但 PLAN 中没有的，单独列出保留
4. 每个已有任务最多匹配一个 PLAN 步骤

请调用 submit_match_result 工具提交匹配结果。"""

_SYNC_PLAN_USER = """\
## 已有任务
{existing_tasks}

## PLAN 中的步骤（按顺序，含序号）
{plan_steps}

请分析每个 PLAN 步骤与已有任务的语义匹配关系，然后调用 submit_match_result 提交结果。"""

_SYNC_MATCH_TOOL = ToolDef(
    name="submit_match_result",
    description="提交 PLAN 步骤与已有任务的匹配结果",
    parameters={
        "type": "object",
        "properties": {
            "plan_matches": {
                "type": "array",
                "description": "PLAN 中每个步骤的匹配结果，顺序与 PLAN 步骤一致",
                "items": {
                    "type": "object",
                    "properties": {
                        "step_index": {
                            "type": "integer",
                            "description": "PLAN 步骤序号（从 0 开始）",
                        },
                        "matched_task_id": {
                            "type": "string",
                            "description": "匹配的已有任务 ID，无匹配填空字符串",
                        },
                    },
                    "required": ["step_index", "matched_task_id"],
                },
            },
            "kept_task_ids": {
                "type": "array",
                "description": "未被任何 PLAN 步骤匹配但需要保留的已有任务 ID 列表",
                "items": {"type": "string"},
            },
        },
        "required": ["plan_matches", "kept_task_ids"],
    },
)


def make_sync_plan_tool(
    task_tracker: TaskTracker,
    profile: Any,
    sandbox_root: Path,
    event_handler: EventHandler | None = None,
    session_id: str = "",
) -> tuple[ToolDef, Any]:
    """Create sync_plan_task tool: merges PLAN.md with existing tasks via LLM."""

    async def sync_plan_impl(args: dict, _history: list) -> str:
        plan_path = args.get("plan_path", "PLAN.md")
        plan_file = sandbox_root / plan_path
        if not plan_file.exists():
            return f"错误: 未找到计划文件 {plan_path}"

        plan_content = plan_file.read_text(encoding="utf-8")
        if not plan_content.strip():
            return "错误: 计划文件为空"

        # Step 1: Parse plan structure for dependencies (reuse existing logic)
        temp_tracker = TaskTracker()
        plan_tasks = temp_tracker.load_from_plan_markdown(plan_content)
        if not plan_tasks:
            return "错误: PLAN.md 中未找到任何步骤"

        # Build plan steps summary for LLM
        plan_steps = json.dumps(
            [
                {"index": i, "goal": t.goal, "skills": t.skills}
                for i, t in enumerate(plan_tasks)
            ],
            ensure_ascii=False,
            indent=2,
        )

        # Build existing tasks summary
        existing = task_tracker.tasks
        if existing:
            existing_json = json.dumps(
                [
                    {
                        "id": t.id,
                        "goal": t.goal,
                        "skills": t.skills,
                        "status": t.status.value,
                    }
                    for t in existing
                ],
                ensure_ascii=False,
                indent=2,
            )
        else:
            existing_json = "（无已有任务）"

        # Step 2: Call LLM for semantic matching via function call
        messages = [
            {"role": "system", "content": _SYNC_PLAN_SYSTEM},
            {
                "role": "user",
                "content": _SYNC_PLAN_USER.format(
                    existing_tasks=existing_json,
                    plan_steps=plan_steps,
                ),
            },
        ]
        resp = await chat_completion(profile, messages, tool_defs=[_SYNC_MATCH_TOOL])

        # Extract match result from tool call
        tool_calls = resp.get("tool_calls", [])
        if not tool_calls:
            return "错误: LLM 未返回匹配结果（未调用 submit_match_result）"

        match_result = json.loads(tool_calls[0]["function"]["arguments"])

        # Step 3: Build final task list using plan structure + LLM matching
        plan_matches = match_result.get("plan_matches", [])
        kept_task_ids = set(match_result.get("kept_task_ids", []))
        existing_ids = {t.id for t in existing}

        # Map step_index -> matched existing task ID
        step_to_existing: dict[int, str] = {}
        for pm in plan_matches:
            idx = pm.get("step_index", -1)
            matched_id = pm.get("matched_task_id", "")
            if matched_id and matched_id in existing_ids:
                step_to_existing[idx] = matched_id

        # Build tasks from plan structure (preserving dependencies from plan)
        # plan_tasks[i].id is temp "task-N" from temp_tracker
        temp_to_real: dict[str, str] = {}
        final_tasks: list[Task] = []

        for i, pt in enumerate(plan_tasks):
            if i in step_to_existing:
                # Matched to existing task: reuse its ID
                real_id = step_to_existing[i]
            else:
                # New task: assign system ID
                real_id = task_tracker.next_id()
            temp_to_real[pt.id] = real_id

            final_tasks.append(
                Task(
                    id=real_id,
                    goal=pt.goal,
                    skills=pt.skills,
                    depends_on=pt.depends_on,  # still uses temp IDs, resolved below
                )
            )

        # Add kept existing tasks (not matched by any plan step)
        for t in existing:
            if t.id in kept_task_ids and t.id not in step_to_existing.values():
                final_tasks.append(
                    Task(
                        id=t.id,
                        goal=t.goal,
                        skills=t.skills,
                        depends_on=t.depends_on,
                    )
                )

        # Resolve temp IDs in depends_on
        for task in final_tasks:
            task.depends_on = [temp_to_real.get(dep, dep) for dep in task.depends_on]

        # Apply to tracker (preserves status of existing tasks)
        task_tracker.replace_tasks(final_tasks)

        emit(event_handler, "task:synced", session_id, tasks=task_tracker.to_dict())

        return f"已同步 {len(final_tasks)} 个任务。\n\n{task_tracker.format_status()}"

    tool_def = ToolDef(
        name="sync_plan_task",
        description=(
            "将 PLAN.md 中的计划与已有任务列表合并（取并集）。"
            "用户确认计划后调用此工具，自动完成任务创建，无需逐个 update_task。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "plan_path": {
                    "type": "string",
                    "description": "计划文件路径，默认 PLAN.md",
                    "default": "PLAN.md",
                },
            },
        },
    )

    return tool_def, sync_plan_impl


def make_task_tools(
    task_tracker: TaskTracker,
    event_handler: EventHandler | None = None,
    session_id: str = "",
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create task management tool definitions and implementations."""

    async def task_create_impl(args: dict, _history: list) -> str:
        goal = args.get("goal", "")
        description = args.get("description", "")
        if not goal:
            return "错误: goal 参数必填"
        task = task_tracker.create_task(goal, description)
        emit(
            event_handler,
            "task:created",
            session_id,
            task_id=task.id,
            goal=goal,
            tasks=task_tracker.to_dict(),
        )
        return f"Task '{task.id}' created: {goal}\n\n{task_tracker.format_status()}"

    async def task_update_impl(args: dict, _history: list) -> str:
        task_id = args.get("task_id", "")
        status_str = args.get("status", "")
        result_summary = args.get("result_summary", "")

        if not task_id:
            return "错误: task_id 参数必填"
        if not status_str:
            return "错误: status 参数必填"

        try:
            status = TaskStatus(status_str)
        except ValueError:
            valid = ", ".join(s.value for s in TaskStatus)
            return f"错误: 无效的 status '{status_str}'。有效值: {valid}"

        msg = task_tracker.update_status(task_id, status, result_summary)
        emit(
            event_handler,
            "task:updated",
            session_id,
            task_id=task_id,
            status=status_str,
            tasks=task_tracker.to_dict(),
        )
        return f"{msg}\n\n{task_tracker.format_status()}"

    async def task_list_impl(args: dict, _history: list) -> str:
        task_tracker.reset_reminder()
        tasks = task_tracker.tasks
        if not tasks:
            return "当前没有追踪中的任务。使用 plan 工具生成计划后会自动创建任务列表。"
        return task_tracker.format_status()

    tool_defs = [
        ToolDef(
            name="TaskCreate",
            description="创建新任务。ID 由系统自动分配。",
            parameters={
                "type": "object",
                "properties": {
                    "goal": {"type": "string", "description": "任务目标描述"},
                    "description": {
                        "type": "string",
                        "description": "任务详细说明（可选）",
                    },
                },
                "required": ["goal"],
            },
        ),
        ToolDef(
            name="TaskUpdate",
            description="更新已有任务的状态。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string", "description": "任务 ID，如 task-1"},
                    "status": {
                        "type": "string",
                        "description": "新状态: pending, in_progress, done, failed, skipped",
                        "enum": ["pending", "in_progress", "done", "failed", "skipped"],
                    },
                    "result_summary": {
                        "type": "string",
                        "description": "任务结果摘要（可选）",
                    },
                },
                "required": ["task_id", "status"],
            },
        ),
        ToolDef(
            name="TaskList",
            description="列出当前所有任务及其状态。用于检查进度和查看未完成的任务。",
            parameters={"type": "object", "properties": {}},
        ),
    ]

    tool_impls = {
        "TaskCreate": task_create_impl,
        "TaskUpdate": task_update_impl,
        "TaskList": task_list_impl,
    }

    return tool_defs, tool_impls


def make_bash_tools(
    bg_manager: BackgroundManager,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    cwd: str = "",
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create Bash, TaskOutput, and TaskStop tool definitions and implementations."""

    async def bash_impl(args: dict, _history: list) -> str:
        command = args.get("command", "")
        description = args.get("description", "")
        run_in_background = args.get("run_in_background", False)
        timeout = args.get("timeout", 120_000)  # default 2 min

        if not command:
            return "错误: command 参数必填"
        if not description:
            return "错误: description 参数必填"

        if run_in_background:
            tid = await bg_manager.run(command, cwd=cwd or None)
            emit(
                event_handler,
                "bg:started",
                session_id,
                task_id=tid,
                command=command,
                description=description,
            )
            return json.dumps(
                {
                    "task_id": tid,
                    "message": f"后台任务 '{tid}' 已启动: {command}",
                },
                ensure_ascii=False,
            )

        # Foreground: sync execution with timeout
        timeout_sec = timeout / 1000.0
        try:
            proc = await asyncio.create_subprocess_shell(
                command,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
                cwd=cwd or None,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
            output = stdout.decode("utf-8", errors="replace") if stdout else ""
            return json.dumps(
                {
                    "exit_code": proc.returncode,
                    "output": output,
                },
                ensure_ascii=False,
            )
        except asyncio.TimeoutError:
            proc.kill()
            return json.dumps(
                {
                    "exit_code": -1,
                    "output": f"命令超时（{timeout_sec}s）",
                },
                ensure_ascii=False,
            )
        except Exception as e:
            return json.dumps(
                {
                    "exit_code": -1,
                    "output": f"执行错误: {e}",
                },
                ensure_ascii=False,
            )

    async def task_output_impl(args: dict, _history: list) -> str:
        task_id = args.get("task_id", "")
        block = args.get("block", True)
        timeout = args.get("timeout", 30_000)

        if not task_id:
            return "错误: task_id 参数必填"

        status = bg_manager.get_status(task_id)
        if not status:
            return f"任务 '{task_id}' 不存在"

        if block and status["status"] == "running":
            # Wait for completion
            timeout_sec = timeout / 1000.0
            try:
                elapsed = 0.0
                while elapsed < timeout_sec:
                    await asyncio.sleep(0.5)
                    elapsed += 0.5
                    status = bg_manager.get_status(task_id)
                    if not status or status["status"] != "running":
                        break
            except asyncio.CancelledError:
                pass

        status = bg_manager.get_status(task_id)
        if not status:
            return f"任务 '{task_id}' 不存在"

        output = bg_manager.get_output(task_id) or ""
        return json.dumps(
            {
                **status,
                "output": output,
            },
            ensure_ascii=False,
        )

    async def task_stop_impl(args: dict, _history: list) -> str:
        task_id = args.get("task_id", "")
        if not task_id:
            return "错误: task_id 参数必填"
        return await bg_manager.stop(task_id)

    tool_defs = [
        ToolDef(
            name="Bash",
            description="执行 shell 命令并返回输出。设置 run_in_background=true 时在后台运行，立即返回 task_id。",
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "要执行的 shell 命令"},
                    "description": {
                        "type": "string",
                        "description": "对命令的简短描述",
                    },
                    "run_in_background": {
                        "type": "boolean",
                        "description": "是否在后台运行（默认 false）",
                        "default": False,
                    },
                    "timeout": {
                        "type": "integer",
                        "description": "超时时间（毫秒），默认 120000（2 分钟）",
                        "default": 120000,
                    },
                },
                "required": ["command", "description"],
            },
        ),
        ToolDef(
            name="TaskOutput",
            description="获取后台任务的输出。block=true 时等待任务完成再返回。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string", "description": "任务 ID"},
                    "block": {
                        "type": "boolean",
                        "description": "是否等待任务完成（默认 true）",
                        "default": True,
                    },
                    "timeout": {
                        "type": "integer",
                        "description": "最大等待时间（毫秒），默认 30000",
                        "default": 30000,
                    },
                },
                "required": ["task_id"],
            },
        ),
        ToolDef(
            name="TaskStop",
            description="停止一个正在运行的后台任务。",
            parameters={
                "type": "object",
                "properties": {
                    "task_id": {"type": "string", "description": "要停止的任务 ID"},
                },
                "required": ["task_id"],
            },
        ),
    ]

    tool_impls = {
        "Bash": bash_impl,
        "TaskOutput": task_output_impl,
        "TaskStop": task_stop_impl,
    }

    return tool_defs, tool_impls


_IMAGE_EXTS = frozenset(
    (".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp")
    # NOTE: .svg is intentionally excluded — it's plain-text XML and should be readable
)

_BINARY_EXTS = frozenset(
    _IMAGE_EXTS
    | {
        ".pdf",
        ".zip",
        ".tar",
        ".gz",
        ".bz2",
        ".7z",
        ".rar",
        ".exe",
        ".dll",
        ".so",
        ".dylib",
        ".bin",
        ".dat",
        ".pkl",
        ".pyc",
        ".class",
        ".o",
        ".a",
        ".woff",
        ".woff2",
        ".ttf",
        ".otf",
        ".eot",
        ".mp3",
        ".mp4",
        ".avi",
        ".mov",
        ".wav",
        ".flac",
    }
)

# Read 工具常量
_READ_DEFAULT_LIMIT = 2000
_READ_MAX_LINE_LENGTH = 2000
_READ_MAX_PDF_PAGES = 20


def _infer_content_type(file_path: Path) -> str:
    """Infer preview content type from file extension."""
    ext = file_path.suffix.lower()
    if ext in _IMAGE_EXTS:
        return "image"
    if ext == ".pdf":
        return "pdf"
    if ext in (".md", ".markdown"):
        return "markdown"
    if ext in (".html", ".htm"):
        return "html"
    return "file"


def _is_binary(content_type: str) -> bool:
    return content_type in ("image", "pdf")


_UTF_BOMS = (
    b"\xff\xfe",  # UTF-16 LE
    b"\xfe\xff",  # UTF-16 BE
    b"\xff\xfe\x00\x00",  # UTF-32 LE
    b"\x00\x00\xfe\xff",  # UTF-32 BE
)


def _is_binary_file(file_path: Path) -> bool:
    """Check if a file is binary by extension or by sampling content."""
    if file_path.suffix.lower() in _BINARY_EXTS:
        return True
    try:
        with open(file_path, "rb") as f:
            chunk = f.read(8192)
        # UTF-16/32 files contain null bytes but are text
        if any(chunk.startswith(bom) for bom in _UTF_BOMS):
            return False
        # Null bytes are a strong indicator of binary content
        return b"\x00" in chunk
    except OSError:
        return False


def _format_lines_with_numbers(lines: list[str], start_line: int = 1) -> str:
    """Format lines with line numbers, like `cat -n`."""
    result = []
    for i, line in enumerate(lines, start=start_line):
        # Truncate long lines
        if len(line) > _READ_MAX_LINE_LENGTH:
            line = line[:_READ_MAX_LINE_LENGTH] + "... (truncated)"
        result.append(f"{i:>6}\t{line}")
    return "\n".join(result)


def _parse_page_range(pages: str, max_pages: int = _READ_MAX_PDF_PAGES) -> list[int]:
    """Parse page range string like '1-5', '3', '1,3,5-7' into a list of 0-based page indices.

    Raises ValueError if total requested pages exceeds max_pages (prevents OOM on huge ranges).
    """
    result: list[int] = []
    for part in pages.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            start_s, end_s = part.split("-", 1)
            start, end = int(start_s.strip()), int(end_s.strip())
            if end - start + 1 > max_pages:
                raise ValueError(f"页码范围 {start}-{end} 超过单次上限 {max_pages} 页")
            result.extend(range(start - 1, end))  # Convert to 0-based
        else:
            result.append(int(part) - 1)  # Convert to 0-based
        if len(result) > max_pages:
            raise ValueError(f"总页数超过单次上限 {max_pages} 页")
    return result


def _read_pdf(file_path: Path, pages: str | None) -> str:
    """Read PDF file and extract text. Requires pymupdf."""
    try:
        import pymupdf
    except ImportError:
        return "错误: 读取 PDF 需要 pymupdf 库。请运行: uv add pymupdf"

    try:
        doc = pymupdf.open(str(file_path))
    except Exception as e:
        return f"错误: 无法打开 PDF 文件: {e}"

    total_pages = len(doc)

    if total_pages > 10 and not pages:
        doc.close()
        return (
            f"错误: PDF 共 {total_pages} 页，超过 10 页时必须指定 pages 参数"
            f'（如 pages: "1-5"）。每次最多读取 {_READ_MAX_PDF_PAGES} 页。'
        )

    if pages:
        try:
            page_indices = _parse_page_range(pages)
        except (ValueError, IndexError):
            doc.close()
            return f'错误: pages 参数格式无效: "{pages}"。支持格式: "1-5"、"3"、"1,3,5-7"。'
        if len(page_indices) > _READ_MAX_PDF_PAGES:
            doc.close()
            return f"错误: 每次最多读取 {_READ_MAX_PDF_PAGES} 页，请缩小范围。"
    else:
        page_indices = list(range(total_pages))

    parts: list[str] = []
    for idx in page_indices:
        if 0 <= idx < total_pages:
            page = doc[idx]
            try:
                text = page.get_text()
            except Exception:
                text = f"（第 {idx + 1} 页文本提取失败）"
            parts.append(f"--- 第 {idx + 1} 页 (共 {total_pages} 页) ---\n{text}")

    doc.close()
    return "\n".join(parts) if parts else "PDF 中未提取到文本内容。"


def make_builtin_tools(
    skills_path: Path,
    sandbox_root: Path,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    exclude: set[str] | None = None,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create built-in tool definitions and implementations.

    Args:
        skills_path: Path to skills directory (for Read with skill paths)
        sandbox_root: Root directory for Read/Write (typically workspace/{session_id}/)
        event_handler: Optional event handler for artifact events.
        session_id: Current session ID for events.
    """

    async def read_impl(args: dict, _history: list) -> str:
        file_path = args.get("file_path", "")
        raw_offset = args.get("offset", None)
        raw_limit = args.get("limit", None)
        pages = args.get("pages", None)  # PDF only

        # Coerce offset/limit to int (LLM may pass strings or floats)
        offset = int(raw_offset) if raw_offset is not None else None
        limit = int(raw_limit) if raw_limit is not None else None

        if not file_path:
            return "错误: file_path 参数必填"
        p = _resolve_path(file_path, sandbox_root)
        # Also try resolving relative to skills_path
        if not p.exists() and not Path(file_path).is_absolute():
            alt = skills_path.parent / file_path
            if alt.exists():
                p = alt
            else:
                alt2 = skills_path / file_path
                if alt2.exists():
                    p = alt2
        if not p.exists():
            return f"文件未找到: {file_path}（解析路径: {p}）"
        if p.is_dir():
            files = [f.name for f in p.iterdir() if f.is_file()]
            return f"'{file_path}' 是一个目录。包含文件: {files}"

        # PDF 文件
        if p.suffix.lower() == ".pdf":
            return _read_pdf(p, pages)

        # TODO: 图片文件支持（需要多模态能力，暂不实现）
        if p.suffix.lower() in _IMAGE_EXTS:
            return f"'{file_path}' 是图片文件（{p.suffix}），当前不支持读取图片内容。"

        # 其他二进制文件
        if _is_binary_file(p):
            size = p.stat().st_size
            return f"'{file_path}' 是二进制文件（{size} 字节），无法作为文本读取。"

        # 文本文件
        content = p.read_text(encoding="utf-8", errors="replace")
        all_lines = content.splitlines()
        total_lines = len(all_lines)

        # 计算读取范围
        start = max(0, (offset or 1) - 1)  # offset is 1-based
        effective_limit = max(1, limit) if limit is not None else _READ_DEFAULT_LIMIT
        end = min(total_lines, start + effective_limit)
        selected_lines = all_lines[start:end]

        # 格式化输出（带行号）
        output = _format_lines_with_numbers(selected_lines, start_line=start + 1)

        # 添加截断提示
        truncation_note = ""
        if end < total_lines:
            truncation_note = (
                f"\n\n（文件共 {total_lines} 行，已显示第 {start + 1}-{end} 行。"
                f"使用 offset 和 limit 参数读取其余部分。）"
            )

        return f"{output}{truncation_note}\n\n[checksum: {_checksum(content)}]"

    async def write_impl(args: dict, _history: list) -> str:
        file_path = args.get("file_path", "")
        content = args.get("content", "")
        if not isinstance(content, str):
            return f"错误: content 必须是字符串，实际类型为 {type(content).__name__}"
        if not file_path:
            return "错误: file_path 参数必填"
        p = _resolve_path(file_path, sandbox_root)
        if p == sandbox_root or p.is_dir():
            return f"错误: 不能写入目录: {p}"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        content_type = _infer_content_type(p)
        emit(
            event_handler,
            "artifact:created",
            session_id,
            file_path=str(p),
            content_type=content_type,
            title=p.name,
            content="" if _is_binary(content_type) else content,
        )
        return f"已写入 {len(content)} 字符到 {p}"

    async def edit_impl(args: dict, _history: list) -> str:
        file_path = args.get("file_path", "")
        old_string = args.get("old_string", "")
        new_string = args.get("new_string", "")
        expected_checksum = args.get("expected_checksum", "")
        if not file_path:
            return "错误: file_path 参数必填"
        if not old_string:
            return "错误: old_string 参数必填"
        if not expected_checksum:
            return "错误: expected_checksum 参数必填。请先调用 Read 获取 checksum。"
        p = _resolve_path(file_path, sandbox_root)
        if not p.exists():
            return f"错误: 文件未找到: {file_path}"
        current = p.read_text(encoding="utf-8")
        if _checksum(current) != expected_checksum:
            return (
                "错误: 文件自上次读取后已被修改。"
                f"请重新调用 Read('{file_path}') 获取最新的 checksum。"
            )
        normalized = current.replace("\r\n", "\n")
        old_normalized = old_string.replace("\r\n", "\n")
        count = normalized.count(old_normalized)
        if count == 0:
            first_line = old_normalized.split("\n")[0]
            hint = ""
            if first_line and first_line in normalized:
                hint = " 首行已匹配，请检查后续行的空格/缩进是否一致。"
            return f"错误: 在文件中未找到 old_string。{hint}"
        if count > 1:
            return f"错误: old_string 匹配了 {count} 处。请添加更多上下文使其唯一。"
        new_normalized = new_string.replace("\r\n", "\n")
        result = normalized.replace(old_normalized, new_normalized, 1)
        p.write_text(result, encoding="utf-8")
        content_type = _infer_content_type(p)
        emit(
            event_handler,
            "artifact:updated",
            session_id,
            file_path=str(p),
            content_type=content_type,
            title=p.name,
            content="" if _is_binary(content_type) else result,
            old_string=old_normalized,
            new_string=new_normalized,
        )
        return f"已替换 {len(old_normalized)} 字符为 {len(new_normalized)} 字符。[checksum: {_checksum(result)}]"

    async def ask_user_impl(args: dict, _history: list) -> str:
        """Return args as-is; agent_loop pauses by detecting tool name."""
        if not args.get("questions"):
            return json.dumps({"error": "questions 参数必填"})
        return json.dumps(args)

    tool_defs = [
        ToolDef(
            name="Read",
            description=(
                "读取文件内容，返回带行号的文本。"
                "默认从头读取最多 2000 行；对于大文件，可用 offset 和 limit 分段读取。"
                "超过 2000 字符的行会被截断。"
                "支持 PDF 文件（通过 pages 参数指定页码范围，超过 10 页的 PDF 必须指定 pages）。"
                "如果路径是目录则列出其中的文件。"
                "编辑文件前必须先 Read 获取 checksum。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "文件路径"},
                    "offset": {
                        "type": "integer",
                        "description": "起始行号（从 1 开始）。用于大文件分段读取。",
                    },
                    "limit": {
                        "type": "integer",
                        "description": "读取的行数，默认 2000。",
                    },
                    "pages": {
                        "type": "string",
                        "description": 'PDF 页码范围，如 "1-5"、"3"、"1,3,5-7"。仅用于 PDF 文件。',
                    },
                },
                "required": ["file_path"],
            },
        ),
        ToolDef(
            name="Write",
            description=(
                "将内容写入文件（完整覆盖）。自动创建不存在的目录。"
                "如果只需修改文件的一部分，请用 Edit 工具——它只需传差异部分，更高效。"
                "不能写入目录路径。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "文件路径"},
                    "content": {"type": "string", "description": "要写入的完整内容"},
                },
                "required": ["file_path", "content"],
            },
        ),
        ToolDef(
            name="Edit",
            description=(
                "精确替换文件中的一段内容。必须先调用 Read 获取 checksum。"
                "old_string 必须与文件中恰好一处匹配；如果匹配 0 处或多处会报错。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "文件路径"},
                    "old_string": {
                        "type": "string",
                        "description": "要替换的原始内容（必须精确匹配文件中的一处）",
                    },
                    "new_string": {"type": "string", "description": "替换后的新内容"},
                    "expected_checksum": {
                        "type": "string",
                        "description": "Read 返回的 checksum，用于防止并发冲突",
                    },
                },
                "required": [
                    "file_path",
                    "old_string",
                    "new_string",
                    "expected_checksum",
                ],
            },
        ),
        ToolDef(
            name="AskUserQuestion",
            description=(
                "向用户提出 1-4 个问题并暂停执行，等待用户回复后继续。"
                "每个问题提供 2-4 个选项供用户选择，系统自动追加'其他'自由输入选项。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "description": "问题列表 (1-4 个)",
                        "minItems": 1,
                        "maxItems": 4,
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": {
                                    "type": "string",
                                    "description": "完整的问题文本",
                                },
                                "options": {
                                    "type": "array",
                                    "description": "选项列表 (2-4 个)，不要包含'其他'选项",
                                    "minItems": 2,
                                    "maxItems": 4,
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {
                                                "type": "string",
                                                "description": "选项显示文本 (1-5 个词)",
                                            },
                                            "description": {
                                                "type": "string",
                                                "description": "选项说明",
                                            },
                                        },
                                        "required": ["label", "description"],
                                    },
                                },
                                "multiSelect": {
                                    "type": "boolean",
                                    "description": "是否允许多选，默认 false",
                                    "default": False,
                                },
                            },
                            "required": ["question", "options"],
                        },
                    },
                },
                "required": ["questions"],
            },
        ),
    ]

    tool_impls = {
        "Read": read_impl,
        "Write": write_impl,
        "Edit": edit_impl,
        "AskUserQuestion": ask_user_impl,
    }

    if exclude:
        tool_defs = [td for td in tool_defs if td.name not in exclude]
        tool_impls = {k: v for k, v in tool_impls.items() if k not in exclude}

    return tool_defs, tool_impls
