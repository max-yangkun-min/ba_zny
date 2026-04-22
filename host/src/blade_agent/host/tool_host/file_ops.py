"""Filesystem-backed tools."""

from __future__ import annotations

import base64
import io
import json
import logging
import mimetypes
import os
import re
from pathlib import Path
from typing import Any

import yaml
from PIL import Image

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.paths import (
    PathOutsideWorkspaceError,
    ResolvedWorkspacePath,
    resolve_tool_path,
    to_display_cwd,
)

from ._document_readers import detect_document_kind, read_document
from ._read_fallback import attempt_read_fallback, prepend_read_fallback_notice
from ._util import activation_scope, scrub_host_path


logger = logging.getLogger(__name__)


_READ_DEFAULT_LIMIT = 2000
_PLANNING_WRITE_ALLOWLIST = frozenset({"PLAN.yaml"})
_MARKDOWN_EXTENSIONS = frozenset({".md", ".markdown"})
_EXCEL_EXTENSIONS = frozenset({".xlsx", ".xls", ".xlsm", ".xlsb"})
_DOC_EXTENSIONS = frozenset({".docx", ".doc"})
_BINARY_ARTIFACT_EXTENSIONS = _EXCEL_EXTENSIONS | _DOC_EXTENSIONS | frozenset({".pdf"})
_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"})
_IMAGE_MAX_BYTES = 10 * 1024 * 1024
_IMAGE_MAX_DIMENSION = 1280
_MERMAID_FLOWCHART_PATTERN = re.compile(r"^flowchart\s+(?:TB|TD|BT|LR|RL)\b")


def _resize_image(
    raw: bytes,
    file_path: str,
) -> tuple[bytes, str, tuple[int, int], tuple[int, int]]:
    """缩放图片使最大边不超过 _IMAGE_MAX_DIMENSION，返回 (bytes, mime, 原始尺寸, 缩放后尺寸)。"""
    img = Image.open(io.BytesIO(raw))
    original_size = img.size
    w, h = original_size

    if w <= _IMAGE_MAX_DIMENSION and h <= _IMAGE_MAX_DIMENSION:
        # 无需缩放，直接返回原始数据
        mime = mimetypes.guess_type(file_path)[0] or "image/png"
        return raw, mime, original_size, original_size

    scale = _IMAGE_MAX_DIMENSION / max(w, h)
    new_w, new_h = round(w * scale), round(h * scale)
    img = img.resize((new_w, new_h), Image.LANCZOS)

    # 有透明通道用 PNG，否则用 JPEG 更小
    buf = io.BytesIO()
    if img.mode in ("RGBA", "LA", "PA"):
        img.save(buf, format="PNG", optimize=True)
        mime = "image/png"
    else:
        if img.mode != "RGB":
            img = img.convert("RGB")
        img.save(buf, format="JPEG", quality=85)
        mime = "image/jpeg"

    return buf.getvalue(), mime, original_size, (new_w, new_h)


def _infer_content_type(file_path: Path) -> str:
    mime_type, _ = mimetypes.guess_type(str(file_path))
    if mime_type:
        return mime_type

    ext = file_path.suffix.lower()
    if ext in _MARKDOWN_EXTENSIONS:
        return "text/markdown"
    if ext == ".pdf":
        return "application/pdf"
    if ext in _DOC_EXTENSIONS:
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if ext in _EXCEL_EXTENSIONS:
        return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    if ext in {".html", ".htm"}:
        return "text/html"
    return "file"


def _is_binary_artifact(file_path: Path, content_type: str) -> bool:
    normalized = content_type.strip().lower()
    if normalized.startswith("image/"):
        return True
    if normalized in {
        "application/pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-excel",
        "application/vnd.ms-excel.sheet.macroenabled.12",
        "application/vnd.ms-excel.sheet.binary.macroenabled.12",
    }:
        return True
    return file_path.suffix.lower() in _BINARY_ARTIFACT_EXTENSIONS


def _normalize_artifact_path(file_path: Path, cwd: str) -> str:
    workspace_root = Path(os.path.realpath(cwd))
    resolved = Path(os.path.realpath(file_path))
    try:
        return str(resolved.relative_to(workspace_root))
    except ValueError:
        return str(resolved)


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _format_lines_with_numbers(lines: list[str], start_line: int = 1) -> str:
    formatted: list[str] = []
    for index, line in enumerate(lines, start=start_line):
        display = line
        if len(display) > 2000:
            display = display[:2000] + "... (truncated)"
        formatted.append(f"{index:>6}\t{display}")
    return "\n".join(formatted)


def _resolve_path(path: str, cwd: str, *, sandbox_enabled: bool = False) -> ResolvedWorkspacePath:
    return resolve_tool_path(path, user_workspace=cwd, sandbox_enabled=sandbox_enabled)


def _format_read_output(
    content: str,
    *,
    start_line: int,
    total_lines: int,
    limit: int,
    checksum: str | None = None,
) -> ToolResult:
    output = _format_lines_with_numbers(content.splitlines(), start_line=start_line)
    end = min(total_lines, start_line - 1 + limit)
    note = ""
    if end < total_lines:
        note = (
            f"\n\n（文件共 {total_lines} 行，已显示第 {start_line}-{end} 行。"
            "使用 offset 和 limit 参数读取其余部分。）"
        )
    if checksum:
        return ToolResult(
            output=f"{output}{note}\n\n[checksum: {checksum}]",
            metadata={"checksum": checksum, "total_lines": total_lines},
        )
    final_output = f"{output}{note}" if output or note else "（未提取到文本内容）"
    return ToolResult(output=final_output, metadata={"total_lines": total_lines})


def _log_document_read_strategy(document_path: Path, metadata: dict[str, Any]) -> None:
    parser = str(metadata.get("parser") or "").strip() or "unknown"
    document_kind = str(metadata.get("document_kind") or "").strip() or "unknown"
    logger.info(
        "document reader used: path=%s parser=%s document_kind=%s",
        document_path,
        parser,
        document_kind,
    )


def _count_plan_steps(items: list[Any]) -> int:
    count = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        count += 1
        children = item.get("children")
        if isinstance(children, list):
            count += _count_plan_steps(children)
    return count


def _format_plan_parse_feedback(content: str) -> str:
    from blade_agent.host.orchestrator.tasks import (
        _extract_execution_steps,
        format_step_list,
        validate_plan_yaml,
    )

    try:
        data = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return f"PLAN.yaml YAML 语法错误: {exc}"

    errors = validate_plan_yaml(data)
    if errors:
        return "PLAN.yaml 校验失败:\n- " + "\n- ".join(errors)

    assert isinstance(data, dict)
    steps = _extract_execution_steps(data)
    if not steps:
        return (
            "未能从 PLAN.yaml 中解析出任何步骤。请检查格式：\n"
            "- 顶层必须包含 title / objective\n"
            "- 顶层必须包含非空 steps\n"
            "- 非叶子节点必须包含非空 skill"
        )

    lines = [f"解析结果: 共识别 {_count_plan_steps(steps)} 个步骤"]
    lines.extend(format_step_list(steps, indent="  "))
    return "\n".join(lines)


def _validate_planning_write_path(
    file_path: str, cwd: str, *, sandbox_enabled: bool = False,
) -> tuple[ResolvedWorkspacePath | None, str | None]:
    basename = Path(file_path).name
    workspace_root = Path(os.path.realpath(cwd))
    display_plan_path = to_display_cwd(cwd, sandbox_enabled=sandbox_enabled, rel="PLAN.yaml")
    if basename not in _PLANNING_WRITE_ALLOWLIST:
        allowlist = ", ".join(sorted(_PLANNING_WRITE_ALLOWLIST))
        return None, (
            f"规划模式下只能写入 {allowlist}，不允许写入: {file_path}。"
            f"请使用路径: {display_plan_path}"
        )

    try:
        resolved_path = resolve_tool_path(
            file_path,
            user_workspace=cwd,
            sandbox_enabled=sandbox_enabled,
        )
    except PathOutsideWorkspaceError:
        return None, (
            f"规划模式下不允许写入工作区外的文件: {file_path}。"
            f"可写路径: {display_plan_path}"
        )
    if resolved_path.as_host_path().parent != workspace_root:
        return None, (
            f"PLAN.yaml 必须位于工作区根目录，不允许写入: {file_path}。"
            f"请使用路径: {display_plan_path}"
        )
    return resolved_path, None


def _normalize_plan_yaml(content: str) -> tuple[str | None, str | None]:
    from blade_agent.host.orchestrator.tasks import (
        _check_no_circular_refs,
        assign_step_ids,
        validate_plan_yaml,
    )

    try:
        data = yaml.safe_load(content)
    except yaml.YAMLError as exc:
        return None, f"PLAN.yaml YAML 语法不合法，拒绝写入: {exc}"

    try:
        _check_no_circular_refs(data)
    except ValueError as exc:
        return None, str(exc)

    errors = validate_plan_yaml(data)
    if errors:
        return None, "PLAN.yaml 校验失败，拒绝写入:\n- " + "\n- ".join(errors)

    assert isinstance(data, dict)
    raw_steps = data.get("steps")
    if isinstance(raw_steps, list):
        assign_step_ids(raw_steps)

    normalized = yaml.dump(data, allow_unicode=True, sort_keys=False)
    return normalized, None


def _extract_markdown_section(content: str, title: str) -> str | None:
    normalized = content.replace("\r\n", "\n")
    pattern = re.compile(
        rf"(?ms)^## {re.escape(title)}\s*$\n(.*?)(?=^## |\Z)"
    )
    match = pattern.search(normalized)
    if match is None:
        return None
    return match.group(1)


def _is_skill_md_path(path: Path) -> bool:
    return path.parts[-2:] == ("skill_data", "SKILL.md")


def _validate_skill_md(content: str) -> tuple[str | None, str | None]:
    normalized = content.replace("\r\n", "\n")
    lines = normalized.splitlines()
    if not lines or lines[0].strip() != "---":
        return None, "SKILL.md 缺少 YAML frontmatter。"

    frontmatter_end = None
    for index, line in enumerate(lines[1:], start=1):
        if line.strip() == "---":
            frontmatter_end = index
            break
    if frontmatter_end is None:
        return None, "SKILL.md 的 YAML frontmatter 未正确结束。"

    frontmatter_text = "\n".join(lines[1:frontmatter_end])
    try:
        frontmatter = yaml.safe_load(frontmatter_text)
    except yaml.YAMLError as exc:
        return None, f"SKILL.md 的 YAML frontmatter 不合法：{exc}"
    if not isinstance(frontmatter, dict):
        return None, "SKILL.md 的 YAML frontmatter 必须是对象。"

    name = frontmatter.get("name")
    if not isinstance(name, str) or not name.strip():
        return None, "SKILL.md frontmatter 中的 name 必须是非空字符串。"
    description = frontmatter.get("description")
    if not isinstance(description, str) or not description.strip():
        return None, "SKILL.md frontmatter 中的 description 必须是非空字符串。"

    when_to_use = _extract_markdown_section(normalized, "何时使用")
    if when_to_use is None:
        return None, "SKILL.md 缺少必选章节：## 何时使用。"

    execution_flow = _extract_markdown_section(normalized, "执行流程")
    if execution_flow is None:
        return None, "SKILL.md 缺少必选章节：## 执行流程。"

    mermaid_matches = re.findall(
        r"```mermaid\s*\n(.*?)```",
        execution_flow,
        flags=re.DOTALL,
    )
    if not mermaid_matches:
        return None, "SKILL.md 的 ## 执行流程 章节必须包含 Mermaid 代码块。"

    for block in mermaid_matches:
        first_line = next((line.strip() for line in block.splitlines() if line.strip()), "")
        if _MERMAID_FLOWCHART_PATTERN.match(first_line):
            summary = (
                f"解析结果: 技能名称 {name.strip()}\n"
                "- 已识别必选章节：何时使用、执行流程\n"
                f"- 已检测 Mermaid {first_line}"
            )
            return summary, None

    return None, "SKILL.md 的 Mermaid 代码块必须以合法的 flowchart 方向开头（如 TD、LR、TB、RL）。"


class FileToolProvider:
    name = "file_ops"

    def __init__(
        self,
        file_system: FileSystem,
        *,
        sandbox_enabled: bool = False,
        tool_result_image_mode: str = "user_message",
    ) -> None:
        self._file_system = file_system
        self._sandbox_enabled = sandbox_enabled
        self._tool_result_image_mode = tool_result_image_mode

    def list_tools(self) -> list[ToolSpec]:
        image_desc = (
            "图片（.png/.jpg/.jpeg/.gif/.webp/.bmp，上限 10MB，返回图片内容供视觉理解）、"
            if self._tool_result_image_mode != "disabled"
            else ""
        )
        return [
            ToolSpec(
                name="Read",
                display_name="读取文件",
                description=(
                    "读取文件内容。支持纯文本（.py/.js/.go/.java/.ts/.c/.cpp/.rs/.sh/.yaml/.json/.toml/.ini/.cfg 等代码和配置文件）、"
                    f"{image_desc}"
                    "表格数据（.csv/.tsv）、结构化数据（.jsonl/.ndjson/.xml）、"
                    "日志（.log）、SQL（.sql）、Markdown（.md）、HTML（.html）、"
                    "PDF（.pdf）、Word（.docx/.doc）和 Excel（.xlsx/.xls/.xlsb）。"
                    "输出中的行号和 checksum 由工具自动添加，非原始文件内容。"
                    "文档类型（PDF/Word/Excel）为只读，不可通过 Edit 修改。"
                    "对于结构化数据文件（CSV/TSV/JSONL/SQL dump/日志等），"
                    "首次读取时务必传入较小的 limit 先了解结构，切勿使用默认值一次性读取全部内容。"
                    "对 PDF/Word/Excel 等文档类文件，limit 无效（内部自动截断）；"
                    "offset 仍可用于读取后续行（DOCX/XLSX 长文档用 offset，PDF 用 pages）。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "file_path": {"type": "string", "description": "文件路径"},
                        "offset": {"type": "integer", "description": "起始行号，从 1 开始"},
                        "limit": {
                            "type": "integer",
                            "description": (
                                "仅对纯文本文件生效，PDF/Word/Excel 会忽略此参数。"
                                "读取行数，默认 2000。"
                                "对于结构化/大量重复行的文件，请主动传入较小 limit 以避免撑爆上下文：\n"
                                "  - CSV/TSV：limit 5-10，看清表头和几行样本即可；\n"
                                "  - JSONL/NDJSON：limit 5-10，看清字段结构；\n"
                                "  - 日志文件（.log）：limit 20-30，看清格式和模式；\n"
                                "  - SQL dump（.sql）：limit 10-20，看清表结构；\n"
                                "  - 大型 JSON 数组：limit 50，看清顶层结构。\n"
                                "需要更多数据时再按需用 offset + limit 追加读取。"
                            ),
                        },
                        "pages": {
                            "type": "string",
                            "description": 'PDF 页码范围，例如 "1-3"、"2,4,6-8"',
                        },
                    },
                    "required": ["file_path"],
                },
            ),
            ToolSpec(
                name="Write",
                display_name="写入文件",
                description="完整覆盖写入文件内容，会自动创建不存在的目录。",
                parameters={
                    "type": "object",
                    "properties": {
                        "file_path": {"type": "string", "description": "文件路径"},
                        "content": {"type": "string", "description": "完整文件内容"},
                    },
                    "required": ["file_path", "content"],
                },
            ),
            ToolSpec(
                name="Edit",
                display_name="编辑文件",
                description="精确替换文件中的一段内容，必须先读取 checksum。",
                parameters={
                    "type": "object",
                    "properties": {
                        "file_path": {"type": "string", "description": "文件路径"},
                        "old_string": {"type": "string", "description": "要替换的原始内容"},
                        "new_string": {"type": "string", "description": "替换后的内容"},
                        "expected_checksum": {
                            "type": "string",
                            "description": "Read 返回的 checksum",
                        },
                    },
                    "required": ["file_path", "old_string", "new_string", "expected_checksum"],
                },
            ),
            ToolSpec(
                name="Ls",
                display_name="列出目录",
                description="列出目录下的文件和子目录。",
                parameters={
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "目录路径"},
                    },
                },
            ),
            ToolSpec(
                name="Grep",
                display_name="搜索文本",
                description="在工作区内搜索匹配文本。默认忽略隐藏文件和目录（以 . 开头）。",
                parameters={
                    "type": "object",
                    "properties": {
                        "pattern": {"type": "string", "description": "搜索模式"},
                        "path": {"type": "string", "description": "搜索路径"},
                        "include": {
                            "type": "string",
                            "description": "结果路径必须包含的子串",
                        },
                    },
                    "required": ["pattern"],
                },
            ),
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        local_name = tool_name.removeprefix(f"{self.name}:")

        if local_name == "Read":
            file_path = str(arguments.get("file_path", "")).strip()
            if not file_path:
                return _json_error("file_path 参数必填")
            offset = int(arguments.get("offset") or 1)
            limit_raw = arguments.get("limit")
            limit = _READ_DEFAULT_LIMIT if limit_raw is None else max(1, int(limit_raw))
            pages = str(arguments.get("pages", "")).strip() or None
            start = max(offset - 1, 0)

            try:
                resolved_path = _resolve_path(
                    file_path,
                    context.cwd,
                    sandbox_enabled=self._sandbox_enabled,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            resolved_host_path = resolved_path.as_host_path()

            # 图片文件：根据 tool_result_image_mode 返回 base64 多模态内容
            if (
                self._tool_result_image_mode != "disabled"
                and resolved_host_path.suffix.lower() in _IMAGE_EXTENSIONS
                and resolved_host_path.is_file()
            ):
                display = resolved_path.as_display(sandbox=self._sandbox_enabled)
                try:
                    file_size = resolved_host_path.stat().st_size
                except OSError:
                    file_size = 0
                if file_size > _IMAGE_MAX_BYTES:
                    return _json_error(f"图片文件过大（{file_size} 字节，上限 10MB）: {display}")
                try:
                    raw = resolved_host_path.read_bytes()
                except OSError as exc:
                    return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
                try:
                    resized_bytes, mime_type, original_size, resized_size = _resize_image(
                        raw, str(resolved_host_path),
                    )
                except Exception as exc:
                    return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
                encoded = base64.b64encode(resized_bytes).decode("ascii")
                output = f"已读取图片: {display}"
                if original_size != resized_size:
                    output += (
                        f" (原始 {original_size[0]}x{original_size[1]},"
                        f" 缩放至 {resized_size[0]}x{resized_size[1]})"
                    )
                return ToolResult(
                    output=output,
                    extra_content=[{
                        "type": "image_url",
                        "image_url": {"url": f"data:{mime_type};base64,{encoded}"},
                    }],
                )

            fallback_used_path: Path | None = None
            document_display_resolved = resolved_path
            if detect_document_kind(resolved_host_path):
                document_path = resolved_host_path
                if not document_path.exists():
                    fallback_path, fallback_result = attempt_read_fallback(
                        file_path,
                        document_path,
                        cwd=context.cwd,
                        sandbox_enabled=self._sandbox_enabled,
                    )
                    if fallback_path is None:
                        if fallback_result is not None:
                            return fallback_result
                        return _json_error(
                            f"文件未找到: {resolved_path.as_display(sandbox=self._sandbox_enabled)}"
                        )
                    try:
                        fallback_resolved = _resolve_path(
                            str(fallback_path),
                            context.cwd,
                            sandbox_enabled=self._sandbox_enabled,
                        )
                    except Exception:
                        return _json_error(
                            f"文件未找到: {resolved_path.as_display(sandbox=self._sandbox_enabled)}"
                        )
                    fallback_path = fallback_resolved.as_host_path()
                    if not detect_document_kind(fallback_path):
                        resolved_host_path = fallback_path
                        fallback_used_path = fallback_path
                    else:
                        document_path = fallback_path
                        document_display_resolved = fallback_resolved

            if fallback_used_path is None and detect_document_kind(resolved_host_path):
                try:
                    content, metadata = read_document(document_path, pages=pages)
                except Exception as exc:
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd, self._sandbox_enabled)
                    )
                document_lines = content.splitlines()
                total_document_lines = len(document_lines)
                document_lines = document_lines[start:]
                note = ""
                if len(document_lines) > _READ_DEFAULT_LIMIT:
                    document_lines = document_lines[:_READ_DEFAULT_LIMIT]
                    cap = len(document_lines)
                    note = (
                        "\n\n"
                        f"（文件共 {total_document_lines} 行，本次返回第 {start + 1}-{start + cap} 行。"
                        "PDF 请使用 pages 参数指定页码；DOCX/XLSX 请使用 offset 参数读取后续内容。）"
                    )
                output = (
                    _format_lines_with_numbers(document_lines, start_line=start + 1)
                    if document_lines
                    else "（未提取到文本内容）"
                )
                if note:
                    output = f"{output}{note}"
                result = ToolResult(
                    output=output,
                    metadata={"total_lines": total_document_lines, "offset": start + 1},
                )
                _log_document_read_strategy(document_path, metadata)
                result.metadata = {
                    **(result.metadata or {}),
                    **metadata,
                    "path": document_display_resolved.as_display(sandbox=self._sandbox_enabled),
                    "readonly": True,
                }
                if document_path != resolved_host_path:
                    return prepend_read_fallback_notice(result, file_path, document_path)
                return result

            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.read_file(
                        str(resolved_host_path),
                        offset=start,
                        limit=limit,
                    )
            except Exception as exc:
                should_attempt_fallback = (
                    "not found" in str(exc).lower() or not resolved_host_path.exists()
                )
                if not should_attempt_fallback:
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd, self._sandbox_enabled)
                    )
                fallback_path, fallback_result = attempt_read_fallback(
                    file_path,
                    resolved_host_path,
                    cwd=context.cwd,
                    sandbox_enabled=self._sandbox_enabled,
                )
                if fallback_path is None:
                    if fallback_result is not None:
                        return fallback_result
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd, self._sandbox_enabled)
                    )
                try:
                    fallback_resolved = _resolve_path(
                        str(fallback_path),
                        context.cwd,
                        sandbox_enabled=self._sandbox_enabled,
                    )
                except Exception:
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd, self._sandbox_enabled)
                    )
                fallback_path = fallback_resolved.as_host_path()
                if detect_document_kind(fallback_path):
                    try:
                        content, metadata = read_document(fallback_path, pages=pages)
                    except Exception as fallback_exc:
                        return _json_error(
                            scrub_host_path(str(fallback_exc), context.cwd, self._sandbox_enabled)
                        )
                    document_lines = content.splitlines()
                    sliced = "\n".join(document_lines[start:start + limit])
                    document_result = _format_read_output(
                        sliced,
                        start_line=start + 1,
                        total_lines=len(document_lines),
                        limit=limit,
                    )
                    _log_document_read_strategy(fallback_path, metadata)
                    document_result.metadata = {
                        **(document_result.metadata or {}),
                        **metadata,
                        "path": fallback_resolved.as_display(sandbox=self._sandbox_enabled),
                        "readonly": True,
                    }
                    return prepend_read_fallback_notice(document_result, file_path, fallback_path)
                try:
                    with activation_scope(self._file_system, context.session_id):
                        result = await self._file_system.read_file(
                            str(fallback_path),
                            offset=start,
                            limit=limit,
                        )
                except Exception as fallback_exc:
                    return _json_error(
                        scrub_host_path(str(fallback_exc), context.cwd, self._sandbox_enabled)
                    )
                return prepend_read_fallback_notice(
                    _format_read_output(
                        result.content,
                        start_line=start + 1,
                        total_lines=result.total_lines,
                        limit=limit,
                        checksum=result.checksum,
                    ),
                    file_path,
                    fallback_path,
                )
            final_result = _format_read_output(
                result.content,
                start_line=start + 1,
                total_lines=result.total_lines,
                limit=limit,
                checksum=result.checksum,
            )
            if fallback_used_path is not None:
                return prepend_read_fallback_notice(final_result, file_path, fallback_used_path)
            return final_result

        if local_name == "Write":
            file_path = str(arguments.get("file_path", "")).strip()
            content = arguments.get("content")
            if not file_path:
                return _json_error("file_path 参数必填")
            if not isinstance(content, str):
                return _json_error("content 必须是字符串")
            if context.mode == "planning":
                resolved_path_obj, error = _validate_planning_write_path(
                    file_path,
                    context.cwd,
                    sandbox_enabled=self._sandbox_enabled,
                )
                if error is not None:
                    return _json_error(error)
                assert resolved_path_obj is not None
                resolved = resolved_path_obj
            else:
                try:
                    resolved = _resolve_path(
                        file_path,
                        context.cwd,
                        sandbox_enabled=self._sandbox_enabled,
                    )
                except Exception as exc:
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd, self._sandbox_enabled)
                    )
            resolved_host_path = resolved.as_host_path()
            if context.mode == "planning":
                if resolved.as_host_path().name == "PLAN.yaml":
                    normalized_content, error = _normalize_plan_yaml(content)
                    if error is not None:
                        return _json_error(error)
                    assert normalized_content is not None
                    content = normalized_content
            skill_feedback: str | None = None
            if _is_skill_md_path(resolved_host_path):
                skill_feedback, error = _validate_skill_md(content)
                if error is not None:
                    return _json_error(error)
            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.write_file(str(resolved_host_path), content)
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            _rpath = Path(result.path)
            actual_path = (_rpath if _rpath.is_absolute() else Path(context.cwd) / _rpath).resolve()
            if actual_path.name != "PLAN.yaml":
                content_type = _infer_content_type(actual_path)
                emit(
                    context.event_handler,
                    "artifact:created",
                    context.session_id,
                    file_path=_normalize_artifact_path(actual_path, context.cwd),
                    content_type=content_type,
                    title=actual_path.name,
                    content="" if _is_binary_artifact(actual_path, content_type) else content,
                )
            output = (
                f"已写入 {result.chars_written} 字符到 "
                f"{resolved.as_display(sandbox=self._sandbox_enabled)}"
            )
            if context.mode == "planning" and resolved_host_path.name == "PLAN.yaml":
                output = f"{output}\n\n{_format_plan_parse_feedback(content)}"
            elif skill_feedback is not None:
                output = f"{output}\n\n{skill_feedback}"
            return ToolResult(
                output=output,
                metadata={
                    "path": result.path,
                    "chars_written": result.chars_written,
                    "workspace_changed": True,
                },
            )

        if local_name == "Edit":
            file_path = str(arguments.get("file_path", "")).strip()
            old_string = str(arguments.get("old_string", ""))
            new_string = str(arguments.get("new_string", ""))
            expected_checksum = str(arguments.get("expected_checksum", "")).strip()
            if not file_path:
                return _json_error("file_path 参数必填")
            if not old_string:
                return _json_error("old_string 参数必填")
            if not expected_checksum:
                return _json_error("expected_checksum 参数必填")
            try:
                resolved_path = _resolve_path(
                    file_path,
                    context.cwd,
                    sandbox_enabled=self._sandbox_enabled,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            resolved_host_path = resolved_path.as_host_path()

            try:
                with activation_scope(self._file_system, context.session_id):
                    current = await self._file_system.read_file(str(resolved_host_path))
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            if current.checksum != expected_checksum:
                return _json_error("文件自上次读取后已被修改，请重新调用 Read 获取最新 checksum。")

            normalized = current.content.replace("\r\n", "\n")
            old_normalized = old_string.replace("\r\n", "\n")
            matches = normalized.count(old_normalized)
            if matches == 0:
                return _json_error("在文件中未找到 old_string")
            if matches > 1:
                return _json_error(f"old_string 匹配了 {matches} 处，请补充更多上下文")

            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.edit_file(
                        str(resolved_host_path),
                        old_string,
                        new_string,
                    )
                    updated = await self._file_system.read_file(str(resolved_host_path))
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))

            async def _rollback_edit(message: str) -> ToolResult:
                try:
                    with activation_scope(self._file_system, context.session_id):
                        await self._file_system.write_file(str(resolved_host_path), current.content)
                except Exception as rollback_exc:
                    return _json_error(
                        scrub_host_path(
                            f"{message}\n回滚失败: {rollback_exc}",
                            context.cwd,
                            self._sandbox_enabled,
                        )
                    )
                return _json_error(f"{message}\n已回滚本次编辑。")

            skill_feedback: str | None = None
            if context.mode == "planning" and resolved_host_path.name == "PLAN.yaml":
                from blade_agent.host.orchestrator.tasks import (
                    _check_no_circular_refs,
                    validate_plan_yaml,
                )

                try:
                    data = yaml.safe_load(updated.content)
                except yaml.YAMLError as exc:
                    return await _rollback_edit(
                        f"PLAN.yaml YAML 语法不合法: {exc}"
                    )

                try:
                    _check_no_circular_refs(data)
                except ValueError as exc:
                    return await _rollback_edit(str(exc))

                errors = validate_plan_yaml(data)
                if errors:
                    return await _rollback_edit(
                        "PLAN.yaml 校验失败:\n- "
                        + "\n- ".join(errors)
                    )
            elif _is_skill_md_path(resolved_host_path):
                skill_feedback, error = _validate_skill_md(updated.content)
                if error is not None:
                    return await _rollback_edit(error)

            output = f"已更新 {Path(result.path).name}。[checksum: {updated.checksum}]"
            if skill_feedback is not None:
                output = f"{output}\n\n{skill_feedback}"
            return ToolResult(
                output=output,
                metadata={
                    "path": result.path,
                    "checksum": updated.checksum,
                    "workspace_changed": True,
                },
            )

        if local_name == "Ls":
            raw_path = str(arguments.get("path") or ".")
            try:
                path = _resolve_path(
                    raw_path,
                    context.cwd,
                    sandbox_enabled=self._sandbox_enabled,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            try:
                with activation_scope(self._file_system, context.session_id):
                    entries = await self._file_system.list_directory(str(path.as_host_path()))
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            payload = [
                {"name": entry.name, "is_dir": entry.is_dir, "size": entry.size}
                for entry in entries
            ]
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "Grep":
            pattern = str(arguments.get("pattern", "")).strip()
            if not pattern:
                return _json_error("pattern 参数必填")
            raw_path = str(arguments.get("path") or ".")
            try:
                path = _resolve_path(
                    raw_path,
                    context.cwd,
                    sandbox_enabled=self._sandbox_enabled,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            include = arguments.get("include")
            include_value = None if include in (None, "") else str(include)
            try:
                with activation_scope(self._file_system, context.session_id):
                    matches = await self._file_system.grep(
                        pattern,
                        path=str(path.as_host_path()),
                        include=include_value,
                    )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd, self._sandbox_enabled))
            payload = [
                {
                    "path": match.path,
                    "line_number": match.line_number,
                    "line": match.line,
                }
                for match in matches
            ]
            display_path = raw_path if raw_path != "." else "工作区根目录"
            result_text = f"搜索路径: {display_path}\n{json.dumps(payload, ensure_ascii=False)}"
            return ToolResult(output=result_text)

        return _json_error(f"未知工具: {tool_name}")
