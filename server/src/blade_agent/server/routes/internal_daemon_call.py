"""Runner 的 daemon 会话调用入口；沿用现有 WebSocket RPC 与 worker 转发。"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server import daemon_forward, deps
from blade_agent.server.daemon_registry import DaemonDisconnected, DaemonRegistry, DaemonVersionError
from blade_agent.server.daemon_store import DaemonStore
from blade_agent.server.session_computer_store import safe_label

router = APIRouter(prefix="/internal/daemon", include_in_schema=False)

# Only the operations needed by daemon-backed sessions belong to this bridge.
# Device maintenance and native-agent controls keep their existing routes.
DAEMON_CALL_METHODS = frozenset({
    "session_runtime_fence", "init_session", "list_roots",
    "prepare_execution", "execute_command", "cancel_execution",
    "read_file", "write_file", "list_dir", "path_info",
    "create_directory", "remove_directory", "remove_path", "rename_path",
    "copy_path", "copy_directory",
    "terminal_session_start", "terminal_session_list", "terminal_session_input",
    "terminal_session_poll", "terminal_session_resize", "terminal_session_stop",
})


class DaemonCall(BaseModel):
    daemon_id: str = Field(min_length=1)
    method: str = Field(min_length=1)
    params: dict = Field(default_factory=dict)
    timeout: float = Field(default=120, gt=0)


@router.post("/call")
async def daemon_call(
    payload: DaemonCall,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    if payload.method not in DAEMON_CALL_METHODS:
        raise HTTPException(400, "不支持的本地运行操作")

    # get_instance uses a synchronous DB session. Keep that IO off uvicorn's
    # already-busy event loop, including the common successful path.
    instance = await asyncio.to_thread(store.get_instance, payload.daemon_id)
    if instance is None or instance.user_id != user_id:
        raise HTTPException(404, "找不到电脑")

    try:
        # send_request already locates the daemon worker, preserves the raw
        # daemon reply and does not save any call state in the server.
        result = await registry.send_request(
            payload.daemon_id, payload.method, payload.params, timeout=payload.timeout
        )
    except DaemonVersionError as exc:
        raise HTTPException(410, str(exc)) from exc
    except DaemonDisconnected as exc:
        raise HTTPException(409, f"电脑「{safe_label(instance.label)}」已断开：{exc}") from exc
    except TimeoutError as exc:
        # Local RPC timeouts become DaemonDisconnected. Cross-worker HTTP
        # forwarding can still raise DaemonForwardTimeout (a TimeoutError).
        raise HTTPException(504, str(exc)) from exc
    except daemon_forward.DaemonForwardUnavailable as exc:
        raise HTTPException(503, "服务暂时不可用") from exc
    return {"result": result}
