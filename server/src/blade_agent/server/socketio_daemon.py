"""纯 WebSocket /ws/daemon 端点 — daemon 连接处理。

daemon 通过密钥鉴权，上报 machine_id 自动注册/更新实例。
"""

from __future__ import annotations

import asyncio
import json
import logging

from starlette.websockets import WebSocket, WebSocketDisconnect

from .daemon_store import DaemonStore
from .daemon_registry import DaemonRegistry
from .deps import get_session_runtime_index, get_socketio_server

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

    if not key:
        await websocket.close(code=4001, reason="missing key")
        return

    result = daemon_store.verify_key(key)
    if result is None:
        await websocket.close(code=4002, reason="invalid key")
        return

    user_id = result[0]

    if not machine_id:
        await websocket.close(code=4003, reason="missing machine_id")
        return

    await websocket.accept()

    # 自动 upsert 实例
    instance = daemon_store.upsert_instance(
        user_id=user_id,
        machine_id=machine_id,
        hostname=hostname,
        os=daemon_os,
        arch=daemon_arch,
        blade_home=blade_home,
        workspace=workspace,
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
        allowed_paths=instance.allowed_paths,
    )

    await websocket.send_json({
        "type": "connected",
        "daemon_id": daemon_id,
        "user_id": user_id,
        "label": instance.label,
        "allowed_paths": conn.allowed_paths,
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
                daemon_store.touch_heartbeat(daemon_id)
            elif msg_type == "response":
                req_id = msg.get("id")
                if req_id:
                    conn.resolve_pending(req_id, msg)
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
    binding = get_session_runtime_index().get(session_id)
    if binding is None or binding.daemon_id != daemon_id:
        logger.warning(
            "dropping capture event for unbound session: daemon=%s session=%s",
            daemon_id,
            session_id,
        )
        return
    await get_socketio_server().emit(str(msg.get("type")), msg, room=session_id)
