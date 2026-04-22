from __future__ import annotations

import json
import secrets
import shutil
from pathlib import Path
from typing import Any

from .types import ArchivedFile, ArchiveTransaction

ARCHIVE_THRESHOLD_BYTES = 2 * 1024


class Archiver:
    def __init__(self, session_dir: Path, *, artifacts_root: Path | None = None) -> None:
        self._session_dir = Path(session_dir)
        self._archive_root = (
            Path(artifacts_root)
            if artifacts_root is not None
            else self._session_dir / "archive"
        )
        self._stable_filenames = artifacts_root is not None
        if artifacts_root is not None:
            self._relative_root = Path(".agent") / "artifacts"
        else:
            self._relative_root = Path("archive")

    @property
    def session_dir(self) -> Path:
        return self._session_dir

    def plan(self, messages: list[dict[str, Any]], compaction_id: str) -> list[ArchivedFile]:
        files: list[ArchivedFile] = []
        used_filenames: set[str] = set()
        tool_name_by_call_id = _build_tool_name_map(messages)
        for message in messages:
            payload = _archive_payload(message, tool_name_by_call_id)
            if payload is None:
                continue
            call_id = _resolve_archived_call_id(message)
            tool_name = _sanitize_tool_name(_resolve_archived_tool_name(message, tool_name_by_call_id))
            filename = _build_archive_filename(
                call_id if self._stable_filenames else tool_name,
                used_filenames,
                include_nonce=not self._stable_filenames,
            )
            files.append(
                ArchivedFile(
                    tool_name=tool_name,
                    filename=filename,
                    relative_path=str(self._relative_root / compaction_id / filename),
                    size_bytes=len(payload.encode("utf-8")),
                )
            )
        return files

    def write(
        self,
        plan: list[ArchivedFile],
        messages: list[dict[str, Any]],
        compaction_id: str,
    ) -> ArchiveTransaction:
        temp_dir = self._archive_root / f".tmp-{compaction_id}"
        final_dir = self._archive_root / compaction_id
        txn = ArchiveTransaction(compaction_id=compaction_id, temp_dir=temp_dir, final_dir=final_dir)
        if temp_dir.exists():
            shutil.rmtree(temp_dir)
        temp_dir.mkdir(parents=True, exist_ok=True)
        try:
            for archived_file, message in zip(plan, _iter_archived_messages(messages), strict=False):
                path = temp_dir / archived_file.filename
                path.write_text(
                    json.dumps(
                        {
                            "entry_id": message.get("_entry_id"),
                            "tool_call_id": message.get("tool_call_id"),
                            "tool_name": archived_file.tool_name,
                            "content": message.get("content"),
                        },
                        ensure_ascii=False,
                        indent=2,
                    ),
                    encoding="utf-8",
                )
                txn.written_paths.append(path)
        except BaseException:
            self.rollback(txn)
            raise
        return txn

    def commit(self, txn: ArchiveTransaction) -> None:
        if txn.committed:
            return
        txn.final_dir.parent.mkdir(parents=True, exist_ok=True)
        txn.temp_dir.replace(txn.final_dir)
        txn.committed = True

    def rollback(self, txn: ArchiveTransaction) -> None:
        target = txn.final_dir if txn.committed else txn.temp_dir
        shutil.rmtree(target, ignore_errors=True)
        if txn.committed:
            shutil.rmtree(txn.temp_dir, ignore_errors=True)

    def build_archive_listing(self, archived_files: list[ArchivedFile]) -> str:
        if not archived_files:
            return ""
        return "\n".join(
            f"- `{archived_file.relative_path}` ({archived_file.tool_name}, {archived_file.size_bytes} bytes)"
            for archived_file in archived_files
        )


def _iter_archived_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    tool_name_by_call_id = _build_tool_name_map(messages)
    return [
        message
        for message in messages
        if _archive_payload(message, tool_name_by_call_id) is not None
    ]


def _archive_payload(
    message: dict[str, Any],
    tool_name_by_call_id: dict[str, str] | None = None,
) -> str | None:
    """
    仅归档 RunSkillTool 的大型结果（> 2KB）。RunSkillTool 返回的是 skill 工具链的业务执行
    结果（高价值、无法再次复现），值得持久化。其他工具（Read / Bash / GetSkillContent 等）
    要么可重试（再读一次文件），要么是静态内容（skill 定义），不归档。
    """
    if message.get("role") != "tool":
        return None
    if tool_name_by_call_id is not None:
        call_id = message.get("tool_call_id")
        outer = tool_name_by_call_id.get(call_id) if isinstance(call_id, str) else None
        if outer != "RunSkillTool":
            return None
    payload = json.dumps(message.get("content"), ensure_ascii=False)
    if len(payload.encode("utf-8")) <= ARCHIVE_THRESHOLD_BYTES:
        return None
    return payload


def _build_tool_name_map(messages: list[dict[str, Any]]) -> dict[str, str]:
    """反向索引：tool_call_id → 真实工具名（取自 assistant.tool_calls[].function.name）。"""
    mapping: dict[str, str] = {}
    for message in messages:
        if message.get("role") != "assistant":
            continue
        tool_calls = message.get("tool_calls") or []
        if not isinstance(tool_calls, list):
            continue
        for call in tool_calls:
            if not isinstance(call, dict):
                continue
            call_id = call.get("id")
            function = call.get("function")
            if not isinstance(call_id, str) or not isinstance(function, dict):
                continue
            name = function.get("name")
            if isinstance(name, str) and name:
                mapping[call_id] = name
    return mapping


def _resolve_archived_tool_name(
    message: dict[str, Any],
    tool_name_by_call_id: dict[str, str],
) -> str:
    """
    给定 tool message，解析其对应的工具名：
    - 优先：从 assistant.tool_calls 按 tool_call_id 反查 function.name
    - 次选：message 自带的 name 字段（部分适配层会加）
    - RunSkillTool：content 是 JSON，尝试提取内部 tool_name 字段（业务工具名）
    """
    call_id = message.get("tool_call_id")
    outer = tool_name_by_call_id.get(call_id) if isinstance(call_id, str) else None
    if outer is None:
        fallback = message.get("name")
        if isinstance(fallback, str) and fallback:
            outer = fallback
    if outer == "RunSkillTool":
        content = message.get("content")
        inner = _extract_inner_tool_name(content)
        if inner:
            return inner
        return "RunSkillTool"
    return outer or "tool"


def _extract_inner_tool_name(content: Any) -> str | None:
    """RunSkillTool 的 content 结构通常是 JSON 字符串，含 tool_name 字段。"""
    if isinstance(content, dict):
        name = content.get("tool_name")
        return name if isinstance(name, str) and name else None
    if isinstance(content, str):
        try:
            parsed = json.loads(content)
        except (ValueError, TypeError):
            return None
        if isinstance(parsed, dict):
            name = parsed.get("tool_name")
            return name if isinstance(name, str) and name else None
    return None


def _resolve_archived_call_id(message: dict[str, Any]) -> str:
    call_id = message.get("tool_call_id")
    if isinstance(call_id, str) and call_id:
        return call_id
    entry_id = message.get("_entry_id")
    if isinstance(entry_id, str) and entry_id:
        return entry_id
    return "tool-call"


def _sanitize_tool_name(tool_name: str) -> str:
    cleaned = "".join(char if char.isalnum() or char in {"-", "_"} else "-" for char in tool_name)
    return cleaned.strip("-_") or "tool"


def _sanitize_archive_stem(raw_value: str) -> str:
    cleaned = "".join(char if char.isalnum() or char in {"-", "_"} else "-" for char in raw_value)
    return cleaned.strip("-_") or "tool-call"


def _build_archive_filename(
    raw_name: str,
    used_filenames: set[str],
    *,
    include_nonce: bool,
) -> str:
    base_name = _sanitize_archive_stem(raw_name)
    if include_nonce:
        base_name = f"{base_name}-{secrets.token_hex(3)}"
    filename = f"{base_name}.json"
    suffix = 2
    while filename in used_filenames:
        filename = f"{base_name}-{suffix}.json"
        suffix += 1
    used_filenames.add(filename)
    return filename
