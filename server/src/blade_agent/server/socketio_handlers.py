"""Socket.IO event handlers: chat, stop, subscribe/unsubscribe."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import time
import uuid
from collections import OrderedDict
from dataclasses import asdict, is_dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import socketio
from fastapi import HTTPException

from blade_agent.core.events import Event
from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.llm import ProviderLLMError
from blade_agent.host.sandbox import SandboxError
from blade_agent.host.sandbox._daemon_client import SandboxDaemonError
from blade_agent.host.sessions import SessionStatus, is_daemon_backed
from blade_agent.host.runner_port import RunDeliveryError, RunDeliveryRejected, RunRejectedError, RunTicket
from blade_agent.host.sessions.compaction import CompactionSkipped
from blade_agent.server.asr import AsrBridge, AsrCallbacks, build_asr_bridge
from blade_agent.server.asr.factory import AsrProviderNotConfigured, resolve_asr_provider
from blade_agent.server.asr.settings import AsrSettingsStore
from blade_agent.server.agent_board_socket import register_agent_board_socket_handlers
from blade_agent.server.chat_room_socket import (
    register_chat_room_socket_handlers,
    release_sid_subscriptions,
)
from blade_agent.server.api_keys import KEY_V3_PREFIX as API_KEY_V3_PREFIX
from blade_agent.server._socketio_common import socket_trace, validate_socket_payload
from blade_agent.server.auth_setup import AuthRefreshBusy, extract_socket_token, get_auth, require_current_user_key, verify_and_provision
from blade_agent.services.license_client import LicenseCheckFailed, get_license_client
from blade_agent.server.bridge import (
    SocketBridge,
    shared_viewer_room,
    shared_viewer_token_room,
    status_room,
    token_room,
    user_room,
)
from blade_agent.server.gis_analysis import (
    gis_analysis_session_lock as _gis_analysis_session_lock,
    gis_analysis_user_message_from_payload as _gis_analysis_user_message_from_payload,
    is_gis_message_seen,
    prune_gis_analysis_seen_message_ids as _prune_gis_analysis_seen_message_ids,
    record_gis_message_id,
    run_gis_analysis_chat_background,
    validate_gis_analysis_request_payload as _validate_gis_analysis_request_payload,
)
from blade_agent.server.deps import (
    get_api_key_store,
    get_background_sessions,
    get_daemon_registry,
    get_engine,
    get_registry_pat_for_user,
    get_runner_adapter,
    get_runner_internal_client,
    get_runner_redis,
    get_session_access_host_store,
    get_session_message_queue,
    get_session_runtime_index,
    get_session_service_route_store,
    get_user_db,
)
from blade_agent.server.log_subscription import RunnerLogSubscriptions
from blade_agent.server.env_validation import coerce_runtime_env
from blade_agent.server.session_access import extract_session_access_host
from blade_agent.server.routes._agent_board_task_runs import (
    request_task_session_stop,
)
from blade_agent.server.session_service_routes import current_service_url_from_env
from blade_agent.server.session_message_queue import PAUSE_REASON_USER_STOP
from blade_agent.server.session_message_queue import active_chat_run_id
from blade_agent.server.search_index_runtime import (
    schedule_search_index_rebuild_async,
)
from blade_agent.server.socket_session_route_proxy import (
    SocketSessionRouteProxy,
    is_route_socket_closed,
    route_failure_reply,
)
from blade_agent.server.routes.sessions_helpers import (
    _is_session_project_member,
    ensure_session_user_home,
)
from blade_agent.server.socket_schemas import (
    ChatCompact,
    ChatStop,
    InternalSessionSubscribe,
    InternalSessionSubscribeBatch,
    SessionUnsubscribe,
)
from blade_agent.server.workspace_watchers import (
    WorkspaceWatcherRegistry,
    set_active_workspace_watcher_registry,
)

log = logging.getLogger(__name__)
_SOCKET_TRACE_ENABLED = os.environ.get("BLADE_SOCKETIO_TRACE", "1") not in {"0", "false", "False"}
_finalizing_chat_tasks: set[asyncio.Task[Any]] = set()
# The existing background task owns replay preparation and the Go maintenance
# response. Keep its request identity even when the user exits replay mode.
_replay_chat_tasks: dict[asyncio.Task[Any], tuple[str, str | None]] = {}
_queued_chat_send_tasks: dict[str, set[asyncio.Task[Any]]] = {}
_verified_queued_chat_send_tasks: set[asyncio.Task[Any]] = set()
_pending_chat_send_ownership: dict[
    asyncio.Task[Any],
    tuple[str, asyncio.Task[bool], str | None],
] = {}
_pending_chat_stop_verifications: set[asyncio.Task[Any]] = set()
_pending_chat_stop_tokens: dict[str, object] = {}

_SESSION_ID_RE = re.compile(r"^[a-z0-9-]{8,64}$")
_SCENARIO_CONFIG_PATH = Path(".agent") / "scenario" / "config.json"
_SCENARIO_INIT_STATE_PATH = Path(".agent") / "scenario" / "runtime_state.json"
_INIT_SCRIPT_OUTPUT_LIMIT = 4000
_SECRET_VALUE_RE = re.compile(r"\b(sk-[A-Za-z0-9_-]{8,}|pk-[A-Za-z0-9_-]{8,})\b")
_BATCH_SUBSCRIBE_MAX_CONCURRENCY = 8
_runner_log_registries: set[RunnerLogSubscriptions] = set()


async def close_runner_log_subscriptions() -> None:
    """Cancel this worker's observers before closing the internal HTTP client."""
    registries = tuple(_runner_log_registries)
    _runner_log_registries.clear()
    await asyncio.gather(*(registry.close() for registry in registries))


async def _is_native_session(session_id: str) -> bool:
    binding = await asyncio.to_thread(get_session_runtime_index().get, session_id)
    return binding is not None and binding.runtime_type == "native"


def _coerce_runtime_env(value: Any) -> dict[str, str] | None:
    """校验 chat:send 的 runtime_env，必须是扁平的 str->str 对象。非法返回 None。"""
    return coerce_runtime_env(value)

def _extract_text_from_message(message: Any) -> tuple[str, list[Any]]:
    """Pull the concatenated text out of a chat:send message payload.

    Returns ``(user_text, non_text_parts)``:
    - ``str`` payload → ``(payload, [])``
    - ``list`` payload (multi-part content) → concatenated text of all
      ``{"type": "text"}`` parts, plus the surviving non-text parts (images,
      etc.) so the caller can re-attach them to the composed prompt.
    - anything else (dict, None, number) → ``("", [])`` rather than
      ``str(payload)``; unknown shapes should not be smuggled into the what-if
      prompt as Python ``repr`` output (the old ``str(message)`` bug).
    """
    if isinstance(message, str):
        return message, []
    if isinstance(message, list):
        text_fragments: list[str] = []
        other_parts: list[Any] = []
        for part in message:
            if isinstance(part, dict) and part.get("type") == "text":
                value = part.get("text")
                if isinstance(value, str):
                    text_fragments.append(value)
                continue
            other_parts.append(part)
        return "\n".join(text_fragments), other_parts
    return "", []

def _extract_whatif_user_text(text: str) -> str:
    """If text is already a canonical what-if prompt, return its user input tail."""
    marker = "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step"
    if not text.startswith(marker):
        return text
    user_tag = "\n[用户输入]\n"
    if user_tag not in text:
        return text
    return text.split(user_tag, 1)[1].strip()

def _load_json_dict(path: Path) -> dict[str, Any] | None:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return payload if isinstance(payload, dict) else None

def _extract_scenario_init_script(config: dict[str, Any]) -> str:
    raw_script = config.get("init_script")
    if not isinstance(raw_script, str):
        raw_script = config.get("initScript")
    if not isinstance(raw_script, str):
        return ""
    return raw_script.strip()

def _extract_error_output(stdout: bytes, stderr: bytes) -> str:
    text = (stdout + stderr).decode("utf-8", errors="replace").strip()
    if len(text) <= _INIT_SCRIPT_OUTPUT_LIMIT:
        return text
    return text[-_INIT_SCRIPT_OUTPUT_LIMIT:]

def _safe_error_message(error: Exception) -> str:
    if isinstance(error, ProviderLLMError):
        return _SECRET_VALUE_RE.sub("[redacted]", error.user_message)
    detail = str(error).strip() or error.__class__.__name__
    sandbox_failure = isinstance(error, SandboxError | SandboxDaemonError) or (
        isinstance(error, PermissionError) and "blade-agent-daemon" in detail
    )
    detail = _SECRET_VALUE_RE.sub("[redacted]", detail)
    if sandbox_failure:
        return f"沙盒运行环境暂时不可用，请稍后重试。\n\n错误详情：{detail}"
    return f"模型服务暂时不可用，请检查模型配置后重试。\n\n错误详情：{detail}"

async def _emit_chat_failure_turn(
    *,
    sio: socketio.AsyncServer,
    engine: Any,
    session_id: str,
    session: Any,
    error: Exception,
    bridge: SocketBridge,
) -> None:
    message = _safe_error_message(error)
    entry_id = uuid.uuid4().hex
    session_manager = getattr(engine, "session_manager", None)
    history_store_factory = getattr(session_manager, "history_store", None)
    if callable(history_store_factory):
        try:
            history_store = history_store_factory(session_id)
            append_history = getattr(history_store, "append", None)
            if callable(append_history):
                entry_id = str(
                    append_history(
                        {
                            "kind": "message",
                            "loop_name": "root",
                            # 正文留空、说明放 _error_message，与主流程的失败回合一致：错误只以
                            # 错误气泡出现一次（随后的 system:error 也是同一段文字），不再在助手正文里重复
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "_error": True,
                                "_error_message": message,
                            },
                        }
                    )
                )
        except Exception:
            log.exception("failed to persist chat failure turn for session %s", session_id)

    bridge.on_event(
        Event(
            type="loop:turn",
            session_id=session_id,
            payload={"loop_name": "root", "turn_id": entry_id},
        )
    )
    bridge.on_event(
        Event(
            type="llm:response:done",
            session_id=session_id,
            payload={
                "loop_name": "root",
                "content": "",
                "tool_calls": [],
                "status": "failed",
                "error": True,
            },
        )
    )
    bridge._flush_raw_events()

async def _run_scenario_init_script(
    script: str,
    *,
    workspace: Path,
    session_id: str,
) -> None:
    try:
        proc = await asyncio.create_subprocess_exec(
            "bash",
            "-lc",
            script,
            cwd=str(workspace),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("运行环境缺少 bash，无法执行场景初始化脚本") from exc

    stdout, stderr = await proc.communicate()
    if proc.returncode == 0:
        return

    output = _extract_error_output(stdout, stderr)
    detail = f"\n{output}" if output else ""
    raise RuntimeError(
        f"场景初始化脚本执行失败（退出码 {proc.returncode}）{detail}"
    )

async def _ensure_scenario_init_script(session_id: str, workspace: Path) -> bool:
    config = _load_json_dict(workspace / _SCENARIO_CONFIG_PATH)
    if config is None:
        return False

    script = _extract_scenario_init_script(config)
    if not script:
        return False

    script_hash = hashlib.sha256(script.encode("utf-8")).hexdigest()
    state_path = workspace / _SCENARIO_INIT_STATE_PATH
    state = _load_json_dict(state_path) or {}
    if state.get("last_init_script_sha256") == script_hash:
        return False

    await _run_scenario_init_script(
        script,
        workspace=workspace,
        session_id=session_id,
    )

    next_state = {
        "last_init_script_sha256": script_hash,
        "last_executed_at": datetime.now(timezone.utc).isoformat(),
        "last_session_id": session_id,
    }
    try:
        state_path.parent.mkdir(parents=True, exist_ok=True)
        state_path.write_text(
            json.dumps(next_state, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    except OSError:
        log.warning("failed to persist scenario init state: %s", state_path, exc_info=True)

    return True

# sid -> (request_id, 当前语音识别会话)
_asr_bridges: dict[str, tuple[str, AsrBridge]] = {}
# sid -> request_id whose bridge.start() is still in progress. A stop can
# cancel registration before the bridge enters _asr_bridges.
_asr_pending: dict[str, str] = {}
_active_socket_bridges: dict[str, SocketBridge] = {}
_recent_raw_terminal_events: OrderedDict[str, dict[str, Any]] = OrderedDict()
_RECENT_RAW_TERMINAL_LIMIT = 32


def remember_raw_terminal_event(session_id: str, payload: dict[str, Any]) -> None:
    _recent_raw_terminal_events[session_id] = dict(payload)
    _recent_raw_terminal_events.move_to_end(session_id)
    while len(_recent_raw_terminal_events) > _RECENT_RAW_TERMINAL_LIMIT:
        _recent_raw_terminal_events.popitem(last=False)


async def _persist_queued_chat_interruption(
    sio: socketio.AsyncServer,
    session_id: str,
    client_request_ids: list[str],
) -> None:
    engine = get_engine()
    write_channel_context = getattr(engine.session_manager, "write_channel_context", None)
    if client_request_ids and callable(write_channel_context):
        def clear_channel_contexts() -> None:
            for request_id in dict.fromkeys(client_request_ids):
                write_channel_context(session_id, request_id, None)

        try:
            await asyncio.to_thread(clear_channel_contexts)
        except Exception:
            log.warning("failed to clear cancelled channel context for %s", session_id, exc_info=True)
    # Cancelling a send before admission is not a runner terminal. Both the
    # immediate and delayed ownership checks still clear request context, but
    # only the native bridge retains the legacy interruption event.
    if not await _is_native_session(session_id):
        return
    session_index = getattr(
        getattr(engine, "session_manager", None),
        "index",
        None,
    )
    update_status = getattr(session_index, "update_status", None)
    if callable(update_status):
        update_status(session_id, SessionStatus.INTERRUPTED)
    interrupted_payload: dict[str, Any] = {
        "session_id": session_id,
        "status": "interrupted",
        "queued": True,
    }
    if client_request_ids:
        interrupted_payload["cancelled_client_request_ids"] = list(
            dict.fromkeys(client_request_ids)
        )
    remember_raw_terminal_event(session_id, interrupted_payload)
    await schedule_search_index_rebuild_async(session_id)
    await sio.emit("chat:end", interrupted_payload, room=session_id)
    await sio.emit("chat:end", interrupted_payload, room=status_room(session_id))
    session = engine.get_session(session_id)
    if session is not None and session.shared:
        await sio.emit(
            "chat:end",
            interrupted_payload,
            room=shared_viewer_room(session_id),
        )


def _invalidate_pending_chat_stop_verification(session_id: str) -> None:
    """Prevent an older queued rollback from terminating newer accepted work."""
    _pending_chat_stop_tokens.pop(session_id, None)


async def _cancel_pending_proxied_chat_sends(
    sio: socketio.AsyncServer,
    session_id: str,
    sid: str,
) -> None:
    queued_tasks = tuple(_queued_chat_send_tasks.get(session_id, ()))
    if not queued_tasks:
        return

    other_socket_tasks: list[tuple[asyncio.Task[Any], str]] = []
    for queued_task in queued_tasks:
        pending_owner = _pending_chat_send_ownership.get(queued_task)
        if pending_owner is None or queued_task.done():
            continue
        requester_sid = pending_owner[0]
        if requester_sid == sid:
            queued_task.cancel()
        else:
            other_socket_tasks.append((queued_task, requester_sid))

    if not other_socket_tasks:
        return
    try:
        stop_socket_session = await sio.get_session(sid)
    except KeyError:
        return
    stop_user_id = (
        stop_socket_session.get("user_id")
        if isinstance(stop_socket_session, dict)
        else None
    )
    if not isinstance(stop_user_id, str):
        return
    for queued_task, requester_sid in other_socket_tasks:
        try:
            requester_session = await sio.get_session(requester_sid)
        except KeyError:
            continue
        requester_user_id = (
            requester_session.get("user_id")
            if isinstance(requester_session, dict)
            else None
        )
        if requester_user_id == stop_user_id and not queued_task.done():
            queued_task.cancel()


_socket_session_route_proxy = SocketSessionRouteProxy()
# 会话结束后短暂保留最近 N 个 session 的 projection 终态重放缓存，覆盖
# 「断线期间刚好结束」——重连订阅带 after_sequence 时可补发 chat:end 等
# 终态事件。有界 LRU，避免无限增长。
_recent_projection_replays: OrderedDict[
    str, list[tuple[str, dict[str, Any]]]
] = OrderedDict()
_RECENT_PROJECTION_REPLAY_LIMIT = 32


def get_socket_session_route_proxy() -> SocketSessionRouteProxy:
    return _socket_session_route_proxy


def update_active_bridge_shared(session_id: str, shared: bool) -> None:
    bridge = _active_socket_bridges.get(session_id)
    if bridge is not None:
        bridge.update_session_shared(shared)

async def _resolve_session_access_level(sio: socketio.AsyncServer, sid: str, session_id: str) -> str | None:
    if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
        return None

    socket_session = await sio.get_session(sid)
    if not isinstance(socket_session, dict):
        return None
    user_id = socket_session.get("user_id")
    if not isinstance(user_id, str):
        return None

    engine = get_engine()
    session = await asyncio.to_thread(engine.get_session, session_id)
    if not session:
        return None
    if session.user_id == user_id:
        return "owner"
    if session.shared:
        return "viewer"
    # Project-scoped collaboration: any member reads other members' sessions
    # read-only. "viewer" grants subscribe/receive; it never grants chat:send,
    # which is gated separately by _require_session_owner.
    if await asyncio.to_thread(_is_session_project_member, session_id, user_id):
        return "viewer"
    return None

async def _require_session_access(sio: socketio.AsyncServer, sid: str, session_id: str) -> bool:
    return await _resolve_session_access_level(sio, sid, session_id) is not None

async def _require_session_owner(sio: socketio.AsyncServer, sid: str, session_id: str) -> bool:
    return await _resolve_session_access_level(sio, sid, session_id) == "owner"

async def _license_ok(sio: socketio.AsyncServer, sid: str) -> bool:
    """长连 socket 的 license 复查：用 connect 时存的令牌走缓存校验。
    证书中途过期时，缓存到期后状态变更事件即被拒，不必等 socket 重连。
    invalid → False；bo 不可达 → fail-open（缓存 unknown 不缓存，与 HTTP 一致）。"""
    socket_session = await sio.get_session(sid)
    token = socket_session.get("auth_token") if isinstance(socket_session, dict) else None
    try:
        await get_license_client().require_valid_license(token)
        return True
    except LicenseCheckFailed:
        log.info("socket chat rejected: license invalid sid=%s", sid)
        return False

async def _refresh_session_access_host(sio: socketio.AsyncServer, sid: str, session_id: str) -> None:
    socket_session = await sio.get_session(sid)
    access_host = socket_session.get("access_host") if isinstance(socket_session, dict) else None
    if access_host is not None:
        get_session_access_host_store().set(session_id, access_host)


async def _session_owner_service_url(session_id: str) -> str | None:
    store = get_session_service_route_store()
    if store is None:
        return None
    target = await store.target_for_session_async(session_id)
    return target.service_url if target is not None else None


async def _is_session_owned_by_current_service(
    session_id: str,
) -> tuple[bool, str | None]:
    """归属判定。每个 socket 事件都要走一次，所以不能同步查库（#2785）。"""
    current = current_service_url_from_env()
    if current is None:
        return True, None
    target = await _session_owner_service_url(session_id)
    if target is None or target.rstrip("/") == current.rstrip("/"):
        return True, target
    return False, target


def log_socket_session_route(
    *,
    event: str,
    session_id: str,
    owner_service_url: str | None,
    action: str,
    sid: str,
) -> None:
    current_service_url = current_service_url_from_env()
    if current_service_url is None:
        return
    log.info(
        "socket session route event=%s first_hop=%s owner=%s action=%s session=%s sid=%s",
        event,
        current_service_url,
        owner_service_url or "-",
        action,
        session_id,
        sid,
    )


async def stop_session(
    session_id: str,
    *,
    sio: socketio.AsyncServer,
    sid: str | None = None,
) -> dict[str, Any]:
    """Stop a session immediately; cleanup remains owned by the run task.

    Socket.IO and REST callers share this implementation. Socket callers pass
    ``sid`` so queued-send ownership verification remains unchanged; REST
    callers have already completed HTTP authorization.
    """
    is_rest_call = sid is None
    # 主动停止同时暂停队列：先持久化暂停，再取消当前任务。之后的任何调度尝试
    # （包括本轮 finally 触发的）都会看到暂停而放弃领取下一条。
    await get_session_message_queue().pause_if_active(session_id, reason=PAUSE_REASON_USER_STOP)
    bg = get_background_sessions()
    task = bg.get(session_id)
    queued_tasks = _queued_chat_send_tasks.pop(session_id, set()).copy()
    verified_queued_cancelled = is_rest_call and bool(queued_tasks)
    pending_ownership_checks: list[
        tuple[str, asyncio.Task[bool], str | None]
    ] = []
    cancelled_client_request_ids: list[str] = []
    for queued_task in queued_tasks:
        pending_owner = _pending_chat_send_ownership.get(queued_task)
        if pending_owner is not None and pending_owner[2] is not None:
            cancelled_client_request_ids.append(pending_owner[2])
        if not queued_task.done():
            if queued_task in _verified_queued_chat_send_tasks:
                verified_queued_cancelled = True
            else:
                if pending_owner is not None:
                    pending_ownership_checks.append(pending_owner)
            queued_task.cancel()
        _verified_queued_chat_send_tasks.discard(queued_task)
        _pending_chat_send_ownership.pop(queued_task, None)

    if pending_ownership_checks and not verified_queued_cancelled:
        verification_token = object()
        _pending_chat_stop_tokens[session_id] = verification_token

        async def emit_verified_rollbacks() -> None:
            try:
                verified_client_request_ids: list[str] = []
                owner_verified = False
                for (
                    requester_sid,
                    owner_check,
                    client_request_id,
                ) in pending_ownership_checks:
                    try:
                        is_owner = await asyncio.shield(owner_check)
                    except Exception:
                        log.warning(
                            "queued chat ownership verification failed: session=%s sid=%s",
                            session_id,
                            requester_sid,
                            exc_info=True,
                        )
                        continue
                    if is_owner:
                        owner_verified = True
                        if client_request_id is not None:
                            verified_client_request_ids.append(
                                client_request_id
                            )
                if not owner_verified:
                    return
                if (
                    _pending_chat_stop_tokens.get(session_id)
                    is not verification_token
                ):
                    return
                await _persist_queued_chat_interruption(
                    sio,
                    session_id,
                    verified_client_request_ids,
                )
            finally:
                if (
                    _pending_chat_stop_tokens.get(session_id)
                    is verification_token
                ):
                    _pending_chat_stop_tokens.pop(session_id, None)

        verification_task = asyncio.create_task(emit_verified_rollbacks())
        _pending_chat_stop_verifications.add(verification_task)
        verification_task.add_done_callback(
            _pending_chat_stop_verifications.discard
        )
    if verified_queued_cancelled:
        await _persist_queued_chat_interruption(
            sio,
            session_id,
            cancelled_client_request_ids,
        )
    if not await _is_native_session(session_id):
        if task is not None and task in _replay_chat_tasks:
            return await _stop_replay_chat_task(task)
        adapter = get_runner_adapter()
        state = await adapter.state(session_id)
        ticket = state.ticket if state.running else None
        if state.maintenance_run_id:
            ticket = RunTicket(session_id, state.maintenance_run_id)
        if ticket is not None:
            request_task_session_stop(session_id)
            await adapter.stop(ticket)
            return {"status": "stopping", "message": "Stop request accepted"}
        if verified_queued_cancelled:
            return {
                "status": "idle",
                "queued_cancelled": True,
                "message": "Queued message cancelled",
            }
        return {"status": "idle"}
    if task is None:
        if verified_queued_cancelled:
            return {
                "status": "interrupted",
                "message": "Queued message cancelled",
            }
        return {"status": "idle"}
    if task.done():
        return {"status": "done"}
    if task in _finalizing_chat_tasks or task.cancelling():
        return {
            "status": "stopping",
            "message": "Stop request accepted but cleanup is still running",
        }
    request_task_session_stop(session_id)
    engine = get_engine()
    runtime_binding = get_session_runtime_index().get(session_id)
    if (
        runtime_binding is not None
        and runtime_binding.runtime_type == "native"
        and runtime_binding.daemon_id
    ):
        try:
            await get_daemon_registry().send_request(
                runtime_binding.daemon_id,
                "native_cancel",
                {"session_id": session_id, "runtime_session_id": session_id,
                 "runtime_generation": runtime_binding.runtime_generation},
                timeout=2,
            )
        except Exception:
            log.warning("native agent stop request failed: session=%s", session_id, exc_info=True)
    active_bridge = _active_socket_bridges.get(session_id)
    if active_bridge is not None and not active_bridge.chat_ended:
        engine.session_manager.index.update_status(session_id, SessionStatus.INTERRUPTED)
        active_bridge.on_event(
            Event(type="chat:end", session_id=session_id, payload={"status": "interrupted", "chat_run_id": active_chat_run_id(session_id)})
        )
    task.cancel()
    # The task owns its cleanup in `_run().finally`.  A stop acknowledgement
    # is interaction feedback, so it must not wait for Docker streams,
    # telemetry, title generation, or any other background cleanup.
    return {
        "status": "stopping",
        "message": "Stop request accepted but cleanup is still running",
    }


async def _stop_replay_chat_task(task: asyncio.Task[Any]) -> dict[str, Any]:
    run_id, request_id = _replay_chat_tasks[task]
    if not task.done() and not task.cancelling():
        task.cancel()
    # Do not release the accepted task or its session while Go still owns the
    # writer. A slow callback remains busy and continues cleanup after this ACK.
    done, _ = await asyncio.wait({task}, timeout=5)
    if not done:
        return {"status": "stopping", "chat_run_id": run_id}
    return {
        "status": "stopped", "chat_run_id": run_id,
        "cancelled_client_request_ids": [request_id] if request_id else [],
    }

def register_handlers(sio: socketio.AsyncServer) -> None:
    """Register all Socket.IO event handlers."""
    from blade_agent.server.socketio_chat_handlers import _chat_send_lock, register_chat_send_handler
    from blade_agent.server.socketio_queue_handlers import register_queue_handlers

    workspace_watchers = WorkspaceWatcherRegistry(
        sio,
        is_session_shared=lambda sid: bool(
            (shared_session := get_engine().get_session(sid)) and shared_session.shared
        ),
    )
    set_active_workspace_watcher_registry(workspace_watchers)
    log_subscriptions: RunnerLogSubscriptions | None = None
    log_subscription_generations: dict[tuple[str, str], object] = {}

    async def runner_access(sid: str, session_id: str) -> str | None:
        return await _resolve_session_access_level(sio, sid, session_id)

    def runner_logs() -> RunnerLogSubscriptions:
        nonlocal log_subscriptions
        if log_subscriptions is None:
            log_subscriptions = RunnerLogSubscriptions(
                sio, get_runner_internal_client(), get_runner_redis(),
                authorize=runner_access,
            )
            _runner_log_registries.add(log_subscriptions)
        return log_subscriptions

    async def subscribe_runner(
        sid: str, item: InternalSessionSubscribe, access_level: str,
    ) -> dict[str, Any]:
        session_id = item.session_id
        if item.mode == "status" and access_level != "owner":
            return {"session_id": session_id, "ok": False,
                    "message": "Status subscription requires owner access"}
        key = (sid, session_id)
        generation = object()
        log_subscription_generations[key] = generation
        logs = runner_logs()
        state = await get_runner_adapter().state(session_id)
        if log_subscription_generations.get(key) is not generation:
            return {"ok": False, "session_id": session_id, "message": "Subscription replaced or closed"}
        if item.mode == "status":
            room = status_room(session_id)
            await enter_status_room(sid, session_id)
        else:
            if status_room(session_id) in sio.rooms(sid):
                await sio.leave_room(sid, status_room(session_id))
            room = session_id if access_level == "owner" else shared_viewer_room(session_id)
            await sio.enter_room(sid, room)
            await _refresh_session_access_host(sio, sid, session_id)
            engine = get_engine()
            session = await asyncio.to_thread(engine.get_session, session_id)
            if session is not None:
                await asyncio.to_thread(ensure_session_user_home, engine, session)
            runtime_binding = await asyncio.to_thread(get_session_runtime_index().get, session_id)
            workspace_path = await asyncio.to_thread(engine.get_session_sandbox, session_id)
            if isinstance(workspace_path, Path) and (runtime_binding is None or not is_daemon_backed(runtime_binding.runtime_type)):
                await workspace_watchers.subscribe(sid, session_id, workspace_path)
        if log_subscription_generations.get(key) is not generation:
            return {"ok": False, "session_id": session_id, "message": "Subscription replaced or closed"}
        await logs.subscribe(
            sid, session_id, after_log_seq=item.after_log_seq or 0,
            include_context=access_level == "owner", mode=item.mode,
            stream_tokens=item.internal_stream_tokens,
        )
        return {"ok": True, "session_id": session_id, "room": room,
                "is_running": state.running}

    async def enter_status_room(sid: str, session_id: str) -> None:
        # One mode transition replaces unsubscribe + subscribe. Keep the status
        # room while dropping full-stream rooms; never remove it in this path.
        await sio.enter_room(sid, status_room(session_id))
        rooms = set(sio.rooms(sid))
        if session_id in rooms:
            await sio.leave_room(sid, session_id)
            for room in (token_room(session_id), shared_viewer_token_room(session_id)):
                if room in rooms:
                    await sio.leave_room(sid, room)
            await workspace_watchers.unsubscribe(sid, session_id)

    @sio.event
    async def connect(sid: str, environ: dict, auth: dict | None = None) -> bool | None:
        """Authenticate on connect via shared auth token or auth cookie."""
        started = time.monotonic()
        blade_auth = get_auth()
        token = extract_socket_token(environ, auth, blade_auth.config.cookie.name)
        if token is None:
            return False
        claims: Any | None = None
        try:
            if token.startswith(API_KEY_V3_PREFIX):
                require_current_user_key(token, get_api_key_store())
            auth_user, claims = await verify_and_provision(token)
            if token.startswith(API_KEY_V3_PREFIX):
                require_current_user_key(token, get_api_key_store())
        except AuthRefreshBusy as exc:
            raise exc.socketio_error() from exc
        except Exception:
            log.info("socketio connect rejected: authentication failed")
            return False
        user_id = getattr(auth_user, "id", None) or getattr(auth_user, "user_id", None)
        username = getattr(auth_user, "username", None) or getattr(auth_user, "name", None)
        if not isinstance(user_id, str) or not isinstance(username, str):
            return False
        engine = get_engine()
        engine.remember_git_user_name(user_id, getattr(claims, "name", None))
        # 整机 license 门：证书无效拒绝建立 socket（与 HTTP 请求同一策略，
        # invalid → 拒，bo 不可达 → fail-open 放行）。
        try:
            await get_license_client().require_valid_license(token)
        except LicenseCheckFailed:
            log.info("socketio connect rejected: license invalid")
            return False
        # 透传给下游 Skill Registry 的令牌必须 user-scoped：优先取本地 key；若当前
        # 连接令牌可被 blade-oauth 接受，则用它现签一枚用户级 v3 PAT。
        registry_token = await asyncio.to_thread(get_registry_pat_for_user, user_id, bearer_token=token)
        if registry_token is None and token.startswith(API_KEY_V3_PREFIX):
            registry_token = token
        access_host = extract_session_access_host(environ)
        await sio.save_session(
            sid,
            {
                "user_id": user_id,
                "username": username,
                "registry_token": registry_token,
                "access_host": access_host,
                # 存连接令牌，供长连 socket 上的状态变更事件复查 license
                # （证书中途过期时，缓存到期后即拦，不必等 socket 重连）。
                "auth_token": token,
                "connected_at_monotonic": started,
            },
        )
        await sio.enter_room(sid, user_room(user_id))
        log.info("authenticated user=%s sid=%s", username, sid)
        socket_trace(
            _SOCKET_TRACE_ENABLED,
            "socket trace connect sid=%s user=%s auth_ms=%.3f",
            sid,
            username,
            (time.monotonic() - started) * 1000.0,
        )
    @sio.event
    async def disconnect(sid: str) -> None:
        socket_session = await sio.get_session(sid)
        connected_at = (
            socket_session.get("connected_at_monotonic")
            if isinstance(socket_session, dict)
            else None
        )
        lifetime_ms = (
            (time.monotonic() - float(connected_at)) * 1000.0
            if isinstance(connected_at, (int, float))
            else None
        )
        socket_trace(
            _SOCKET_TRACE_ENABLED,
            "socket trace disconnect sid=%s lifetime_ms=%s",
            sid,
            None if lifetime_ms is None else round(lifetime_ms, 3),
        )
        for key in tuple(log_subscription_generations):
            if key[0] == sid:
                log_subscription_generations.pop(key, None)
        if log_subscriptions is not None:
            await log_subscriptions.disconnect(sid)
        await _socket_session_route_proxy.disconnect(sid)
        await workspace_watchers.disconnect(sid)
        # 协同空间的订阅登记要跟着收：Socket.IO 在这之前已经把这个 sid 从房间
        # 里踢出去了（basic_disconnect），所以“它订阅过哪些”只能从本进程的记录
        # 里读，见 chat_room_socket.release_sid_subscriptions。
        if isinstance(socket_session, dict):
            room_user_id = socket_session.get("user_id")
            if isinstance(room_user_id, str):
                try:
                    await release_sid_subscriptions(sid=sid, user_id=room_user_id)
                except Exception:
                    log.warning(
                        "room subscription release on disconnect failed: sid=%s",
                        sid,
                        exc_info=True,
                    )
        entry = _asr_bridges.pop(sid, None)
        _asr_pending.pop(sid, None)
        if entry is not None:
            try:
                await entry[1].stop()
            except Exception:
                pass

    @sio.on("session:subscribe")  # type: ignore[misc]
    async def subscribe(sid: str, data: dict[str, Any]) -> dict[str, Any] | None:
        started = time.monotonic()
        payload = await validate_socket_payload(sio, sid, InternalSessionSubscribe, data)
        if payload is None:
            return
        session_id = payload.session_id
        owned_here, owner_service_url = await _is_session_owned_by_current_service(session_id)
        if not owned_here:
            log_subscription_generations.pop((sid, session_id), None)
            if log_subscriptions is not None:
                await log_subscriptions.unsubscribe(sid, session_id)
            log_socket_session_route(
                event="session:subscribe",
                session_id=session_id,
                owner_service_url=owner_service_url,
                action="proxy",
                sid=sid,
            )
            if owner_service_url is None:
                return {
                    "ok": False,
                    "message": "Session route owner is unknown",
                    "route": {"session_id": session_id, "service_url": owner_service_url},
                }
            try:
                return await _socket_session_route_proxy.subscribe(
                    sio=sio,
                    sid=sid,
                    payload=payload.model_dump(mode="python", exclude_none=True),
                    session_id=session_id,
                    service_url=owner_service_url,
                )
            except Exception as exc:
                if is_route_socket_closed(exc):
                    log.debug(
                        "socket session route subscribe skipped: sid=%s session=%s socket already closed",
                        sid,
                        session_id,
                    )
                else:
                    log.warning(
                        "socket session route subscribe failed: sid=%s session=%s owner=%s reason=%s error=%s",
                        sid,
                        session_id,
                        owner_service_url,
                        getattr(exc, "reason", "unexpected"),
                        exc,
                        exc_info=True,
                    )
                return {
                    "ok": False,
                    **route_failure_reply(exc),
                    "route": {"session_id": session_id, "service_url": owner_service_url},
                }
        log_socket_session_route(
            event="session:subscribe",
            session_id=session_id,
            owner_service_url=owner_service_url,
            action="local",
            sid=sid,
        )
        access_level = await _resolve_session_access_level(sio, sid, session_id)
        if access_level is None:
            await sio.emit(
                "system:error",
                {"message": "Access denied for session", "session_id": session_id},
                to=sid,
            )
            return

        if not await _is_native_session(session_id):
            return await subscribe_runner(sid, payload, access_level)

        if payload.mode == "status":
            if access_level != "owner":
                return {"ok": False, "message": "Status subscription requires owner access"}
            room = status_room(session_id)
            await enter_status_room(sid, session_id)
            bg = get_background_sessions()
            is_running = session_id in bg and not bg[session_id].done()
            socket_trace(
                _SOCKET_TRACE_ENABLED,
                "socket trace subscribe sid=%s session=%s mode=%s access=%s room=%s is_running=%s total_ms=%.3f",
                sid,
                session_id,
                payload.mode,
                access_level,
                room,
                is_running,
                (time.monotonic() - started) * 1000.0,
            )
            return {"ok": True, "session_id": session_id, "room": room, "is_running": is_running}

        if status_room(session_id) in sio.rooms(sid):
            await sio.leave_room(sid, status_room(session_id))
        room = session_id if access_level == "owner" else shared_viewer_room(session_id)
        overlay_room = (
            token_room(session_id)
            if access_level == "owner"
            else shared_viewer_token_room(session_id)
        )
        bg = get_background_sessions()
        is_running = session_id in bg and not bg[session_id].done()
        active_bridge = (
            _active_socket_bridges.get(session_id)
            if is_running
            else None
        )
        already_subscribed = room in set(sio.rooms(sid))
        if active_bridge is not None and not already_subscribed:
            joined = await active_bridge.replay_and_subscribe(
                sid, room, stream_tokens=payload.internal_stream_tokens
            )
            if joined is False:
                return {"ok": False, "message": "Socket disconnected during subscription"}
        else:
            await sio.enter_room(sid, room)
            if payload.internal_stream_tokens:
                await sio.enter_room(sid, overlay_room)
            else:
                await sio.leave_room(sid, overlay_room)
        await _refresh_session_access_host(sio, sid, session_id)
        engine = get_engine()
        session = engine.get_session(session_id)
        if session is not None:
            await asyncio.to_thread(ensure_session_user_home, engine, session)
        runtime_binding = get_session_runtime_index().get(session_id)
        workspace_path = engine.get_session_sandbox(session_id)
        if (
            isinstance(workspace_path, Path)
            and (
                runtime_binding is None
                or not is_daemon_backed(runtime_binding.runtime_type)
            )
        ):
            await workspace_watchers.subscribe(sid, session_id, workspace_path)
        if not is_running and payload.resume:
            terminal = _recent_raw_terminal_events.get(session_id)
            if terminal is not None:
                await sio.emit("chat:end", terminal, to=sid)
        socket_trace(
            _SOCKET_TRACE_ENABLED,
            "socket trace subscribe sid=%s session=%s mode=%s access=%s room=%s is_running=%s total_ms=%.3f",
            sid,
            session_id,
            payload.mode,
            access_level,
            room,
            is_running,
            (time.monotonic() - started) * 1000.0,
        )
        return {"ok": True, "session_id": session_id, "room": room, "is_running": is_running}

    @sio.on("session:subscribe_batch")  # type: ignore[misc]
    async def subscribe_batch(sid: str, data: dict[str, Any]) -> dict[str, Any] | None:
        payload = await validate_socket_payload(sio, sid, InternalSessionSubscribeBatch, data)
        if payload is None:
            return
        results: list[dict[str, Any] | None] = [None] * len(payload.sessions)
        local_tasks: list[asyncio.Task[None]] = []
        local_task_limit = asyncio.Semaphore(_BATCH_SUBSCRIBE_MAX_CONCURRENCY)
        completed_session_ids: set[tuple[str, str]] = set()
        local_task_tails: dict[str, asyncio.Task[None]] = {}

        async def subscribe_local(
            index: int, item: InternalSessionSubscribe, owner_service_url: str | None
        ) -> None:
            session_id = item.session_id
            log_socket_session_route(
                event="session:subscribe_batch",
                session_id=session_id,
                owner_service_url=owner_service_url,
                action="local",
                sid=sid,
            )
            access_level = await _resolve_session_access_level(sio, sid, session_id)
            if access_level is None:
                results[index] = {"session_id": session_id, "ok": False, "message": "Access denied"}
                return
            if not await _is_native_session(session_id):
                async with local_task_limit:
                    results[index] = await subscribe_runner(sid, item, access_level)
                return
            if item.mode == "status":
                if access_level != "owner":
                    results[index] = {"session_id": session_id, "ok": False, "message": "Status subscription requires owner access"}
                    return
                room = status_room(session_id)
                if (session_id, room) not in completed_session_ids:
                    await enter_status_room(sid, session_id)
                    completed_session_ids.add((session_id, room))
                bg = get_background_sessions()
                is_running = session_id in bg and not bg[session_id].done()
                results[index] = {"session_id": session_id, "ok": True, "room": room, "is_running": is_running}
                return

            if status_room(session_id) in sio.rooms(sid):
                await sio.leave_room(sid, status_room(session_id))
            room = session_id if access_level == "owner" else shared_viewer_room(session_id)
            overlay_room = token_room(session_id) if access_level == "owner" else shared_viewer_token_room(session_id)
            already_done = (session_id, room) in completed_session_ids or room in set(sio.rooms(sid))
            async with local_task_limit:
                current_bg = get_background_sessions()
                is_running = session_id in current_bg and not current_bg[session_id].done()
                active_bridge = _active_socket_bridges.get(session_id) if is_running and access_level == "owner" else None
                if active_bridge is not None and not already_done:
                    joined = await active_bridge.replay_and_subscribe(
                        sid,
                        room,
                        stream_tokens=item.internal_stream_tokens,
                    )
                    if joined is False:
                        results[index] = {"session_id": session_id, "ok": False, "message": "Socket disconnected during subscription"}
                        return
                else:
                    await sio.enter_room(sid, room)
                    if item.internal_stream_tokens:
                        await sio.enter_room(sid, overlay_room)
                    else:
                        await sio.leave_room(sid, overlay_room)
            completed_session_ids.add((session_id, room))
            await _refresh_session_access_host(sio, sid, session_id)
            engine = get_engine()
            session = engine.get_session(session_id)
            if session is not None:
                await asyncio.to_thread(ensure_session_user_home, engine, session)
            runtime_binding = get_session_runtime_index().get(session_id)
            workspace_path = engine.get_session_sandbox(session_id)
            if isinstance(workspace_path, Path) and (runtime_binding is None or not is_daemon_backed(runtime_binding.runtime_type)):
                await workspace_watchers.subscribe(sid, session_id, workspace_path)
            if not is_running and item.resume:
                terminal = _recent_raw_terminal_events.get(session_id)
                if terminal is not None:
                    await sio.emit("chat:end", terminal, to=sid)
            results[index] = {"session_id": session_id, "ok": True, "room": room, "is_running": is_running}

        for index, item in enumerate(payload.sessions):
            session_id = item.session_id
            owned_here, owner_service_url = await _is_session_owned_by_current_service(session_id)
            if not owned_here:
                log_subscription_generations.pop((sid, session_id), None)
                if log_subscriptions is not None:
                    await log_subscriptions.unsubscribe(sid, session_id)
                log_socket_session_route(event="session:subscribe_batch", session_id=session_id, owner_service_url=owner_service_url, action="proxy", sid=sid)
                if owner_service_url is None:
                    results[index] = {"session_id": session_id, "ok": False, "message": "Session route owner is unknown"}
                    continue
                try:
                    result = await _socket_session_route_proxy.subscribe(sio=sio, sid=sid, payload=item.model_dump(mode="python", exclude_none=True), session_id=session_id, service_url=owner_service_url)
                except Exception as exc:
                    if is_route_socket_closed(exc):
                        log.debug("socket session route subscribe_batch skipped: sid=%s session=%s socket already closed", sid, session_id)
                    else:
                        log.warning("socket session route subscribe_batch failed: sid=%s session=%s owner=%s reason=%s error=%s", sid, session_id, owner_service_url, getattr(exc, "reason", "unexpected"), exc, exc_info=True)
                    results[index] = {"session_id": session_id, "ok": False, **route_failure_reply(exc)}
                else:
                    results[index] = result if isinstance(result, dict) else {"session_id": session_id, "ok": True}
                continue

            previous_task = local_task_tails.get(session_id)

            async def run_in_session_order(
                item_index: int = index,
                session_item: InternalSessionSubscribe = item,
                predecessor: asyncio.Task[None] | None = previous_task,
                local_owner_service_url: str | None = owner_service_url,
            ) -> None:
                if predecessor is not None:
                    await predecessor
                await subscribe_local(item_index, session_item, local_owner_service_url)

            task = asyncio.create_task(run_in_session_order())
            local_task_tails[session_id] = task
            local_tasks.append(task)
        if local_tasks:
            await asyncio.gather(*local_tasks)
        return {"ok": True, "results": [result for result in results if result is not None]}

    @sio.on("session:unsubscribe")  # type: ignore[misc]
    async def unsubscribe(sid: str, data: dict[str, Any]) -> None:
        payload = await validate_socket_payload(sio, sid, SessionUnsubscribe, data)
        if payload is None:
            return
        session_id = payload.session_id
        log_subscription_generations.pop((sid, session_id), None)
        if log_subscriptions is not None:
            await log_subscriptions.unsubscribe(sid, session_id)
        await sio.leave_room(sid, session_id)
        await sio.leave_room(sid, shared_viewer_room(session_id))
        await sio.leave_room(sid, token_room(session_id))
        await sio.leave_room(sid, shared_viewer_token_room(session_id))
        await sio.leave_room(sid, status_room(session_id))
        await _socket_session_route_proxy.unsubscribe(sid=sid, session_id=session_id)
        await workspace_watchers.unsubscribe(sid, session_id)

    register_agent_board_socket_handlers(sio, validate_socket_payload)
    register_chat_room_socket_handlers(sio, validate_socket_payload)
    chat_send = register_chat_send_handler(sio)
    # 队列调度用同一个 chat:send 处理器在无连接（sid=None）下启动下一轮，
    # 运行生命周期只有这一份实现。
    get_session_message_queue().set_run_starter(chat_send)
    register_queue_handlers(sio, validate_socket_payload=validate_socket_payload)

    @sio.on("gis.event.analysis.request")  # type: ignore[misc]
    async def gis_event_analysis_request(sid: str, data: dict[str, Any]) -> dict[str, Any]:
        log.warning(
            "[GIS→BA] gis.event.analysis.request sid=%s keys=%s",
            sid,
            list(data.keys()) if isinstance(data, dict) else type(data).__name__,
        )
        socket_session = await sio.get_session(sid)
        if not isinstance(socket_session, dict) or not socket_session.get("user_id"):
            log.warning("[GIS→BA] unauthorized sid=%s", sid)
            return {"ok": False, "error": "unauthorized"}

        valid, err = _validate_gis_analysis_request_payload(data)
        if valid is None:
            log.warning("[GIS→BA] invalid_payload sid=%s err=%s", sid, err)
            return {"ok": False, "error": "invalid_payload", "detail": err}

        session_id_raw = valid.get("session_id")
        session_id = session_id_raw.strip() if isinstance(session_id_raw, str) else ""
        message_id = str(valid.get("message_id", "")).strip()
        if not session_id or not _SESSION_ID_RE.fullmatch(session_id):
            return {
                "ok": True,
                "accepted": False,
                "message_id": message_id,
                "reason": "missing_or_invalid_session_id",
            }

        async with _gis_analysis_session_lock(session_id):
            now = asyncio.get_running_loop().time()
            _prune_gis_analysis_seen_message_ids(now)
            if is_gis_message_seen(message_id):
                return {
                    "ok": True,
                    "accepted": False,
                    "idempotent_hit": True,
                    "message_id": message_id,
                }

            engine = get_engine()
            bg = get_background_sessions()
            if session_id in bg and not bg[session_id].done():
                return {
                    "ok": True,
                    "accepted": False,
                    "message_id": message_id,
                    "reason": "session_busy",
                }

            if not await _require_session_owner(sio, sid, session_id):
                return {
                    "ok": False,
                    "error": "permission_denied",
                    "message_id": message_id,
                    "detail": "Access denied for session",
                }

            if not await _license_ok(sio, sid):
                return {
                    "ok": False,
                    "error": "license_invalid",
                    "message_id": message_id,
                    "detail": "证书校验失败：证书无效或已过期",
                }

            if engine.get_session(session_id) is None:
                return {
                    "ok": False,
                    "error": "session_not_found",
                    "message_id": message_id,
                }

            # Only record idempotency once we are about to schedule a background run.
            record_gis_message_id(message_id, now)
            user_text = _gis_analysis_user_message_from_payload(valid)
            task = asyncio.create_task(
                run_gis_analysis_chat_background(
                    sio, sid, session_id, user_text, _ensure_scenario_init_script,
                ),
            )
            bg[session_id] = task

        log.warning("[GIS→BA] accepted session_id=%s message_id=%s", session_id, message_id)
        return {
            "ok": True,
            "accepted": True,
            "message_id": message_id,
            "session_id": session_id,
        }

    @sio.on("chat:stop")  # type: ignore[misc]
    async def chat_stop(sid: str, data: dict) -> dict[str, Any] | None:
        payload = await validate_socket_payload(sio, sid, ChatStop, data)
        if payload is None:
            return {"status": "error", "message": "Invalid stop request"}
        session_id = payload.session_id
        if not isinstance(session_id, str):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return {"status": "error", "message": "Access denied for session"}
        owned_here, owner_service_url = await _is_session_owned_by_current_service(session_id)
        if not owned_here:
            if payload.chat_run_id is None:
                await _cancel_pending_proxied_chat_sends(sio, session_id, sid)
            log_socket_session_route(
                event="chat:stop",
                session_id=session_id,
                owner_service_url=owner_service_url,
                action="proxy",
                sid=sid,
            )
            if owner_service_url is None:
                await sio.emit("system:error", {"message": "Session route owner is unknown"}, to=sid)
                return {"status": "error", "message": "Session route owner is unknown"}
            try:
                return await _socket_session_route_proxy.chat_stop(
                    sio=sio,
                    sid=sid,
                    payload=payload.model_dump(mode="python", exclude_none=True),
                    session_id=session_id,
                    service_url=owner_service_url,
                )
            except Exception as exc:
                reply = route_failure_reply(exc)
                if is_route_socket_closed(exc):
                    log.debug(
                        "socket session route stop skipped: sid=%s session=%s socket already closed",
                        sid,
                        session_id,
                    )
                else:
                    log.warning(
                        "socket session route stop failed: sid=%s session=%s owner=%s reason=%s error=%s",
                        sid,
                        session_id,
                        owner_service_url,
                        getattr(exc, "reason", "unexpected"),
                        exc,
                        exc_info=True,
                    )
                    await sio.emit(
                        "system:error",
                        {**reply, "session_id": session_id},
                        to=sid,
                    )
                return {"status": "error", **reply}
        log_socket_session_route(
            event="chat:stop",
            session_id=session_id,
            owner_service_url=owner_service_url,
            action="local",
            sid=sid,
        )
        if not await _require_session_owner(sio, sid, session_id):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return {"status": "error", "message": "Access denied for session"}
        if payload.chat_run_id is not None:
            task = get_background_sessions().get(session_id)
            replay_request = _replay_chat_tasks.get(task) if task is not None else None
            if task is not None and replay_request is not None and replay_request[0] == payload.chat_run_id:
                return await _stop_replay_chat_task(task)
            if not await _is_native_session(session_id):
                # A timed-out SDK call must never stop the next run or pause its
                # queue. Go also retains a stop that arrives before this run.
                await get_runner_adapter().stop(RunTicket(session_id, payload.chat_run_id))
                return {"status": "stopping", "chat_run_id": payload.chat_run_id}
            # Native cancellation is session-scoped at the daemon. Serialize
            # identity validation and the existing stop acknowledgement with
            # native chat admission; stop_session never joins task cleanup.
            async with _chat_send_lock(session_id):
                if active_chat_run_id(session_id) != payload.chat_run_id:
                    return {"status": "idle"}
                return await stop_session(session_id, sio=sio, sid=sid)
        return await stop_session(session_id, sio=sio, sid=sid)
    @sio.on("chat:compact")  # type: ignore[misc]
    async def chat_compact(sid: str, data: dict[str, Any]) -> dict[str, Any] | Any:
        payload = await validate_socket_payload(sio, sid, ChatCompact, data)
        if payload is None:
            return None
        session_id = payload.session_id
        if not isinstance(session_id, str) or not await _require_session_owner(sio, sid, session_id):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return {"status": "error", "message": "Access denied for session"}
        if not await _license_ok(sio, sid):
            msg = "证书校验失败：证书无效或已过期"
            await sio.emit("system:error", {"message": msg}, to=sid)
            return {"status": "error", "message": msg}
        engine = get_engine()

        try:
            # Manual compaction is owned by the Go runner. R5 projects its
            # durable lifecycle; this handler only acknowledges submission.
            result = await engine.run_manual_compaction(session_id, wait=False)
            # is_dataclass narrow 到 instance|type，asdict 只接受 instance
            if is_dataclass(result) and not isinstance(result, type):
                return asdict(result)
            return result
        except CompactionSkipped as exc:
            return {"status": "skipped", "message": f"无需整理：{exc}"}
        except ManualCompactionConflictError as exc:
            return {"status": "error", "message": str(exc), "code": exc.status_code}
        except (RunDeliveryRejected, RunRejectedError) as exc:
            return {"status": "error", "message": str(exc), "code": exc.status_code}
        except HTTPException as exc:
            return {"status": "error", "message": exc.detail, "code": exc.status_code}
        except RunDeliveryError:
            log.exception("manual compaction delivery uncertain: session=%s", session_id)
            return {"status": "error", "message": "暂时无法确认整理请求，请稍后查看会话进度。", "code": "delivery_unknown"}
        except Exception:
            # Unhandled Socket.IO exceptions never send an ACK. Do not turn a
            # failed state query/preparation into the SDK's 30-second timeout.
            log.exception("manual compaction submission failed: session=%s", session_id)
            return {"status": "error", "message": "整理暂时无法启动，请稍后重试。", "code": 503}

    # ---- 语音识别（豆包 Seed-ASR）流式桥接 ----

    @sio.on("asr:start")  # type: ignore[misc]
    async def asr_start(sid: str, data: dict[str, Any] | None = None) -> None:
        request_id = ""
        if isinstance(data, dict):
            candidate = data.get("request_id")
            if isinstance(candidate, str):
                request_id = candidate.strip()
        if not request_id:
            request_id = str(uuid.uuid4())

        # provider 只由管理员运行时配置决定，不接受客户端覆盖。
        asr_settings = AsrSettingsStore(get_user_db()).load()
        provider = resolve_asr_provider(asr_settings)

        # 用户反复点麦克风：把旧会话 detach 掉后台清理，不阻塞新会话握手
        existing = _asr_bridges.pop(sid, None)
        if existing is not None:
            _, old_bridge = existing

            async def _detach_stop(b: AsrBridge = old_bridge) -> None:
                try:
                    await b.stop()
                except Exception:
                    log.debug("detach asr stop error", exc_info=True)

            asyncio.create_task(_detach_stop())

        async def on_partial(text: str) -> None:
            await sio.emit("asr:partial", {"text": text, "request_id": request_id}, to=sid)

        async def on_final(text: str) -> None:
            await sio.emit("asr:final", {"text": text, "request_id": request_id}, to=sid)

        async def on_error(message: str) -> None:
            await sio.emit("asr:error", {"message": message, "request_id": request_id}, to=sid)

        async def on_closed() -> None:
            # 只有当前 request_id 对应的 bridge 才从表里移除
            cur = _asr_bridges.get(sid)
            if cur is not None and cur[1] is bridge:
                _asr_bridges.pop(sid, None)
            await sio.emit("asr:closed", {"request_id": request_id}, to=sid)

        try:
            bridge = build_asr_bridge(
                AsrCallbacks(
                    on_partial=on_partial,
                    on_final=on_final,
                    on_error=on_error,
                    on_closed=on_closed,
                ),
                settings=asr_settings,
            )
        except AsrProviderNotConfigured as exc:
            await sio.emit(
                "asr:error",
                {"message": str(exc), "request_id": request_id},
                to=sid,
            )
            return

        _asr_pending[sid] = request_id
        try:
            await bridge.start()
        except Exception as exc:
            if _asr_pending.get(sid) == request_id:
                _asr_pending.pop(sid, None)
            log.warning("asr start failed sid=%s provider=%s: %s", sid, provider, exc)
            await sio.emit(
                "asr:error",
                {"message": f"连接语音识别服务失败: {exc}", "request_id": request_id},
                to=sid,
            )
            return
        if _asr_pending.get(sid) != request_id:
            await bridge.stop()
            return
        _asr_pending.pop(sid, None)
        _asr_bridges[sid] = (request_id, bridge)
        await sio.emit(
            "asr:ready",
            {"request_id": request_id, "provider": provider},
            to=sid,
        )

    @sio.on("asr:audio")  # type: ignore[misc]
    async def asr_audio(sid: str, data: Any) -> None:
        entry = _asr_bridges.get(sid)
        incoming_request_id: str | None = None
        pcm: bytes | bytearray | None = None
        if isinstance(data, dict):
            candidate = data.get("request_id")
            if isinstance(candidate, str) and candidate.strip():
                incoming_request_id = candidate.strip()
            pcm = data.get("pcm")
        elif isinstance(data, (bytes, bytearray)):
            pcm = data
        if entry is None:
            # bridge 已不存在，前端还在推音频 → 告诉它停下来（带 request_id 避免误伤新会话）
            await sio.emit(
                "asr:error",
                {"message": "语音识别会话已关闭", "request_id": incoming_request_id or ""},
                to=sid,
            )
            return
        current_request_id, bridge = entry
        if incoming_request_id is not None and incoming_request_id != current_request_id:
            # 上一轮录音的延迟音频包，丢弃
            return
        if not isinstance(pcm, (bytes, bytearray)) or not pcm:
            return
        await bridge.send_audio(bytes(pcm), is_last=False)

    @sio.on("asr:stop")  # type: ignore[misc]
    async def asr_stop(sid: str, data: dict[str, Any] | None = None) -> None:
        incoming_request_id: str | None = None
        if isinstance(data, dict):
            candidate = data.get("request_id")
            if isinstance(candidate, str) and candidate.strip():
                incoming_request_id = candidate.strip()
        pending = _asr_pending.get(sid)
        if pending is not None and (incoming_request_id is None or incoming_request_id == pending):
            _asr_pending.pop(sid, None)
        entry = _asr_bridges.get(sid)
        if entry is None:
            return
        current_request_id, bridge = entry
        if incoming_request_id is not None and incoming_request_id != current_request_id:
            # 旧录音的延迟 stop，忽略以免误杀新会话
            return
        # 不提前 pop：保留 entry 以便 stop 等待 closed 期间到达的 audio 能在
        # bridge.send_audio 内部的 _closing 检查下静默丢弃，而不会触发
        # asr_audio 里"bridge 不存在"的 error 分支。bridge.on_closed 回调里会
        # 负责从 _asr_bridges 移除自己。
        try:
            await bridge.stop()
        except Exception as exc:
            log.warning("asr stop failed sid=%s: %s", sid, exc)
