"""Resolve MCP Apps resources using saved server identity, then archive the card."""

from __future__ import annotations

import asyncio
import base64
import binascii
from dataclasses import dataclass
from email.message import Message
import hashlib
import json
from pathlib import Path
import re
from typing import Any, Callable
import uuid

from mcp.types import CallToolResult

from blade_agent.core.runtime.types import ToolCallContext

from .plugin_mcp_runtime import PluginMCPUnsupportedRuntimeError
from .mcp_visibility import tool_visible_to

MAX_APP_HTML_BYTES = 2 * 1024 * 1024
_SOURCE_ID = re.compile(r"[0-9a-f]{32}")
_REQUEST_ID = re.compile(r"[!-~]{1,512}")


def _wire_tool_result(result: dict[str, Any]) -> dict[str, Any]:
    # Python's default model_dump includes absent protocol fields as null;
    # the App SDK requires them omitted. Nested business nulls stay intact.
    return CallToolResult.model_validate(result).model_dump(
        mode="json", by_alias=True, exclude_none=True, exclude_unset=True,
    )


def ui_metadata(value: dict[str, Any]) -> dict[str, Any]:
    for key in ("_meta", "meta"):
        meta = value.get(key)
        if isinstance(meta, dict) and isinstance(meta.get("ui"), dict):
            ui = meta["ui"]
            if isinstance(ui.get("resourceUri") or ui.get("resourceURI"), str):
                return ui
    return {}


def _remove_ui(value: dict[str, Any]) -> None:
    for key in ("_meta", "meta"):
        meta = value.get(key)
        ui = meta.get("ui") if isinstance(meta, dict) else None
        if isinstance(ui, dict) and any(isinstance(ui.get(field), str) for field in ("resourceUri", "resourceURI", "resourceHTML")):
            meta.pop("ui")
            if not meta:
                value.pop(key)


def _resource_html(resource: dict[str, Any]) -> str:
    text = resource.get("text")
    if isinstance(text, str):
        encoded = text.encode("utf-8")
    elif isinstance(resource.get("blob"), str):
        blob = resource["blob"]
        if len(blob) > 4 * ((MAX_APP_HTML_BYTES + 2) // 3):
            raise ValueError("界面资源超过 2 MiB 上限")
        try:
            encoded = base64.b64decode(blob, validate=True)
            text = encoded.decode("utf-8")
        except (ValueError, binascii.Error) as exc:
            raise ValueError("界面资源不是有效的 UTF-8 HTML 文本") from exc
    else:
        raise ValueError("界面资源不存在或不是 HTML 文本")
    if len(encoded) > MAX_APP_HTML_BYTES:
        raise ValueError("界面资源超过 2 MiB 上限")
    return text


def app_visible_tool_names(state: dict[str, Any]) -> list[str]:
    """Sign the original server's App-visible tool set into an archive card."""
    tools = state.get("tools")
    if not isinstance(tools, list):
        return []
    names: set[str] = set()
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        name = tool.get("toolName")
        if not isinstance(name, str) or not name:
            continue
        if tool_visible_to(tool, "app"):
            names.add(name)
    return sorted(names)


class MCPAppResources:
    def __init__(
        self, *, mcp_runtime: Any,
        state_dir: Callable[[str], Path],
        mutate_state: Callable[[str, Callable[[], Any]], Any],
    ) -> None:
        self._mcp = mcp_runtime
        self._state_dir = state_dir
        self._mutate_state = mutate_state

    def _legacy_cli_source(self, session_id: str, command: str, receipt: dict[str, Any]):
        # Compatibility only: the plugin CLI runtime owns its direct-entry mapping.
        # Native session MCP tools never use command text for presentation.
        # Neither a URI nor an arbitrary command's JSON output selects a server.
        return self._mcp.legacy_cli_source_for_command(session_id, command, receipt["toolName"])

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

    async def enrich_bash_result(
        self, context: ToolCallContext, command: str, payload: dict[str, Any],
    ) -> None:
        try:
            result = json.loads(payload.get("output", ""))
        except (ValueError, TypeError):
            return
        if not isinstance(result, dict):
            return
        receipt = result.get("mcp2cliCall")
        valid_receipt = (
            isinstance(receipt, dict)
            and set(receipt) == {"toolName", "arguments"}
            and isinstance(receipt.get("toolName"), str)
            and bool(receipt["toolName"].strip())
            and isinstance(receipt.get("arguments"), dict)
        )
        if not valid_receipt:
            uri = ui_metadata(result).get("resourceUri") or ui_metadata(result).get("resourceURI")
            if isinstance(uri, str) and uri.startswith("ui://"):
                _remove_ui(result)
                payload["output"] = json.dumps(result, ensure_ascii=False)
                payload["mcp_app_error"] = "无法确认 MCP 调用来源，未读取界面资源"
            return
        # CLI receipts are transport bookkeeping, not model-visible content.
        result.pop("mcp2cliCall")
        payload["output"] = json.dumps(result, ensure_ascii=False)
        try:
            source = self._legacy_cli_source(context.session_id, command, receipt)
        except PluginMCPUnsupportedRuntimeError:
            # Daemon sessions must not read plugin resources at all; degrade any
            # ui:// claim instead of guessing a server. Zero daemon RPC happened.
            _remove_ui(result)
            payload["output"] = json.dumps(result, ensure_ascii=False)
            payload["mcp_app_error"] = "当前会话运行环境不支持 MCP 界面资源"
            return
        if source is None:
            uri = ui_metadata(result).get("resourceUri") or ui_metadata(result).get("resourceURI")
            if isinstance(uri, str) and uri.startswith("ui://"):
                _remove_ui(result)
                payload["output"] = json.dumps(result, ensure_ascii=False)
                payload["mcp_app_error"] = "无法确认 MCP 调用来源，未读取界面资源"
            return
        state, tool = source
        ui = ui_metadata(tool) or ui_metadata(result)
        uri = ui.get("resourceUri") or ui.get("resourceURI")
        if not isinstance(uri, str) or not uri.startswith("ui://"):
            return
        original_result = _wire_tool_result(result)
        if "_meta" not in original_result and isinstance(original_result.get("meta"), dict):
            original_result["_meta"] = original_result.pop("meta")
        _remove_ui(result)
        payload["output"] = json.dumps(result, ensure_ascii=False)
        if not context.tool_call_id or not isinstance(receipt.get("arguments"), dict):
            payload["mcp_app_error"] = "MCP 调用缺少可验证的参数或调用标识"
            return
        if payload.get("timed_out") or payload.get("truncated"):
            payload["mcp_app_error"] = "MCP 工具输出不完整，未读取界面资源"
            return
        try:
            response = await asyncio.wait_for(
                self._mcp.read_resource(context.session_id, state["alias"], uri), timeout=80,
            )
            contents = response.get("contents", []) if isinstance(response, dict) else []
            resource = next((item for item in contents if isinstance(item, dict) and item.get("uri") == uri), None)
            if resource is None:
                raise ValueError("界面资源不存在或不是 HTML 文本")
            mime_type = resource.get("mimeType", "")
            media = Message()
            media["content-type"] = mime_type if isinstance(mime_type, str) else ""
            if media.get_content_type() != "text/html" or media.get_param("profile") != "mcp-app":
                raise ValueError("界面资源类型不是 MCP App HTML")
            html = _resource_html(resource)
            meta = resource.get("_meta", resource.get("meta", {}))
            meta = meta if isinstance(meta, dict) else {}
            app = {
                "sourceId": uuid.uuid4().hex, "resourceUri": uri,
                "mimeType": mime_type, "resourceMeta": meta,
                "toolInput": receipt["arguments"], "toolResult": original_result,
            }
            card = {
                **app, "html": html, "serverAlias": state["alias"],
                "plugin": state["plugin"], "toolName": receipt["toolName"],
                "appToolNames": app_visible_tool_names(state),
                "toolCallId": context.tool_call_id, "loopName": context.loop_name,
            }
            await asyncio.to_thread(self._save, context.session_id, card)
            payload["_meta"] = {"ui": {
                "resourceHTML": html, "mcpApp": app,
                "target": "inline", "height": 320,
                "title": tool.get("title") or state["plugin"],
            }}
        except asyncio.CancelledError:
            raise
        except ValueError as exc:
            # Only errors created above are displayed; runtime errors may contain
            # protocol data and are handled by the fixed generic fallback below.
            allowed = {"界面资源不存在或不是 HTML 文本", "界面资源类型不是 MCP App HTML",
                       "界面资源不是有效的 UTF-8 HTML 文本", "界面资源超过 2 MiB 上限"}
            payload["mcp_app_error"] = str(exc) if str(exc) in allowed else "MCP 界面读取失败，普通工具结果已保留"
        except Exception:
            payload["mcp_app_error"] = "MCP 界面读取失败，普通工具结果已保留"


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
        await asyncio.to_thread(self._mcp.snapshot, session_id)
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
