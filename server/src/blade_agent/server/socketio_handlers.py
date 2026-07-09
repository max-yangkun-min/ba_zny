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
from dataclasses import asdict, is_dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, cast

import socketio

from blade_agent.host.sessions import LegacySessionLayoutError, ModeId, SessionStatus
from blade_agent.host.orchestrator.chat_compaction import ManualCompactionConflictError
from blade_agent.host.sessions.compaction import CompactionSkipped
from blade_agent.host.orchestrator.whatif_rerun import WhatIfRerunService
from blade_agent.server.asr import AsrBridge, AsrCallbacks, build_asr_bridge
from blade_agent.server.asr.factory import AsrProviderNotConfigured, resolve_asr_provider
from blade_agent.server.agent_board_socket import register_agent_board_socket_handlers
from blade_agent.host import ContentBlock, ProjectionBuilder, TurnProjection
from blade_agent.server.api_keys import KEY_PREFIX as API_KEY_PREFIX, KEY_V3_PREFIX as API_KEY_V3_PREFIX
from blade_agent.server._socketio_chat_timing import (
    log_chat_send_run_timing,
    log_chat_send_setup_timing,
)
from blade_agent.server._socketio_common import socket_trace, validate_socket_payload
from blade_agent.server.auth_setup import extract_socket_token, get_auth, verify_and_provision_cached
from blade_agent.services.license_client import LicenseCheckFailed, get_license_client
from blade_agent.server.bridge import SocketBridge, shared_viewer_room, status_room
from blade_agent.server.observability import observe_chat_send_accepted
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
    append_pending_user_message,
    get_api_key_store,
    get_background_sessions,
    get_engine,
    get_registry_pat_for_user,
    get_runtime_env_store,
    get_session_access_host_store,
    get_user_db,
    get_vibe_coding_store,
)
from blade_agent.server.env_validation import coerce_runtime_env
from blade_agent.server.session_access import extract_session_access_host
from blade_agent.server.model_options import validate_allowed_model
from blade_agent.server.routes.sessions_helpers import ensure_session_user_home
from blade_agent.server.socket_schemas import (
    ChatAppend,
    ChatCompact,
    ChatSend,
    ChatStop,
    SessionSubscribe,
    SessionSubscribeBatch,
    SessionUnsubscribe,
)
from blade_agent.server.workspace_watchers import WorkspaceWatcherRegistry

log = logging.getLogger(__name__)
_SOCKET_TRACE_ENABLED = os.environ.get("BLADE_SOCKETIO_TRACE", "1") not in {"0", "false", "False"}

_SESSION_ID_RE = re.compile(r"^[a-z0-9-]{8,64}$")
_SCENARIO_CONFIG_PATH = Path(".agent") / "scenario" / "config.json"
_SCENARIO_INIT_STATE_PATH = Path(".agent") / "scenario" / "runtime_state.json"
_INIT_SCRIPT_OUTPUT_LIMIT = 4000
_SECRET_VALUE_RE = re.compile(r"\b(sk-[A-Za-z0-9_-]{8,}|pk-[A-Za-z0-9_-]{8,})\b")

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
    detail = str(error).strip() or error.__class__.__name__
    detail = _SECRET_VALUE_RE.sub("[redacted]", detail)
    return f"模型服务暂时不可用，请检查模型配置后重试。\n\n错误详情：{detail}"

async def _emit_chat_failure_turn(
    *,
    sio: socketio.AsyncServer,
    engine: Any,
    session_id: str,
    session: Any,
    error: Exception,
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
                            "message": {
                                "role": "assistant",
                                "content": message,
                                "_error": True,
                            },
                        }
                    )
                )
        except Exception:
            log.exception("failed to persist chat failure turn for session %s", session_id)

    sequence = 0
    next_sequence = getattr(session_manager, "next_sequence", None)
    if callable(next_sequence):
        try:
            sequence = int(cast(Any, next_sequence(session_id)))
        except Exception:
            log.exception("failed to allocate failure turn sequence for session %s", session_id)

    payload = TurnProjection(
        id=entry_id,
        sequence=sequence,
        turn_id=entry_id,
        loop_id="root",
        role="assistant",
        status="failed",
        blocks=[ContentBlock(type="text", content=message)],
        tool_calls=[],
    ).model_dump(mode="json")
    payload["session_id"] = session_id
    payload["solution_id"] = getattr(session, "solution_id", None)
    payload["template_id"] = getattr(session, "template_id", None)
    await sio.emit("turn:end", payload, room=session_id)
    if bool(getattr(session, "shared", False)):
        await sio.emit("turn:end", payload, room=shared_viewer_room(session_id))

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

# sid -> asyncio.Task for running log streams
_log_tasks: dict[str, asyncio.Task] = {}

# sid -> (request_id, 当前语音识别会话)
_asr_bridges: dict[str, tuple[str, AsrBridge]] = {}
_active_socket_bridges: dict[str, SocketBridge] = {}

_COMPOSE_FILE = ".vibe_coding.docker-compose.yaml"
_DEPLOY_COMPOSE_FILE = "docker-compose.yaml"

def _stop_log_task(sid: str) -> None:
    task = _log_tasks.pop(sid, None)
    if task and not task.done():
        task.cancel()

def register_handlers(sio: socketio.AsyncServer) -> None:
    """Register all Socket.IO event handlers."""
    workspace_watchers = WorkspaceWatcherRegistry(
        sio,
        is_session_shared=lambda sid: bool(
            (shared_session := get_engine().get_session(sid)) and shared_session.shared
        ),
    )

    @sio.event
    async def connect(sid: str, environ: dict, auth: dict | None = None) -> bool | None:
        """Authenticate on connect via shared auth token or auth cookie."""
        started = time.monotonic()
        blade_auth = get_auth()
        token = extract_socket_token(environ, auth, blade_auth.config.cookie.name)
        if token is None:
            return False
        # sk-blade-v3-* 是 blade-oauth 签发的 PAT，可被下游 Skill Registry 识别；
        # 旧 sk-blade-* 是 BA 本地 legacy key，只能在本服务内查表，不能透传。
        if token.startswith(API_KEY_V3_PREFIX):
            # v3 PAT：blade-oauth 中心化校验 + 即时 provision。验签后查吊销表：
            # 本地自助 key 被吊销则拒；blade-oauth 身份 PAT 不在库 → 放行。
            try:
                auth_user, claims = await verify_and_provision_cached(token)
            except Exception:
                log.info("socketio connect rejected: v3 pat auth failed", exc_info=True)
                return False
            store = get_api_key_store()
            if store.lookup_by_plaintext(token) is None and store.is_revoked_plaintext(token):
                log.info("socketio connect rejected: v3 local key revoked")
                return False
        elif token.startswith(API_KEY_PREFIX):
            record = get_api_key_store().lookup_by_plaintext(token)
            if record is None:
                log.info("socketio connect rejected: api key invalid or revoked")
                return False
            auth_user = get_user_db().get_by_id(record.user_id)
            if auth_user is None:
                log.warning("api key %s references missing user %s", record.id, record.user_id)
                return False
        else:
            try:
                auth_user, claims = await verify_and_provision_cached(token)
            except Exception:
                # 过期/失效 token、JWKS 拉取失败、provisioner 抛错等都是"未认证"的
                # 等价场景，不应抛到 socket 框架外产生噪声日志
                log.info("socketio connect rejected: auth failed", exc_info=True)
                return False
        user_id = getattr(auth_user, "id", None) or getattr(auth_user, "user_id", None)
        username = getattr(auth_user, "username", None) or getattr(auth_user, "name", None)
        if not isinstance(user_id, str) or not isinstance(username, str):
            return False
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
        # Clean up any running log stream for this connection
        _stop_log_task(sid)
        await workspace_watchers.disconnect(sid)
        entry = _asr_bridges.pop(sid, None)
        if entry is not None:
            try:
                await entry[1].stop()
            except Exception:
                pass

    async def _resolve_session_access_level(sid: str, session_id: str) -> str | None:
        if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
            return None

        socket_session = await sio.get_session(sid)
        if not isinstance(socket_session, dict):
            return None
        user_id = socket_session.get("user_id")
        if not isinstance(user_id, str):
            return None

        engine = get_engine()
        session = engine.get_session(session_id)
        if not session:
            return None
        if session.user_id == user_id:
            return "owner"
        if session.shared:
            return "viewer"
        return None

    async def _require_session_access(sid: str, session_id: str) -> bool:
        return await _resolve_session_access_level(sid, session_id) is not None

    async def _require_session_owner(sid: str, session_id: str) -> bool:
        return await _resolve_session_access_level(sid, session_id) == "owner"

    async def _license_ok(sid: str) -> bool:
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

    async def _refresh_session_access_host(sid: str, session_id: str) -> None:
        socket_session = await sio.get_session(sid)
        access_host = socket_session.get("access_host") if isinstance(socket_session, dict) else None
        if access_host is not None:
            get_session_access_host_store().set(session_id, access_host)

    @sio.on("session:subscribe")  # type: ignore[misc]
    async def subscribe(sid: str, data: dict[str, Any]) -> dict[str, Any] | None:
        started = time.monotonic()
        payload = await validate_socket_payload(sio, sid, SessionSubscribe, data)
        if payload is None:
            return
        session_id = payload.session_id
        access_level = await _resolve_session_access_level(sid, session_id)
        if access_level is None:
            await sio.emit(
                "system:error",
                {"message": "Access denied for session", "session_id": session_id},
                to=sid,
            )
            return

        if payload.mode == "status":
            if access_level != "owner":
                return {"ok": False, "message": "Status subscription requires owner access"}
            room = status_room(session_id)
            await sio.enter_room(sid, room)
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

        room = session_id if access_level == "owner" else shared_viewer_room(session_id)
        await sio.enter_room(sid, room)
        await _refresh_session_access_host(sid, session_id)
        engine = get_engine()
        session = engine.get_session(session_id)
        if session is not None:
            await asyncio.to_thread(ensure_session_user_home, engine, session)
        workspace_path = engine.get_session_sandbox(session_id)
        if isinstance(workspace_path, Path):
            await workspace_watchers.subscribe(sid, session_id, workspace_path)
        bg = get_background_sessions()
        is_running = session_id in bg and not bg[session_id].done()
        if is_running and access_level == "owner":
            active_bridge = _active_socket_bridges.get(session_id)
            if active_bridge is not None:
                buffer = active_bridge.get_event_buffer()
                if buffer:
                    await sio.emit(
                        "turn:events",
                        {"session_id": session_id, "events": buffer},
                        to=sid,
                    )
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
        payload = await validate_socket_payload(sio, sid, SessionSubscribeBatch, data)
        if payload is None:
            return
        bg = get_background_sessions()
        results: list[dict[str, Any]] = []
        for item in payload.sessions:
            session_id = item.session_id
            access_level = await _resolve_session_access_level(sid, session_id)
            if access_level is None:
                results.append({"session_id": session_id, "ok": False, "message": "Access denied"})
                continue
            if item.mode == "status":
                if access_level != "owner":
                    results.append({"session_id": session_id, "ok": False, "message": "Status subscription requires owner access"})
                    continue
                room = status_room(session_id)
                await sio.enter_room(sid, room)
                is_running = session_id in bg and not bg[session_id].done()
                results.append({"session_id": session_id, "ok": True, "room": room, "is_running": is_running})
            else:
                room = session_id if access_level == "owner" else shared_viewer_room(session_id)
                await sio.enter_room(sid, room)
                await _refresh_session_access_host(sid, session_id)
                is_running = session_id in bg and not bg[session_id].done()
                results.append({"session_id": session_id, "ok": True, "room": room, "is_running": is_running})
        return {"ok": True, "results": results}

    @sio.on("session:unsubscribe")  # type: ignore[misc]
    async def unsubscribe(sid: str, data: dict[str, Any]) -> None:
        payload = await validate_socket_payload(sio, sid, SessionUnsubscribe, data)
        if payload is None:
            return
        from blade_agent.server.bridge import status_room

        session_id = payload.session_id
        await sio.leave_room(sid, session_id)
        await sio.leave_room(sid, shared_viewer_room(session_id))
        await sio.leave_room(sid, status_room(session_id))
        await workspace_watchers.unsubscribe(sid, session_id)

    register_agent_board_socket_handlers(sio, validate_socket_payload)

    @sio.on("chat:send")  # type: ignore[misc]
    async def chat_send(sid: str, data: dict[str, Any]) -> None:
        started = time.monotonic()
        setup_timing: dict[str, float] = {}
        payload = await validate_socket_payload(sio, sid, ChatSend, data)
        if payload is None:
            return
        data = payload.model_dump(mode="python", exclude_none=True)
        session_id = data.get("session_id", "")
        message = data.get("message", "")
        askuser_answer = data.get("askuser_answer")
        mode = data.get("mode")  # optional: "planning" | "executing"
        model = data.get("model")
        thinking_override = data.get("thinking_override")
        headless = bool(data.get("headless", False))
        if headless:
            mode = None
        output_schema = data.get("output_schema")
        compaction_ratio = data.get("compaction_ratio")
        whatif = data.get("whatif")  # optional: {from_step, quotes, deprecate_entry_ids}
        replay_decision = data.get("replay_decision")
        runtime_env = data.get("runtime_env")  # optional: 会话级临时环境变量，如 {"SEAT_IP": "..."}
        # chat:send 校验失败的 system:error 一律带上 session_id（即使是空串/非串原值），
        # 让 SDK 端能按 session_id 精确路由到发起者，避免多流并发时归属不明被丢弃或广播。
        err_sid = session_id if isinstance(session_id, str) else ""
        if not session_id or message in ("", None, []):
            await sio.emit(
                "system:error",
                {"message": "Missing session_id or message", "session_id": err_sid},
                to=sid,
            )
            return
        if not isinstance(session_id, str) or not await _require_session_owner(sid, session_id):
            await sio.emit(
                "system:error",
                {"message": "Access denied for session", "session_id": err_sid},
                to=sid,
            )
            return
        if not await _license_ok(sid):
            await sio.emit(
                "system:error",
                {"message": "证书校验失败：证书无效或已过期", "session_id": err_sid},
                to=sid,
            )
            return
        await _refresh_session_access_host(sid, session_id)

        # 仅校验 runtime_env，先不写入共享存储——避免一个被拒绝的 chat:send
        # 篡改另一个正在运行的 chat 的环境变量。
        cleaned_runtime_env: dict[str, str] = {}
        if runtime_env is not None:
            coerced = _coerce_runtime_env(runtime_env)
            if coerced is None:
                await sio.emit(
                    "system:error",
                    {
                        "message": "Invalid runtime_env: expected a flat string-to-string object",
                        "session_id": session_id,
                    },
                    to=sid,
                )
                return
            cleaned_runtime_env = coerced

        engine = get_engine()
        bg = get_background_sessions()

        # Check if session already has a running task
        if session_id in bg and not bg[session_id].done():
            await sio.emit(
                "system:error",
                {"message": "Session already has an active chat", "session_id": session_id},
                to=sid,
            )
            return

        session = engine.get_session(session_id)
        if not session:
            await sio.emit(
                "system:error",
                {"message": "Session not found", "session_id": session_id},
                to=sid,
            )
            return
        try:
            validate_allowed_model(model if isinstance(model, str) else None)
        except ValueError as exc:
            await sio.emit(
                "system:error",
                {"message": str(exc), "session_id": session_id},
                to=sid,
            )
            return

        model_override = model.strip() if isinstance(model, str) and model.strip() else None
        if model_override is not None and model_override != getattr(session, "model", None):
            update_session_model = getattr(engine, "update_session_model", None)
            if callable(update_session_model):
                update_session_model(session_id, model_override)
                await sio.emit(
                    "session:updated",
                    {"session_id": session_id, "model": model_override},
                    room=session_id,
                )
                if session.shared:
                    await sio.emit(
                        "session:updated",
                        {"session_id": session_id, "model": model_override},
                        room=shared_viewer_room(session_id),
                    )

        try:  # 首次发送消息时将 not_started → in_progress
            from blade_agent.server.deps import get_software_factory_store
            get_software_factory_store().mark_in_progress_by_session(session_id)
        except Exception: pass  # noqa: E701

        current_mode = engine.get_mode(session_id)
        has_resume_payload = isinstance(askuser_answer, dict) and bool(askuser_answer)
        raw_user_text, _ = _extract_text_from_message(message)

        # R5: 解析 whatif 入参。真正的 history/workspace 变更会延后到 _run()
        # 内部、且在 switch_mode 成功之后才 apply；如果后续启动失败，再走
        # rollback，避免留下"旧尾部已被作废/改名，但 rerun 没真正起来"的脏态。
        whatif_prepare: dict[str, Any] | None = None
        if isinstance(whatif, dict):
            try:
                from_step = int(whatif.get("from_step", 0))
            except (TypeError, ValueError):
                from_step = 0
            quotes_raw = whatif.get("quotes")
            quotes = list(quotes_raw) if isinstance(quotes_raw, list) else []
            deprecate_ids_raw = whatif.get("deprecate_entry_ids")
            deprecate_ids = (
                [x for x in deprecate_ids_raw if isinstance(x, str)]
                if isinstance(deprecate_ids_raw, list)
                else []
            )
            user_text, carry_parts = _extract_text_from_message(message)
            user_text = _extract_whatif_user_text(user_text)
            if from_step >= 1:
                whatif_prepare = {
                    "from_step": from_step,
                    "quotes": quotes,
                    "user_text": user_text,
                    "deprecate_ids": deprecate_ids,
                    "carry_parts": carry_parts,
                }

        def sequence_provider() -> int:
            return engine.session_manager.next_sequence(session_id)

        projection_builder = ProjectionBuilder(
            engine.display_name_for_tool,
            sequence_provider=sequence_provider,
        )
        viewer_projection_builder = ProjectionBuilder(
            engine.display_name_for_tool,
            sequence_provider=sequence_provider,
        )
        session_manager = getattr(engine, "session_manager", None)
        history_store_factory = getattr(session_manager, "history_store", None)
        if callable(history_store_factory):
            bootstrap_started = time.monotonic()
            history_store = history_store_factory(session_id)
            projection_builder.bootstrap(history_store)
            viewer_projection_builder.bootstrap(history_store)
            setup_timing["projection_bootstrap_ms"] = (time.monotonic() - bootstrap_started) * 1000.0
        # Set up event bridge for this session
        bridge = SocketBridge(
            sio,
            session_id,
            projection_builder=projection_builder,
            viewer_projection_builder=viewer_projection_builder,
            is_session_shared=lambda sid: bool(
                (shared_session := engine.get_session(sid)) and shared_session.shared
            ),
            solution_id=getattr(session, "solution_id", None),
            template_id=getattr(session, "template_id", None),
            display_name_resolver=engine.display_name_for_tool,
        )
        _active_socket_bridges[session_id] = bridge

        replay_state = dict(getattr(session, "replay_state", None) or {})
        if replay_state.get("status") == "replay" and replay_decision not in {
            "keep_replay",
            "continue_replay",
        }:
            mismatch_payload = engine.get_replay_mismatch_payload(
                session_id,
                raw_user_text,
                user_message=message,
            )
            if mismatch_payload is not None:
                await sio.emit("replay:input_mismatch", mismatch_payload, to=sid)
                return

        # 本次 chat:send 已通过所有入口校验（含 replay 不匹配门）、确认会启动 chat：
        # runtime_env 按本条消息为准——带了就覆盖，没带就清空。放在所有 early-return
        # 之后，确保任何被拒绝的请求都不会篡改会话级临时变量。
        try:
            store = get_runtime_env_store()
        except AssertionError:
            store = None
        if store is not None:
            if cleaned_runtime_env:
                store.set(session_id, cleaned_runtime_env)
            else:
                store.clear(session_id)
        socket_trace(
            _SOCKET_TRACE_ENABLED,
            "socket trace chat_send_accepted sid=%s session=%s message_type=%s headless=%s mode=%s model_override=%s setup_ms=%.3f",
            sid,
            session_id,
            type(message).__name__,
            headless,
            mode,
            model_override,
            (time.monotonic() - started) * 1000.0,
        )
        observe_chat_send_accepted(session_id=session_id, source="sdk" if headless else "ui", setup_ms=(time.monotonic() - started) * 1000.0)
        if setup_timing:
            log_chat_send_setup_timing(
                session_id,
                projection_bootstrap_ms=setup_timing.get("projection_bootstrap_ms", 0.0),
                total_setup_ms=(time.monotonic() - started) * 1000.0,
            )

        async def _emit_workspace_files_changed() -> None:
            payload = {"session_id": session_id}
            await sio.emit("workspace:files_changed", payload, room=session_id)
            if session.shared:
                await sio.emit(
                    "workspace:files_changed",
                    payload,
                    room=shared_viewer_room(session_id),
                )

        async def _run() -> None:
            pending_title: dict[str, Any] | None = None
            pending_memory: dict[str, Any] | None = None
            nonlocal message
            whatif_tx = None
            run_prestep_timing: dict[str, float] = {}
            run_started = time.monotonic()
            try:
                get_session_sandbox = getattr(engine, "get_session_sandbox", None)
                if callable(get_session_sandbox):
                    scenario_workspace = get_session_sandbox(session_id)
                    if isinstance(scenario_workspace, Path):
                        scenario_started = time.monotonic()
                        try:
                            scenario_workspace_changed = await _ensure_scenario_init_script(
                                session_id,
                                scenario_workspace,
                            )
                        except Exception as exc:
                            log.warning(
                                "scenario init script failed for session %s: %s",
                                session_id,
                                exc,
                                exc_info=True,
                            )
                            notification_payload = {
                                "session_id": session_id,
                                "notification_type": "scenario:init_script_failed",
                                "title": "初始化脚本执行失败，已跳过",
                                "detail": str(exc),
                                "status": "error",
                            }
                            await sio.emit("system:notification", notification_payload, room=session_id)
                            if session.shared:
                                await sio.emit(
                                    "system:notification",
                                    notification_payload,
                                    room=shared_viewer_room(session_id),
                                )
                        else:
                            if scenario_workspace_changed:
                                await _emit_workspace_files_changed()
                        finally:
                            run_prestep_timing["scenario_init_ms"] = (
                                time.monotonic() - scenario_started
                            ) * 1000.0

                if whatif_prepare is not None:
                    whatif_started = time.monotonic()
                    whatif_service = WhatIfRerunService(
                        session_manager=engine.session_manager,
                    )
                    whatif_tx = whatif_service.plan(
                        session_id=session_id,
                        from_step=whatif_prepare["from_step"],
                        quotes=whatif_prepare["quotes"],
                        user_text=whatif_prepare["user_text"],
                        deprecate_entry_ids=whatif_prepare["deprecate_ids"],
                    )
                    composed_prompt = whatif_tx.prompt
                    carry_parts = whatif_prepare["carry_parts"]
                    if carry_parts:
                        message = [
                            {"type": "text", "text": composed_prompt},
                            *carry_parts,
                        ]
                    else:
                        message = composed_prompt
                    run_prestep_timing["whatif_plan_ms"] = (
                        time.monotonic() - whatif_started
                    ) * 1000.0

                if mode in {ModeId.PLANNING.value, ModeId.EXECUTING.value} and current_mode != mode:
                    switch_mode_started = time.monotonic()
                    await engine.switch_mode(session_id, ModeId(mode), event_handler=bridge)
                    run_prestep_timing["switch_mode_ms"] = (
                        time.monotonic() - switch_mode_started
                    ) * 1000.0

                if whatif_tx is not None:
                    whatif_apply_started = time.monotonic()
                    whatif_tx.apply()
                    await _emit_workspace_files_changed()
                    run_prestep_timing["whatif_apply_ms"] = (
                        time.monotonic() - whatif_apply_started
                    ) * 1000.0

                replay_started = time.monotonic()
                socket_session = await sio.get_session(sid)
                latest_session = engine.get_session(session_id)
                latest_replay_state = dict(getattr(latest_session, "replay_state", None) or {})
                if latest_replay_state.get("status") == "replay":
                    if replay_decision == "continue_replay":
                        replay_state = engine.update_replay_session(
                            session_id,
                            status="autonomous",
                            reason="mismatch",
                        )
                        await sio.emit(
                            "session:updated",
                            {"session_id": session_id, "replay_state": replay_state},
                            room=session_id,
                        )
                    else:
                        replay_state = await engine.run_replay_turn(
                            session_id,
                            message,
                            event_handler=bridge,
                        )
                        if replay_state is not None:
                            pending_title = engine.take_pending_session_title(session_id)
                            pending_memory = engine.take_pending_memory_extraction(session_id)
                            return
                run_prestep_timing["replay_gate_ms"] = (time.monotonic() - replay_started) * 1000.0

                chat_kwargs = {
                    "askuser_answer": askuser_answer if has_resume_payload else None,
                    "event_handler": bridge,
                    "model_override": model_override,
                    "registry_token": socket_session.get("registry_token") if socket_session else None,
                    "headless": headless,
                    "output_schema": output_schema if isinstance(output_schema, dict) else None,
                }
                if isinstance(thinking_override, bool):
                    chat_kwargs["thinking_override"] = thinking_override
                if compaction_ratio is not None:
                    chat_kwargs["compaction_ratio"] = compaction_ratio
                run_prestep_timing["before_engine_chat_ms"] = (
                    time.monotonic() - run_started
                ) * 1000.0
                log_chat_send_run_timing(
                    session_id,
                    scenario_init_ms=run_prestep_timing.get("scenario_init_ms", 0.0),
                    whatif_plan_ms=run_prestep_timing.get("whatif_plan_ms", 0.0),
                    switch_mode_ms=run_prestep_timing.get("switch_mode_ms", 0.0),
                    whatif_apply_ms=run_prestep_timing.get("whatif_apply_ms", 0.0),
                    replay_gate_ms=run_prestep_timing.get("replay_gate_ms", 0.0),
                    before_engine_chat_ms=run_prestep_timing["before_engine_chat_ms"],
                )
                await engine.chat(session_id, message, **chat_kwargs)
                pending_title = engine.take_pending_session_title(session_id)
                pending_memory = engine.take_pending_memory_extraction(session_id)
            except asyncio.CancelledError:
                engine.stop(session_id)
                if not bridge.chat_ended:
                    if whatif_tx is not None and whatif_tx.applied:
                        try:
                            rolled_back = whatif_tx.rollback()
                        except Exception:
                            log.exception("whatif rollback failed for session %s", session_id)
                        else:
                            if rolled_back:
                                await _emit_workspace_files_changed()
                    engine.session_manager.index.update_status(
                        session_id, SessionStatus.INTERRUPTED
                    )
                    chat_end_payload = {"session_id": session_id, "status": "interrupted"}
                    await sio.emit("chat:end", chat_end_payload, room=session_id)
                    current_session = engine.get_session(session_id)
                    if current_session is not None and current_session.shared:
                        await sio.emit(
                            "chat:end",
                            chat_end_payload,
                            room=shared_viewer_room(session_id),
                        )
                raise
            except LegacySessionLayoutError:
                log.warning("legacy session layout rejected for session %s", session_id)
                if whatif_tx is not None and whatif_tx.applied:
                    try:
                        rolled_back = whatif_tx.rollback()
                    except Exception:
                        log.exception("whatif rollback failed for session %s", session_id)
                    else:
                        if rolled_back:
                            await _emit_workspace_files_changed()
                await sio.emit(
                    "chat:error",
                    {
                        "message": "session uses a legacy layout and cannot be opened",
                        "session_id": session_id,
                        "code": "legacy_session_layout",
                    },
                    room=session_id,
                )
                chat_end_payload = {"session_id": session_id, "status": "failed"}
                await sio.emit("chat:end", chat_end_payload, room=session_id)
                current_session = engine.get_session(session_id)
                if current_session is not None and current_session.shared:
                    await sio.emit(
                        "chat:end",
                        chat_end_payload,
                        room=shared_viewer_room(session_id),
                    )
            except Exception as e:
                log.exception("engine.chat failed for session %s", session_id)
                if whatif_tx is not None and whatif_tx.applied:
                    try:
                        rolled_back = whatif_tx.rollback()
                    except Exception:
                        log.exception("whatif rollback failed for session %s", session_id)
                    else:
                        if rolled_back:
                            await _emit_workspace_files_changed()
                if bridge.chat_ended:
                    return
                await _emit_chat_failure_turn(
                    sio=sio,
                    engine=engine,
                    session_id=session_id,
                    session=session,
                    error=e,
                )
                await sio.emit(
                    "system:error",
                    {"message": str(e), "session_id": session_id},
                    room=session_id,
                )
                chat_end_payload = {"session_id": session_id, "status": "failed"}
                await sio.emit("chat:end", chat_end_payload, room=session_id)
                current_session = engine.get_session(session_id)
                if current_session is not None and current_session.shared:
                    await sio.emit(
                        "chat:end",
                        chat_end_payload,
                        room=shared_viewer_room(session_id),
                    )
            finally:
                bg.pop(session_id, None)
                if _active_socket_bridges.get(session_id) is bridge:
                    _active_socket_bridges.pop(session_id, None)
                try:
                    new_intent = await engine.finalize_pending_session_title(
                        session_id, pending_title
                    )
                    if isinstance(new_intent, str) and new_intent.strip():
                        intent_payload = {
                            "session_id": session_id,
                            "intent": new_intent,
                        }
                        await sio.emit("session:updated", intent_payload, room=session_id)
                        # 看板等 status 订阅者也需要收到意图更新（卡片标题实时刷新）
                        await sio.emit(
                            "session:updated",
                            intent_payload,
                            room=status_room(session_id),
                        )
                        current = engine.get_session(session_id)
                        if current is not None and current.shared:
                            await sio.emit(
                                "session:updated",
                                intent_payload,
                                room=shared_viewer_room(session_id),
                            )
                except Exception:
                    log.exception(
                        "session title generation failed for session %s",
                        session_id,
                    )
                try:
                    await engine.finalize_pending_memory_extraction(session_id, pending_memory)
                except Exception:
                    log.exception("memory extraction failed for session %s", session_id)
                await engine.release_session_runtime_after_chat(session_id) if hasattr(engine, "release_session_runtime_after_chat") else None

        task = asyncio.create_task(_run())
        bg[session_id] = task

    @sio.on("chat:append")  # type: ignore[misc]
    async def chat_append(sid: str, data: dict[str, Any]) -> None:
        payload = await validate_socket_payload(sio, sid, ChatAppend, data)
        if payload is None:
            return
        sid_val, msg = payload.session_id, payload.message
        if not isinstance(sid_val, str) or not await _require_session_owner(sid, sid_val):
            await sio.emit("system:error", {"message": "Access denied", "session_id": sid_val}, to=sid)
            return
        if not await _license_ok(sid):
            await sio.emit("system:error", {"message": "证书校验失败：证书无效或已过期", "session_id": sid_val}, to=sid)
            return
        bg_task = get_background_sessions().get(sid_val)
        if bg_task is None or bg_task.done():
            # 前端依据本地 isStreaming 决定走 append 还是 send，该状态可能过期
            # （chat:end 事件丢失、服务重启等）。此时降级为一次新的 chat:send，
            # 保证用户消息不丢，而不是报 "No active chat" 把会话打成失败态。
            log.info(
                "chat:append downgraded to chat:send for session %s (no active chat)",
                sid_val,
            )
            await chat_send(sid, {"session_id": sid_val, "message": msg})
            return
        append_pending_user_message(sid_val, msg)
        await sio.emit("chat:append:ack", {"session_id": sid_val}, to=sid)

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

            if not await _require_session_owner(sid, session_id):
                return {
                    "ok": False,
                    "error": "permission_denied",
                    "message_id": message_id,
                    "detail": "Access denied for session",
                }

            if not await _license_ok(sid):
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
        if not isinstance(session_id, str) or not await _require_session_owner(sid, session_id):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return {"status": "error", "message": "Access denied for session"}
        bg = get_background_sessions()
        task = bg.get(session_id)
        if task is None:
            return {"status": "idle"}
        if task.done():
            return {"status": "done"}
        engine = get_engine()
        engine.stop(session_id)
        task.cancel()
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=30)
        except asyncio.CancelledError:
            return {"status": "interrupted"}
        except TimeoutError:
            return {
                "status": "stopping",
                "message": "Stop request accepted but cleanup is still running",
            }
        except Exception as exc:
            log.exception("chat stop cleanup failed for session %s", session_id)
            return {"status": "error", "message": str(exc)}
        return {"status": "done"}

    @sio.on("chat:compact")  # type: ignore[misc]
    async def chat_compact(sid: str, data: dict[str, Any]) -> dict[str, Any] | Any:
        payload = await validate_socket_payload(sio, sid, ChatCompact, data)
        if payload is None:
            return None
        session_id = payload.session_id
        if not isinstance(session_id, str) or not await _require_session_owner(sid, session_id):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return {"status": "error", "message": "Access denied for session"}
        if not await _license_ok(sid):
            msg = "证书校验失败：证书无效或已过期"
            await sio.emit("system:error", {"message": msg}, to=sid)
            return {"status": "error", "message": msg}
        engine = get_engine()

        def sequence_provider() -> int:
            return engine.session_manager.next_sequence(session_id)

        projection_builder = ProjectionBuilder(
            engine.display_name_for_tool,
            sequence_provider=sequence_provider,
        )
        viewer_projection_builder = ProjectionBuilder(
            engine.display_name_for_tool,
            sequence_provider=sequence_provider,
        )
        session_manager = getattr(engine, "session_manager", None)
        history_store_factory = getattr(session_manager, "history_store", None)
        if callable(history_store_factory):
            history_store = history_store_factory(session_id)
            projection_builder.bootstrap(history_store)
            viewer_projection_builder.bootstrap(history_store)
        session = engine.get_session(session_id)
        bridge = SocketBridge(
            sio,
            session_id,
            projection_builder=projection_builder,
            viewer_projection_builder=viewer_projection_builder,
            is_session_shared=lambda sid: bool((shared_session := engine.get_session(sid)) and shared_session.shared),
            solution_id=getattr(session, "solution_id", None),
            template_id=getattr(session, "template_id", None),
        )
        try:
            result = await engine.run_manual_compaction(session_id, event_handler=bridge)
            # is_dataclass narrow 到 instance|type，asdict 只接受 instance
            if is_dataclass(result) and not isinstance(result, type):
                return asdict(result)
            return result
        except CompactionSkipped as exc:
            return {"status": "skipped", "message": f"无需整理：{exc}"}
        except ManualCompactionConflictError as exc:
            return {"status": "error", "message": str(exc), "code": exc.status_code}

    @sio.on("vibe:logs:start")  # type: ignore[misc]
    async def vibe_logs_start(sid: str, data: dict[str, Any]) -> None:
        session_id = data.get("session_id", "")
        if not await _require_session_owner(sid, session_id):
            await sio.emit("system:error", {"message": "Access denied for session"}, to=sid)
            return

        store = get_vibe_coding_store()
        if store.get(session_id) is None:
            await sio.emit("system:error", {"message": "Not a vibe coding session"}, to=sid)
            return

        engine = get_engine()
        session_dir: Path = engine.get_session_sandbox(session_id)
        compose_file = _COMPOSE_FILE
        log_dir = session_dir
        kind = data.get("kind")
        if kind == "deploy":
            config = store.get(session_id)
            if config is None:
                await sio.emit("system:error", {"message": "No vibe coding session config"}, to=sid)
                return
            version = data.get("version")
            if not isinstance(version, str) or not version:
                version = config.deploy_version
            if not version:
                await sio.emit(
                    "system:error",
                    {"message": "No deploy version is running"},
                    to=sid,
                )
                return
            record = store.get_deploy_record(session_id, version)
            if record is None:
                await sio.emit(
                    "system:error",
                    {"message": f"Deploy release not found: {version}"},
                    to=sid,
                )
                return
            log_dir = Path(record.release_path)
            compose_file = _DEPLOY_COMPOSE_FILE

        # Stop any existing log stream for this connection
        _stop_log_task(sid)

        async def _stream() -> None:
            compose_path = log_dir / compose_file
            if not compose_path.is_file():
                await sio.emit(
                    "system:error",
                    {"message": f"Compose file not found: {compose_file}"},
                    to=sid,
                )
                _log_tasks.pop(sid, None)
                return
            cmd = [
                "docker",
                "compose",
                "-f",
                compose_file,
                "logs",
                "-f",
                "--no-color",
                "--tail",
                "200",
            ]
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    cwd=log_dir,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                )
                assert proc.stdout is not None
                while True:
                    line = await proc.stdout.readline()
                    if not line:
                        break
                    await sio.emit(
                        "vibe:logs:line",
                        {"session_id": session_id, "line": line.decode("utf-8", errors="replace")},
                        to=sid,
                    )
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                log.warning("vibe log stream error sid=%s: %s", sid, exc)
            finally:
                try:
                    proc.terminate()  # type: ignore[possibly-undefined]
                    await asyncio.wait_for(proc.wait(), timeout=5)  # type: ignore[possibly-undefined]
                except Exception:
                    pass
                _log_tasks.pop(sid, None)
                await sio.emit("vibe:logs:end", {"session_id": session_id}, to=sid)

        task = asyncio.create_task(_stream())
        _log_tasks[sid] = task

    @sio.on("vibe:logs:stop")  # type: ignore[misc]
    async def vibe_logs_stop(sid: str, data: dict[str, Any]) -> None:
        _stop_log_task(sid)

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

        # provider 只由服务端 env 决定，不接受客户端覆盖（避免绕过部署方配置）
        provider = resolve_asr_provider()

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
            )
        except AsrProviderNotConfigured as exc:
            await sio.emit(
                "asr:error",
                {"message": str(exc), "request_id": request_id},
                to=sid,
            )
            return

        try:
            await bridge.start()
        except Exception as exc:
            log.warning("asr start failed sid=%s provider=%s: %s", sid, provider, exc)
            await sio.emit(
                "asr:error",
                {"message": f"连接语音识别服务失败: {exc}", "request_id": request_id},
                to=sid,
            )
            return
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
