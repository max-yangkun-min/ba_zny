"""Durable per-card model-context state submitted by MCP Apps.

An MCP App may update the model context for the card it owns. The update only
persists state: it never appends chat history, calls a tool or starts an agent
turn. The next new logical run reads the latest version through a Context
contribution; the run that was already active keeps its frozen snapshot.

Identity is always the authoritative ``source_id`` resolved from the session's
archived card, never anything the App reports about itself.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# One card's model context is a small note, not a document upload.
MAX_CONTEXT_BYTES = 64 * 1024
MAX_SOURCES = 64
_SOURCE_ID = re.compile(r"[0-9a-f]{32}")
_REQUEST_ID = re.compile(r"[!-~]{1,512}")


class MCPAppContextError(ValueError):
    """Safe, user-visible rejection for a context update."""


class MCPAppContextConflict(MCPAppContextError):
    """The caller's expected revision no longer matches the stored state."""


@dataclass(frozen=True, slots=True)
class MCPAppContextRecord:
    source_id: str
    revision: str
    content: str
    plugin: str | None
    server_alias: str | None


def _canonical(value: Any) -> str:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )


def context_revision(source_id: str, content: str) -> str:
    digest = hashlib.sha256(
        _canonical({"source_id": source_id, "content": content}).encode("utf-8")
    ).hexdigest()
    return f"sha256:{digest}"


class MCPAppContextStore:
    def __init__(
        self,
        *,
        state_dir: Callable[[str], Path],
        mutate_state: Callable[[str, Callable[[], Any]], Any],
        card: Callable[[str, str], dict[str, Any]],
    ) -> None:
        self._state_dir = state_dir
        self._mutate_state = mutate_state
        self._card = card

    def _record_path(self, session_id: str, source_id: str) -> Path:
        return self._state_dir(session_id) / f"{source_id}.json"

    def _request_path(self, session_id: str, source_id: str, request_id: str) -> Path:
        key = hashlib.sha256(
            f"{source_id}\0{request_id}".encode("utf-8")
        ).hexdigest()
        return self._state_dir(session_id) / "requests" / f"{key}.json"

    @staticmethod
    def _validate_source_id(source_id: str) -> None:
        if not _SOURCE_ID.fullmatch(source_id):
            raise MCPAppContextError("卡片来源无效")

    @staticmethod
    def _validate_request_id(request_id: str) -> None:
        if not _REQUEST_ID.fullmatch(request_id):
            raise MCPAppContextError("应用请求标识无效")

    def _read_record(
        self, session_id: str, source_id: str
    ) -> MCPAppContextRecord | None:
        try:
            value = json.loads(
                self._record_path(session_id, source_id).read_text("utf-8")
            )
        except (OSError, ValueError):
            return None
        if not isinstance(value, dict) or value.get("sourceId") != source_id:
            return None
        content = value.get("content")
        revision = value.get("revision")
        if not isinstance(content, str) or not isinstance(revision, str):
            return None
        plugin = value.get("plugin")
        server_alias = value.get("serverAlias")
        return MCPAppContextRecord(
            source_id=source_id,
            revision=revision,
            content=content,
            plugin=plugin if isinstance(plugin, str) else None,
            server_alias=server_alias if isinstance(server_alias, str) else None,
        )

    def get(self, session_id: str, source_id: str) -> MCPAppContextRecord | None:
        self._validate_source_id(source_id)
        return self._read_record(session_id, source_id)

    def snapshot(self, session_id: str) -> str:
        """Stable aggregated full state for every card with saved context."""
        records = self._all_records(session_id)
        if not records:
            return ""
        blocks: list[str] = []
        for record in records:
            attributes = [f'card="{record.source_id}"']
            if record.plugin:
                attributes.append(f'plugin="{record.plugin}"')
            if record.server_alias:
                attributes.append(f'server="{record.server_alias}"')
            blocks.append(
                "<application-context source=\"mcp-app\" "
                + " ".join(attributes)
                + ">\n"
                + record.content
                + "\n</application-context>"
            )
        return "\n\n".join(blocks)

    def _all_records(self, session_id: str) -> list[MCPAppContextRecord]:
        directory = self._state_dir(session_id)
        try:
            names = sorted(path.stem for path in directory.glob("*.json"))
        except OSError:
            return []
        records = []
        for name in names:
            record = self._read_record(session_id, name)
            if record is not None:
                records.append(record)
        return sorted(records, key=lambda item: item.source_id)

    def update(
        self,
        session_id: str,
        *,
        source_id: str,
        request_id: str,
        expected_revision: str | None,
        content: str,
    ) -> MCPAppContextRecord:
        self._validate_source_id(source_id)
        self._validate_request_id(request_id)
        if not isinstance(content, str) or not content.strip():
            raise MCPAppContextError("应用上下文内容为空")
        encoded = content.encode("utf-8")
        if len(encoded) > MAX_CONTEXT_BYTES:
            raise MCPAppContextError("应用上下文内容过大")
        # The archived card is the only authority for which plugin/server this
        # source_id belongs to. A missing/foreign card is a client error, never
        # a server failure.
        try:
            card = self._card(session_id, source_id)
        except MCPAppContextError:
            raise
        except ValueError as exc:
            raise MCPAppContextError("卡片不属于当前会话或未留档") from exc
        payload_hash = hashlib.sha256(_canonical({"content": content}).encode()).hexdigest()
        revision = context_revision(source_id, content)

        def write() -> MCPAppContextRecord:
            request_path = self._request_path(session_id, source_id, request_id)
            existing = self._read_request(request_path)
            if existing is not None:
                if existing.get("payloadHash") != payload_hash:
                    raise MCPAppContextError("应用请求标识冲突")
                record = self._read_record(session_id, source_id)
                if record is None:
                    raise MCPAppContextError("应用请求标识冲突")
                return record
            current = self._read_record(session_id, source_id)
            current_revision = current.revision if current is not None else None
            if (expected_revision or None) != current_revision:
                raise MCPAppContextConflict("应用上下文已被更新，请重新读取后提交")
            if current is None and len(self._all_records(session_id)) >= MAX_SOURCES:
                raise MCPAppContextError("应用上下文来源数量已达上限")
            record = MCPAppContextRecord(
                source_id=source_id,
                revision=revision,
                content=content,
                plugin=card.get("plugin") if isinstance(card.get("plugin"), str) else None,
                server_alias=(
                    card.get("serverAlias")
                    if isinstance(card.get("serverAlias"), str)
                    else None
                ),
            )
            directory = self._state_dir(session_id)
            directory.mkdir(parents=True, exist_ok=True)
            request_path.parent.mkdir(parents=True, exist_ok=True)
            self._write_json(
                self._record_path(session_id, source_id),
                {
                    "sourceId": source_id,
                    "revision": revision,
                    "content": content,
                    "plugin": record.plugin,
                    "serverAlias": record.server_alias,
                },
            )
            self._write_json(
                request_path,
                {
                    "sourceId": source_id,
                    "requestId": request_id,
                    "payloadHash": payload_hash,
                    "revision": revision,
                },
            )
            return record

        return self._mutate_state(session_id, write)

    @staticmethod
    def _read_request(path: Path) -> dict[str, Any] | None:
        try:
            value = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            return None
        return value if isinstance(value, dict) else None

    @staticmethod
    def _write_json(path: Path, payload: dict[str, Any]) -> None:
        temporary = path.with_suffix(".tmp")
        temporary.write_text(_canonical(payload), "utf-8")
        temporary.replace(path)
