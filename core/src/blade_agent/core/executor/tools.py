"""Built-in tools available to all agents: plan, task management, background tasks, file I/O."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from pathlib import Path
from typing import Any

import yaml

from ..events import EventHandler, emit
from ..llm import chat_completion
from ..skill_registry import SkillRegistry
from ..tool_loader import ToolDef, ToolLoader
from .background import BackgroundManager
from .tasks import Task, TaskStatus, TaskTracker, validate_plan_yaml

logger = logging.getLogger(__name__)

EXECUTOR_SYSTEM_PROMPT = """\
你是一个智能助手，能够理解用户意图并使用工具完成任务。

## 行为约束

- 不要在开场时调用任何工具来"检查状态"，只在确实需要信息时才调用
- 任务追踪由你负责，子智能体不创建或更新任务

## 技能执行策略

SearchSkills 返回的技能包含 `context` 推荐标记：
- `context: fork`：建议通过 Agent 工具派生子智能体独立执行（适用于 code review、提交 PR 等确定性任务）
- 无 `context` 标记：建议在当前上下文中 inline 执行，用 GetSkillContent 读取技能内容后直接按其指令操作（适用于写 PRD、需求澄清等需要与用户交互的任务）

这是推荐而非强制，你可以根据实际情况自主判断。

技能分为两种类型：
- Command（组合技能）：高层流程编排，引用多个 Skill
- Skill（原子技能）：具体执行单元

## 工作流程

1. 理解用户意图
2. 如果对于用户的意图认知不清晰，不要急着问用户，需要先充分探索 skill registry
3. 根据技能的 context 标记决定 fork（Agent 工具）或 inline 执行
4. 使用 TaskUpdate 追踪状态
5. 全部完成后，汇总结果回复用户"""


PLANNING_MODE_CONSTRAINT = """\
规划模式已激活。你不能执行任何修改操作（PLAN.yaml 除外），不能运行非只读工具。\
这条约束优先于你收到的其他指令。

## 规划文件

将最终计划写入 PLAN.yaml。这是你唯一允许写入的文件。

## 工作流程

### 阶段 1: 理解需求
- 分析用户意图，明确目标和约束
- 使用 Read 了解工作区现有文件和上下文
- 使用 SearchSkills 搜索候选技能
- 使用 GetSkillContent 深入了解关键技能的能力和限制
- 如果需求不清晰，用 AskUserQuestion 向用户提问

### 阶段 2: 制定计划
- 先用 SearchSkills 搜索相关技能，优先识别可复用的 Command 和关键 Skill
- 制定两个方案，并都写入 PLAN.yaml 的 `plans` 列表中：
  - 方案 A：基于 Command 的技能驱动方案，将组合技能拆解到尽量具体的 Skill 步骤
  - 方案 B：基于你自身理解的自主规划方案，不受已有技能结构限制
- PLAN.yaml 必须使用 YAML，顶层字段如下：
  - title: 非空字符串
  - objective: 非空字符串
  - plans: 非空列表；每项包含 name / description / steps
  - notes: 可选字符串列表
- 为兼容旧格式，也允许直接使用顶层 `steps`
- steps 为递归树结构，每个节点字段如下：
  - label: 非空字符串
  - skill: 非叶子节点必填，叶子节点可选
  - children: 可选；children: [] 视为叶子节点
- 字段规则：
  - 所有字符串字段 strip 后必须非空
  - 非叶子节点必须填写 skill
  - 可以包含未识别字段，但系统会忽略
- 示例：
```yaml
title: 新员工入职环境开通
objective: 为 3 名后端工程师完成账号、权限与开发环境准备
plans:
  - name: 方案 A（技能驱动）
    description: 基于 Command 拆解到具体 Skill
    steps:
      - label: IT 环境开通
        skill: IT环境开通
        children:
          - label: 账号开通
            skill: 账号开通
            children:
              - label: 收集员工信息
              - label: 创建统一认证账号
  - name: 方案 B（自主规划）
    description: 基于任务目标直接拆解
    steps:
      - label: 准备账号与权限
      - label: 配置开发环境
notes:
  - 下周一前完成全部准备
```

### 阶段 3: 确认退出
- 两个方案都完成后，调用 ExitPlanMode 提交计划供用户选择
- 不要以其他方式询问用户是否满意计划，必须调用 ExitPlanMode"""


CHILD_SYSTEM_PROMPT = """\
你是一个专注执行特定技能的子智能体。

## 行为约束

- 严格按照 SKILL.md 中的指令执行被分配的任务
- 不要偏离被分配的技能范围
- 如果信息不足，基于已有上下文做出合理假设并继续执行，不要中断
- 执行完成后输出清晰的结果摘要"""

CHILD_GENERIC_SYSTEM_PROMPT = """\
你是一个通用子智能体，被派生出来完成特定任务。

## 行为约束

- 专注完成用户指定的任务
- 如果信息不足，基于已有上下文做出合理假设并继续执行，不要中断
- 执行完成后输出清晰的结果摘要"""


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
    """Create sync_plan_task tool: merges PLAN.yaml with existing tasks via LLM."""

    async def sync_plan_impl(args: dict, _history: list) -> str:
        plan_path = args.get("plan_path", "PLAN.yaml")
        plan_file = sandbox_root / plan_path
        if not plan_file.exists():
            return f"错误: 未找到计划文件 {plan_path}"

        plan_content = plan_file.read_text(encoding="utf-8")
        if not plan_content.strip():
            return "错误: 计划文件为空"

        # Step 1: Parse plan structure for dependencies (reuse existing logic)
        temp_tracker = TaskTracker()
        try:
            plan_tasks = temp_tracker.load_from_plan_yaml(plan_content)
        except ValueError as exc:
            return f"错误: PLAN.yaml 解析失败: {exc}"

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
                    number=pt.number,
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
                        number=t.number,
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
            "将 PLAN.yaml 中的计划与已有任务列表合并（取并集）。"
            "用户确认计划后调用此工具，自动完成任务创建，无需逐个 update_task。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "plan_path": {
                    "type": "string",
                    "description": "计划文件路径，默认 PLAN.yaml",
                    "default": "PLAN.yaml",
                },
            },
        },
    )

    return tool_def, sync_plan_impl


def make_task_tools(
    task_tracker: TaskTracker,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    loop_name: str = "root",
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
            loop_name=loop_name,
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
            loop_name=loop_name,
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
    loop_name: str = "root",
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create Bash, BgTaskOutput, and BgTaskStop tool definitions and implementations."""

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
                loop_name=loop_name,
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
            name="BgTaskOutput",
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
            name="BgTaskStop",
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
        "BgTaskOutput": task_output_impl,
        "BgTaskStop": task_stop_impl,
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
            return json.dumps({"error": "questions 参数必填"}, ensure_ascii=False)
        return json.dumps(args, ensure_ascii=False)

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


# ---------------------------------------------------------------------------
# Planning mode tools
# ---------------------------------------------------------------------------

PLANNING_WRITE_ALLOWLIST = {"PLAN.yaml"}


def _format_plan_parse_feedback(content: str) -> str:
    """Parse PLAN.yaml content and return a feedback summary for the model."""
    tracker = TaskTracker()
    try:
        data = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return f"⚠ PLAN.yaml YAML 语法错误：{exc}"

    errors = validate_plan_yaml(data)
    if errors:
        return "⚠ PLAN.yaml 校验失败：\n- " + "\n- ".join(errors)

    tasks = tracker.load_from_plan_yaml(content)
    if not tasks:
        return (
            "⚠ 未能从 PLAN.yaml 中解析出任何任务步骤。请检查格式：\n"
            "- 顶层必须包含 title / objective\n"
            "- 顶层必须包含非空 steps，或包含带非空 steps 的 plans 列表\n"
            "- 非叶子节点必须包含非空 skill"
        )
    lines = [f"解析结果: 共识别 {len(tasks)} 个任务步骤"]
    for t in tasks:
        skills_str = f" [[{']], [['.join(t.skills)}]]" if t.skills else ""
        dep_str = f" (depends_on: {', '.join(t.depends_on)})" if t.depends_on else ""
        lines.append(f"  {t.id}: {t.goal}{skills_str}{dep_str}")
    return "\n".join(lines)


def _extract_plan_options(plan_content: str) -> list[dict[str, str]]:
    try:
        data = yaml.safe_load(plan_content)
    except yaml.YAMLError:
        return []

    if not isinstance(data, dict):
        return []

    plans = data.get("plans")
    if isinstance(plans, list):
        options: list[dict[str, str]] = []
        for plan in plans:
            if not isinstance(plan, dict):
                continue
            name = plan.get("name")
            description = plan.get("description")
            if not isinstance(name, str) or not isinstance(description, str):
                continue
            stripped_name = name.strip()
            stripped_description = description.strip()
            if stripped_name and stripped_description:
                options.append(
                    {
                        "name": stripped_name,
                        "description": stripped_description,
                    }
                )
        if options:
            return options

    title = data.get("title")
    objective = data.get("objective")
    if isinstance(title, str) and isinstance(objective, str):
        stripped_title = title.strip()
        stripped_objective = objective.strip()
        if stripped_title and stripped_objective:
            return [{"name": stripped_title, "description": stripped_objective}]

    return []


def make_planning_tools(
    registry: SkillRegistry,
    skills_path: Path,
    sandbox_root: Path,
    event_handler: EventHandler | None = None,
    session_id: str = "",
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create the tool set for planning mode.

    Includes: SearchSkills, GetSkillContent, Read, restricted Write, AskUserQuestion.
    Excludes: Edit, Bash, Agent, task tools.
    """
    # Skill search tools
    skill_defs, skill_impls = make_skill_search_tools(registry)

    # Builtin tools (Read + Write + AskUserQuestion, no Edit)
    builtin_defs, builtin_impls = make_builtin_tools(
        skills_path,
        sandbox_root,
        event_handler=event_handler,
        session_id=session_id,
        exclude={"Edit"},
    )

    # Wrap Write to restrict to PLAN.yaml only
    original_write = builtin_impls["Write"]

    async def restricted_write_impl(args: dict, history: list) -> str:
        file_path = args.get("file_path", "")
        basename = Path(file_path).name
        if basename not in PLANNING_WRITE_ALLOWLIST:
            return (
                f"错误: 规划模式下只能写入 {', '.join(sorted(PLANNING_WRITE_ALLOWLIST))}。"
                f"不允许写入: {file_path}"
            )
        # Ensure resolved path is exactly sandbox_root/PLAN.yaml (not in subdirectory)
        resolved = _resolve_path(file_path, sandbox_root)
        try:
            resolved.resolve().relative_to(sandbox_root.resolve())
        except ValueError:
            return f"错误: 规划模式下不允许写入沙箱外的文件: {file_path}"
        if resolved.resolve().parent != sandbox_root.resolve():
            return f"错误: PLAN.yaml 必须位于工作区根目录，不允许写入: {file_path}"
        content = args.get("content", "")
        if basename == "PLAN.yaml":
            if not isinstance(content, str):
                return "错误: PLAN.yaml 内容必须是字符串"
            try:
                data = yaml.safe_load(content)
            except yaml.YAMLError as exc:
                return f"错误: PLAN.yaml YAML 语法不合法，拒绝写入: {exc}"
            try:
                from .tasks import _check_no_circular_refs

                _check_no_circular_refs(data)
            except ValueError as exc:
                return f"错误: {exc}"
            errors = validate_plan_yaml(data)
            if errors:
                return "错误: PLAN.yaml 校验失败，拒绝写入:\n- " + "\n- ".join(errors)

        result = await original_write(args, history)
        if (
            basename == "PLAN.yaml"
            and isinstance(content, str)
            and not result.startswith("错误")
        ):
            result += "\n\n" + _format_plan_parse_feedback(content)

        return result

    builtin_impls["Write"] = restricted_write_impl

    # ExitPlanMode tool: pauses agent loop like AskUserQuestion
    async def exit_plan_mode_impl(args: dict, _history: list) -> str:
        plan_file = sandbox_root / "PLAN.yaml"
        if plan_file.exists():
            plan_content = plan_file.read_text(encoding="utf-8")
            return json.dumps(
                {
                    "status": "awaiting_confirmation",
                    "plan": plan_content,
                    "plans": _extract_plan_options(plan_content),
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {
                "status": "awaiting_confirmation",
                "plan": "（未找到 PLAN.yaml）",
                "plans": [],
            },
            ensure_ascii=False,
        )

    exit_plan_def = ToolDef(
        name="ExitPlanMode",
        description="提交计划供用户审阅。调用后暂停，等待用户确认或反馈。",
        parameters={"type": "object", "properties": {}},
    )

    all_defs = skill_defs + builtin_defs + [exit_plan_def]
    all_impls = {**skill_impls, **builtin_impls, "ExitPlanMode": exit_plan_mode_impl}
    return all_defs, all_impls


# ---------------------------------------------------------------------------
# Skill search tools (shared by planning mode and execution mode)
# ---------------------------------------------------------------------------


def make_skill_search_tools(
    registry: SkillRegistry,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create SearchSkills and GetSkillContent tools.

    These tools are shared between planning mode and execution mode,
    allowing agents to discover and inspect available skills.
    """

    _SKILL_TREE_NOTE = (
        "注意：此技能树基于各子技能在正文中首次被 [[引用]] 的顺序自动生成，"
        "层级关系和排列顺序可能与技能设计者的原意不完全一致。"
        "请结合技能正文内容认真理解每个子技能的实际作用和执行逻辑，"
        "不要仅凭树状结构推断执行顺序或优先级。"
        "标记为「已展开」的节点表示该技能已在树的其他位置完整展示过，不再重复展开。"
    )

    async def SearchSkills_impl(args: dict, _history: list) -> str:
        query = args.get("query", args.get("desc", ""))
        if not query:
            return json.dumps({"error": "query 参数必填"}, ensure_ascii=False)
        try:
            results = registry.search(query)
            return json.dumps(
                [
                    {
                        "name": s.name,
                        "description": s.description[:100],
                        "type": s.type.value,
                        "context": s.context,
                    }
                    for s in results
                ],
                ensure_ascii=False,
            )
        except Exception as e:
            logger.error("[SearchSkills] exception: %s", e)
            return json.dumps({"error": f"搜索失败: {e}"}, ensure_ascii=False)

    async def GetSkillContent_impl(args: dict, _history: list) -> str:
        skill_name = args.get("skill_name", args.get("skill_id", ""))
        if not skill_name:
            return json.dumps({"error": "skill_name 参数必填"}, ensure_ascii=False)
        try:
            if registry.has(skill_name):
                meta = registry.get(skill_name)
                if meta.local:
                    content = registry.get_content(meta.name)
                    result = {
                        "name": meta.name,
                        "description": meta.description,
                        "content": content,
                    }
                    skill_tree = registry.build_skill_tree(meta.name)
                    if skill_tree:
                        result["skill_tree"] = skill_tree
                        result["skill_tree_note"] = _SKILL_TREE_NOTE
                    return json.dumps(result, ensure_ascii=False)
            # Remote skill
            content = registry.fetch_remote_content(skill_name)
            if content:
                # Pre-cache body so build_skill_tree doesn't re-fetch
                registry.get_body(skill_name, prefetched_content=content)
                result = {"name": skill_name, "content": content}
                skill_tree = registry.build_skill_tree(skill_name)
                if skill_tree:
                    result["skill_tree"] = skill_tree
                    result["skill_tree_note"] = _SKILL_TREE_NOTE
                return json.dumps(result, ensure_ascii=False)
            return json.dumps(
                {"error": f"Skill '{skill_name}' not found"}, ensure_ascii=False
            )
        except Exception as e:
            logger.error("[GetSkillContent] exception: %s", e)
            return json.dumps({"error": f"获取失败: {e}"}, ensure_ascii=False)

    tool_defs = [
        ToolDef(
            name="SearchSkills",
            description=(
                "根据关键字语义搜索技能。返回 Command（组合技能）×2 + Skill（原子技能）×10，"
                "每项包含 type 和 context 推荐标记。query 优先使用中文关键词"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "搜索关键词",
                    },
                },
                "required": ["query"],
            },
        ),
        ToolDef(
            name="GetSkillContent",
            description="获取特定 skill 的完整内容，包括 name 和 content 字段。",
            parameters={
                "type": "object",
                "properties": {
                    "skill_name": {"type": "string", "description": "skill 名称"},
                },
                "required": ["skill_name"],
            },
        ),
    ]

    tool_impls = {
        "SearchSkills": SearchSkills_impl,
        "GetSkillContent": GetSkillContent_impl,
    }

    return tool_defs, tool_impls


# ---------------------------------------------------------------------------
# Skill tool execution tools (ListSkillTools, RunSkillTool)
# ---------------------------------------------------------------------------


def make_skill_tool_tools(
    registry: SkillRegistry,
    skills_path: Path,
    sandbox_root: Path,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create ListSkillTools and RunSkillTool tools.

    These tools allow agents to discover and execute LangChain tools
    bundled inside downloaded skills (tools.py).
    """

    session_skills_dir = sandbox_root / ".agent" / "skills"
    _loader: ToolLoader | None = None

    def _get_loader() -> ToolLoader:
        nonlocal _loader
        if _loader is None:
            search_dirs: list[Path] = []
            if session_skills_dir.exists():
                search_dirs.append(session_skills_dir)
            search_dirs.append(skills_path)
            _loader = ToolLoader(search_dirs)
        return _loader

    def _resolve_and_load(skill_id: str) -> tuple[str, list[ToolDef]]:
        """Resolve skill to local dir and load its tools. Returns (dir_name, tool_defs)."""
        dir_name = skill_id.replace("/", "__")
        # Auto-resolve (copy local / download remote) if not already present
        if not (session_skills_dir / dir_name / "tools.py").exists():
            session_skills_dir.mkdir(parents=True, exist_ok=True)
            registry.resolve_skill(skill_id, session_skills_dir)
        loader = _get_loader()
        return dir_name, loader.load_skill_tools(dir_name)

    async def ListSkillTools_impl(args: dict, _history: list) -> str:
        skill_id = args.get("skill_id", "")
        if not skill_id:
            return json.dumps({"error": "skill_id 参数必填"}, ensure_ascii=False)

        try:
            dir_name, tool_defs = _resolve_and_load(skill_id)
        except ImportError as e:
            return json.dumps(
                {"error": f"技能 '{skill_id}' 工具加载失败: {e}"},
                ensure_ascii=False,
            )
        if not tool_defs:
            return json.dumps(
                {
                    "skill_id": skill_id,
                    "tools": [],
                    "message": f"技能 '{skill_id}' 未包含可执行工具（无 tools.py 或工具为空）",
                },
                ensure_ascii=False,
            )

        return json.dumps(
            {
                "skill_id": skill_id,
                "tools": [
                    {
                        "name": td.name,
                        "description": td.description,
                        "args_schema": td.parameters,
                    }
                    for td in tool_defs
                ],
            },
            ensure_ascii=False,
        )

    async def RunSkillTool_impl(args: dict, _history: list) -> str:
        skill_id = args.get("skill_id", "")
        tool_name = args.get("tool_name", "")
        tool_args = args.get("args", {})

        if not skill_id:
            return json.dumps({"error": "skill_id 参数必填"}, ensure_ascii=False)
        if not tool_name:
            return json.dumps({"error": "tool_name 参数必填"}, ensure_ascii=False)
        if not isinstance(tool_args, dict):
            return json.dumps({"error": "args 必须是 JSON object"}, ensure_ascii=False)

        try:
            _resolve_and_load(skill_id)
        except ImportError as e:
            return json.dumps(
                {"error": f"技能 '{skill_id}' 工具加载失败: {e}"},
                ensure_ascii=False,
            )
        loader = _get_loader()
        result = await loader.execute_tool_with_injection(
            tool_name, tool_args, session_dir=str(sandbox_root)
        )

        return json.dumps(
            {
                "skill_id": skill_id,
                "tool_name": tool_name,
                "result": json.loads(result)
                if result.startswith(("{", "["))
                else result,
            },
            ensure_ascii=False,
        )

    tool_defs = [
        ToolDef(
            name="ListSkillTools",
            description="列出已下载技能的所有可用工具及其参数 Schema。如果技能尚未下载会自动下载。",
            parameters={
                "type": "object",
                "properties": {
                    "skill_id": {
                        "type": "string",
                        "description": "技能 ID（如 SearchSkills 返回的 name）",
                    },
                },
                "required": ["skill_id"],
            },
        ),
        ToolDef(
            name="RunSkillTool",
            description=(
                "执行技能中的某个工具，系统自动注入 session_dir。"
                "使用前请先调用 ListSkillTools 查看可用工具和参数。"
            ),
            parameters={
                "type": "object",
                "properties": {
                    "skill_id": {
                        "type": "string",
                        "description": "技能 ID",
                    },
                    "tool_name": {
                        "type": "string",
                        "description": "工具名称（从 ListSkillTools 结果中获取）",
                    },
                    "args": {
                        "type": "object",
                        "description": "传给工具的参数对象",
                        "additionalProperties": True,
                    },
                },
                "required": ["skill_id", "tool_name"],
            },
        ),
    ]

    tool_impls = {
        "ListSkillTools": ListSkillTools_impl,
        "RunSkillTool": RunSkillTool_impl,
    }

    return tool_defs, tool_impls
