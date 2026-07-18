"""Filesystem-backed tools."""

from __future__ import annotations

import base64
import json
import logging
import re
import shlex
import tempfile
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import CommandRunner, FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.file_tags import normalize_file_tags, set_file_tags
from blade_agent.host.paths import (
    ResolvedWorkspacePath,
    resolve_read_tool_path,
    resolve_tool_path,
    to_display_cwd,
)
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

from ._artifact_helpers import (
    infer_content_type,
    is_binary_artifact,
    normalize_artifact_path,
    render_pdf_pages_as_data_urls,
    resize_image,
)
from ._document_readers import detect_document_kind, read_document
from ._plan_skill_validators import (
    format_plan_parse_feedback,
    is_skill_md_path,
    normalize_plan_yaml,
    validate_planning_write_path,
    validate_skill_md,
)
from ._util import activation_scope, scrub_host_path
from .tool_patches import apply_path_patches


logger = logging.getLogger(__name__)


_READ_DEFAULT_LIMIT = 2000
_LARGE_TEXT_THRESHOLD = 8_000
_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"})
_IMAGE_MAX_BYTES = 10 * 1024 * 1024
_PDF_PAGE_HEADER_PATTERN = re.compile(r"^---\s*Page\s+\d+\s*/\s*\d+\s*---$", re.IGNORECASE)
_WHITESPACE_PATTERN = re.compile(r"\s+")
_validate_skill_md = validate_skill_md


class _EditMatchError(ValueError):
    pass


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


def _resolve_path(path: str, cwd: str) -> ResolvedWorkspacePath:
    return resolve_tool_path(path, user_workspace=cwd)


def _write_visibility_guidance(resolved: ResolvedWorkspacePath, cwd: str) -> str:
    """Explain where a successful write can be found in the user-facing file panel."""
    guidance: list[str] = []
    display_path = PurePosixPath(resolved.as_display())
    workspace_root = PurePosixPath(to_display_cwd(cwd))
    if display_path != workspace_root and workspace_root not in display_path.parents:
        guidance.append(
            "提示：该文件位于当前工作空间之外。请告知用户在文件面板切换到“我的文件”，"
            f"并前往 {resolved.as_display()} 查看。"
        )

    if any(part.startswith(".") and part not in {".", ".."} for part in display_path.parts):
        guidance.append(
            "提示：路径中包含以“.”开头的名称，文件树会自动隐藏该文件，用户无法直接看到。"
            "如需交付给用户，请改写到不含隐藏名称的路径。"
        )
    return "\n".join(guidance)


def _without_whitespace(value: str) -> str:
    return _WHITESPACE_PATTERN.sub("", value)


def _resolve_read_path(path: str, cwd: str) -> ResolvedWorkspacePath:
    resolved = resolve_read_tool_path(path, user_workspace=cwd)
    host_path = resolved.as_host_path()
    if host_path.exists():
        return resolved

    parent = host_path.parent
    if not parent.is_dir():
        return resolved

    target_name = _without_whitespace(host_path.name)
    if not target_name:
        return resolved

    matches = [child for child in parent.iterdir() if _without_whitespace(child.name) == target_name]
    if len(matches) != 1:
        return resolved

    corrected = resolve_read_tool_path(str(matches[0]), user_workspace=cwd)
    logger.info(
        "read path whitespace-corrected: requested=%s resolved=%s",
        resolved.as_display(),
        corrected.as_display(),
    )
    return corrected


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


def _large_text_guidance(
    file_path: str,
    *,
    sampled_content: str,
    total_lines: int,
    inspect_summary: dict[str, Any] | None = None,
) -> ToolResult | None:
    """Replace oversized text read results with a bounded structure summary."""
    estimated_chars = len(sampled_content)
    if estimated_chars <= _LARGE_TEXT_THRESHOLD:
        return None

    if inspect_summary is not None:
        summary_output = json.dumps(inspect_summary, ensure_ascii=False, indent=2)
        output = (
            "这是一个较大的文本或结构化文件，未把文件正文直接放入上下文。\n\n"
            "已自动获取文件类型、结构和有限样例：\n"
            f"{summary_output}\n\n"
            "请根据上述结构使用 blade file query 精确查询所需信息；"
            "不要通过 offset/limit 反复分页读取完整文件。"
        )
        return ToolResult(
            output=output,
            metadata={
                "large_file": True,
                "total_lines": inspect_summary.get("total_lines", total_lines),
                "estimated_chars": inspect_summary.get("total_chars", estimated_chars),
                "inspect_summary": inspect_summary,
            },
        )

    quoted_path = shlex.quote(file_path)
    output = (
        "这是一个较大的文本或结构化文件，未把当前读取内容直接放入上下文。\n\n"
        f"文件: {file_path}\n"
        f"行数: {total_lines}\n"
        f"估算字符数: 至少 {estimated_chars}\n"
        f"触发阈值: {_LARGE_TEXT_THRESHOLD} 字符\n\n"
        "请按需选择一种精确查询方式：\n"
        f"blade file query {quoted_path} --keywords '<关键词>'\n"
        f"blade file query {quoted_path} --filter '<jq 表达式>'\n"
        f"blade file query {quoted_path} --sql 'SELECT ... FROM data LIMIT 20'\n\n"
        "不要通过 offset/limit 反复分页读取完整文件；只查询完成当前任务所需的信息。"
    )
    return ToolResult(
        output=output,
        metadata={
            "large_file": True,
            "total_lines": total_lines,
            "estimated_chars": estimated_chars,
        },
    )


def _line_number_at(text: str, index: int) -> int:
    return text.count("\n", 0, index) + 1


def _format_occurrence_lines(text: str, indices: list[int]) -> str:
    lines = [_line_number_at(text, index) for index in indices[:10]]
    suffix = " 等" if len(indices) > 10 else ""
    return ", ".join(str(line) for line in lines) + suffix


def _find_exact_indices(text: str, old_text: str) -> list[int]:
    indices: list[int] = []
    start = 0
    while True:
        index = text.find(old_text, start)
        if index < 0:
            return indices
        indices.append(index)
        start = index + max(len(old_text), 1)


def _replace_one_edit(content: str, edit: dict[str, Any]) -> tuple[str, int]:
    old_text = edit.get("old_text")
    new_text = edit.get("new_text")
    replace_all = bool(edit.get("all", False))
    if not isinstance(old_text, str) or not isinstance(new_text, str):
        raise _EditMatchError("每个 edit 必须包含字符串 old_text 和 new_text")
    if old_text == "":
        raise _EditMatchError("old_text 不能为空。追加文件请使用 Bash，例如 cat >> file <<'EOF' ... EOF")

    old_normalized = old_text.replace("\r\n", "\n")
    new_normalized = new_text.replace("\r\n", "\n")
    exact_indices = _find_exact_indices(content, old_normalized)
    if exact_indices:
        if len(exact_indices) > 1 and not replace_all:
            lines = _format_occurrence_lines(content, exact_indices)
            raise _EditMatchError(
                f"old_text 匹配了 {len(exact_indices)} 处（行 {lines}），请补充更多上下文或设置 all: true"
            )
        count = len(exact_indices) if replace_all else 1
        if replace_all:
            return content.replace(old_normalized, new_normalized), count
        return content.replace(old_normalized, new_normalized, 1), count

    raise _EditMatchError("在文件中未找到 old_text")


def _normalize_edit_arguments(arguments: dict[str, Any]) -> tuple[str, list[dict[str, Any]], str]:
    path_value = arguments.get("file_path") or arguments.get("path")
    file_path = str(path_value or "").strip()
    expected_checksum = str(arguments.get("expected_checksum", "")).strip()
    edits_value = arguments.get("edits")
    edits = [edit for edit in edits_value if isinstance(edit, dict)] if isinstance(edits_value, list) else []
    return file_path, edits, expected_checksum


def _path_argument(arguments: dict[str, Any]) -> str:
    return str(arguments.get("file_path") or arguments.get("path") or "").strip()


def _log_document_read_strategy(document_path: Path, metadata: dict[str, Any]) -> None:
    parser = str(metadata.get("parser") or "").strip() or "unknown"
    document_kind = str(metadata.get("document_kind") or "").strip() or "unknown"
    logger.info(
        "document reader used: path=%s parser=%s document_kind=%s",
        document_path,
        parser,
        document_kind,
    )


def _pdf_text_effectively_empty(content: str) -> bool:
    normalized = content.strip()
    if not normalized:
        return True
    if normalized == "(No text extracted from PDF)":
        return True
    lines = [line.strip() for line in normalized.splitlines() if line.strip()]
    meaningful_lines = [line for line in lines if not _PDF_PAGE_HEADER_PATTERN.match(line)]
    return len(meaningful_lines) == 0


def _context_supports_image_input(context: ToolCallContext) -> bool:
    policy = getattr(context, "multimodal_policy", None)
    if policy is None:
        return True
    return bool(getattr(policy, "supports_image_input", True))


def _image_not_sent_output(display: str) -> str:
    return (
        f"已读取图片: {display}\n"
        "当前模型不支持图片输入，未向模型发送图片内容。"
        "图片仍保存在工作区，可切换支持图片的模型后重新读取。"
    )


class FileToolProvider:
    name = "file_ops"

    def __init__(
        self,
        file_system: FileSystem,
        *,
        tool_result_image_mode: str = "user_message",
        command_runner: CommandRunner | None = None,
    ) -> None:
        self._file_system = file_system
        self._tool_result_image_mode = tool_result_image_mode
        self._command_runner = command_runner

    async def _inspect_large_file(
        self,
        resolved_path: ResolvedWorkspacePath,
        *,
        context: ToolCallContext,
    ) -> dict[str, Any] | None:
        if self._command_runner is None:
            return None
        try:
            workspace = Path(context.cwd).resolve()
            relative_path = resolved_path.as_host_path().resolve().relative_to(workspace).as_posix()
            workspace_display = resolve_tool_path(
                context.cwd,
                user_workspace=context.cwd,
            ).as_display()
            command = f"blade file inspect {shlex.quote(relative_path)} --json"
            with activation_scope(self._command_runner, context.session_id):
                result = await self._command_runner.run_command(
                    command,
                    cwd=workspace_display,
                    timeout=15,
                )
            if result.exit_code not in (0, None) or result.timed_out or result.truncated:
                logger.warning(
                    "large file inspect failed: path=%s exit=%s timed_out=%s truncated=%s",
                    relative_path,
                    result.exit_code,
                    result.timed_out,
                    result.truncated,
                )
                return None
            payload = json.loads(result.output)
            if not isinstance(payload, dict) or payload.get("ok") is not True:
                return None
            allowed_fields = (
                "file_path",
                "detected_type",
                "total_bytes",
                "total_chars",
                "total_lines",
                "columns",
                "row_count",
                "structure",
                "sample",
                "guidance",
            )
            return {key: payload[key] for key in allowed_fields if key in payload}
        except Exception:
            logger.warning(
                "large file inspect unavailable: path=%s",
                resolved_path.as_display(),
                exc_info=True,
            )
            return None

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
                    "较大的文本或结构化文件不会直接返回正文；Read 会自动返回 "
                    "blade file inspect 的有限结构摘要，并引导使用 query 按需查询，"
                    "不要通过 offset/limit 反复分页搬运全文。"
                    "对 PDF/Word/Excel 等文档类文件，limit 无效（内部自动截断）；"
                    "offset 仍可用于读取后续行（DOCX/XLSX 长文档用 offset，PDF 用 pages）。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "file_path": {"type": "string", "description": "文件路径"},
                        "offset": {"type": "integer", "description": "起始行号，从 1 开始。读取图片时不要传此参数。"},
                        "limit": {
                            "type": "integer",
                            "description": (
                                "仅对纯文本文件生效，图片/PDF/Word/Excel 会忽略此参数。"
                                "读取行数，默认 2000。"
                                "大文件会自动返回有限结构摘要和 blade file query 指引，"
                                "不应通过调整 limit 分页读取全文。"
                            ),
                        },
                        "pages": {
                            "type": "string",
                            "description": 'PDF 页码范围，例如 "1-3"、"2,4,6-8"',
                        },
                    },
                    "required": ["description", "file_path"],
                },
            ),
            ToolSpec(
                name="Write",
                display_name="写入文件",
                description="完整覆盖写入文件内容，会自动创建不存在的目录。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "file_path": {"type": "string", "description": "文件路径"},
                        "content": {"type": "string", "description": "完整文件内容"},
                        "tags": {
                            "description": "可选。给新写入文件添加 1-3 个业务标签，便于用户在文件树中区分来源和用途。",
                            "oneOf": [
                                {"type": "string"},
                                {"type": "array", "items": {"type": "string"}, "maxItems": 3},
                            ],
                        },
                    },
                    "required": ["description", "file_path", "content"],
                },
            ),
            ToolSpec(
                name="Edit",
                display_name="编辑文件",
                description=(
                    "对同一个文件执行一组严格字符串替换。必须先 Read 文件。"
                    "追加、前置、按行插入、删除行、正则替换请使用 Bash/sed。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "file_path": {"type": "string", "description": "文件路径"},
                        "edits": {
                            "type": "array",
                            "description": "替换列表；按顺序应用到同一个文件",
                            "minItems": 1,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "old_text": {
                                        "type": "string",
                                        "description": "要查找的原始文本，必须非空且默认唯一匹配",
                                    },
                                    "new_text": {
                                        "type": "string",
                                        "description": "替换后的文本",
                                    },
                                    "all": {
                                        "type": "boolean",
                                        "description": "为 true 时替换所有精确匹配；默认只允许唯一匹配",
                                    },
                                },
                                "required": ["old_text", "new_text"],
                            },
                        },
                    },
                    "required": ["description", "file_path", "edits"],
                },
            ),
            ToolSpec(
                name="Ls",
                display_name="列出目录",
                description="列出目录下的文件和子目录。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "path": {"type": "string", "description": "目录路径"},
                    },
                    "required": ["description"],
                },
            ),
            ToolSpec(
                name="Grep",
                display_name="搜索文本",
                description="在工作区内搜索匹配文本。默认忽略隐藏文件和目录（以 . 开头）。",
                parameters={
                    "type": "object",
                    "properties": {
                        "description": {
                            "type": "string",
                            "description": TOOL_INTENT_DESCRIPTION,
                        },
                        "pattern": {"type": "string", "description": "搜索模式"},
                        "path": {"type": "string", "description": "搜索路径"},
                        "include": {
                            "type": "string",
                            "description": "结果路径必须包含的子串",
                        },
                    },
                    "required": ["description", "pattern"],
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

        def _patch_path(raw: str) -> str:
            fixed = apply_path_patches(raw, model=context.model, cwd=context.cwd)
            if fixed != raw:
                logger.warning("[PATH-PATCH] %s: %r -> %r", tool_name, raw, fixed)
            return fixed

        if local_name == "Read":
            file_path = _patch_path(_path_argument(arguments))
            if not file_path:
                return _json_error("file_path 参数必填")
            offset = int(arguments.get("offset") or 1)
            limit_raw = arguments.get("limit")
            limit = _READ_DEFAULT_LIMIT if limit_raw is None else max(1, int(limit_raw))
            pages = str(arguments.get("pages", "")).strip() or None
            start = max(offset - 1, 0)

            try:
                resolved_path = _resolve_read_path(
                    file_path,
                    context.cwd,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            resolved_host_path = resolved_path.as_host_path()
            runtime_path = resolved_path.as_display()

            def _wrap_result(result: ToolResult) -> ToolResult:
                return result

            display = resolved_path.as_display()
            supports_image_input = _context_supports_image_input(context)

            reader_host_path = resolved_host_path
            sandbox_file_bytes: bytes | None = None
            temp_reader_path: Path | None = None
            should_export_for_local_reader = (
                resolved_host_path.suffix.lower() in _IMAGE_EXTENSIONS
                or detect_document_kind(resolved_host_path) is not None
            )
            if should_export_for_local_reader:
                try:
                    byte_reader = getattr(self._file_system, "read_file_bytes")
                    if not callable(byte_reader):
                        raise AttributeError("read_file_bytes")
                    with activation_scope(self._file_system, context.session_id):
                        sandbox_file_bytes = await byte_reader(runtime_path)
                    with tempfile.NamedTemporaryFile(
                        delete=False,
                        suffix=resolved_host_path.suffix,
                    ) as tmp:
                        tmp.write(sandbox_file_bytes)
                        temp_reader_path = Path(tmp.name)
                        reader_host_path = temp_reader_path
                except AttributeError:
                    return _json_error("当前文件系统不支持从沙盒导出二进制文件")
                except Exception as exc:
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd)
                    )

            if resolved_host_path.suffix.lower() in _IMAGE_EXTENSIONS:
                if self._tool_result_image_mode == "disabled":
                    if temp_reader_path is not None:
                        temp_reader_path.unlink(missing_ok=True)
                    return _wrap_result(ToolResult(
                        output=(
                            f"已读取图片: {display}\n"
                            "当前配置已禁用图片返回，仅提供文本占位信息。"
                        )
                    ))
                if not supports_image_input:
                    if temp_reader_path is not None:
                        temp_reader_path.unlink(missing_ok=True)
                    return _wrap_result(ToolResult(output=_image_not_sent_output(display)))

            # --- Step 2: 图片文件（忽略 offset/limit）---
            if (
                resolved_host_path.suffix.lower() in _IMAGE_EXTENSIONS
            ):
                try:
                    file_size = (
                        len(sandbox_file_bytes)
                        if sandbox_file_bytes is not None
                        else reader_host_path.stat().st_size
                    )
                except OSError:
                    file_size = 0
                if file_size > _IMAGE_MAX_BYTES:
                    if temp_reader_path is not None:
                        temp_reader_path.unlink(missing_ok=True)
                    return _json_error(f"图片文件过大（{file_size} 字节，上限 10MB）: {display}")
                try:
                    raw = (
                        sandbox_file_bytes
                        if sandbox_file_bytes is not None
                        else reader_host_path.read_bytes()
                    )
                except OSError as exc:
                    if temp_reader_path is not None:
                        temp_reader_path.unlink(missing_ok=True)
                    return _json_error(scrub_host_path(str(exc), context.cwd))
                try:
                    resized_bytes, mime_type, original_size, resized_size = resize_image(
                        raw, str(reader_host_path),
                    )
                except Exception as exc:
                    if temp_reader_path is not None:
                        temp_reader_path.unlink(missing_ok=True)
                    return _json_error(scrub_host_path(str(exc), context.cwd))
                encoded = base64.b64encode(resized_bytes).decode("ascii")
                output = f"已读取图片: {display}"
                if original_size != resized_size:
                    output += (
                        f" (原始 {original_size[0]}x{original_size[1]},"
                        f" 缩放至 {resized_size[0]}x{resized_size[1]})"
                    )
                image_result = _wrap_result(ToolResult(
                    output=output,
                    extra_content=[{
                        "type": "image_url",
                        "image_url": {"url": f"data:{mime_type};base64,{encoded}"},
                    }],
                ))
                if temp_reader_path is not None:
                    temp_reader_path.unlink(missing_ok=True)
                return image_result

            # --- Step 3: 文档文件（PDF/Word/Excel）---
            if detect_document_kind(reader_host_path):
                try:
                    content, metadata = read_document(reader_host_path, pages=pages)
                except Exception as exc:
                    if temp_reader_path is not None:
                        temp_reader_path.unlink(missing_ok=True)
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd)
                    )
                if (
                    self._tool_result_image_mode != "disabled"
                    and supports_image_input
                    and str(metadata.get("document_kind")) == "pdf"
                    and _pdf_text_effectively_empty(content)
                ):
                    try:
                        urls, total_pages = render_pdf_pages_as_data_urls(
                            reader_host_path, pages=pages,
                        )
                    except Exception as exc:
                        if temp_reader_path is not None:
                            temp_reader_path.unlink(missing_ok=True)
                        return _json_error(
                            scrub_host_path(str(exc), context.cwd)
                        )
                    if urls:
                        result = ToolResult(
                            output=(
                                f"已读取 PDF 图片页面: {display} "
                                f"(共 {total_pages} 页，本次返回 {len(urls)} 页图像预览)"
                            ),
                            extra_content=[
                                {"type": "image_url", "image_url": {"url": url}}
                                for url in urls
                            ],
                            metadata={
                                "total_pages": total_pages,
                                "preview_pages": len(urls),
                            },
                        )
                        _log_document_read_strategy(resolved_host_path, metadata)
                        result.metadata = {
                            **(result.metadata or {}),
                            **metadata,
                            "path": display,
                            "readonly": True,
                        }
                        if temp_reader_path is not None:
                            temp_reader_path.unlink(missing_ok=True)
                        return _wrap_result(result)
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
                _log_document_read_strategy(resolved_host_path, metadata)
                result.metadata = {
                    **(result.metadata or {}),
                    **metadata,
                    "path": display,
                    "readonly": True,
                }
                if temp_reader_path is not None:
                    temp_reader_path.unlink(missing_ok=True)
                return _wrap_result(result)

            # --- Step 4: 普通文本文件 ---
            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.read_file(
                        runtime_path,
                        offset=start,
                        limit=limit,
                    )
            except Exception as exc:
                return _json_error(
                    scrub_host_path(str(exc), context.cwd)
                )
            formatted_result = _format_read_output(
                result.content,
                start_line=start + 1,
                total_lines=result.total_lines,
                limit=limit,
                checksum=result.checksum,
            )
            large_guidance = _large_text_guidance(
                display,
                sampled_content=formatted_result.output,
                total_lines=result.total_lines,
            )
            if large_guidance is not None:
                inspect_summary = await self._inspect_large_file(
                    resolved_path,
                    context=context,
                )
                if inspect_summary is not None:
                    large_guidance = _large_text_guidance(
                        display,
                        sampled_content=formatted_result.output,
                        total_lines=result.total_lines,
                        inspect_summary=inspect_summary,
                    )
                return _wrap_result(large_guidance)
            return _wrap_result(formatted_result)

        if local_name == "Write":
            file_path = _patch_path(_path_argument(arguments))
            content = arguments.get("content")
            file_tags = normalize_file_tags(arguments.get("tags"))
            if not file_path:
                return _json_error("file_path 参数必填")
            if not isinstance(content, str):
                return _json_error("content 必须是字符串")
            if context.mode == "planning":
                resolved_path_obj, error = validate_planning_write_path(
                    file_path,
                    context.cwd,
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
                    )
                except Exception as exc:
                    return _json_error(
                        scrub_host_path(str(exc), context.cwd)
                    )
            resolved_host_path = resolved.as_host_path()
            runtime_path = resolved.as_display()
            if context.mode == "planning":
                if resolved.as_host_path().name == "PLAN.yaml":
                    normalized_content, error = normalize_plan_yaml(content)
                    if error is not None:
                        return _json_error(error)
                    assert normalized_content is not None
                    content = normalized_content
            skill_feedback: str | None = None
            if is_skill_md_path(resolved_host_path):
                skill_feedback, error = validate_skill_md(content)
                if error is not None:
                    return _json_error(error)
            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.write_file(runtime_path, content)
                set_file_tags(result.path, file_tags if file_tags else ["AI 生成"])
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            _rpath = Path(result.path)
            actual_path = (_rpath if _rpath.is_absolute() else Path(context.cwd) / _rpath).resolve()
            if actual_path.name != "PLAN.yaml":
                content_type = infer_content_type(actual_path)
                emit(
                    context.event_handler,
                    "artifact:created",
                    context.session_id,
                    file_path=normalize_artifact_path(actual_path, context.cwd),
                    content_type=content_type,
                    title=actual_path.name,
                    content="" if is_binary_artifact(actual_path, content_type) else content,
                )
            output = (
                f"已写入 {result.chars_written} 字符到 "
                f"{resolved.as_display()}"
            )
            visibility_guidance = _write_visibility_guidance(resolved, context.cwd)
            if visibility_guidance:
                output = f"{output}\n\n{visibility_guidance}"
            if context.mode == "planning" and resolved_host_path.name == "PLAN.yaml":
                output = f"{output}\n\n{format_plan_parse_feedback(content)}"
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
            file_path, edits, expected_checksum = _normalize_edit_arguments(arguments)
            file_path = _patch_path(file_path)
            if not file_path:
                return _json_error("file_path 参数必填")
            if not edits:
                return _json_error("edits 参数必填")
            try:
                resolved_path = _resolve_path(
                    file_path,
                    context.cwd,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            resolved_host_path = resolved_path.as_host_path()
            runtime_path = resolved_path.as_display()

            try:
                with activation_scope(self._file_system, context.session_id):
                    current = await self._file_system.read_file(runtime_path)
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            if expected_checksum and current.checksum != expected_checksum:
                return _json_error("文件自上次读取后已被修改，请重新调用 Read 获取最新 checksum。")

            normalized = current.content.replace("\r\n", "\n")
            try:
                updated_content = normalized
                total_replacements = 0
                for edit in edits:
                    updated_content, count = _replace_one_edit(updated_content, edit)
                    total_replacements += count
            except _EditMatchError as exc:
                return _json_error(str(exc))

            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.write_file(
                        runtime_path,
                        updated_content,
                    )
                    updated = await self._file_system.read_file(runtime_path)
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))

            async def _rollback_edit(message: str) -> ToolResult:
                try:
                    with activation_scope(self._file_system, context.session_id):
                        await self._file_system.write_file(runtime_path, current.content)
                except Exception as rollback_exc:
                    return _json_error(
                        scrub_host_path(
                            f"{message}\n回滚失败: {rollback_exc}",
                            context.cwd,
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
            elif is_skill_md_path(resolved_host_path):
                skill_feedback, error = validate_skill_md(updated.content)
                if error is not None:
                    return await _rollback_edit(error)

            output = f"已更新 {Path(result.path).name}，完成 {total_replacements} 处替换。[checksum: {updated.checksum}]"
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
            raw_path = _patch_path(str(arguments.get("path") or "."))
            try:
                path = _resolve_path(
                    raw_path,
                    context.cwd,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            try:
                with activation_scope(self._file_system, context.session_id):
                    entries = await self._file_system.list_directory(
                        path.as_display()
                    )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            payload = [
                {"name": entry.name, "is_dir": entry.is_dir, "size": entry.size}
                for entry in entries
            ]
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "Grep":
            pattern = str(arguments.get("pattern", "")).strip()
            if not pattern:
                return _json_error("pattern 参数必填")
            raw_path = _patch_path(str(arguments.get("path") or "."))
            try:
                path = _resolve_path(
                    raw_path,
                    context.cwd,
                )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
            include = arguments.get("include")
            include_value = None if include in (None, "") else str(include)
            try:
                with activation_scope(self._file_system, context.session_id):
                    matches = await self._file_system.grep(
                        pattern,
                        path=path.as_display(),
                        include=include_value,
                    )
            except Exception as exc:
                return _json_error(scrub_host_path(str(exc), context.cwd))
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
