"""REST routes for daemon management.

密钥管理（单 key）+ 实例列表（只读，daemon 自动注册）+ 改名 + 下载。
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import json
import re
import uuid

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, PlainTextResponse
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.daemon_store import DaemonStore, run_daemon_store_write
from blade_agent.server.daemon_registry import DaemonDisconnected, DaemonRegistry, DaemonVersionError
from blade_agent.server.session_computer_store import SessionComputerStore
from blade_agent.server.auth_setup import authenticate_request

router = APIRouter(prefix="/api/daemon", tags=["daemon"])


# --------------- models ---------------

class KeyResponse(BaseModel):
    key: str | None


class DaemonInstanceResponse(BaseModel):
    id: str
    machine_id: str
    label: str
    hostname: str | None = None
    os: str | None = None
    arch: str | None = None
    blade_home: str | None = None
    workspace: str | None = None
    online: bool = False
    allowed_paths: list[str]
    agent_runtimes: list[dict]
    daemon_version: str | None = None
    created_at: str
    last_seen_at: str | None = None


class DaemonListResponse(BaseModel):
    key: str | None
    instances: list[DaemonInstanceResponse]


class UpdateInstanceRequest(BaseModel):
    label: str | None = None
    allowed_paths: list[str] | None = None


class UpgradeCheckResponse(BaseModel):
    """这台电脑的连接程序和服务端提供的那份是不是同一个。"""

    current_version: str | None = None
    current_checksum: str | None = None
    available_checksum: str | None = None
    #: 只表示"不一致"，不表示"更旧"——哈希比不出新旧，开发机上的可能比服务端还新。
    outdated: bool = False
    #: 有没有可升级的二进制。没构建过时为 False。
    available: bool = False
    platform: str | None = None
    #: 手头正在跑的活，升级会打断它们。
    busy: bool = False
    busy_reason: str = ""
    writable: bool = True
    #: 桌面客户端托管实例不原地自升级，改走客户端安装包。
    managed: bool = False
    reason: str = ""


class UpgradeApplyRequest(BaseModel):
    force: bool = False


class UpgradeApplyResponse(BaseModel):
    started: bool = False
    old_version: str = ""
    message: str = ""


class TerminalSessionCreateRequest(BaseModel):
    runtime_id: str
    cwd: str | None = None
    rows: int | None = None
    cols: int | None = None


class TerminalSessionCreateResponse(BaseModel):
    session_id: str
    url: str
    runtime_id: str
    command: str | None = None


class TerminalSessionSummary(BaseModel):
    session_id: str
    runtime_id: str
    command: str | None = None
    started_at: int | None = None
    done: bool = False
    exit_code: int | None = None


class TerminalSessionListResponse(BaseModel):
    sessions: list[TerminalSessionSummary]
    default_runtime_id: str = "bash"


class TerminalSessionInputRequest(BaseModel):
    data: str


class TerminalSessionResizeRequest(BaseModel):
    rows: int
    cols: int


class TerminalSessionPollResponse(BaseModel):
    output: str = ""
    offset: int = 0
    base: int = 0
    done: bool = False
    runtime_id: str | None = None
    command: str | None = None
    exit_code: int | None = None


# --------------- helpers ---------------

async def _to_response(  # noqa: ANN001
    inst, registry: DaemonRegistry, *, online: bool | None = None
) -> DaemonInstanceResponse:
    # ``online`` 必须走跨 worker 判定：多 worker 部署下连接表是进程内的，
    # 而 /api/ 只落到 HTTP worker，daemon 连接却在 daemon worker 手里，
    # 本地查连接表会把在线的电脑一律显示成离线（见 daemon_forward）。
    # 列表调用方一次批量问完再传进来，避免逐台扇出。
    if online is None:
        online = await registry.is_online_async(inst.id)
    # 下面这几个字段是连接上的实时值，转发路径拿不到，只在本地命中时采用。
    conn = registry.get(inst.id)
    return DaemonInstanceResponse(
        id=inst.id,
        machine_id=inst.machine_id,
        label=inst.label,
        hostname=conn.hostname if conn else inst.hostname,
        os=inst.os,
        arch=inst.arch,
        blade_home=conn.blade_home if conn else inst.blade_home,
        workspace=conn.workspace if conn else inst.workspace,
        online=online,
        allowed_paths=inst.allowed_paths,
        agent_runtimes=inst.agent_runtimes,
        daemon_version=(conn.daemon_version if conn else inst.daemon_version) or "legacy",
        created_at=inst.created_at,
        last_seen_at=inst.last_seen_at,
    )


def _owned_online_instance(
    instance_id: str,
    user_id: str,
    store: DaemonStore,
    registry: DaemonRegistry,
):  # noqa: ANN001
    inst = store.get_instance(instance_id)
    if inst is None or inst.user_id != user_id:
        raise HTTPException(404, "daemon instance not found")
    if not registry.is_online(instance_id):
        raise HTTPException(409, "该 daemon 当前离线")
    return inst


def _runtime_available(inst, runtime_id: str) -> bool:  # noqa: ANN001
    # Bash is the built-in terminal fallback and does not need to be reported
    # as an agent runtime by the daemon.
    if runtime_id in {"bash", "powershell"}:
        return True
    for runtime in inst.agent_runtimes:
        if runtime.get("id") == runtime_id and runtime.get("status") == "ready":
            return True
    return False


def _default_terminal_runtime(inst) -> str:  # noqa: ANN001
    """Choose the shell from the daemon host, not from the user's browser."""
    return "powershell" if str(inst.os or "").lower().startswith("windows") else "bash"


def _rpc_result(response: dict) -> dict:
    if not response.get("ok"):
        raise HTTPException(400, str(response.get("error") or "daemon 请求失败"))
    result = response.get("result")
    return result if isinstance(result, dict) else {}


# --------------- 密钥 ---------------

@router.post("/key")
async def generate_key(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> KeyResponse:
    mutation = asyncio.create_task(asyncio.to_thread(store.generate_key, user_id))
    try:
        key = await asyncio.shield(mutation)
    except asyncio.CancelledError:
        key = await asyncio.shield(mutation)
    await registry.disconnect_user_daemons(user_id, reason="daemon key rotated")
    return KeyResponse(key=key)


@router.post("/key/ensure")
async def ensure_key(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
) -> KeyResponse:
    """已有 key 原样返回，没有则补一个；绝不轮换、绝不踢下线。

    桌面客户端每次身份确认后都要取 key 连本机，走 generate_key 会把用户其它
    已连接机器全踢下线。这里只补缺口。DB 同步写挪进线程，保持与改前相同的
    event loop 隔离。
    """
    key = await asyncio.to_thread(store.get_or_create_key, user_id)
    return KeyResponse(key=key)


@router.delete("/key", status_code=204)
async def revoke_key(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> None:
    mutation = asyncio.create_task(asyncio.to_thread(store.revoke_key, user_id))
    try:
        await asyncio.shield(mutation)
    except asyncio.CancelledError:
        await asyncio.shield(mutation)
    await registry.disconnect_user_daemons(user_id, reason="daemon key revoked")


# --------------- 实例列表 + 修改 ---------------

@router.get("/instances")
async def list_instances(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> DaemonListResponse:
    # 这两次都是同步 DB 读，而本处理器是 async def：直接调用会把阻塞 IO 压到
    # event loop 上（改成 async 之前它是同步处理器，FastAPI 跑在线程池里）。
    # 显式挪进线程，保持与改前相同的隔离。
    key = await asyncio.to_thread(store.get_key, user_id)
    instances = await asyncio.to_thread(store.list_instances, user_id)
    # 一次批量问完所有电脑：逐台转发会让内部连接数随设备数扇出，而这个
    # 接口被前端每 5 秒轮询一次。
    online = await registry.online_ids_async([inst.id for inst in instances])
    responses = [
        await _to_response(inst, registry, online=online.get(inst.id, False))
        for inst in instances
    ]
    return DaemonListResponse(
        key=key if key else None,
        instances=responses,
    )


@router.patch("/instances/{instance_id}")
async def update_instance(
    instance_id: str,
    body: UpdateInstanceRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> DaemonInstanceResponse:
    inst = await asyncio.to_thread(store.get_instance, instance_id)
    if inst is None or inst.user_id != user_id:
        raise HTTPException(404, "daemon instance not found")

    if body.label is not None:
        # 斜杠不能进 label：CLI 用 /computers/{名字} 定位电脑，而 ASGI 在路由前就把
        # %2F 解回 /，单段路径参数直接匹配不上——那台电脑会在 list 里看得见，
        # info/start/stop 却全报找不到。控制字符同理不能进：它会被打进终端。
        # 这里是唯一能写出这种名字的入口，在源头挡掉。
        if "/" in body.label or "\\" in body.label:
            raise HTTPException(400, "电脑名字不能包含斜杠")
        if any(not (ch.isprintable() or ch == " ") for ch in body.label):
            raise HTTPException(400, "电脑名字不能包含控制字符")
        await asyncio.to_thread(store.update_label, instance_id, user_id, body.label)

    if body.allowed_paths is not None:
        await asyncio.to_thread(
            store.update_allowed_paths, instance_id, user_id, body.allowed_paths
        )
        await registry.send_config_update(instance_id, body.allowed_paths)

    updated = await asyncio.to_thread(store.get_instance, instance_id)
    if updated is None:
        raise HTTPException(404, "daemon instance not found")
    return await _to_response(updated, registry)


@router.delete("/instances/{instance_id}", status_code=204)
def delete_instance(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
) -> None:
    if registry.is_online(instance_id):
        raise HTTPException(409, "daemon 在线时不能删除，请先停止 daemon 进程")
    if not store.delete_instance(instance_id, user_id):
        raise HTTPException(404, "daemon instance not found")
    # 会话对这台电脑的启用记录跟着一起走，别留下指向已删除电脑的行。
    computer_store.delete_by_daemon(instance_id)


@router.post("/instances/{instance_id}/runtime-inventory")
async def refresh_runtime_inventory(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    """Reload the daemon's login-shell PATH and immediately re-probe providers."""
    inst = await asyncio.to_thread(store.get_instance, instance_id)
    if inst is None or inst.user_id != user_id:
        raise HTTPException(404, "daemon instance not found")
    if not registry.is_online(instance_id):
        raise HTTPException(409, "该 daemon 当前离线")
    try:
        response = await registry.send_request(
            instance_id, "runtime_inventory_refresh", {}, timeout=10
        )
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc

    result = response.get("result") if isinstance(response, dict) else None
    runtimes = result.get("runtimes") if isinstance(result, dict) else None
    if isinstance(runtimes, list):
        await run_daemon_store_write(store.sync_agent_runtimes, instance_id, runtimes)
    return {"ok": True, "runtimes": runtimes if isinstance(runtimes, list) else []}


# --------------- CLI terminal sessions ---------------

@router.get("/instances/{instance_id}/cli-sessions")
async def list_cli_sessions(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> TerminalSessionListResponse:
    inst = _owned_online_instance(instance_id, user_id, store, registry)
    try:
        result = _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_list",
            {},
            timeout=10,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    sessions = result.get("sessions")
    return TerminalSessionListResponse(
        sessions=sessions if isinstance(sessions, list) else [],
        default_runtime_id=_default_terminal_runtime(inst),
    )


# --------------- Roam ---------------
#
# Roam 监听 0.0.0.0：A 电脑跑 Roam，B 电脑的浏览器要能打开它，两台机器之间没有
# 反向代理，只能让 B 直连 A 的局域网地址。所以状态查询要把 A 自己看到的局域网 IP
# 一起带回来——daemon 的注册信息里只有 hostname，没有可路由的地址。
# 代价是同一局域网内谁都能访问这个端口，Roam 自己的登录是唯一的门。

ROAM_PORT = 13579

_ROAM_LOCATE = (
    'ROAM_BIN=$(command -v roam || printf %s ~/.local/bin/roam)\n'
)

_ROAM_READY_PROBE = (
    f'curl -kfsS https://127.0.0.1:{ROAM_PORT}/api/version >/dev/null 2>&1 '
    f'|| curl -fsS http://127.0.0.1:{ROAM_PORT}/api/version >/dev/null 2>&1 '
    f'|| nc -z 127.0.0.1 {ROAM_PORT} >/dev/null 2>&1'
)

# 局域网地址按平台探三次：Linux 的 ip route（查路由表，不发包，断网也能出结果）、
# macOS 的默认网卡、最后 hostname -I。三个都空就退回 127.0.0.1，本机场景仍可用。
_ROAM_LAN_IP = (
    'LAN_IP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n \'s/.* src \\([0-9.]*\\).*/\\1/p\')\n'
    '[ -n "$LAN_IP" ] || LAN_IP=$(ipconfig getifaddr "$(route -n get default 2>/dev/null '
    '| sed -n \'s/.*interface: *//p\')" 2>/dev/null)\n'
    '[ -n "$LAN_IP" ] || LAN_IP=$(hostname -I 2>/dev/null | awk \'{print $1}\')\n'
)

_ROAM_STATUS_COMMAND = (
    _ROAM_LOCATE
    + '[ -x "$ROAM_BIN" ] || exit 0\n'
    + 'printf __ROAM_INSTALLED__\n'
    + 'printf __ROAM_VERSION__; "$ROAM_BIN" --version 2>/dev/null; printf __ROAM_VERSION_END__\n'
    + f'if {_ROAM_READY_PROBE}; then printf __ROAM_READY__; fi\n'
    + _ROAM_LAN_IP
    + 'printf __ROAM_IP__; printf %s "$LAN_IP"; printf __ROAM_IP_END__\n'
)

# 启动后必须等到端口真的能连上才算成功：nohup 后台启动本身总是 exit 0，只看它的
# 退出码等于永远返回"启动成功"。
_ROAM_START_COMMAND = (
    _ROAM_LOCATE
    + '[ -x "$ROAM_BIN" ] || exit 127\n'
    + 'TTMUX_WEB_TLS=0 ROAM_WEB_TLS=0 nohup "$ROAM_BIN" -addr '
    + f'0.0.0.0:{ROAM_PORT} >/tmp/blade-roam.log 2>&1 &\n'
    + 'i=0\n'
    + 'while [ "$i" -lt 15 ]; do\n'
    + f'  if {_ROAM_READY_PROBE}; then exit 0; fi\n'
    + '  sleep 1\n'
    + '  i=$((i+1))\n'
    + 'done\n'
    + 'tail -n 20 /tmp/blade-roam.log 2>/dev/null\n'
    + 'exit 1\n'
)

_ROAM_INSTALL_COMMAND = (
    'tmp=$(mktemp); curl -fL --silent --show-error '
    'https://raw.githubusercontent.com/ybz21/Roam/main/install.sh -o "$tmp" '
    '&& sed -i.bak \'s/set -euo pipefail/set -uo pipefail/\' "$tmp" '
    '&& ROAM_VERSION=v0.1.0-rc.2 ROAM_NO_SERVICE=1 ROAM_NO_CHROME=1 ROAM_NO_ADB=1 bash "$tmp"; '
    'rc=$?; rm -f "$tmp" "$tmp.bak"; exit $rc'
)

_IPV4_RE = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}$")


def _between(output: str, start: str, end: str) -> str:
    """Read the text a Roam command printed between two markers."""
    if start not in output or end not in output:
        return ""
    return output.split(start, 1)[1].split(end, 1)[0].strip()


def _roam_lan_host(output: str) -> str:
    """Pick the daemon host address B 的浏览器可以直接访问的那个。"""
    candidate = _between(output, "__ROAM_IP__", "__ROAM_IP_END__")
    if not _IPV4_RE.match(candidate):
        return "127.0.0.1"
    if candidate.startswith("127.") or candidate == "0.0.0.0":
        return "127.0.0.1"
    return candidate


def _roam_checked(result: dict, action: str) -> dict:
    """Turn a failed Roam command into an API error.

    ``execute_command`` 的外层 RPC 只要送达就是 ok，命令自己失败体现在 exit_code 上。
    不看这个字段的话，安装/启动失败在前端会走成功分支，用户看不到任何提示。
    """
    if result.get("timed_out"):
        raise HTTPException(504, f"{action}超时，请稍后重试")
    exit_code = result.get("exit_code")
    if not isinstance(exit_code, int) or exit_code == 0:
        return result
    if exit_code == 127:
        raise HTTPException(400, "这台电脑上没有找到 Roam，请先安装")
    detail = " ".join(str(result.get("output") or "").strip().split())[-300:]
    raise HTTPException(400, f"{action}失败：{detail}" if detail else f"{action}失败")


async def _roam_exec(
    instance_id: str,
    user_id: str,
    store: DaemonStore,
    registry: DaemonRegistry,
    command: str,
    action: str,
    timeout: int = 30,
    check: bool = True,
) -> dict:
    _owned_online_instance(instance_id, user_id, store, registry)
    try:
        execution_id = uuid.uuid4().hex
        await registry.send_request(instance_id, "prepare_execution", {"execution_id": execution_id}, timeout=10)
        result = _rpc_result(await registry.send_request(
            instance_id,
            "execute_command",
            {"execution_id": execution_id, "command": command, "cwd": "", "timeout_sec": timeout},
            timeout=timeout + 15,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    return _roam_checked(result, action) if check else result


@router.get("/instances/{instance_id}/roam/status")
async def roam_status(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    """Discover a native Roam binary on the selected daemon host."""
    # 状态查询本身不该因为"没装 Roam"报错：没装也是一种状态，交给前端展示。
    result = await _roam_exec(
        instance_id, user_id, store, registry, _ROAM_STATUS_COMMAND, "查询 Roam 状态",
        timeout=15, check=False,
    )
    output = str(result.get("output") or "")
    running = "__ROAM_READY__" in output
    return {
        "installed": "__ROAM_INSTALLED__" in output,
        "running": running,
        "version": _between(output, "__ROAM_VERSION__", "__ROAM_VERSION_END__"),
        "url": f"http://{_roam_lan_host(output)}:{ROAM_PORT}" if running else None,
    }


@router.post("/instances/{instance_id}/roam/start")
async def roam_start(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    await _roam_exec(
        instance_id, user_id, store, registry, _ROAM_START_COMMAND, "启动 Roam", timeout=30,
    )
    return {"started": True}


@router.post("/instances/{instance_id}/roam/install")
async def roam_install(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    await _roam_exec(
        instance_id, user_id, store, registry, _ROAM_INSTALL_COMMAND, "安装 Roam", timeout=300,
    )
    return {"installed": True}


@router.post("/instances/{instance_id}/roam/stop")
async def roam_stop(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    await _roam_exec(
        instance_id, user_id, store, registry,
        "pkill -f '(^|/)roam($| )' 2>/dev/null || true", "停止 Roam",
    )
    return {"stopped": True}


@router.post("/instances/{instance_id}/roam/uninstall")
async def roam_uninstall(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    await _roam_exec(
        instance_id, user_id, store, registry,
        "pkill -f '(^|/)roam($| )' 2>/dev/null || true; "
        "rm -f ~/.local/bin/roam ~/.blade/bin/roam-install.sh; rm -rf ~/.roam",
        "卸载 Roam",
    )
    return {"uninstalled": True}



@router.post("/instances/{instance_id}/cli-sessions")
async def create_cli_session(
    instance_id: str,
    body: TerminalSessionCreateRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> TerminalSessionCreateResponse:
    inst = _owned_online_instance(instance_id, user_id, store, registry)
    runtime_id = body.runtime_id.strip()
    if not _runtime_available(inst, runtime_id):
        raise HTTPException(400, "该智能体当前不可用")
    session_id = f"term_{uuid.uuid4().hex[:12]}"
    try:
        result = _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_start",
            {
                "session_id": session_id,
                "runtime_id": runtime_id,
                "cwd": body.cwd or "",
                "rows": body.rows or 30,
                "cols": body.cols or 100,
            },
            timeout=15,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    created_session_id = str(result.get("session_id") or session_id)
    return TerminalSessionCreateResponse(
        session_id=created_session_id,
        url=f"/agent-cli/{instance_id}/{runtime_id}?session_id={created_session_id}",
        runtime_id=str(result.get("runtime_id") or runtime_id),
        command=str(result.get("command") or "") or None,
    )


@router.post("/instances/{instance_id}/cli-sessions/{session_id}/input")
async def send_cli_session_input(
    instance_id: str,
    session_id: str,
    body: TerminalSessionInputRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    _owned_online_instance(instance_id, user_id, store, registry)
    try:
        result = _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_input",
            {"session_id": session_id, "data": body.data},
            timeout=10,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"ok": True, **result}


@router.get("/instances/{instance_id}/cli-sessions/{session_id}/poll")
async def poll_cli_session(
    instance_id: str,
    session_id: str,
    offset: int = 0,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> TerminalSessionPollResponse:
    _owned_online_instance(instance_id, user_id, store, registry)
    try:
        result = _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_poll",
            {"session_id": session_id, "offset": offset},
            timeout=10,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    return TerminalSessionPollResponse(**result)


@router.post("/instances/{instance_id}/cli-sessions/{session_id}/resize")
async def resize_cli_session(
    instance_id: str,
    session_id: str,
    body: TerminalSessionResizeRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> dict:
    _owned_online_instance(instance_id, user_id, store, registry)
    try:
        result = _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_resize",
            {"session_id": session_id, "rows": body.rows, "cols": body.cols},
            timeout=10,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"ok": True, **result}


@router.delete("/instances/{instance_id}/cli-sessions/{session_id}", status_code=204)
async def stop_cli_session(
    instance_id: str,
    session_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> None:
    _owned_online_instance(instance_id, user_id, store, registry)
    try:
        _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_stop",
            {"session_id": session_id},
            timeout=10,
        ))
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.websocket("/instances/{instance_id}/cli-sessions/{session_id}/stream")
async def stream_cli_session(websocket: WebSocket, instance_id: str, session_id: str) -> None:
    try:
        auth = await authenticate_request(websocket, allow_query_token=True)  # type: ignore[arg-type]
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return

    store = deps.get_daemon_store()
    registry = deps.get_daemon_registry()
    try:
        _owned_online_instance(instance_id, auth.user_id, store, registry)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return

    await websocket.accept()
    await registry.subscribe_terminal(instance_id, session_id, websocket)
    try:
        snapshot = _rpc_result(await registry.send_request(
            instance_id,
            "terminal_session_poll",
            {"session_id": session_id, "offset": 0},
            timeout=10,
        ))
        await websocket.send_json({
            "type": "terminal_snapshot",
            "session_id": session_id,
            **snapshot,
        })
        while True:
            message = await websocket.receive_json()
            if not isinstance(message, dict):
                continue
            msg_type = message.get("type")
            if msg_type == "input":
                await _send_terminal_stream_command(
                    registry, instance_id, "terminal_input", session_id,
                    {"data": str(message.get("data") or "")},
                )
            elif msg_type == "resize":
                await _send_terminal_stream_command(
                    registry, instance_id, "terminal_resize", session_id,
                    {"rows": int(message.get("rows") or 30), "cols": int(message.get("cols") or 100)},
                )
            elif msg_type in {"detach", "close"}:
                break
    except WebSocketDisconnect:
        pass
    except (DaemonVersionError, DaemonDisconnected) as exc:
        try:
            await websocket.send_json({"type": "terminal_error", "session_id": session_id, "error": str(exc)})
        except Exception:
            pass
    except Exception as exc:
        try:
            await websocket.send_json({"type": "terminal_error", "session_id": session_id, "error": str(exc)})
        except Exception:
            pass
    finally:
        await registry.unsubscribe_terminal(instance_id, session_id, websocket)


async def _send_terminal_stream_command(
    registry: DaemonRegistry,
    instance_id: str,
    method: str,
    session_id: str,
    params: dict,
) -> None:
    conn = registry.get(instance_id)
    if conn is None:
        raise DaemonDisconnected(f"daemon {instance_id} not connected")
    await conn.send_json({
        "type": method,
        "params": {"session_id": session_id, **params},
    })


# --------------- 升级 ---------------


def _binary_checksum(path: Path) -> str | None:
    """服务端那份二进制的 sha256。

    比哈希而不是比版本号：dev 构建的版本号全是 "dev"，比不出来；真正要回答的是
    "这台电脑跑的和我这儿要发的是不是同一个"——这是相等判断，不是大小判断。
    """
    import hashlib

    if not path.is_file():
        return None
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _platform_binary(platform: str) -> Path | None:
    entry = _PLATFORM_MAP.get(platform)
    if entry is None:
        return None
    return _cli_dist_dir() / entry[0]


def _busy_reason(probe: dict) -> str:
    parts: list[str] = []
    if probe.get("running_commands"):
        parts.append(f"{probe['running_commands']} 条命令正在执行")
    if probe.get("terminal_sessions"):
        parts.append(f"{probe['terminal_sessions']} 个终端会话")
    if probe.get("native_sessions"):
        parts.append(f"{probe['native_sessions']} 个智能体会话")
    if not parts:
        return ""
    return "、".join(parts) + "；升级会重启连接程序，这些都会被中断"


@router.get("/instances/{instance_id}/upgrade")
async def check_upgrade(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> UpgradeCheckResponse:
    """问那台电脑现在跑的是什么，和服务端提供的比一比。"""
    _owned_online_instance(instance_id, user_id, store, registry)
    try:
        probe = _rpc_result(
            await registry.send_request(instance_id, "upgrade_probe", {}, timeout=20)
        )
    except DaemonVersionError:
        return UpgradeCheckResponse(
            reason="这台电脑的连接程序太旧，不支持自我升级，请手动重装"
        )
    except DaemonDisconnected as exc:
        raise HTTPException(409, f"电脑已断开：{exc}") from exc

    platform = str(probe.get("platform") or "")
    binary = _platform_binary(platform)
    available_checksum = await asyncio.to_thread(
        lambda: _binary_checksum(binary) if binary else None
    )
    current_checksum = str(probe.get("checksum") or "") or None

    response = UpgradeCheckResponse(
        current_version=str(probe.get("version") or "") or None,
        current_checksum=current_checksum,
        available_checksum=available_checksum,
        available=available_checksum is not None,
        platform=platform or None,
        busy=bool(_busy_reason(probe)),
        busy_reason=_busy_reason(probe),
        writable=bool(probe.get("writable", True)),
        managed=bool(probe.get("managed", False)),
    )
    if response.managed:
        response.reason = "这台电脑的连接程序由桌面客户端管理，请通过客户端安装包更新"
        return response
    if available_checksum is None:
        response.reason = f"服务端没有为 {platform or '这个平台'} 构建连接程序"
        return response
    if not current_checksum:
        response.reason = "读不到这台电脑上连接程序的校验和"
        return response

    response.outdated = current_checksum != available_checksum
    if not response.outdated:
        response.reason = "已经是服务端提供的版本"
    elif not response.writable:
        response.reason = "连接程序所在目录不可写，需要用有权限的账号重装"
    return response


@router.post("/instances/{instance_id}/upgrade")
async def apply_upgrade(
    instance_id: str,
    body: UpgradeApplyRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> UpgradeApplyResponse:
    """让那台电脑升级。

    新版本先连上、老版本再退出，所以 RPC 返回时交接已经完成，不必等它重连。
    """
    _owned_online_instance(instance_id, user_id, store, registry)
    probe = _rpc_result(
        await registry.send_request(instance_id, "upgrade_probe", {}, timeout=20)
    )
    platform = str(probe.get("platform") or "")
    binary = _platform_binary(platform)
    checksum = await asyncio.to_thread(
        lambda: _binary_checksum(binary) if binary else None
    )
    if checksum is None:
        raise HTTPException(404, f"服务端没有为 {platform or '这个平台'} 构建连接程序")

    try:
        result = _rpc_result(
            await registry.send_request(
                instance_id,
                "upgrade_apply",
                {"checksum": checksum, "force": body.force},
                # 下载加交接握手要一会儿，给足时间。
                timeout=300,
            )
        )
    except DaemonVersionError:
        raise HTTPException(
            409, "这台电脑的连接程序太旧，不支持自我升级，请手动重装"
        ) from None
    except DaemonDisconnected as exc:
        raise HTTPException(409, f"电脑已断开：{exc}") from exc

    return UpgradeApplyResponse(
        started=bool(result.get("started")),
        old_version=str(result.get("old_version") or ""),
        message=str(result.get("message") or ""),
    )


# --------------- 下载 ---------------

def _cli_dist_dir() -> Path:
    return Path(__file__).resolve().parents[5] / "builtin" / "clis" / "blade-cli" / "dist"


@router.get("/install-script/version")
def daemon_install_version() -> dict:
    """Return metadata generated alongside the downloadable daemon binaries."""
    manifest = _cli_dist_dir() / "manifest.json"
    try:
        data = json.loads(manifest.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"name": "blade-daemon", "version": "development"}
    return data if isinstance(data, dict) else {"name": "blade-daemon", "version": "development"}


_PLATFORM_MAP = {
    "darwin-arm64": ("darwin-arm64/blade", "blade"),
    "darwin-amd64": ("darwin-amd64/blade", "blade"),
    "darwin-x86_64": ("darwin-amd64/blade", "blade"),
    "linux-arm64": ("linux-arm64/blade", "blade"),
    "linux-amd64": ("linux-amd64/blade", "blade"),
    "linux-x86_64": ("linux-amd64/blade", "blade"),
    "windows-amd64": ("windows-amd64/blade.exe", "blade.exe"),
    "windows-x86_64": ("windows-amd64/blade.exe", "blade.exe"),
    "windows-arm64": ("windows-arm64/blade.exe", "blade.exe"),
}


@router.get("/download/{platform}")
def download_daemon_binary(platform: str) -> FileResponse:
    entry = _PLATFORM_MAP.get(platform)
    if entry is None:
        raise HTTPException(404, f"unsupported platform: {platform}")
    rel_path, filename = entry
    bin_path = _cli_dist_dir() / rel_path
    if not bin_path.is_file():
        raise HTTPException(
            404,
            f"binary not built for {platform}, "
            f"run: cd builtin/clis/blade-cli && make build-daemon",
        )
    return FileResponse(
        bin_path,
        media_type="application/octet-stream",
        filename=filename,
    )


@router.get("/install-script/{platform}", response_class=PlainTextResponse)
def install_script(platform: str, fetch: str = "curl") -> PlainTextResponse:
    """Return a self-contained installer for the selected daemon platform."""
    entry = _PLATFORM_MAP.get(platform)
    if entry is None:
        raise HTTPException(404, f"unsupported platform: {platform}")
    if fetch not in {"curl", "wget"}:
        raise HTTPException(400, "fetch must be curl or wget")
    _, filename = entry
    download_url = f'${{BACKEND%/}}/api/daemon/download/{platform}'

    if platform.startswith("windows"):
        download_url = f'$($Backend.TrimEnd("/"))/api/daemon/download/{platform}'
        # Keep statement separators explicit.  The documented one-line PowerShell
        # installer uses ScriptBlock::Create((curl.exe ...)); some Windows curl/
        # PowerShell combinations flatten the downloaded newlines before parsing.
        #
        # 装到一半的路径是重装：Windows 不允许写正在运行的 exe，直接 -OutFile 到
        # 目标会报「文件被另一个程序占用」，用户只能先自己找到并杀掉 blade.exe。
        # 所以先下到 .new，再把正在跑的那个改名挪到 .old（改名是允许的，进程照跑），
        # 最后把 .new 移到位。这和 blade 自升级时 upgrade_windows.go 的 swapBinary()
        # 是同一套动作，改一处要想到另一处。
        #
        # .old 删两次：动手前删上一轮的残留，装完再删这一轮的——后一次此时旧进程
        # 已经被 connect 停掉，通常能删掉；删不掉也不影响使用，下次安装会清。
        script = f'''param([Parameter(Mandatory=$true)][string]$Backend, [Parameter(Mandatory=$true)][string]$Key);
$ErrorActionPreference = "Stop";
$dir = Join-Path $HOME ".local\\bin";
New-Item -ItemType Directory -Force $dir | Out-Null;
$target = Join-Path $dir "{filename}";
$staged = "$target.new";
$backup = "$target.old";
Remove-Item $backup -Force -ErrorAction SilentlyContinue;
Invoke-WebRequest -UseBasicParsing -Uri "{download_url}" -OutFile $staged;
if (Test-Path $target) {{ try {{ Move-Item $target $backup -Force -ErrorAction Stop; }} catch {{ Remove-Item $staged -Force -ErrorAction SilentlyContinue; throw "{filename} 正在使用中且无法挪开，请先停止连接程序再重装"; }}; }};
Move-Item $staged $target -Force;
$userPath = [Environment]::GetEnvironmentVariable("Path", "User");
if (-not (($userPath -split ';') -contains $dir)) {{ [Environment]::SetEnvironmentVariable("Path", (($dir, $userPath) -join ';'), "User"); }};
$env:Path = "$dir;$env:Path";
Write-Host "blade installed to $target";
& $target daemon connect --backend $Backend --key $Key -d;
Remove-Item $backup -Force -ErrorAction SilentlyContinue;
'''
        return PlainTextResponse(script)

    fetch_command = (
        f'curl -fsSL "{download_url}" -o "$tmp"'
        if fetch == "curl"
        else f'wget -qO "$tmp" "{download_url}"'
    )
    quarantine = (
        'xattr -d com.apple.quarantine "$tmp" 2>/dev/null || true\n'
        if platform.startswith("darwin")
        else ""
    )
    return PlainTextResponse(f'''#!/bin/sh
set -eu
BACKEND="${{1:?backend URL is required}}"
KEY="${{2:?daemon key is required}}"
target="$HOME/.local/bin/blade"
tmp="$target.tmp.$$"
trap 'rm -f "$tmp"' EXIT
mkdir -p "$HOME/.local/bin"
{fetch_command}
chmod +x "$tmp"
mv -f "$tmp" "$target"
trap - EXIT
{quarantine}if ! grep -qxF 'export PATH="$HOME/.local/bin:$PATH"' "$HOME/.profile" 2>/dev/null; then
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.profile"
fi
export PATH="$HOME/.local/bin:$PATH"
echo "blade installed to $target"
exec blade daemon connect --backend "$BACKEND" --key "$KEY" -d
''')
