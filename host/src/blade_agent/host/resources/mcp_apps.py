"""Resolve MCP Apps resources using saved server identity, then archive the card."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
from typing import Any, Callable

from mcp.types import CallToolResult


_SOURCE_ID = re.compile(r"[0-9a-f]{32}")
_REQUEST_ID = re.compile(r"[!-~]{1,512}")


def _wire_tool_result(result: dict[str, Any]) -> dict[str, Any]:
    # Python's default model_dump includes absent protocol fields as null;
    # the App SDK requires them omitted. Nested business nulls stay intact.
    return CallToolResult.model_validate(result).model_dump(
        mode="json", by_alias=True, exclude_none=True, exclude_unset=True,
    )


class MCPAppResources:
    def __init__(
        self, *, mcp_runtime: Any,
        state_dir: Callable[[str], Path],
        mutate_state: Callable[[str, Callable[[], Any]], Any],
    ) -> None:
        self._mcp = mcp_runtime
        self._state_dir = state_dir
        self._mutate_state = mutate_state

    def _save(self, session_id: str, card: dict[str, Any]) -> None:
        def write():
            directory = self._state_dir(session_id)
            directory.mkdir(parents=True, exist_ok=True)
            target = directory / (card["sourceId"] + ".json")
            temporary = target.with_suffix(".tmp")
            temporary.write_text(json.dumps(card, ensure_ascii=False), "utf-8")
            temporary.replace(target)
        self._mutate_state(session_id, write)

    def card(self, session_id: str, source_id: str) -> dict[str, Any]:
        if not _SOURCE_ID.fullmatch(source_id):
            raise ValueError("卡片来源无效")
        try:
            value = json.loads((self._state_dir(session_id) / f"{source_id}.json").read_text("utf-8"))
        except (OSError, ValueError) as exc:
            raise ValueError("卡片不属于当前会话或未留档") from exc
        if not isinstance(value, dict) or value.get("sourceId") != source_id:
            raise ValueError("卡片来源无效")
        return value


class MCPAppCallbackError(ValueError):
    """A safe, user-visible rejection before an archived App call is started."""


@dataclass(frozen=True, slots=True)
class MCPAppCallResult:
    response: dict[str, Any]
    replayed: bool = False


class MCPAppToolCalls:
    """Call only the tool capability saved with an archived MCP App card.

    Authentication and session ownership belong to the Server route that calls
    this service. This class deliberately has no alias, command or URL input:
    ``source_id`` is resolved from the session-local archive before every call.
    A request is claimed durably before invoking MCP, so a refresh or a retry
    cannot silently replay an action whose completion is unknown.
    """

    def __init__(
        self, *, mcp_runtime: Any,
        state_dir: Callable[[str], Path],
        mutate_state: Callable[[str, Callable[[], Any]], Any],
    ) -> None:
        self._mcp = mcp_runtime
        self._state_dir = state_dir
        self._mutate_state = mutate_state

    @staticmethod
    def _validate_request_id(request_id: str) -> None:
        if not _REQUEST_ID.fullmatch(request_id):
            raise MCPAppCallbackError("应用请求标识无效")

    @staticmethod
    def _error(message: str) -> dict[str, Any]:
        return {"isError": True, "content": [{"type": "text", "text": message}]}

    def _card(self, session_id: str, source_id: str) -> dict[str, Any]:
        if not _SOURCE_ID.fullmatch(source_id):
            raise MCPAppCallbackError("卡片来源无效")
        try:
            card = json.loads(
                (self._state_dir(session_id) / f"{source_id}.json").read_text("utf-8")
            )
        except (OSError, ValueError) as exc:
            raise MCPAppCallbackError("卡片不属于当前会话或未留档") from exc
        if not isinstance(card, dict) or card.get("sourceId") != source_id:
            raise MCPAppCallbackError("卡片来源无效")
        alias = card.get("serverAlias")
        allowed_names = card.get("appToolNames")
        if (
            not isinstance(alias, str)
            or not alias
            or not isinstance(allowed_names, list)
            or not all(isinstance(name, str) and name for name in allowed_names)
        ):
            raise MCPAppCallbackError("卡片缺少可调用的 MCP 来源")
        return card

    def _request_path(self, session_id: str, source_id: str, request_id: str) -> Path:
        digest = hashlib.sha256(f"{source_id}\0{request_id}".encode()).hexdigest()
        return self._state_dir(session_id) / "requests" / f"{digest}.json"

    def restore(self, session_id: str, source_id: str) -> dict[str, Any]:
        card = self._card(session_id, source_id)
        restored = {
            key: card[key] for key in (
                "sourceId", "html", "resourceUri", "mimeType", "resourceMeta",
                "toolInput", "toolResult", "plugin",
            )
        }
        request_id = card.get("lastRequestId")
        if isinstance(request_id, str):
            try:
                record = json.loads(self._request_path(session_id, source_id, request_id).read_text("utf-8"))
            except (OSError, ValueError) as exc:
                raise MCPAppCallbackError("应用请求留档不可用，平台不会自动重放") from exc
            if not isinstance(record, dict) or record.get("sourceId") != source_id or record.get("requestId") != request_id:
                raise MCPAppCallbackError("应用请求留档无效，平台不会自动重放")
            restored["toolInput"] = record["arguments"]
            restored["toolResult"] = record.get("response") or self._error("应用请求完成状态未知，平台不会自动重放")
        restored["toolResult"] = _wire_tool_result(restored["toolResult"])
        if restored["toolResult"].get("isError") is True:
            restored["previousToolInput"] = card.get("lastSuccessfulInput", card["toolInput"])
            restored["previousToolResult"] = _wire_tool_result(card.get("lastSuccessfulResult", card["toolResult"]))
        return restored

    @staticmethod
    def _write_json(path: Path, value: dict[str, Any]) -> None:
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(value, ensure_ascii=False), "utf-8")
        temporary.replace(path)

    def _claim(
        self, session_id: str, source_id: str, request_id: str, tool_name: str,
        arguments: dict[str, Any],
    ) -> tuple[dict[str, Any], bool]:
        def claim() -> tuple[dict[str, Any], bool]:
            path = self._request_path(session_id, source_id, request_id)
            try:
                existing = json.loads(path.read_text("utf-8"))
            except FileNotFoundError:
                existing = None
            except (OSError, ValueError) as exc:
                raise MCPAppCallbackError("应用请求留档不可用") from exc
            if isinstance(existing, dict):
                if (
                    existing.get("sourceId") != source_id
                    or existing.get("requestId") != request_id
                    or existing.get("toolName") != tool_name
                    or existing.get("arguments") != arguments
                ):
                    raise MCPAppCallbackError("应用请求标识冲突")
                return existing, False
            path.parent.mkdir(parents=True, exist_ok=True)
            record = {
                "sourceId": source_id,
                "requestId": request_id,
                "toolName": tool_name,
                "arguments": arguments,
                "state": "pending",
                "started": True,
            }
            self._write_json(path, record)
            card_path = self._state_dir(session_id) / f"{source_id}.json"
            card = self._card(session_id, source_id)
            card["lastRequestId"] = request_id
            self._write_json(card_path, card)
            return record, True

        return self._mutate_state(session_id, claim)

    def _finish(
        self,
        session_id: str,
        source_id: str,
        request_id: str,
        tool_name: str,
        *,
        state: str,
        response: dict[str, Any] | None = None,
    ) -> None:
        def finish() -> None:
            path = self._request_path(session_id, source_id, request_id)
            try:
                record = json.loads(path.read_text("utf-8"))
            except (OSError, ValueError) as exc:
                raise MCPAppCallbackError("应用请求留档不可用") from exc
            if (
                not isinstance(record, dict)
                or record.get("sourceId") != source_id
                or record.get("requestId") != request_id
                or record.get("toolName") != tool_name
                or record.get("state") != "pending"
            ):
                raise MCPAppCallbackError("应用请求状态冲突")
            record["state"] = state
            if response is not None:
                record["response"] = response
            self._write_json(path, record)
            if response is not None and response.get("isError") is not True:
                card = self._card(session_id, source_id)
                if card.get("lastRequestId") == request_id:
                    card["lastSuccessfulInput"] = record["arguments"]
                    card["lastSuccessfulResult"] = response
                    self._write_json(self._state_dir(session_id) / f"{source_id}.json", card)

        self._mutate_state(session_id, finish)

    async def call_tool(
        self,
        session_id: str,
        *,
        source_id: str,
        request_id: str,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> MCPAppCallResult:
        self._validate_request_id(request_id)
        if not isinstance(tool_name, str) or not tool_name or not isinstance(arguments, dict):
            raise MCPAppCallbackError("应用工具请求无效")
        card = await asyncio.to_thread(self._card, session_id, source_id)
        # Reject an unsupported current runtime before claiming an App action.
        await self._mcp.check(session_id, card["serverAlias"])
        allowed_tool_names = card["appToolNames"]
        if tool_name not in allowed_tool_names:
            raise MCPAppCallbackError("该卡片无权调用此工具")
        record, claimed = await asyncio.to_thread(
            self._claim, session_id, source_id, request_id, tool_name, arguments,
        )
        state = record.get("state")
        response = record.get("response")
        if state == "completed" and isinstance(response, dict):
            return MCPAppCallResult(response=response, replayed=True)
        if state == "pending":
            # A second concurrent delivery must not become a second side effect.
            if not claimed:
                return MCPAppCallResult(self._error("应用请求正在处理，请勿重复提交"), replayed=True)
        elif state == "unknown":
            return MCPAppCallResult(self._error("应用请求完成状态未知，平台不会自动重放"), replayed=True)
        else:
            raise MCPAppCallbackError("应用请求留档无效")

        # A process crash after the atomic claim is kept as unknown rather than
        # calling an action a second time on refresh.
        try:
            result = await self._mcp.call_tool(
                session_id, card["serverAlias"], tool_name, arguments,
            )
            if not isinstance(result, dict):
                raise ValueError("MCP 工具返回无效")
            receipt = result.get("mcp2cliCall")
            if isinstance(receipt, dict) and set(receipt) == {"toolName", "arguments"}:
                result.pop("mcp2cliCall")
            result = _wire_tool_result(result)
        except asyncio.CancelledError:
            await asyncio.shield(asyncio.to_thread(
                self._finish, session_id, source_id, request_id, tool_name, state="unknown",
            ))
            raise
        except Exception:
            await asyncio.to_thread(
                self._finish, session_id, source_id, request_id, tool_name, state="unknown",
            )
            return MCPAppCallResult(self._error("MCP 调用未确认完成，平台不会自动重放"))
        await asyncio.to_thread(
            self._finish, session_id, source_id, request_id, tool_name,
            state="completed", response=result,
        )
        return MCPAppCallResult(response=result)
