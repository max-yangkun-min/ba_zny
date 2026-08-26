"""大文件在会话工作区与远程电脑之间搬运（REST）。

两条独立的 HTTP 通道，都不经 daemon 的控制连接——那条 WebSocket 是共享的，
一条大消息会把心跳一起堵住，而在线判定就挂在心跳上。

方向站在会话这边说：

- ``pull`` 远程电脑 → 会话工作区：daemon 把文件分块推到 server，CLI 再来取
- ``push`` 会话工作区 → 远程电脑：CLI 把文件分块推到 server，daemon 再来取

两端都按 offset 顺序传，``received`` 是权威续传点，断了从那里接着来。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.computer_transfer_store import (
    DEFAULT_CHUNK_BYTES,
    MAX_TRANSFER_BYTES,
    ComputerTransferStore,
    Transfer,
    TransferError,
)
from blade_agent.server.daemon_registry import DaemonRegistry
from blade_agent.server.daemon_store import DaemonInstance

from .remote_computers import _anchor, _operable_dep, _rpc, _stat

# 老 daemon 不认新 RPC 时回给 CLI 的信号，让它自己决定要不要回落到 base64 单文件通道。
UPGRADE_CODE = "daemon_upgrade_required"


class CreateTransferRequest(BaseModel):
    direction: str
    remote_path: str
    # push 时由 CLI 声明；pull 时服务端去问远端拿。
    size: int | None = None
    sha256: str | None = None


class TransferResponse(BaseModel):
    id: str
    direction: str
    remote_path: str
    size: int
    received: int
    state: str
    error: str | None = None
    chunk_size: int = DEFAULT_CHUNK_BYTES


def _to_response(transfer: Transfer) -> TransferResponse:
    return TransferResponse(
        id=transfer.id,
        direction=transfer.direction,
        remote_path=transfer.remote_path,
        size=transfer.total_size,
        received=transfer.received,
        state=transfer.state,
        error=transfer.error,
    )


def _owned_transfer(
    transfer_id: str,
    session_id: str,
    user_id: str,
    store: ComputerTransferStore,
) -> Transfer:
    transfer = store.get(transfer_id)
    if transfer is None or transfer.user_id != user_id or transfer.session_id != session_id:
        raise HTTPException(404, "传输不存在")
    return transfer


def _ticket_transfer(
    transfer_id: str, token: str, store: ComputerTransferStore
) -> Transfer:
    """daemon 那条连接的唯一凭据就是票据。"""
    transfer = store.get_by_token(transfer_id, token)
    if transfer is None:
        raise HTTPException(404, "传输不存在或票据无效")
    return transfer


# --------------- 会话侧（带用户 token）---------------

session_router = APIRouter(
    prefix="/api/sessions/{session_id}/computers/{computer_ref}/transfers",
    tags=["computers"],
)


@session_router.post("")
async def create_transfer(
    request: Request,
    body: CreateTransferRequest,
    session_id: str,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
    user_id: str = Depends(deps.get_current_user_id),
) -> TransferResponse:
    native = _anchor(instance, body.remote_path)

    if body.direction == "pull":
        info = await _stat(registry, instance, native)
        if not info.get("exists"):
            raise HTTPException(404, "文件不存在")
        if info.get("is_dir"):
            raise HTTPException(
                400, "这是一个目录。先在那台电脑上 exec 打包成单个文件再传"
            )
        size = int(info.get("size") or 0)
    elif body.direction == "push":
        if body.size is None:
            raise HTTPException(400, "push 需要声明 size")
        size = body.size
    else:
        raise HTTPException(400, f"未知的传输方向：{body.direction}")

    if size > MAX_TRANSFER_BYTES:
        raise HTTPException(
            413,
            f"文件 {size // (1024 * 1024)} MB，超过 "
            f"{MAX_TRANSFER_BYTES // (1024 * 1024 * 1024)} GB 上限",
        )

    try:
        transfer = store.create(
            session_id=session_id,
            daemon_id=instance.id,
            user_id=user_id,
            direction=body.direction,
            remote_path=native,
            total_size=size,
            sha256=body.sha256,
        )
    except TransferError as exc:
        raise HTTPException(400, str(exc)) from exc

    if body.direction == "pull":
        # 让那台电脑把文件推上来。基址取自本次请求，部署换域名不用改配置。
        base = str(request.base_url).rstrip("/")
        try:
            await _rpc(
                registry,
                instance,
                "transfer_push",
                {
                    "transfer_id": transfer.id,
                    "token": transfer.token,
                    "path": native,
                    "url": f"{base}/api/daemon/transfers/{transfer.id}",
                    "chunk_size": DEFAULT_CHUNK_BYTES,
                },
                timeout=30,
            )
        except HTTPException as exc:
            store.delete(transfer.id)
            # 版本过低翻出一个可识别的码，CLI 据此回落到 base64 单文件通道。
            if exc.status_code == 409 and "版本" in str(exc.detail):
                raise HTTPException(409, UPGRADE_CODE) from exc
            raise
    return _to_response(transfer)


@session_router.get("/{transfer_id}")
def get_transfer(
    transfer_id: str,
    session_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """``received`` 就是续传点：断线重来先读它，从那里接着传。"""
    return _to_response(_owned_transfer(transfer_id, session_id, user_id, store))


@session_router.put("/{transfer_id}/chunk")
async def upload_chunk_from_session(
    request: Request,
    transfer_id: str,
    session_id: str,
    offset: int = Query(...),
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    transfer = _owned_transfer(transfer_id, session_id, user_id, store)
    if transfer.direction != "push":
        raise HTTPException(400, "只有 push 方向能从会话这边上传")
    data = await request.body()
    try:
        store.append_chunk(transfer, offset, data)
    except TransferError as exc:
        raise HTTPException(409, str(exc)) from exc
    return _to_response(transfer)


@session_router.get("/{transfer_id}/content")
def download_content_to_session(
    transfer_id: str,
    session_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> FileResponse:
    transfer = _owned_transfer(transfer_id, session_id, user_id, store)
    if transfer.direction != "pull":
        raise HTTPException(400, "只有 pull 方向能从会话这边下载")
    if transfer.state != "ready":
        raise HTTPException(409, f"还没准备好（{transfer.state}）")
    return FileResponse(transfer.temp_path, media_type="application/octet-stream")


@session_router.post("/{transfer_id}/commit")
async def commit_push(
    request: Request,
    transfer_id: str,
    session_id: str,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """CLI 传完之后调这个，服务端校验完整性再让那台电脑来取。"""
    transfer = _owned_transfer(transfer_id, session_id, user_id, store)
    if transfer.direction != "push":
        raise HTTPException(400, "只有 push 方向需要 commit")
    if transfer.received != transfer.total_size:
        raise HTTPException(
            409, f"内容不完整：已收到 {transfer.received} / {transfer.total_size}"
        )
    if not store.verify_checksum(transfer):
        store.mark(transfer, "failed", "校验和不匹配")
        raise HTTPException(409, "校验和不匹配，内容在传输中损坏了")

    store.mark(transfer, "delivering")
    base = str(request.base_url).rstrip("/")
    try:
        # 只等一个"收到了"的应答，真正的搬运在那台电脑上后台跑，完成或失败由它回报。
        # 同步等完的话，2 GB 会挂起一个近两小时的 RPC future，而且 CLI 全程看不到进度。
        await _rpc(
            registry,
            instance,
            "transfer_pull",
            {
                "transfer_id": transfer.id,
                "token": transfer.token,
                "path": transfer.remote_path,
                "url": f"{base}/api/daemon/transfers/{transfer.id}",
                "size": transfer.total_size,
                "chunk_size": DEFAULT_CHUNK_BYTES,
            },
            timeout=30,
        )
    except HTTPException as exc:
        store.mark(transfer, "failed", str(exc.detail))
        if exc.status_code == 409 and "版本" in str(exc.detail):
            raise HTTPException(409, UPGRADE_CODE) from exc
        raise
    return _to_response(transfer)


@session_router.delete("/{transfer_id}", status_code=204)
def delete_transfer(
    transfer_id: str,
    session_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> None:
    _owned_transfer(transfer_id, session_id, user_id, store)
    store.delete(transfer_id)


# --------------- daemon 侧（只认票据）---------------
#
# 这些路径在 API key 中间件的白名单里：daemon 手上只有控制连接下发的一次性票据，
# 没有用户凭据。票据与单次传输绑定、不可猜、会过期。

daemon_router = APIRouter(prefix="/api/daemon/transfers", tags=["daemon"])


@daemon_router.put("/{transfer_id}/chunk")
async def upload_chunk_from_daemon(
    request: Request,
    transfer_id: str,
    token: str = Query(...),
    offset: int = Query(...),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    transfer = _ticket_transfer(transfer_id, token, store)
    if transfer.direction != "pull":
        raise HTTPException(400, "只有 pull 方向能由电脑上传")
    data = await request.body()
    try:
        store.append_chunk(transfer, offset, data)
    except TransferError as exc:
        raise HTTPException(409, str(exc)) from exc
    if transfer.received == transfer.total_size:
        if store.verify_checksum(transfer):
            store.mark(transfer, "ready")
        else:
            store.mark(transfer, "failed", "校验和不匹配")
    return _to_response(transfer)


@daemon_router.get("/{transfer_id}/content")
def download_content_to_daemon(
    transfer_id: str,
    token: str = Query(...),
    offset: int = Query(0),
    length: int = Query(DEFAULT_CHUNK_BYTES),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> Response:
    """按 offset/length 取一段。daemon 断线重来时自己记得取到哪儿了。"""
    transfer = _ticket_transfer(transfer_id, token, store)
    if transfer.direction != "push":
        raise HTTPException(400, "只有 push 方向能由电脑下载")
    if offset < 0 or offset > transfer.total_size:
        raise HTTPException(416, "位置超出文件范围")
    with transfer.temp_path.open("rb") as handle:
        handle.seek(offset)
        chunk = handle.read(max(0, min(length, DEFAULT_CHUNK_BYTES)))
    return Response(content=chunk, media_type="application/octet-stream")


@daemon_router.get("/{transfer_id}/state")
def transfer_state_for_daemon(
    transfer_id: str,
    token: str = Query(...),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """电脑重试之前对齐续传点：上一块可能已经写进去了，只是应答没回来。"""
    return _to_response(_ticket_transfer(transfer_id, token, store))


@daemon_router.post("/{transfer_id}/complete")
def report_complete(
    transfer_id: str,
    token: str = Query(...),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """电脑把文件落到本地磁盘之后回报。push 方向的终点在那台电脑上，服务端看不见。"""
    transfer = _ticket_transfer(transfer_id, token, store)
    if transfer.direction != "push":
        raise HTTPException(400, "只有 push 方向需要回报完成")
    store.mark(transfer, "done")
    return _to_response(transfer)


@daemon_router.post("/{transfer_id}/failed")
def report_failure(
    transfer_id: str,
    token: str = Query(...),
    reason: str = Query(""),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """电脑那边搬不动了就报回来，别让 CLI 一直轮询到超时。"""
    transfer = _ticket_transfer(transfer_id, token, store)
    store.mark(transfer, "failed", reason or "远程电脑报告传输失败")
    return _to_response(transfer)
