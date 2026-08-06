"""Bounded output and native CLI guidance for the Read tool."""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any

from blade_agent.core.runtime.types import ToolResult


_LARGE_TEXT_THRESHOLD = 20_000
_DOCUMENT_OUTPUT_MAX_BYTES = 64 * 1024


def _sql_string_literal(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _large_text_guidance(
    file_path: str,
    *,
    sampled_content: str,
    total_lines: int,
    force: bool = False,
) -> ToolResult | None:
    """Replace oversized text results with a bounded sample and native CLI hints."""
    estimated_chars = len(sampled_content)
    if not force and estimated_chars <= _LARGE_TEXT_THRESHOLD:
        return None

    quoted_path = shlex.quote(file_path)
    suffix = Path(file_path).suffix.lower()
    commands = [f"rg -n -C 2 -- '<关键词>' {quoted_path}"]
    recommended_tools = ["rg"]
    if suffix == ".json":
        commands.append(f"jq '<表达式>' {quoted_path}")
        recommended_tools.append("jq")
    elif suffix in {".csv", ".tsv"}:
        source = f"read_csv_auto({_sql_string_literal(file_path)})"
        commands.append(
            "duckdb -json :memory: "
            + shlex.quote(f"SELECT * FROM {source} LIMIT 20")
        )
        recommended_tools.append("duckdb")
    elif suffix in {".jsonl", ".ndjson"}:
        source = f"read_json_auto({_sql_string_literal(file_path)})"
        commands.append(
            "duckdb -json :memory: "
            + shlex.quote(f"SELECT * FROM {source} LIMIT 20")
        )
        recommended_tools.append("duckdb")
    elif suffix in {".yaml", ".yml", ".toml"}:
        commands.append("需要结构化投影时，编写只输出所需字段的有界 Python 脚本。")
        recommended_tools.append("python")

    sample = sampled_content[:1200].rstrip()
    if len(sampled_content) > len(sample):
        sample += "\n...（样例已截断）"
    output = (
        "这是一个较大的文本或结构化文件，未把当前读取内容直接放入上下文。\n\n"
        f"文件: {file_path}\n"
        f"行数: {total_lines}\n"
        f"估算字符数: 至少 {estimated_chars}\n"
        f"触发阈值: {_LARGE_TEXT_THRESHOLD} 字符\n\n"
        f"有限样例：\n{sample}\n\n"
        "请使用沙盒中的通用 CLI 精确查询：\n"
        + "\n".join(commands)
        + "\n\n"
        "不要通过 offset/limit 反复分页读取完整文件；只查询完成当前任务所需的信息。"
    )
    return ToolResult(
        output=output,
        metadata={
            "large_file": True,
            "total_lines": total_lines,
            "estimated_chars": estimated_chars,
            "recommended_tools": recommended_tools,
        },
    )


def _bound_document_output(output: str) -> str:
    encoded = output.encode("utf-8")
    if len(encoded) <= _DOCUMENT_OUTPUT_MAX_BYTES:
        return output
    note = (
        "\n\n（本次文档读取结果超过 64 KiB，已截断。"
        "请缩小 pages 或 offset 范围后继续读取。）"
    )
    bounded = encoded[: _DOCUMENT_OUTPUT_MAX_BYTES - len(note.encode("utf-8"))]
    while bounded:
        try:
            text = bounded.decode("utf-8")
            break
        except UnicodeDecodeError as exc:
            bounded = bounded[:exc.start]
    else:
        text = ""
    return f"{text}{note}"


def _command_is_missing(result: Any) -> bool:
    output = str(getattr(result, "output", "")).lower()
    return getattr(result, "exit_code", None) == 127 or "command not found" in output


def _office_cli_guidance(
    file_path: str,
    *,
    document_kind: str,
    outline: str | None = None,
    preview: str | None = None,
    officecli_available: bool = True,
) -> ToolResult:
    source_path = file_path
    labels = {
        "docx": "Word 文档",
        "doc": "旧版 Word 文档",
        "pptx": "PowerPoint 演示文稿",
        "ppt": "旧版 PowerPoint 演示文稿",
        "xlsx": "Excel 工作簿",
        "xls": "旧版 Excel 工作簿",
        "xlsb": "旧版 Excel 工作簿",
    }
    label = labels.get(document_kind, "Office 文档")
    lines = [f"这是一个较大的或需要专业工具处理的{label}。", "", f"文件：{file_path}"]

    if outline:
        lines.extend(["", "文档结构：", outline.strip()])
    if preview:
        bounded_preview = preview.strip()
        if len(bounded_preview) > _LARGE_TEXT_THRESHOLD:
            bounded_preview = (
                bounded_preview[:_LARGE_TEXT_THRESHOLD]
                + "\n...（预览已截断，请使用下面的范围命令继续读取。）"
            )
        lines.extend(["", "有限内容预览：", bounded_preview])

    legacy_targets = {"doc": "docx", "ppt": "pptx", "xls": "xlsx", "xlsb": "xlsx"}
    target_extension = legacy_targets.get(document_kind)
    if target_extension:
        converted_dir = "/tmp/blade-office"
        source_path = f"{converted_dir}/{Path(file_path).stem}.{target_extension}"
        lines.extend(
            [
                "",
                f"OfficeCLI 不直接读取该旧格式；先使用 LibreOffice 转为临时 .{target_extension}：",
                f"mkdir -p {shlex.quote(converted_dir)} && libreoffice --headless "
                f"--convert-to {target_extension} --outdir {shlex.quote(converted_dir)} "
                f"{shlex.quote(file_path)}",
            ]
        )

    if officecli_available:
        quoted_office_path = shlex.quote(source_path)
        if document_kind in {"xlsx", "xls", "xlsb"}:
            examples = [
                f"officecli view {quoted_office_path} text --range 'Sheet1!A1:H100' --max-lines 100",
                f"officecli get {quoted_office_path} '/Sheet1/A1' --json",
                f"officecli query {quoted_office_path} 'cell:has(formula)'",
            ]
        elif document_kind in {"pptx", "ppt"}:
            examples = [
                f"officecli view {quoted_office_path} text --start 1 --end 20 --max-lines 200",
                f"officecli get {quoted_office_path} '/slide[1]' --depth 2 --json",
                f"officecli query {quoted_office_path} 'shape:contains(\"关键词\")'",
                f"officecli view {quoted_office_path} screenshot --start 1 --end 4 -o /tmp/slides.png",
            ]
        else:
            examples = [
                f"officecli view {quoted_office_path} text --start 1 --end 200 --max-lines 200",
                f"officecli get {quoted_office_path} '/body' --depth 2 --json",
                f"officecli query {quoted_office_path} 'paragraph:contains(\"关键词\")'",
            ]
        lines.extend(
            [
                "",
                "使用 OfficeCLI 继续读取结构、指定范围、格式和批注：",
                *examples,
                f"officecli view {quoted_office_path} issues --limit 50",
                f"不确定语法时执行 `officecli help {target_extension or document_kind}`。",
            ]
        )

    recommended_tools = ["officecli", "libreoffice", "python"]
    if document_kind in {"xlsx", "xls", "xlsb"}:
        source = f"read_xlsx({_sql_string_literal(source_path)})"
        describe_sql = f"DESCRIBE SELECT * FROM {source}"
        preview_sql = f"SELECT * FROM {source} LIMIT 20"
        lines.extend(
            [
                "",
                "只有在需要大量行聚合、SQL 过滤、跨表或 CSV/Parquet 关联时，再使用 DuckDB：",
                f"duckdb -init /opt/blade/duckdb-init.sql :memory: {shlex.quote(describe_sql)}",
                f"duckdb -init /opt/blade/duckdb-init.sql -json :memory: {shlex.quote(preview_sql)}",
                "不要执行无 LIMIT 的明细查询，也不要把整张工作表打印到上下文。",
            ]
        )
        recommended_tools.insert(1, "duckdb")

    if not officecli_available or target_extension:
        lines.extend(
            [
                "",
                "如果当前沙盒缺少上述命令（旧镜像），请编写有界 Python 代码读取所需工作表和范围；"
                "并严格限制输出内容。Excel 可使用 openpyxl 的 read_only=True、data_only=True；"
                "Word/PPT 可分别使用 python-docx/python-pptx。",
            ]
        )
    return ToolResult(
        output=_bound_document_output("\n".join(lines)),
        metadata={
            "large_file": True,
            "complete": False,
            "path": file_path,
            "readonly": True,
            "recommended_tools": recommended_tools,
            "officecli_available": officecli_available,
        },
    )
