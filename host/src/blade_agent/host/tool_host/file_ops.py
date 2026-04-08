"""Filesystem-backed tools."""

from __future__ import annotations

import json
import mimetypes
from pathlib import Path
from typing import Any

import yaml

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ._util import activation_scope


_READ_DEFAULT_LIMIT = 2000
_PLANNING_WRITE_ALLOWLIST = frozenset({"PLAN.yaml"})
_MARKDOWN_EXTENSIONS = frozenset({".md", ".markdown"})
_EXCEL_EXTENSIONS = frozenset({".xlsx", ".xls", ".xlsm", ".xlsb"})
_DOC_EXTENSIONS = frozenset({".docx", ".doc"})
_BINARY_ARTIFACT_EXTENSIONS = _EXCEL_EXTENSIONS | _DOC_EXTENSIONS | frozenset({".pdf"})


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
    workspace_root = Path(cwd).resolve()
    resolved = file_path.resolve()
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


def _resolve_path(path: str, cwd: str) -> str:
    candidate = Path(path)
    if candidate.is_absolute():
        return str(candidate)
    return str(Path(cwd) / candidate)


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

    lines = [f"解析结果: 共识别 {_count_plan_steps(steps)} 个步骤"]
    lines.extend(format_step_list(steps, indent="  "))
    return "\n".join(lines)


def _validate_planning_write_path(file_path: str, cwd: str) -> tuple[Path | None, str | None]:
    basename = Path(file_path).name
    if basename not in _PLANNING_WRITE_ALLOWLIST:
        allowlist = ", ".join(sorted(_PLANNING_WRITE_ALLOWLIST))
        return None, f"规划模式下只能写入 {allowlist}。不允许写入: {file_path}"

    workspace_root = Path(cwd).resolve()
    resolved_path = Path(_resolve_path(file_path, cwd)).resolve()
    try:
        resolved_path.relative_to(workspace_root)
    except ValueError:
        return None, f"规划模式下不允许写入工作区外的文件: {file_path}"
    if resolved_path.parent != workspace_root:
        return None, f"PLAN.yaml 必须位于工作区根目录，不允许写入: {file_path}"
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


class FileToolProvider:
    name = "file_ops"

    def __init__(self, file_system: FileSystem) -> None:
        self._file_system = file_system

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="Read",
                display_name="读取文件",
                description="读取文本文件内容，返回带行号的文本和 checksum。",
                parameters={
                    "type": "object",
                    "properties": {
                        "file_path": {"type": "string", "description": "文件路径"},
                        "offset": {
                            "type": "integer",
                            "description": "起始行号（从 1 开始）",
                        },
                        "limit": {
                            "type": "integer",
                            "description": "读取行数，默认 2000",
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
                        "old_string": {
                            "type": "string",
                            "description": "要替换的原始内容",
                        },
                        "new_string": {
                            "type": "string",
                            "description": "替换后的内容",
                        },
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
                description="在工作区内搜索匹配文本。",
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
            resolved_path = _resolve_path(file_path, context.cwd)
            offset = int(arguments.get("offset") or 1)
            limit_raw = arguments.get("limit")
            limit = _READ_DEFAULT_LIMIT if limit_raw is None else max(1, int(limit_raw))
            start = max(offset - 1, 0)
            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.read_file(
                        resolved_path, offset=start, limit=limit,
                    )
            except Exception as exc:
                return _json_error(str(exc))
            output = _format_lines_with_numbers(result.content.splitlines(), start_line=start + 1)
            end = min(result.total_lines, start + limit)
            note = ""
            if end < result.total_lines:
                note = (
                    f"\n\n（文件共 {result.total_lines} 行，已显示第 {start + 1}-{end} 行。"
                    "使用 offset 和 limit 参数读取其余部分。）"
                )
            return ToolResult(
                output=f"{output}{note}\n\n[checksum: {result.checksum}]",
                metadata={"checksum": result.checksum, "total_lines": result.total_lines},
            )

        if local_name == "Write":
            file_path = str(arguments.get("file_path", "")).strip()
            content = arguments.get("content")
            if not file_path:
                return _json_error("file_path 参数必填")
            if not isinstance(content, str):
                return _json_error("content 必须是字符串")
            if context.mode == "planning":
                resolved_path_obj, error = _validate_planning_write_path(file_path, context.cwd)
                if error is not None:
                    return _json_error(error)
                assert resolved_path_obj is not None
                if resolved_path_obj.name == "PLAN.yaml":
                    normalized_content, error = _normalize_plan_yaml(content)
                    if error is not None:
                        return _json_error(error)
                    assert normalized_content is not None
                    content = normalized_content
            resolved_path = _resolve_path(file_path, context.cwd)
            if context.mode == "planning":
                resolved_path = str(Path(resolved_path).resolve())
            try:
                with activation_scope(self._file_system, context.session_id):
                    result = await self._file_system.write_file(resolved_path, content)
            except Exception as exc:
                return _json_error(str(exc))
            actual_path = Path(result.path).resolve()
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
            output = f"已写入 {result.chars_written} 字符到 {result.path}"
            if context.mode == "planning" and Path(resolved_path).name == "PLAN.yaml":
                output = f"{output}\n\n{_format_plan_parse_feedback(content)}"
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
            resolved_path = Path(_resolve_path(file_path, context.cwd))

            try:
                with activation_scope(self._file_system, context.session_id):
                    current = await self._file_system.read_file(str(resolved_path))
            except Exception as exc:
                return _json_error(str(exc))
            if current.checksum != expected_checksum:
                return _json_error(
                    "文件自上次读取后已被修改，请重新调用 Read 获取最新 checksum。"
                )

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
                        str(resolved_path), old_string, new_string,
                    )
                    updated = await self._file_system.read_file(str(resolved_path))
            except Exception as exc:
                return _json_error(str(exc))

            if context.mode == "planning" and resolved_path.name == "PLAN.yaml":
                from blade_agent.host.orchestrator.tasks import (
                    _check_no_circular_refs,
                    validate_plan_yaml,
                )

                async def _rollback_plan_edit(message: str) -> ToolResult:
                    try:
                        with activation_scope(self._file_system, context.session_id):
                            await self._file_system.write_file(str(resolved_path), current.content)
                    except Exception as rollback_exc:
                        return _json_error(f"{message}\n回滚失败: {rollback_exc}")
                    return _json_error(f"{message}\n已回滚本次编辑。")

                try:
                    data = yaml.safe_load(updated.content)
                except yaml.YAMLError as exc:
                    return await _rollback_plan_edit(
                        f"PLAN.yaml YAML 语法不合法: {exc}"
                    )

                try:
                    _check_no_circular_refs(data)
                except ValueError as exc:
                    return await _rollback_plan_edit(str(exc))

                errors = validate_plan_yaml(data)
                if errors:
                    return await _rollback_plan_edit(
                        "PLAN.yaml 校验失败:\n- "
                        + "\n- ".join(errors)
                    )

            return ToolResult(
                output=(
                    f"已更新 {Path(result.path).name}。"
                    f"[checksum: {updated.checksum}]"
                ),
                metadata={
                    "path": result.path,
                    "checksum": updated.checksum,
                    "workspace_changed": True,
                },
            )

        if local_name == "Ls":
            path = _resolve_path(str(arguments.get("path") or "."), context.cwd)
            try:
                with activation_scope(self._file_system, context.session_id):
                    entries = await self._file_system.list_directory(path)
            except Exception as exc:
                return _json_error(str(exc))
            payload = [
                {"name": entry.name, "is_dir": entry.is_dir, "size": entry.size}
                for entry in entries
            ]
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "Grep":
            pattern = str(arguments.get("pattern", "")).strip()
            if not pattern:
                return _json_error("pattern 参数必填")
            path = _resolve_path(str(arguments.get("path") or "."), context.cwd)
            include = arguments.get("include")
            include_value = None if include in (None, "") else str(include)
            try:
                with activation_scope(self._file_system, context.session_id):
                    matches = await self._file_system.grep(
                        pattern, path=path, include=include_value,
                    )
            except Exception as exc:
                return _json_error(str(exc))
            payload = [
                {
                    "path": match.path,
                    "line_number": match.line_number,
                    "line": match.line,
                }
                for match in matches
            ]
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        return _json_error(f"未知工具: {tool_name}")
