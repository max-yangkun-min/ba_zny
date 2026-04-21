"""Read-tool fallback helpers."""

from __future__ import annotations

import json
from difflib import get_close_matches
from pathlib import Path

from blade_agent.core.runtime.types import ToolResult

from ._util import scrub_host_path


def attempt_read_fallback(
    file_path: str,
    resolved_host_path: Path,
    *,
    cwd: str,
    sandbox_enabled: bool,
) -> tuple[Path | None, ToolResult | None]:
    """Locate a similarly-named file in the same directory or return a directory listing error."""
    parent = resolved_host_path.parent
    try:
        entries = list(parent.iterdir())
    except OSError:
        return None, None

    entry_names = [entry.name for entry in entries]
    file_names = [entry.name for entry in entries if entry.is_file()]
    lowered_names = {entry_name.lower(): entry_name for entry_name in file_names}
    matches = get_close_matches(
        resolved_host_path.name.lower(),
        list(lowered_names),
        n=1,
        cutoff=0.85,
    )
    if matches:
        return parent / lowered_names[matches[0]], None

    listing = "\n".join(f"- {name}" for name in entry_names)
    parent_display = scrub_host_path(str(parent), cwd, sandbox_enabled)
    error_message = f"未找到 {file_path}。所在目录 {parent_display} 的内容：\n{listing}"
    return (
        None,
        ToolResult(
            output=json.dumps({"error": error_message}, ensure_ascii=False),
            is_error=True,
        ),
    )


def prepend_read_fallback_notice(
    result: ToolResult,
    requested_file_path: str,
    actual_path: Path,
) -> ToolResult:
    notice = (
        f"⚠️ 未找到 {requested_file_path}，已自动改读名字最相似的 {actual_path.name}。"
    )
    result.output = f"{notice}\n{result.output}" if result.output else notice
    return result
