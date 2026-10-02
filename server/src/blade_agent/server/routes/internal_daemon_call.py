"""Runner 的 daemon 会话调用入口；沿用现有 WebSocket RPC 与 worker 转发。"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server import daemon_forward, deps, service_auth
from blade_agent.server.daemon_registry import DaemonDisconnected, DaemonRegistry, DaemonVersionError
from blade_agent.server.daemon_store import DaemonStore
from blade_agent.server.session_computer_store import safe_label

router = APIRouter(prefix="/internal/daemon", include_in_schema=False)

# Only the operations needed by daemon-backed sessions belong to this bridge.
# Device maintenance and native-agent controls keep their existing routes.
DAEMON_CALL_METHODS = frozenset({
    "session_runtime_fence", "init_session", "list_roots",
    "prepare_execution", "execute_command", "cancel_execution",
    "read_file", "read_file_chunk", "read_text", "write_file", "list_dir", "path_info",
    "begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write",
    "create_directory", "remove_directory", "remove_path", "rename_path",
    "copy_path", "copy_directory",
    "terminal_session_start", "terminal_session_list", "terminal_session_input",
    "terminal_session_poll", "terminal_session_resize", "terminal_session_stop",
})


class DaemonCall(BaseModel):
    session_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    method: str = Field(min_length=1)
    params: dict = Field(default_factory=dict)
    timeout: float = Field(default=120, gt=0)


@router.post("/call")
async def daemon_call(
    payload: DaemonCall,
    _service: None = Depends(service_auth.require_service_auth),
    engine = Depends(deps.get_engine),
    runtime_index = Depends(deps.get_session_runtime_index),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    if payload.method not in DAEMON_CALL_METHODS:
        raise HTTPException(400, "不支持的本地运行操作")

    # get_instance uses a synchronous DB session. Keep that IO off uvicorn's
    # already-busy event loop, including the common successful path.
    session = await asyncio.to_thread(engine.get_session, payload.session_id)
    if session is None or session.user_id != payload.user_id:
        raise HTTPException(404, "找不到会话")
    binding = await asyncio.to_thread(runtime_index.get, payload.session_id)
    if binding is None or binding.runtime_type != "daemon" or not binding.daemon_id:
        raise HTTPException(404, "找不到电脑")
    for key in ("session_id", "runtime_session_id"):
        if key in payload.params and payload.params[key] != payload.session_id:
            raise HTTPException(403, "会话不匹配")
    instance = await asyncio.to_thread(store.get_instance, binding.daemon_id)
    if instance is None or instance.user_id != session.user_id:
        raise HTTPException(404, "找不到电脑")

    params = {**payload.params,
              "runtime_session_id": binding.session_id,
              "runtime_generation": binding.runtime_generation}
    if payload.method == "execute_command":
        connection = registry.get(binding.daemon_id)
        api_url = getattr(connection, "api_url", None)
        if api_url:
            params["env"] = {**(params.get("env") or {}), "BLADE_API_URL": api_url}

    try:
        # send_request already locates the daemon worker, preserves the raw
        # daemon reply and does not save any call state in the server.
        result = await registry.send_request(
            binding.daemon_id, payload.method, params, timeout=payload.timeout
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
