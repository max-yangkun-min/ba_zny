"""纯 WebSocket /ws/daemon 端点 — daemon 连接处理。

daemon 通过密钥鉴权，上报 machine_id 自动注册/更新实例。
"""

from __future__ import annotations

import asyncio
import json
import logging

from starlette.websockets import WebSocket, WebSocketDisconnect


from .daemon_store import DaemonStore, run_daemon_store_write
from .daemon_registry import DaemonRegistry

logger = logging.getLogger(__name__)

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
            elif msg_type in {"daemon:capture_frame", "daemon:capture_stopped"}:
                await _forward_capture_event(msg, daemon_id=daemon_id, user_id=user_id)
            elif msg_type in {"terminal_output", "terminal_exit", "terminal_error"}:
                await daemon_registry.broadcast_terminal(
                    daemon_id,
                    str(msg.get("session_id") or ""),
                    msg,
                )
    except WebSocketDisconnect:
        pass
    except Exception:
        logger.warning("daemon connection error: id=%s", daemon_id, exc_info=True)
    finally:
        heartbeat_task.cancel()
        daemon_registry.unregister(daemon_id, conn_id=conn.conn_id)
        logger.info("daemon disconnected: id=%s user=%s", daemon_id, user_id)


async def _forward_capture_event(msg: dict, *, daemon_id: str, user_id: str) -> None:
    from .deps import get_session_computer_store, get_socketio_server

    session_id = str(msg.get("session_id") or "").strip()
    if not session_id:
        return
    # At most one indexed query per frame, with all DB work off the event loop.
    allowed = await asyncio.to_thread(
        get_session_computer_store().allows_session_event, session_id, daemon_id, user_id
    )
    if allowed:
        await get_socketio_server().emit(str(msg["type"]), msg, room=session_id)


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
