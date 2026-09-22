"""纯 WebSocket /ws/daemon 端点 — daemon 连接处理。

daemon 通过密钥鉴权，上报 machine_id 自动注册/更新实例。
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any
from collections import defaultdict

from starlette.websockets import WebSocket, WebSocketDisconnect

from blade_agent.core.events import Event

from .daemon_store import DaemonStore, run_daemon_store_write
from .daemon_registry import DaemonRegistry
from .deps import get_session_runtime_index, get_socketio_server

logger = logging.getLogger(__name__)

_native_turn_events: dict[str, asyncio.Event] = {}
_native_text_buffers: dict[str, list[str]] = defaultdict(list)
_native_thinking_buffers: dict[str, list[str]] = defaultdict(list)
_native_content_item_buffers: dict[tuple[str, str], list[str]] = defaultdict(list)
_native_thinking_item_buffers: dict[tuple[str, str], list[str]] = defaultdict(list)
_native_content_items: dict[str, list[dict[str, Any]]] = defaultdict(list)
_native_tool_call_payloads: dict[tuple[str, str], dict[str, Any]] = {}
_native_tool_result_buffers: dict[tuple[str, str], list[str]] = defaultdict(list)
_native_turn_status: dict[str, str] = {}
_native_pending_requests: dict[str, dict[str, Any]] = {}
_native_turn_generations: dict[str, int] = {}


def prepare_native_turn(session_id: str, runtime_generation: int | None = None) -> asyncio.Event:
    event = asyncio.Event()
    _native_turn_events[session_id] = event
    _native_text_buffers[session_id] = []
    _native_thinking_buffers[session_id] = []
    for key in [key for key in _native_content_item_buffers if key[0] == session_id]:
        _native_content_item_buffers.pop(key, None)
    for key in [key for key in _native_thinking_item_buffers if key[0] == session_id]:
        _native_thinking_item_buffers.pop(key, None)
    _native_content_items[session_id] = []
    for key in [key for key in _native_tool_call_payloads if key[0] == session_id]:
        _native_tool_call_payloads.pop(key, None)
    _native_turn_status[session_id] = "running"
    if runtime_generation is None:
        _native_turn_generations.pop(session_id, None)
    else:
        _native_turn_generations[session_id] = runtime_generation
    return event


def native_text(session_id: str) -> str:
    _native_turn_events.pop(session_id, None)
    return "".join(_native_text_buffers.pop(session_id, []))


def native_content_items(session_id: str) -> list[dict[str, Any]]:
    return _native_content_items.pop(session_id, [])


def native_thinking(session_id: str) -> str:
    return "".join(_native_thinking_buffers.pop(session_id, []))


def native_turn_status(session_id: str) -> str:
    return _native_turn_status.pop(session_id, "completed")


def native_pending_request(session_id: str) -> dict[str, Any] | None:
    return _native_pending_requests.get(session_id)


def invalidate_native_pending_request(
    session_id: str, max_runtime_generation: int | None = None
) -> None:
    """Interrupt every native turn bound to a process that was fenced off."""
    pending = _native_pending_requests.get(session_id)
    pending_generation = pending.get("runtime_generation") if pending else None
    if (
        max_runtime_generation is None
        or not isinstance(pending_generation, int)
        or pending_generation <= max_runtime_generation
    ):
        _native_pending_requests.pop(session_id, None)
    turn_generation = _native_turn_generations.get(session_id)
    if (
        max_runtime_generation is not None
        and turn_generation is not None
        and turn_generation > max_runtime_generation
    ):
        return
    _native_turn_status[session_id] = "interrupted"
    if done := _native_turn_events.get(session_id):
        done.set()


def _as_dict(value: Any) -> dict[str, Any]:
    """Return ``value`` when it is a dict, otherwise an empty dict."""
    return value if isinstance(value, dict) else {}


def _native_request_detail(value: Any, *, limit: int = 240) -> str:
    """Extract a user-readable detail from a provider approval request."""
    preferred_keys = (
        "question", "message", "reason", "prompt", "description", "detail",
        "command", "path", "cwd", "title", "name", "server", "tool",
    )
    if isinstance(value, str) and value.strip():
        return value.strip()[:limit]
    if isinstance(value, dict):
        for key in preferred_keys:
            candidate = value.get(key)
            if isinstance(candidate, str) and candidate.strip():
                return candidate.strip()[:limit]
        for candidate in value.values():
            detail = _native_request_detail(candidate, limit=limit)
            if detail:
                return detail
    elif isinstance(value, list):
        for candidate in value:
            detail = _native_request_detail(candidate, limit=limit)
            if detail:
                return detail
    return ""


def _native_request_question(method: str, params: dict[str, Any], provider_name: str = "Codex") -> tuple[str, str]:
    """Map a provider request to a concrete question and supporting detail."""
    item = _as_dict(params.get("item"))
    method_lower = method.lower()
    if "commandexecution" in method_lower:
        question = f"{provider_name} 请求批准执行命令"
        detail = str(item.get("command") or params.get("command") or "").strip()
    elif "filechange" in method_lower:
        question = f"{provider_name} 请求批准修改文件"
        detail = str(item.get("path") or params.get("path") or "").strip()
        if not detail:
            changes = item.get("changes") or params.get("changes")
            if isinstance(changes, list):
                paths = [
                    str(change.get("path"))
                    for change in changes
                    if isinstance(change, dict) and change.get("path")
                ]
                detail = ", ".join(paths[:5])
    elif "mcp" in method_lower or "elicitation" in method_lower:
        question = f"{provider_name} 请求 MCP 服务提供信息"
        detail = _native_request_detail(item) or _native_request_detail(params)
    elif "permission" in method_lower or "approval" in method_lower:
        question = f"{provider_name} 请求批准一项权限"
        detail = _native_request_detail(item) or _native_request_detail(params)
    else:
        question = f"{provider_name} 请求处理一项外部请求"
        detail = _native_request_detail(item) or _native_request_detail(params)
    return question, detail


def _native_file_change_detail(item: dict[str, Any]) -> str:
    paths: list[str] = []
    changes = item.get("changes")
    if isinstance(changes, list):
        for change in changes:
            if isinstance(change, dict) and change.get("path"):
                path = str(change["path"])
                if path not in paths:
                    paths.append(path)
    path = item.get("path")
    if isinstance(path, str) and path and path not in paths:
        paths.append(path)
    return ", ".join(paths[:5])


async def respond_native_request(
    *, session_id: str, daemon_id: str, answer: dict[str, Any] | None
) -> None:
    pending = _native_pending_requests.get(session_id)
    if pending is None:
        raise RuntimeError("Native 智能体当前没有等待回答的问题")
    selections = answer.get("selections") if isinstance(answer, dict) else None
    allowed = False
    session_allowed = False
    if isinstance(selections, dict):
        for raw_indexes in selections.values():
            indexes = raw_indexes if isinstance(raw_indexes, list) else [raw_indexes]
            if any(index == 0 or str(index) == "0" for index in indexes):
                allowed = True
                break
            if any(index == 1 or str(index) == "1" for index in indexes):
                allowed = True
                session_allowed = True
                break
    result: dict[str, Any]
    if "requestApproval" in str(pending.get("method")):
        decision = "acceptForSession" if session_allowed else ("accept" if allowed else "decline")
        result = {"decision": decision}
    else:
        result = {
            "action": "accept" if allowed else "decline",
            "content": (answer or {}).get("custom") if allowed else None,
        }
    from .deps import get_daemon_registry, get_session_runtime_index

    binding = get_session_runtime_index().get_including_closed(session_id)
    if (
        binding is None
        or binding.runtime_state != "active"
        or binding.daemon_id != daemon_id
    ):
        raise RuntimeError("会话正在关闭或运行来源已变化")

    response = await get_daemon_registry().send_request(
        daemon_id,
        "native_respond",
        {
            "session_id": session_id,
            "runtime_session_id": session_id,
            "runtime_generation": binding.runtime_generation,
            "request_id": pending["request_id"],
            "result": result,
        },
        timeout=10,
    )
    if not response.get("ok"):
        raise RuntimeError(str(response.get("error") or "Native 智能体回答发送失败"))
    _native_pending_requests.pop(session_id, None)

HEARTBEAT_INTERVAL = 30


async def daemon_websocket_handler(
    websocket: WebSocket,
    daemon_registry: DaemonRegistry,
    daemon_store: DaemonStore,
) -> None:
    key = websocket.query_params.get("key", "")
    workspace = websocket.query_params.get("workspace")
    hostname = websocket.query_params.get("hostname")
    blade_home = websocket.query_params.get("blade_home")
    machine_id = websocket.query_params.get("machine_id", "")
    user_home = websocket.query_params.get("user_home")
    api_url = websocket.query_params.get("api_url")
    daemon_os = websocket.query_params.get("os")
    daemon_arch = websocket.query_params.get("arch")
    daemon_version = websocket.query_params.get("daemon_version")

    if not key:
        await websocket.close(code=4001, reason="missing key")
        return

    # Serialize only handshakes for the same machine; other loop tasks stay free.
    async with daemon_registry.handshake_lock(machine_id):
        result = await asyncio.to_thread(daemon_store.verify_key, key)
        if result is None:
            await websocket.close(code=4002, reason="invalid key")
            return

        user_id = result[0]

        if not machine_id:
            await websocket.close(code=4003, reason="missing machine_id")
            return

        await websocket.accept()

        # 自动 upsert 实例
        instance = await run_daemon_store_write(
            daemon_store.upsert_instance,
            user_id=user_id,
            machine_id=machine_id,
            hostname=hostname,
            os=daemon_os,
            arch=daemon_arch,
            blade_home=blade_home,
            workspace=workspace,
            daemon_version=daemon_version,
        )
        daemon_id = instance.id

        conn = daemon_registry.register(
            daemon_id=daemon_id,
            user_id=user_id,
            ws=websocket,
            workspace=workspace,
            hostname=hostname,
            blade_home=blade_home,
            user_home=user_home,
            api_url=api_url,
            daemon_version=daemon_version,
            allowed_paths=instance.allowed_paths,
        )

    await websocket.send_json({
        "type": "connected",
        "daemon_id": daemon_id,
        "user_id": user_id,
        "label": instance.label,
        "allowed_paths": conn.allowed_paths,
        "agent_runtimes": instance.agent_runtimes,
    })
    logger.info(
        "daemon connected: id=%s machine=%s user=%s hostname=%s",
        daemon_id, machine_id, user_id, hostname,
    )
    asyncio.create_task(
        _recover_daemon_task_runs(daemon_id),
        name=f"agent-board-daemon-recovery:{daemon_id}",
    )
    # 背景铺设 builtin 技能：RPC 响应靠下方接收循环派发，不能同步 await
    from .daemon_builtin_provision import provision_builtin_skills

    asyncio.create_task(
        provision_builtin_skills(daemon_id),
        name=f"daemon-builtin-provision:{daemon_id}",
    )

    heartbeat_task = asyncio.create_task(_heartbeat_loop(websocket, daemon_id))

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue

            msg_type = msg.get("type", "")

            if msg_type == "pong":
                daemon_registry.update_heartbeat(daemon_id)
                await run_daemon_store_write(daemon_store.touch_heartbeat, daemon_id)
            elif msg_type == "response":
                req_id = msg.get("id")
                if req_id:
                    conn.resolve_pending(req_id, msg)
            elif msg_type == "runtime_inventory":
                runtimes = msg.get("runtimes")
                if isinstance(runtimes, list):
                    await run_daemon_store_write(
                        daemon_store.sync_agent_runtimes, daemon_id, runtimes
                    )
            elif msg_type == "native_event":
                await _forward_native_event(msg, daemon_id=daemon_id)
            elif msg_type == "native_request":
                await _forward_native_request(msg, daemon_id=daemon_id)
            elif msg_type in {"terminal_output", "terminal_exit", "terminal_error"}:
                await daemon_registry.broadcast_terminal(
                    daemon_id,
                    str(msg.get("session_id") or ""),
                    msg,
                )
            elif msg_type in {"daemon:capture_frame", "daemon:capture_stopped"}:
                await _forward_capture_event(msg, daemon_id=daemon_id)
    except WebSocketDisconnect:
        pass
    except Exception:
        logger.warning("daemon connection error: id=%s", daemon_id, exc_info=True)
    finally:
        heartbeat_task.cancel()
        daemon_registry.unregister(daemon_id, conn_id=conn.conn_id)
        logger.info("daemon disconnected: id=%s user=%s", daemon_id, user_id)


async def _recover_daemon_task_runs(daemon_id: str) -> None:
    try:
        from .routes._agent_board_task_runs import recover_task_runs

        result = await recover_task_runs(daemon_id=daemon_id)
        logger.info(
            "daemon agent board recovery finished: daemon=%s "
            "scheduled=%d resumed=%d stopped=%d reconciled=%d deferred=%d",
            daemon_id,
            result["scheduled"],
            result["resumed"],
            result["stopped"],
            result["reconciled"],
            result["deferred"],
        )
    except Exception:
        logger.warning(
            "daemon agent board recovery failed: daemon=%s",
            daemon_id,
            exc_info=True,
        )


async def _heartbeat_loop(websocket: WebSocket, daemon_id: str) -> None:
    try:
        while True:
            await asyncio.sleep(HEARTBEAT_INTERVAL)
            try:
                await websocket.send_json({"type": "ping"})
            except Exception:
                break
    except asyncio.CancelledError:
        pass


async def _forward_capture_event(msg: dict, *, daemon_id: str) -> None:
    session_id = str(msg.get("session_id") or "").strip()
    if not session_id:
        return
    # 只转发确实绑定到本 daemon 的会话，防止持有合法 key 的 daemon
    # 向其他用户的会话房间注入捕获事件（跨租户隔离）。
    binding = get_session_runtime_index().get_including_closed(session_id)
    if (
        binding is None
        or binding.runtime_state != "active"
        or binding.daemon_id != daemon_id
    ):
        logger.warning(
            "dropping capture event for unbound session: daemon=%s session=%s",
            daemon_id,
            session_id,
        )
        return
    await get_socketio_server().emit(str(msg.get("type")), msg, room=session_id)


async def _forward_native_event(msg: dict, *, daemon_id: str) -> None:
    session_id = str(msg.get("session_id") or "").strip()
    binding = (
        get_session_runtime_index().get_including_closed(session_id)
        if session_id
        else None
    )
    if (
        binding is None
        or binding.daemon_id != daemon_id
        or binding.runtime_type != "native"
    ):
        logger.warning("dropping native event for unbound session: daemon=%s session=%s", daemon_id, session_id)
        return
    if binding.runtime_state != "active":
        # A native process can emit terminal data after close fenced the
        # binding. Do not let normal shutdown ordering disconnect the daemon.
        invalidate_native_pending_request(session_id, binding.runtime_generation)
        return
    event_type = str(msg.get("event_type") or "").strip()
    payload = msg.get("payload")
    if not event_type or not isinstance(payload, dict):
        return
    provider = msg.get("provider")
    if isinstance(provider, str) and provider and "provider" not in payload:
        # Keep the provider marker on every native event. The shared
        # projection uses it to distinguish a provider tool result from the
        # BladeAgent tool protocol, whose result may be followed by another
        # provider item in the same turn.
        payload = {**payload, "provider": provider}
    if event_type == "native:thread":
        thread_id = str(payload.get("thread_id") or "").strip()
        if thread_id:
            get_session_runtime_index().update_provider_thread(session_id, thread_id)
        return
    if event_type == "llm:content:delta":
        content = payload.get("content")
        if isinstance(content, str):
            item_id = str(payload.get("provider_item_id") or "")
            is_final = payload.get("is_final_item") is True
            if item_id and is_final:
                phase = payload.get("phase")
                previous = "".join(_native_content_item_buffers.get((session_id, item_id), []))
                if content == previous:
                    payload = None
                elif content.startswith(previous):
                    payload = {**payload, "content": content[len(previous):]}
                _native_content_items[session_id].append({
                    "id": item_id, "phase": phase,
                    "text": content,
                })
            if payload is not None:
                _native_text_buffers[session_id].append(str(payload.get("content") or ""))
                if item_id and not is_final:
                    _native_content_item_buffers[(session_id, item_id)].append(content)
    elif event_type == "llm:thinking:delta":
        content = payload.get("content")
        if isinstance(content, str):
            item_id = str(payload.get("provider_item_id") or "")
            is_final = payload.get("is_final_item") is True
            if item_id and is_final:
                previous = "".join(_native_thinking_item_buffers.get((session_id, item_id), []))
                if content == previous:
                    payload = None
                elif content.startswith(previous):
                    payload = {**payload, "content": content[len(previous):]}
            if payload is not None:
                _native_thinking_buffers[session_id].append(str(payload.get("content") or ""))
                if item_id and not is_final:
                    _native_thinking_item_buffers[(session_id, item_id)].append(content)
    elif event_type == "tool:result:delta":
        tool_call_id = str(payload.get("tool_call_id") or "")
        content = payload.get("content")
        if tool_call_id and isinstance(content, str):
            _native_tool_result_buffers[(session_id, tool_call_id)].append(content)
    elif event_type == "llm:tool_call:created":
        function = payload.get("function")
        if isinstance(function, dict) and not isinstance(function.get("arguments"), str):
            # Some native providers send structured arguments while the
            # shared projection expects the OpenAI-style JSON string.
            # Normalize only at the daemon-provider boundary so an object
            # cannot degrade into "[object Object]" in the UI.
            payload = {
                **payload,
                "function": {
                    **function,
                    "arguments": json.dumps(
                        function.get("arguments") or {},
                        ensure_ascii=False,
                    ),
                },
            }
        call_id = str(payload.get("id") or "")
        if call_id:
            _native_tool_call_payloads[(session_id, call_id)] = dict(payload)
        await asyncio.to_thread(_persist_native_tool_call, session_id, payload)
    elif event_type == "tool:result:done":
        await asyncio.to_thread(_persist_native_tool_result, session_id, payload)
    # Import lazily because socketio_handlers imports the daemon lifecycle
    # helpers during application startup.
    from .socketio_handlers import _active_socket_bridges

    bridge = _active_socket_bridges.get(session_id)
    if bridge is not None and payload is not None:
        bridge.on_event(Event(type=event_type, session_id=session_id, payload=payload))
    if event_type == "llm:response:done" and payload is not None:
        status = str(payload.get("status") or "completed")
        if status in {"interrupted", "cancelled", "canceled"}:
            _native_turn_status[session_id] = "interrupted"
        elif status in {"failed", "error"}:
            _native_turn_status[session_id] = "failed"
        else:
            # Codex versions that omit turn.status still emitted a successful
            # turn/completed notification.  The absence of status is not a
            # failure; the native runner must be allowed to finalize normally.
            _native_turn_status[session_id] = "completed"
        done = _native_turn_events.get(session_id)
        if done is not None:
            done.set()


def _persist_native_tool_call(session_id: str, payload: dict[str, Any]) -> None:
    from .deps import get_engine

    call_id = str(payload.get("id") or "")
    if not call_id:
        return
    function = _as_dict(payload.get("function"))
    history = get_engine().session_manager.history_store(session_id)
    if any(
        any(
            str(_as_dict(call).get("id") or "") == call_id
            for call in _as_dict(_as_dict(entry).get("message")).get("tool_calls") or []
        )
        for entry in history.all_entries()
    ):
        return
    arguments = function.get("arguments")
    if not isinstance(arguments, str):
        arguments = json.dumps(arguments or {}, ensure_ascii=False)
    tool_call: dict[str, Any] = {
        "id": call_id, "type": "function",
        "function": {"name": str(function.get("name") or "codex.tool"), "arguments": arguments},
    }
    provider = payload.get("provider")
    if isinstance(provider, str) and provider:
        tool_call["provider"] = provider
    provider_method = payload.get("provider_request_method")
    if isinstance(provider_method, str) and provider_method:
        tool_call["provider_request_method"] = provider_method
    history.append({
        "kind": "message", "loop_name": "root",
        "message": {"role": "assistant", "content": "", "tool_calls": [tool_call]},
    })


def _persist_native_tool_result(session_id: str, payload: dict[str, Any]) -> None:
    from .deps import get_engine

    call_id = str(payload.get("tool_call_id") or "")
    if not call_id:
        return
    buffered = "".join(_native_tool_result_buffers.pop((session_id, call_id), []))
    content = str(payload.get("content") or buffered)
    history = get_engine().session_manager.history_store(session_id)
    if any(
        _as_dict(entry).get("kind") == "tool_result"
        and str(_as_dict(_as_dict(entry).get("data")).get("tool_call_id") or "") == call_id
        for entry in history.all_entries()
    ):
        return
    history.append({
        "kind": "tool_result", "loop_name": "root",
        "data": {"tool_call_id": call_id, "function": {"name": "codex.tool"},
                 "content": content, "is_error": payload.get("status") in {"failed", "error"},
                 "provider": payload.get("provider"),
                 "provider_item_type": payload.get("provider_item_type"),
                 "provider_item": payload.get("provider_item"),
                 "duration_ms": payload.get("duration_ms"),
                 "exit_code": payload.get("exit_code")},
    })


async def _forward_native_request(msg: dict, *, daemon_id: str) -> None:
    session_id = str(msg.get("session_id") or "").strip()
    binding = (
        get_session_runtime_index().get_including_closed(session_id)
        if session_id
        else None
    )
    if (
        binding is None
        or binding.daemon_id != daemon_id
        or binding.runtime_type != "native"
    ):
        logger.warning("dropping native request for unbound session: daemon=%s session=%s", daemon_id, session_id)
        return
    if binding.runtime_state != "active":
        invalidate_native_pending_request(session_id, binding.runtime_generation)
        return
    request_id = msg.get("request_id")
    method = str(msg.get("method") or "")
    params = _as_dict(msg.get("params"))
    if not isinstance(request_id, int) or not method:
        return
    item_id = str(params.get("itemId") or params.get("item_id") or request_id)
    item = _as_dict(params.get("item"))
    item_id = str(item.get("id") or item_id)
    if not item:
        created = _native_tool_call_payloads.get((session_id, item_id))
        if isinstance(created, dict):
            function = _as_dict(created.get("function"))
            arguments = function.get("arguments")
            if isinstance(arguments, str):
                try:
                    decoded = json.loads(arguments)
                except json.JSONDecodeError:
                    decoded = None
                if isinstance(decoded, dict):
                    item = decoded
            elif isinstance(arguments, dict):
                item = arguments
    question_params = {**params, "item": item}
    provider_name = str(msg.get("display_name") or msg.get("provider") or "Codex")
    question, detail = _native_request_question(method, question_params, provider_name)
    if "filechange" in method.lower() and not detail:
        detail = _native_file_change_detail(item)
    logger.warning(
        "native provider request requires user input: session=%s method=%s detail=%s",
        session_id,
        method,
        detail,
    )
    questions = [{
        "question": question,
        "header": provider_name,
        "options": [
            {"label": "允许", "description": detail or f"允许 {provider_name} 继续执行"},
            {"label": "本会话允许", "description": f"后续同类请求在本次 {provider_name} 会话中自动允许"},
            {"label": "拒绝", "description": "拒绝这次请求"},
        ],
    }]
    tool_call_id = f"{str(msg.get('provider') or 'native')}-request:{request_id}"
    _native_pending_requests[session_id] = {
        "request_id": request_id,
        "runtime_generation": binding.runtime_generation,
        "method": method,
        "item_id": item_id,
        "tool_call_id": tool_call_id,
        "params": params,
    }
    from .socketio_handlers import _active_socket_bridges

    arguments = {"description": detail, "questions": questions}
    question_payload = {
        "loop_name": "root", "id": tool_call_id,
        "function": {"name": "AskUserQuestion", "arguments": json.dumps(arguments, ensure_ascii=False)},
        "provider": msg.get("provider") or "native", "provider_request_id": request_id,
        "provider_request_method": method,
    }
    # native_request does not pass through _forward_native_event, so persist
    # the synthetic question explicitly before the live projection.
    await asyncio.to_thread(_persist_native_tool_call, session_id, question_payload)
    bridge = _active_socket_bridges.get(session_id)
    if bridge is not None:
        bridge.on_event(Event(
            type="llm:tool_call:created",
            session_id=session_id,
            payload=question_payload,
        ))
        bridge.on_event(Event(
            type="tool:approval:required",
            session_id=session_id,
            payload={
                "loop_name": "root", "tool_call_id": tool_call_id,
                "tool_name": "AskUserQuestion", "reason": detail,
                "related_tool_call_id": item_id if item_id != str(request_id) else None,
            },
        ))
        bridge.on_event(Event(
            type="chat:end",
            session_id=session_id,
            payload={
                "status": "paused", "pause_tool_data": {
                    "name": "builtin:AskUserQuestion", "tool_call_id": tool_call_id,
                    "arguments": {"description": detail, "questions": questions},
                },
            },
        ))
    _native_turn_status[session_id] = "paused"
    if done := _native_turn_events.get(session_id):
        done.set()
