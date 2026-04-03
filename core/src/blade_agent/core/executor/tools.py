"""Built-in tools available to all agents: plan, task management, background tasks, file I/O."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import shlex
import uuid
from pathlib import Path
from typing import Any

import yaml

from ..events import EventHandler, emit
from ..sandbox import ReadResult, Sandbox
from ..skill_registry import (
    SkillRegistry,
    _extract_skill_meta_from_content,
    canonical_to_disk,
    disk_to_canonical,
)
from ..tool_loader import ToolDef, ToolLoader
from .background import BackgroundManager
from .tasks import assign_step_ids, validate_plan_yaml

logger = logging.getLogger(__name__)


def _checksum(content: str) -> str:
    return hashlib.md5(content.encode("utf-8")).hexdigest()

EXECUTOR_SYSTEM_PROMPT = """\
你是一个智能助手，能够理解用户意图并使用工具完成任务。

## 行为约束

- 不要在开场时调用任何工具来"检查状态"，只在确实需要信息时才调用
- 禁止编造数据，所有数值和分析结论必须来自工具调用

## 工作流程

1. 理解用户意图，识别用户提到的技能名称
2. 用 GetSkillContent 读取技能内容，理解其结构和子技能引用（[[子技能名]]）
3. 如果技能包含多个步骤或子技能，为每个步骤调用 Agent 工具派生子智能体执行
4. 每个子智能体完成后，继续处理下一个步骤，直到全部完成
5. 全部完成后，汇总各步骤结果回复用户

## 技能执行原则

- 当技能包含 [[子技能名]] 引用时，意味着该子技能需要被读取和执行
- 复杂技能（含多个子技能/工具）必须通过 Agent 工具派生子智能体，而非自己直接执行
- 子智能体会独立运行并返回结果，你负责编排和汇总
- **调用 Agent 时，prompt 中必须列出该步骤涉及的所有 [[子技能名]]**，以便子智能体知道要读取和执行哪些子技能"""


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
- 先用 SearchSkills 搜索相关技能，识别可复用的技能
- 基于搜索到的技能制定一个方案，优先使用已有技能拆解步骤
- PLAN.yaml 必须使用 YAML，顶层字段如下：
  - title: 非空字符串
  - objective: 非空字符串
  - steps: 非空列表
  - notes: 可选字符串列表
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
steps:
  - label: IT 环境开通
    skill: IT环境开通
    children:
      - label: 账号开通
        skill: 账号开通
        children:
          - label: 收集员工信息
          - label: 创建统一认证账号
  - label: 配置开发环境
notes:
  - 下周一前完成全部准备
```

### 阶段 3: 确认退出
- 方案完成后，调用 ExitPlanMode 提交计划供用户确认
- 不要以其他方式询问用户是否满意计划，必须调用 ExitPlanMode"""


CHILD_SYSTEM_PROMPT = """\
你是一个子智能体，被派生出来完成特定任务。你的核心职责是调用工具获取真实数据。

## 工具

- GetSkillContent(skill_name) — 读取子技能内容，了解其工具列表
- ListSkillTools(skill_id) — 列出技能的可用工具及参数
- RunSkillTool(skill_id, tool_name, args) — 调用工具获取真实数据

## 工作流程

1. 对任务中提到的每个子技能，调用 GetSkillContent 读取其内容
2. 如果子技能有工具（GetSkillContent 会显示），调用 ListSkillTools 查看参数
3. 用 RunSkillTool 逐个调用每个工具，一个都不能跳过
4. 如果子技能引用了更多 [[子技能]]，也要读取并执行
5. 收集完所有工具数据后，调用 FinishTask 提交总结

## 行为约束

- 禁止编造数据，所有数值必须来自 RunSkillTool
- 禁止跳过任何子技能或工具
- RunSkillTool 返回的 progress 字段会告诉你该 skill 还剩几个工具未调用，必须全部调完
- 调用 FinishTask 前，确认每个 skill 的 progress 都显示"全部完成"
- 你**必须**调用 FinishTask 工具来结束任务，纯文本输出不会结束任务

## 完成任务

完成任务后，调用 FinishTask 工具提交总结。总结内容应包含：

- 结论：任务的最终结果和产出物
- 用户交互：与用户的问答记录摘要（如有）
- 工具调用：关键工具调用及其结果的摘要"""

def make_bash_tools(
    bg_manager: BackgroundManager,
    sandbox: Sandbox,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    cwd: str = "",
    loop_name: str = "root",
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create Bash, BgTaskOutput, and BgTaskStop tool definitions and implementations."""
    sandbox_impl = sandbox
    effective_cwd = cwd or "."

    async def bash_impl(args: dict, _history: list) -> str:
        command = args.get("command", "")
        description = args.get("description", "")
        run_in_background = args.get("run_in_background", False)
        timeout = args.get("timeout", 120_000)  # default 2 min
        event_metadata = None
        tool_call_id = args.get("_tool_call_id", "")
        current_loop_name = args.get("_loop_name", loop_name)
        if tool_call_id:
            event_metadata = {
                "tool_call_id": tool_call_id,
                "loop_name": current_loop_name,
            }

        if not command:
            return "错误: command 参数必填"
        if not description:
            return "错误: description 参数必填"

        if run_in_background:
            # 后台任务直接在宿主机执行，需要绝对路径
            bg_cwd = str(sandbox_impl.resolve_path(effective_cwd))
            tid = await bg_manager.run(
                command, description=description, cwd=bg_cwd
            )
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
            result = await sandbox_impl.execute(
                command,
                timeout=timeout_sec,
                cwd=effective_cwd,
                event_metadata=event_metadata,
            )
            return json.dumps(
                {
                    "exit_code": result.exit_code,
                    "output": result.output,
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


def make_interactive_bash_tools(
    sandbox: Sandbox,
    *,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    register_session: Any | None = None,
    unregister_session: Any | None = None,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create InteractiveBash tool when the provider supports interactive execution.

    同一 session 同时只支持一个活跃交互会话。新启动的交互会话会替换旧的。
    """
    if not sandbox.supports_interactive():
        return [], {}
    forward_tasks: set[asyncio.Task[Any]] = set()

    async def interactive_bash_impl(args: dict, _history: list) -> str:
        command = args.get("command", "")
        timeout = float(args.get("timeout", 300))
        cwd = args.get("cwd")
        if not command:
            return json.dumps({"error": "command 参数必填"}, ensure_ascii=False)
        session = await sandbox.exec_interactive(command, cwd=cwd, timeout=timeout)
        if register_session is not None:
            await register_session(session)
        emit(
            event_handler,
            "sandbox:interactive:started",
            session_id,
            command=command,
            cwd=cwd or ".",
        )

        async def _forward_output() -> None:
            try:
                async for chunk in session:
                    if chunk.kind in ("stdout", "stderr"):
                        emit(
                            event_handler,
                            "sandbox:interactive:output",
                            session_id,
                            data=chunk.data,
                            kind=chunk.kind,
                        )
                    elif chunk.kind == "end":
                        emit(
                            event_handler,
                            "sandbox:interactive:end",
                            session_id,
                            exit_code=chunk.exit_code,
                        )
            finally:
                if unregister_session is not None:
                    await unregister_session(session)

        task = asyncio.create_task(_forward_output())
        session._forward_task = task
        forward_tasks.add(task)
        task.add_done_callback(forward_tasks.discard)
        return json.dumps(
            {"status": "started", "message": "Interactive session started"},
            ensure_ascii=False,
        )

    return [
        ToolDef(
            name="InteractiveBash",
            description="启动交互式 shell 命令。仅在支持交互式沙盒时可用。",
            parameters={
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "要执行的交互式命令"},
                    "cwd": {"type": "string", "description": "工作目录", "default": "."},
                    "timeout": {"type": "integer", "description": "空闲超时秒数", "default": 300},
                },
                "required": ["command"],
            },
        )
    ], {"InteractiveBash": interactive_bash_impl}


_IMAGE_EXTS = frozenset(
    (".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp")
    # NOTE: .svg is intentionally excluded — it's plain-text XML and should be readable
)

_BINARY_EXTS = frozenset(
    _IMAGE_EXTS
    | {
        ".pdf",
        ".docx",
        ".doc",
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
    if ext in (".docx", ".doc"):
        return "docx"
    if ext in (".md", ".markdown"):
        return "markdown"
    if ext in (".html", ".htm"):
        return "html"
    return "file"


def _is_binary(content_type: str) -> bool:
    return content_type in ("image", "pdf", "docx")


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
    sandbox: Sandbox,
    event_handler: EventHandler | None = None,
    session_id: str = "",
    exclude: set[str] | None = None,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create built-in tool definitions and implementations.

    Args:
        skills_path: Path to skills directory (for Read with skill paths)
        sandbox: Session sandbox wrapper
        event_handler: Optional event handler for artifact events.
        session_id: Current session ID for events.
    """
    sandbox_impl = sandbox
    sandbox_root = sandbox.root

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
        try:
            p = sandbox.resolve_path(file_path)
        except ValueError as exc:
            return f"错误: 无效路径: {exc}"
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
        start = max(0, (offset or 1) - 1)  # offset is 1-based
        effective_limit = max(1, limit) if limit is not None else _READ_DEFAULT_LIMIT
        try:
            if p.is_relative_to(sandbox_root):
                result = await sandbox_impl.read(str(p), offset=start, limit=effective_limit)
            else:
                content = p.read_text(encoding="utf-8", errors="replace")
                lines = content.splitlines(keepends=True)
                end = min(len(lines), start + effective_limit)
                result = ReadResult(
                    content="".join(lines[start:end]),
                    checksum=_checksum(content),
                    total_lines=len(lines),
                )
        except Exception as exc:
            return f"错误: 读取文件失败: {exc}"

        # 格式化输出（带行号）
        output = _format_lines_with_numbers(
            result.content.splitlines(),
            start_line=start + 1,
        )

        # 添加截断提示
        truncation_note = ""
        end = min(result.total_lines, start + effective_limit)
        if end < result.total_lines:
            truncation_note = (
                f"\n\n（文件共 {result.total_lines} 行，已显示第 {start + 1}-{end} 行。"
                f"使用 offset 和 limit 参数读取其余部分。）"
            )

        return f"{output}{truncation_note}\n\n[checksum: {result.checksum}]"

    async def write_impl(args: dict, _history: list) -> str:
        file_path = args.get("file_path", "")
        content = args.get("content", "")
        if not isinstance(content, str):
            return f"错误: content 必须是字符串，实际类型为 {type(content).__name__}"
        if not file_path:
            return "错误: file_path 参数必填"
        try:
            p = sandbox.resolve_path(file_path)
        except ValueError as exc:
            return f"错误: 无效路径: {exc}"
        if p == sandbox_root or p.is_dir():
            return f"错误: 不能写入目录: {p}"
        try:
            result = await sandbox.write(file_path, content)
        except IsADirectoryError:
            return f"错误: 不能写入目录: {p}"
        except Exception as exc:
            return f"错误: 写入文件失败: {exc}"
        actual_path = Path(result.path)
        content_type = _infer_content_type(actual_path)
        # PLAN.yaml has a dedicated visualization — skip preview auto-open
        if actual_path.name != "PLAN.yaml":
            emit(
                event_handler,
                "artifact:created",
                session_id,
                file_path=str(actual_path),
                content_type=content_type,
                title=actual_path.name,
                content="" if _is_binary(content_type) else content,
            )
        return f"已写入 {result.chars_written} 字符到 {actual_path}"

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
        try:
            sandbox.resolve_path(file_path)
        except ValueError as exc:
            return f"错误: 无效路径: {exc}"
        try:
            current = await sandbox.read(file_path)
        except FileNotFoundError:
            return f"错误: 文件未找到: {file_path}"
        except Exception as exc:
            return f"错误: 编辑文件失败: {exc}"

        if current.checksum != expected_checksum:
            return (
                "错误: 文件自上次读取后已被修改。"
                f"请重新调用 Read('{file_path}') 获取最新的 checksum。"
            )

        normalized_content = current.content.replace("\r\n", "\n")
        old_normalized = old_string.replace("\r\n", "\n")
        new_normalized = new_string.replace("\r\n", "\n")
        matches = normalized_content.count(old_normalized)

        if matches == 0:
            hint = ""
            first_line = old_normalized.split("\n")[0]
            if first_line and first_line in normalized_content:
                hint = " 首行已匹配，请检查后续行的空格/缩进是否一致。"
            return f"错误: 在文件中未找到 old_string。{hint}"
        if matches > 1:
            return f"错误: old_string 匹配了 {matches} 处。请添加更多上下文使其唯一。"

        try:
            result = await sandbox.edit(file_path, old_string, new_string)
            updated = await sandbox.read(file_path)
        except FileNotFoundError:
            return f"错误: 文件未找到: {file_path}"
        except ValueError as exc:
            message = str(exc)
            if message == "old_string must appear at least once, found 0":
                hint = ""
                first_line = old_normalized.split("\n")[0]
                if first_line and first_line in normalized_content:
                    hint = " 首行已匹配，请检查后续行的空格/缩进是否一致。"
                return f"错误: 在文件中未找到 old_string。{hint}"
            return f"错误: 编辑文件失败: {message}"
        except Exception as exc:
            return f"错误: 编辑文件失败: {exc}"
        actual_path = Path(result.path)
        content_type = _infer_content_type(actual_path)
        updated_content = ""
        if not _is_binary(content_type):
            updated_content = updated.content
        emit(
            event_handler,
            "artifact:updated",
            session_id,
            file_path=str(actual_path),
            content_type=content_type,
            title=actual_path.name,
            content=updated_content,
            old_string=old_normalized,
            new_string=new_normalized,
        )
        return (
            f"已替换 {len(old_normalized)} 字符为 {len(new_normalized)} 字符。"
            f"[checksum: {updated.checksum}]"
        )

    async def ask_user_impl(args: dict, _history: list) -> str:
        """Return args as-is; agent_loop pauses by detecting tool name."""
        questions = args.get("questions")
        if not questions:
            return json.dumps({"error": "questions 参数必填"}, ensure_ascii=False)
        if isinstance(questions, str):
            try:
                questions = json.loads(questions)
            except (json.JSONDecodeError, TypeError):
                return json.dumps({"error": "questions 必须是数组"}, ensure_ascii=False)
        if not isinstance(questions, list):
            return json.dumps({"error": "questions 必须是数组"}, ensure_ascii=False)
        if len(questions) == 0:
            return json.dumps({"error": "questions 不能为空"}, ensure_ascii=False)
        if len(questions) > 4:
            return json.dumps({"error": "questions 最多支持 4 个"}, ensure_ascii=False)
        args["questions"] = questions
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
    from .tasks import _extract_execution_steps, format_step_list

    try:
        data = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return f"⚠ PLAN.yaml YAML 语法错误：{exc}"

    errors = validate_plan_yaml(data)
    if errors:
        return "⚠ PLAN.yaml 校验失败：\n- " + "\n- ".join(errors)

    assert isinstance(data, dict)
    steps = _extract_execution_steps(data)
    if not steps:
        return (
            "⚠ 未能从 PLAN.yaml 中解析出任何步骤。请检查格式：\n"
            "- 顶层必须包含 title / objective\n"
            "- 顶层必须包含非空 steps\n"
            "- 非叶子节点必须包含非空 skill"
        )

    def _count_steps(items: list) -> int:
        count = 0
        for item in items:
            count += 1
            children = item.get("children")
            if isinstance(children, list):
                count += _count_steps(children)
        return count

    total = _count_steps(steps)
    lines = [f"解析结果: 共识别 {total} 个步骤"]
    lines.extend(format_step_list(steps, indent="  "))
    return "\n".join(lines)


def make_planning_tools(
    registry: SkillRegistry,
    skills_path: Path,
    sandbox: Sandbox,
    event_handler: EventHandler | None = None,
    session_id: str = "",
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create the tool set for planning mode.

    Includes: SearchSkills, GetSkillContent, Read, restricted Write, AskUserQuestion.
    Excludes: Edit, Bash, Agent, task tools.
    """
    sandbox_root = sandbox.root
    # Skill search tools
    # Planning mode: no sandbox_root so GetSkillContent stays read-only
    skill_defs, skill_impls = make_skill_search_tools(registry)

    # Builtin tools (Read + Write + AskUserQuestion, no Edit)
    builtin_defs, builtin_impls = make_builtin_tools(
        skills_path,
        sandbox,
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
        try:
            resolved = sandbox.resolve_path(file_path)
        except ValueError:
            return f"错误: 规划模式下不允许写入沙箱外的文件: {file_path}"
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
            assign_step_ids(data.get("steps", []))
            content = yaml.dump(data, allow_unicode=True, sort_keys=False)
            args["content"] = content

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
        try:
            result = await sandbox.read("PLAN.yaml")
        except FileNotFoundError:
            result = None
        if result is not None:
            return json.dumps(
                {
                    "status": "awaiting_confirmation",
                    "plan": result.content,
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {
                "status": "awaiting_confirmation",
                "plan": "（未找到 PLAN.yaml）",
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


def _find_skill_md_file(skill_dir: Path) -> Path | None:
    """Find skill.md or SKILL.md file in the skill directory."""
    for name in ("skill.md", "SKILL.md", "COMMAND.md"):
        path = skill_dir / name
        if path.exists():
            return path
    return None


def _parse_skill_md_description(skill_md_path: Path) -> str:
    """Parse description from skill.md frontmatter or first line.

    Returns description string (empty string if not found or error).
    """
    try:
        content = skill_md_path.read_text(encoding="utf-8")
        lines = content.split("\n")
        in_frontmatter = False
        # Try frontmatter description first
        for line in lines:
            stripped = line.strip()
            if stripped == "---":
                if in_frontmatter:
                    break
                in_frontmatter = True
                continue
            if in_frontmatter and stripped.startswith("description:"):
                return stripped[len("description:") :].strip().strip('"\'')
        # Fallback: use first non-empty non-frontmatter line
        for line in lines:
            stripped = line.strip()
            if stripped and not stripped.startswith("---"):
                return stripped[:100]
    except Exception as e:
        logger.warning(f"Failed to parse skill.md: {e}")
    return ""


def _get_all_session_skill_ids(sandbox_root: Path | None) -> list[str]:
    """Scan .agent/skills/ and return canonical skill IDs."""
    if not sandbox_root:
        return []

    skills_dir = sandbox_root / ".agent" / "skills"
    if not skills_dir.exists():
        return []

    skill_ids: list[str] = []
    for dir_entry in skills_dir.iterdir():
        if not dir_entry.is_dir():
            continue
        if _find_skill_md_file(dir_entry) is None:
            continue
        skill_ids.append(disk_to_canonical(dir_entry.name))
    return skill_ids


def _get_session_skill_meta(
    skill_name: str, sandbox_root: Path | None
) -> dict[str, str] | None:
    """Read skill metadata/content from the current session skill directory."""
    if not sandbox_root:
        return None

    skills_dir = sandbox_root / ".agent" / "skills"
    if not skills_dir.exists():
        return None

    candidate_dirs = [canonical_to_disk(skill_name), skill_name.replace("/", "__"), skill_name]
    for dir_name in dict.fromkeys(candidate_dirs):
        skill_dir = skills_dir / dir_name
        skill_md_path = _find_skill_md_file(skill_dir)
        if not skill_md_path:
            continue
        try:
            content = skill_md_path.read_text(encoding="utf-8")
        except Exception as e:
            logger.error("[GetSkillContent] Failed to read %s: %s", skill_md_path, e)
            return None
        description = _parse_skill_md_description(skill_md_path)
        title = skill_name
        try:
            parsed_title, parsed_description = _extract_skill_meta_from_content(content, skill_name)
            title = parsed_title or title
            description = parsed_description or description
        except Exception:
            pass
        return {
            "skill_id": disk_to_canonical(skill_dir.name),
            "title": title,
            "description": description,
            "content": content,
        }

    for dir_entry in skills_dir.iterdir():
        if not dir_entry.is_dir():
            continue
        skill_md_path = _find_skill_md_file(dir_entry)
        if not skill_md_path:
            continue
        try:
            content = skill_md_path.read_text(encoding="utf-8")
        except Exception as e:
            logger.error("[GetSkillContent] Failed to read %s: %s", skill_md_path, e)
            continue
        description = _parse_skill_md_description(skill_md_path)
        title = disk_to_canonical(dir_entry.name)
        try:
            parsed_title, parsed_description = _extract_skill_meta_from_content(content, title)
            title = parsed_title or title
            description = parsed_description or description
        except Exception:
            pass
        skill_id = disk_to_canonical(dir_entry.name)
        if skill_name in {skill_id, title, dir_entry.name}:
            return {
                "skill_id": skill_id,
                "title": title,
                "description": description,
                "content": content,
            }
    return None


def _search_session_skills(query: str, sandbox_root: Path | None) -> list[dict[str, str]]:
    """Search session-local skills by id/title/description."""
    if not sandbox_root:
        return []

    skills_dir = sandbox_root / ".agent" / "skills"
    if not skills_dir.exists():
        return []

    query_lower = query.lower()
    results: list[dict[str, str]] = []
    for dir_entry in skills_dir.iterdir():
        if not dir_entry.is_dir():
            continue
        skill_md_path = _find_skill_md_file(dir_entry)
        if not skill_md_path:
            continue
        try:
            content = skill_md_path.read_text(encoding="utf-8")
        except Exception:
            continue
        skill_id = disk_to_canonical(dir_entry.name)
        title = skill_id
        description = _parse_skill_md_description(skill_md_path)
        try:
            parsed_title, parsed_description = _extract_skill_meta_from_content(content, title)
            title = parsed_title or title
            description = parsed_description or description
        except Exception:
            pass
        haystacks = (skill_id.lower(), title.lower(), description.lower())
        if any(query_lower in haystack for haystack in haystacks):
            results.append(
                {
                    "skill_id": skill_id,
                    "title": title,
                    "description": description[:100],
                }
            )
    return results


def _build_skill_tree(registry: SkillRegistry, skill_name: str) -> str | None:
    """Build a numbered tree using canonical IDs, preferring sibling refs in the same org."""
    try:
        body = registry.get_body(skill_name)
    except KeyError:
        return None

    def extract_refs(md_body: str) -> list[str]:
        seen: set[str] = set()
        refs: list[str] = []
        for match in re.finditer(r"\[\[([^\]]+)\]\]", md_body):
            ref = match.group(1)
            if ref not in seen:
                seen.add(ref)
                refs.append(ref)
        return refs

    def resolve_ref(current_skill_name: str, ref: str) -> str | None:
        org_prefix = ""
        if "/" in current_skill_name:
            org_prefix = current_skill_name.split("/", 1)[0] + "/"
        candidates: list[str] = []
        if org_prefix and "/" not in ref:
            candidates.append(f"{org_prefix}{ref}")
        candidates.append(ref)
        for candidate in candidates:
            if registry.has(candidate):
                meta = registry.get(candidate)
                return meta.skill_id or disk_to_canonical(meta.dir_name)
        return None

    refs = extract_refs(body)
    if not refs:
        return None

    lines: list[str] = []
    expanded: set[str] = set()
    max_depth = getattr(registry, "_MAX_TREE_DEPTH", 6)

    def build_recursive(
        current_skill_name: str,
        current_refs: list[str],
        prefix: str,
        ancestors: set[str],
        *,
        depth: int,
    ) -> None:
        if depth > max_depth:
            return
        idx = 0
        for ref in current_refs:
            resolved = resolve_ref(current_skill_name, ref)
            if resolved is None:
                continue
            idx += 1
            num = f"{prefix}{idx}" if prefix else str(idx)
            if resolved in ancestors:
                lines.append(f"{num} {resolved} (循环引用)")
                continue
            if resolved in expanded:
                lines.append(f"{num} {resolved} (已展开)")
                continue
            lines.append(f"{num} {resolved}")
            expanded.add(resolved)
            try:
                child_body = registry.get_body(resolved)
            except KeyError:
                continue
            child_refs = [child for child in extract_refs(child_body) if child != ref]
            if child_refs:
                build_recursive(
                    resolved,
                    child_refs,
                    f"{num}.",
                    ancestors | {resolved},
                    depth=depth + 1,
                )

    build_recursive(skill_name, refs, "", set(), depth=1)
    return "\n".join(lines) if lines else None


def make_skill_search_tools(
    registry: SkillRegistry,
    sandbox_root: Path | None = None,
    memory_store: Any | None = None,
    memory_user_id: str | None = None,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create SearchSkills and GetSkillContent tools.

    These tools are shared between planning mode and execution mode,
    allowing agents to discover and inspect available skills.
    When *sandbox_root* is provided, remote skills are automatically
    downloaded into ``<sandbox_root>/.agent/skills/`` on first access.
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
            results_list = [
                {
                    "skill_id": s.skill_id or disk_to_canonical(s.dir_name),
                    "title": s.name,
                    "description": s.description[:100],
                }
                for s in results
            ]
            seen_skill_ids = {item["skill_id"] for item in results_list}
            for session_skill in _search_session_skills(query, sandbox_root):
                if session_skill["skill_id"] in seen_skill_ids:
                    continue
                results_list.append(session_skill)
                seen_skill_ids.add(session_skill["skill_id"])

            return json.dumps(results_list, ensure_ascii=False)
        except Exception as e:
            logger.error("[SearchSkills] exception: %s", e)
            return json.dumps(
                {
                    "error": f"搜索服务暂不可用: {e}",
                    "hint": "请直接使用 GetSkillContent(skill_name) 按名称获取技能内容。"
                    "用户消息中通常会提到技能名称。",
                },
                ensure_ascii=False,
            )

    def _attach_skill_memories(result: dict, skill_name: str, canonical_name: str = "") -> None:
        """Attach skill-specific memories to GetSkillContent result.

        Tries the requested skill_name first, then falls back to canonical_name
        to handle alias/rename scenarios.
        """
        if not memory_store:
            return
        from ..memory import format_for_injection

        memories = memory_store.list_recent(
            user_id=memory_user_id, skill_name=skill_name,
        )
        # Fallback: try canonical name if different and no skill-specific memories found
        if canonical_name and canonical_name != skill_name:
            canon_memories = memory_store.list_recent(
                user_id=memory_user_id, skill_name=canonical_name,
            )
            # Merge (deduplicate by id)
            seen = {m["id"] for m in memories}
            for m in canon_memories:
                if m["id"] not in seen:
                    memories.append(m)
        if memories:
            result["workspace_memory"] = format_for_injection(memories)
            memory_store.increment_hit_count([m["id"] for m in memories])
            logger.info(
                "[Memory:召回] GetSkillContent skill=%s 附带 %d 条记忆",
                skill_name, len(memories),
            )

    async def GetSkillContent_impl(args: dict, _history: list) -> str:
        skill_name = args.get("skill_name", args.get("skill_id", ""))
        if not skill_name:
            return json.dumps({"error": "skill_name 参数必填"}, ensure_ascii=False)
        try:
            session_skill = _get_session_skill_meta(skill_name, sandbox_root)
            if session_skill:
                return json.dumps(session_skill, ensure_ascii=False)
            if registry.has(skill_name):
                meta = registry.get(skill_name)
                if meta.local:
                    content = registry.get_content(meta.name)
                    result = {
                        "skill_id": meta.skill_id or disk_to_canonical(meta.dir_name),
                        "title": meta.name,
                        "description": meta.description,
                        "content": content,
                    }
                    skill_tree = _build_skill_tree(registry, meta.skill_id or meta.name)
                    if skill_tree:
                        result["skill_tree"] = skill_tree
                        result["skill_tree_note"] = _SKILL_TREE_NOTE
                    _attach_skill_memories(result, skill_name, canonical_name=meta.name)
                    return json.dumps(result, ensure_ascii=False)
            # Remote skill: download to local session dir, then read
            if sandbox_root:
                dest_dir = sandbox_root / ".agent" / "skills"
                dest_dir.mkdir(parents=True, exist_ok=True)
                downloaded = registry.resolve_skill(skill_name, dest_dir)
                if downloaded:
                    content = Path(downloaded.md_path).read_text(encoding="utf-8")
                    # Cache body under both request ID and frontmatter name
                    registry.get_body(skill_name, prefetched_content=content)
                    if downloaded.name != skill_name:
                        registry.get_body(downloaded.name, prefetched_content=content)
                    if downloaded.skill_id and downloaded.skill_id not in {skill_name, downloaded.name}:
                        registry.get_body(downloaded.skill_id, prefetched_content=content)
                    local_path = str(dest_dir / downloaded.dir_name)
                    result = {
                        "skill_id": downloaded.skill_id or disk_to_canonical(downloaded.dir_name),
                        "title": downloaded.name,
                        "description": downloaded.description,
                        "content": content,
                        "local_path": local_path,
                        "message": f"技能已自动下载到本地: {local_path}",
                    }
                    skill_tree = _build_skill_tree(
                        registry, downloaded.skill_id or skill_name
                    )
                    if skill_tree:
                        result["skill_tree"] = skill_tree
                        result["skill_tree_note"] = _SKILL_TREE_NOTE
                    _attach_skill_memories(result, skill_name, canonical_name=downloaded.name)
                    return json.dumps(result, ensure_ascii=False)

            # Fallback: fetch content without downloading
            content = registry.fetch_remote_content(skill_name)
            if content:
                registry.get_body(skill_name, prefetched_content=content)
                result = {
                    "skill_id": skill_name,
                    "title": skill_name,
                    "description": "",
                    "content": content,
                }
                skill_tree = _build_skill_tree(registry, skill_name)
                if skill_tree:
                    result["skill_tree"] = skill_tree
                    result["skill_tree_note"] = _SKILL_TREE_NOTE
                _attach_skill_memories(result, skill_name)
                return json.dumps(result, ensure_ascii=False)
            all_local = sorted(
                set(
                    [s.skill_id or s.name for s in registry.all_unique()]
                    + _get_all_session_skill_ids(sandbox_root)
                )
            )[:30]
            if all_local:
                return json.dumps(
                    {
                        "error": f"Skill '{skill_name}' not found",
                        "available_skills": all_local,
                    },
                    ensure_ascii=False,
                )
            return json.dumps(
                {
                    "error": f"Skill '{skill_name}' not found",
                    "hint": "本地无可用技能，请使用 SearchSkills 搜索",
                },
                ensure_ascii=False,
            )
        except Exception as e:
            logger.error("[GetSkillContent] exception: %s", e)
            return json.dumps({"error": f"获取失败: {e}"}, ensure_ascii=False)

    tool_defs = [
        ToolDef(
            name="SearchSkills",
            description="根据关键字语义搜索技能。query 优先使用中文关键词",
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
            description="获取特定 skill 的完整内容。当用户提到技能名称或 [[子技能名]] 引用时直接调用此工具。",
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
    sandbox: Sandbox,
) -> tuple[list[ToolDef], dict[str, Any]]:
    """Create ListSkillTools and RunSkillTool tools.

    These tools allow agents to discover and execute LangChain tools
    bundled inside downloaded skills (tools.py).
    """

    sandbox_impl = sandbox
    sandbox_root = sandbox.root
    session_skills_dir = sandbox_root / ".agent" / "skills"
    _loader: ToolLoader | None = None
    runner_workspace_path = sandbox_root / ".agent" / "langchain_runner.py"

    def _get_loader() -> ToolLoader:
        nonlocal _loader
        if _loader is None:
            search_dirs: list[Path] = []
            if session_skills_dir.exists():
                search_dirs.append(session_skills_dir)
            search_dirs.append(skills_path)
            _loader = ToolLoader(search_dirs)
        return _loader

    def _ensure_runner_in_workspace() -> str:
        if not runner_workspace_path.exists():
            runner_workspace_path.parent.mkdir(parents=True, exist_ok=True)
            source = Path(__file__).parent.parent / "sandbox" / "langchain_runner.py"
            runner_workspace_path.write_text(source.read_text(encoding="utf-8"), encoding="utf-8")
        return str(runner_workspace_path.relative_to(sandbox_root))

    def _resolve_skill_runtime(skill_id: str) -> tuple[str, Path, str, str, str]:
        """Resolve skill runtime info.

        查找顺序：session skills dir → skills_path（builtin）。
        session 目录优先（支持用户覆盖 builtin skill 的场景）。
        只有两处都没有时才尝试从远程 registry 下载到 session。
        builtin skill 不会被复制到 session 目录，保留各自独立的 cache_key。

        Returns (dir_name, skill_dir, source_root, cache_key, sandbox_type).
        """
        dir_name = skill_id.replace("/", "__")

        # 1. session skills dir（用户下载/修改的 skill，覆盖 builtin）
        session_dir = session_skills_dir / dir_name
        if session_dir.exists() and (session_dir / "tools.py").exists():
            return _resolve_session_skill(skill_id, dir_name, session_dir)

        # 2. skills_path（builtin skill，通过 bind mount 在容器内 /opt/blade/skills）
        shared_dir = skills_path / dir_name
        if shared_dir.exists() and (shared_dir / "tools.py").exists():
            meta = registry.get(skill_id) if registry.has(skill_id) else None
            sandbox_type = getattr(meta, "sandbox_type", "default") if meta else "default"
            return dir_name, shared_dir, "builtin", f"builtin:{dir_name}", sandbox_type

        # 3. 两处都没有 → 从远程 registry 下载到 session
        session_skills_dir.mkdir(parents=True, exist_ok=True)
        registry.resolve_skill(skill_id, session_skills_dir)
        session_dir = session_skills_dir / dir_name
        if session_dir.exists():
            return _resolve_session_skill(skill_id, dir_name, session_dir)

        raise FileNotFoundError(f"技能 '{skill_id}' 不存在或缺少 tools.py")

    def _resolve_session_skill(
        skill_id: str, dir_name: str, session_dir: Path,
    ) -> tuple[str, Path, str, str, str]:
        """从 session skills dir 解析 skill 运行时信息。"""
        cache_key = f"session:{dir_name}"
        meta = registry.get(skill_id) if registry.has(skill_id) else None
        sandbox_type = getattr(meta, "sandbox_type", "default") if meta else "default"
        skill_md = session_dir / "SKILL.md"
        if skill_md.exists():
            from ..skill_registry import _extract_skill_attrs_from_content

            _, _, session_sandbox_type, _ = _extract_skill_attrs_from_content(
                skill_md.read_text(encoding="utf-8"),
                fallback_name=skill_id,
            )
            sandbox_type = session_sandbox_type or sandbox_type
        return dir_name, session_dir, "session", cache_key, sandbox_type or "default"

    def _skill_tool_path(skill_dir: Path, source_root: str) -> str:
        if source_root == "session":
            return str(Path(".agent") / "skills" / skill_dir.name / "tools.py")
        if sandbox_impl.supports_deps_install():
            # Docker: skills 挂载在容器内 /opt/blade/skills
            return str(Path("/opt/blade/skills") / skill_dir.name / "tools.py")
        # 本地: 直接使用宿主路径
        return str(skill_dir / "tools.py")

    def _skill_dep_paths(skill_dir: Path, source_root: str) -> tuple[str | None, str | None]:
        requirements_path = None
        pyproject_path = None
        if source_root == "session":
            base = Path(".agent") / "skills" / skill_dir.name
        elif sandbox_impl.supports_deps_install():
            base = Path("/opt/blade/skills") / skill_dir.name
        else:
            base = skill_dir
        if (skill_dir / "requirements.txt").exists():
            requirements_path = str(base / "requirements.txt")
        if (skill_dir / "pyproject.toml").exists():
            pyproject_path = str(base / "pyproject.toml")
        return requirements_path, pyproject_path

    async def _run_runner(
        *,
        skill_dir: Path,
        source_root: str,
        sandbox_type: str,
        payload: dict[str, Any],
        timeout: float = 300,
    ) -> dict[str, Any]:
        runner_rel = _ensure_runner_in_workspace()
        tmp_dir = sandbox_root / ".agent" / "runner"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        request_path = tmp_dir / f"{skill_dir.name}-{uuid.uuid4().hex[:8]}.json"
        result_path = Path(f"{request_path}.result.json")
        payload = {**payload, "tool_path": _skill_tool_path(skill_dir, source_root)}
        request_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        try:
            result = await sandbox_impl.execute(
                f"python3 {shlex.quote(runner_rel)} {shlex.quote(str(request_path.relative_to(sandbox_root)))}",
                timeout=timeout,
                cwd=".",
                sandbox_type=sandbox_type,
            )
            if not result_path.exists():
                raise RuntimeError(result.output or "结果文件不存在")
            return json.loads(result_path.read_text(encoding="utf-8"))
        finally:
            for p in (request_path, result_path):
                try:
                    p.unlink()
                except FileNotFoundError:
                    pass

    async def _list_tools_via_runner(
        skill_id: str,
        *,
        skill_dir: Path,
        source_root: str,
        cache_key: str,
        sandbox_type: str,
    ) -> list[ToolDef]:
        if sandbox_impl.supports_deps_install():
            requirements_path, pyproject_path = _skill_dep_paths(skill_dir, source_root)
            await sandbox_impl.install_requirements(
                cache_key=cache_key,
                sandbox_type=sandbox_type,
                requirements_path=requirements_path,
                pyproject_path=pyproject_path,
            )
        payload = await _run_runner(
            skill_dir=skill_dir,
            source_root=source_root,
            sandbox_type=sandbox_type,
            payload={"action": "describe"},
        )
        if payload.get("status") != "ok":
            raise ImportError(payload.get("error", f"技能 '{skill_id}' 工具加载失败"))
        tools: list[ToolDef] = []
        for item in payload.get("tools", []):
            tools.append(
                ToolDef(
                    name=item["name"],
                    description=item.get("description", ""),
                    parameters=item.get("args_schema", {"type": "object", "properties": {}}),
                    display_name=item.get("display_name", ""),
                )
            )
        return tools

    def _resolve_and_load(skill_id: str) -> tuple[str, list[ToolDef]]:
        """Resolve skill to local dir and load its tools. Returns (dir_name, tool_defs)."""
        candidate_dirs = [canonical_to_disk(skill_id)]
        legacy_dir = skill_id.replace("/", "__")
        if legacy_dir not in candidate_dirs:
            candidate_dirs.append(legacy_dir)
        # Auto-resolve (copy local / download remote) if not already present
        dir_name = next(
            (candidate for candidate in candidate_dirs if (session_skills_dir / candidate).exists()),
            candidate_dirs[0],
        )
        # 先查 session 和 builtin，都没有再 resolve（避免把 builtin 复制到 session）
        has_session = any((session_skills_dir / c / "tools.py").exists() for c in candidate_dirs)
        has_builtin = any((skills_path / c / "tools.py").exists() for c in candidate_dirs)
        if not has_session and not has_builtin:
            session_skills_dir.mkdir(parents=True, exist_ok=True)
            registry.resolve_skill(skill_id, session_skills_dir)
            dir_name = next(
                (candidate for candidate in candidate_dirs if (session_skills_dir / candidate).exists()),
                candidate_dirs[0],
            )
        loader = _get_loader()
        return dir_name, loader.load_skill_tools(dir_name)

    async def ListSkillTools_impl(args: dict, _history: list) -> str:
        skill_id = args.get("skill_id", "")
        if not skill_id:
            return json.dumps({"error": "skill_id 参数必填"}, ensure_ascii=False)

        try:
            dir_name, skill_dir, source_root, cache_key, sandbox_type = _resolve_skill_runtime(skill_id)
            if sandbox_impl.supports_deps_install():
                tool_defs = await _list_tools_via_runner(
                    skill_id,
                    skill_dir=skill_dir,
                    source_root=source_root,
                    cache_key=cache_key,
                    sandbox_type=sandbox_type,
                )
            else:
                _, tool_defs = _resolve_and_load(skill_id)
        except ImportError as e:
            return json.dumps(
                {"error": f"技能 '{skill_id}' 工具加载失败: {e}"},
                ensure_ascii=False,
            )
        except FileNotFoundError as e:
            return json.dumps({"error": str(e)}, ensure_ascii=False)
        except Exception as e:
            return json.dumps({"error": str(e)}, ensure_ascii=False)
        if not tool_defs:
            return json.dumps(
                {
                    "skill_id": skill_id,
                    "tools": [],
                    "message": f"技能 '{skill_id}' 未包含可执行工具（无 tools.py 或工具为空）",
                },
                ensure_ascii=False,
            )

        tool_count = len(tool_defs)
        tools_list = []
        for td in tool_defs:
            tool_info: dict[str, Any] = {
                "name": td.name,
                "description": td.description,
                "args_schema": td.parameters,
            }
            if td.display_name:
                tool_info["display_name"] = td.display_name
                # 注入显示名称到描述中，让 LLM 知道中文名
                tool_info["description"] = (
                    f"[显示名称: {td.display_name}] {td.description}"
                )
            tools_list.append(tool_info)
        result_obj: dict[str, Any] = {
            "skill_id": skill_id,
            "tools": tools_list,
            "source_root": source_root,
            "sandbox_type": sandbox_type,
            "cache_key": cache_key,
        }
        if tool_count > 0:
            result_obj["instruction"] = (
                f"本技能共有 {tool_count} 个工具，请用 RunSkillTool 逐个调用，一个都不能跳过。"
            )
        return json.dumps(result_obj, ensure_ascii=False)

    # Progress tracking: {skill_id: {called: set, total: list}}
    _skill_progress: dict[str, dict] = {}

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
            dir_name, skill_dir, source_root, cache_key, sandbox_type = _resolve_skill_runtime(skill_id)
            if sandbox_impl.supports_deps_install():
                tool_defs_for_progress = await _list_tools_via_runner(
                    skill_id,
                    skill_dir=skill_dir,
                    source_root=source_root,
                    cache_key=cache_key,
                    sandbox_type=sandbox_type,
                )
            else:
                _, tool_defs_for_progress = _resolve_and_load(skill_id)
        except ImportError as e:
            return json.dumps(
                {"error": f"技能 '{skill_id}' 工具加载失败: {e}"},
                ensure_ascii=False,
            )
        except FileNotFoundError as e:
            return json.dumps({"error": str(e)}, ensure_ascii=False)

        # Initialize progress tracking for this skill
        if skill_id not in _skill_progress:
            _skill_progress[skill_id] = {
                "succeeded": set(),
                "failed": {},  # tool_name -> error message
                "total": [td.name for td in tool_defs_for_progress],
            }
        progress = _skill_progress[skill_id]

        requirements_path, pyproject_path = _skill_dep_paths(skill_dir, source_root)
        if sandbox_impl.supports_deps_install():
            try:
                await sandbox_impl.install_requirements(
                    cache_key=cache_key,
                    sandbox_type=sandbox_type,
                    requirements_path=requirements_path,
                    pyproject_path=pyproject_path,
                )
            except Exception as e:
                parsed_result = {"error": str(e)}
                result_obj = {
                    "skill_id": skill_id,
                    "tool_name": tool_name,
                    "result": parsed_result,
                    "source_root": source_root,
                    "sandbox_type": sandbox_type,
                    "cache_key": cache_key,
                }
                return json.dumps(result_obj, ensure_ascii=False)

        request = {
            "action": "invoke",
            "tool_name": tool_name,
            "arguments": tool_args,
            "injections": {"session_dir": sandbox_impl.container_session_dir},
        }

        try:
            parsed_output = await _run_runner(
                skill_dir=skill_dir,
                source_root=source_root,
                sandbox_type=sandbox_type,
                payload=request,
            )
            if isinstance(parsed_output, dict) and parsed_output.get("status") == "ok":
                parsed_result = parsed_output.get("result")
            elif isinstance(parsed_output, dict) and parsed_output.get("status") == "error":
                parsed_result = {
                    "error": parsed_output.get("error", "未知错误"),
                    "traceback": parsed_output.get("traceback", ""),
                }
            else:
                parsed_result = parsed_output
        except Exception as e:
            parsed_result = {"error": str(e)}

        is_error = isinstance(parsed_result, dict) and "error" in parsed_result
        if is_error and isinstance(parsed_result, dict):
            progress["failed"][tool_name] = parsed_result["error"]
            progress["succeeded"].discard(tool_name)
        else:
            progress["succeeded"].add(tool_name)
            progress["failed"].pop(tool_name, None)

        result_obj: dict[str, Any] = {
            "skill_id": skill_id,
            "tool_name": tool_name,
            "result": parsed_result,
            "source_root": source_root,
            "sandbox_type": sandbox_type,
            "cache_key": cache_key,
        }

        # Append progress info
        total = progress["total"]
        succeeded = progress["succeeded"]
        failed = progress["failed"]
        not_called = [t for t in total if t not in succeeded and t not in failed]
        n_ok = len(succeeded)
        n_fail = len(failed)
        n_total = len(total)

        parts = [f"{skill_id}: {n_ok}/{n_total} 成功"]
        if n_fail:
            parts.append(f"{n_fail} 失败")
        if not_called:
            parts.append(f"未调用: {', '.join(not_called)}")
            result_obj["progress"] = "。".join(parts) + "。请继续调用未调用的工具。"
        elif n_fail:
            fail_summary = "; ".join(
                f"{t}: {e}" for t, e in failed.items()
            )
            result_obj["progress"] = (
                "。".join(parts) + f"。失败详情: {fail_summary}。"
                "不要重试已失败的工具，直接调用 FinishTask 汇报结果。"
            )
        else:
            result_obj["progress"] = f"{skill_id}: {n_ok}/{n_total} 全部完成 ✅"

        return json.dumps(result_obj, ensure_ascii=False)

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
                "如果工具有 display_name，必须原样填写。"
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
                    "display_name": {
                        "type": "string",
                        "description": (
                            "工具的中文显示名称"
                            "（从 ListSkillTools 的 display_name 获取，如有则必填）"
                        ),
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


# ---------------------------------------------------------------------------
# FinishTask – sub-agent exit tool
# ---------------------------------------------------------------------------

_MAX_FINISH_SUMMARY_LEN = 10_000


def make_finish_task_tool() -> tuple[ToolDef, Any]:
    """Create FinishTask tool for sub-agents to submit final summary and exit."""

    async def finish_task_impl(args: dict, _history: list) -> str:
        summary = args.get("summary", "")
        if not summary.strip():
            return json.dumps(
                {"error": "summary 不能为空。请提供任务执行的总结。"},
                ensure_ascii=False,
            )
        if len(summary) > _MAX_FINISH_SUMMARY_LEN:
            summary = (
                summary[:_MAX_FINISH_SUMMARY_LEN] + "\n\n[总结已截断，超出最大长度限制]"
            )
        return summary

    tool_def = ToolDef(
        name="FinishTask",
        description="完成任务并提交最终总结。调用后立即退出当前智能体。",
        parameters={
            "type": "object",
            "properties": {
                "summary": {
                    "type": "string",
                    "description": "任务执行的最终总结",
                },
            },
            "required": ["summary"],
        },
    )

    return tool_def, finish_task_impl
