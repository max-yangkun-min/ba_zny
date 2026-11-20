"""大文件在会话工作区与远程电脑之间搬运（REST）。

两条独立的 HTTP 通道，都不经 daemon 的控制连接——那条 WebSocket 是共享的，
一条大消息会把心跳一起堵住，而在线判定就挂在心跳上。

方向站在会话这边说：

- ``pull`` 远程电脑 → 会话工作区：daemon 把文件分块推到 server，CLI 再来取
- ``push`` 会话工作区 → 远程电脑：CLI 把文件分块推到 server，daemon 再来取

两端都按 offset 顺序传，``received`` 是权威续传点，断了从那里接着来。
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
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
    daemon_id: str | None = None,
) -> Transfer:
    """归属校验。

    ``daemon_id`` 不是可选的装饰：URL 里的电脑必须就是创建这次传输的那台，
    否则拿 A 的传输走 B 的地址 commit，会把文件按 A 的路径写到 B 上去。
    """
    transfer = store.get(transfer_id)
    if transfer is None or transfer.user_id != user_id or transfer.session_id != session_id:
        raise HTTPException(404, "传输不存在")
    if daemon_id is not None and transfer.daemon_id != daemon_id:
        raise HTTPException(404, "传输不属于这台电脑")
    return transfer


async def _read_bounded_body(request: Request, transfer: Transfer, offset: int) -> bytes:
    """带上限地读请求体。

    ``await request.body()`` 会把整个请求先缓冲进内存再交给上层校验。生产代理
    允许很大的请求体，所以一个畸形或误发的请求能在"块最大 8 MB"的约定下
    直接吃掉几 GB 内存。这里先看 Content-Length，再边收边卡上限。
    """
    remaining = transfer.total_size - offset
    limit = min(DEFAULT_CHUNK_BYTES, max(0, remaining))
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > limit:
                raise HTTPException(413, f"单块最多 {limit} 字节")
        except ValueError as exc:
            raise HTTPException(400, "Content-Length 不是合法数字") from exc

    buffer = bytearray()
    async for piece in request.stream():
        buffer.extend(piece)
        if len(buffer) > limit:
            raise HTTPException(413, f"单块最多 {limit} 字节")
    return bytes(buffer)


def _slice_response(
    store: ComputerTransferStore, transfer: Transfer, offset: int, length: int
) -> Response:
    """取中转文件的一段。

    读也算活动：不刷 ``updated_at`` 的话，一个下了半小时还没下完的大文件会被
    闲置清扫直接删掉，下一个分块请求得到 404。
    """
    if offset < 0 or offset > transfer.total_size:
        raise HTTPException(416, "位置超出文件范围")
    store.touch(transfer)
    with transfer.temp_path.open("rb") as handle:
        handle.seek(offset)
        chunk = handle.read(max(0, min(length, DEFAULT_CHUNK_BYTES)))
    return Response(content=chunk, media_type="application/octet-stream")


def _ticket_transfer(
    transfer_id: str, token: str, store: ComputerTransferStore
) -> Transfer:
    """daemon 那条连接的唯一凭据就是票据。"""
    transfer = store.get_by_token(transfer_id, token)
    if transfer is None:
        raise HTTPException(404, "传输不存在或票据无效")
    return transfer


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
        transfer = await asyncio.to_thread(
            store.create,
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
        try:
            await _rpc(
                registry,
                instance,
                "transfer_push",
                {
                    "transfer_id": transfer.id,
                    "token": transfer.token,
                    "path": native,
                    "endpoint": f"/api/daemon/transfers/{transfer.id}",
                    "chunk_size": DEFAULT_CHUNK_BYTES,
                },
                timeout=30,
            )
        except HTTPException as exc:
            await asyncio.to_thread(store.delete, transfer.id)
            if exc.status_code == 409 and "版本" in str(exc.detail):
                raise HTTPException(409, UPGRADE_CODE) from exc
            raise
    return _to_response(transfer)


@session_router.get("/{transfer_id}")
def get_transfer(
    transfer_id: str,
    session_id: str,
    instance: DaemonInstance = Depends(_operable_dep),
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """``received`` 就是续传点：断线重来先读它，从那里接着传。"""
    transfer = _owned_transfer(transfer_id, session_id, user_id, store, instance.id)
    store.touch(transfer)
    return _to_response(transfer)


@session_router.put("/{transfer_id}/chunk")
async def upload_chunk_from_session(
    request: Request,
    transfer_id: str,
    session_id: str,
    offset: int = Query(...),
    instance: DaemonInstance = Depends(_operable_dep),
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    transfer = await asyncio.to_thread(_owned_transfer, transfer_id, session_id, user_id, store, instance.id)
    if transfer.direction != "push":
        raise HTTPException(400, "只有 push 方向能从会话这边上传")
    data = await _read_bounded_body(request, transfer, offset)
    try:
        await asyncio.to_thread(store.append_chunk, transfer, offset, data)
    except TransferError as exc:
        raise HTTPException(409, str(exc)) from exc
    return _to_response(transfer)


@session_router.get("/{transfer_id}/content")
def download_content_to_session(
    transfer_id: str,
    session_id: str,
    offset: int = Query(0),
    length: int = Query(DEFAULT_CHUNK_BYTES),
    instance: DaemonInstance = Depends(_operable_dep),
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> Response:
    """按 offset/length 取一段。

    和 daemon 侧对称：分块取才能断了从断点续，整文件一把流式给出去的话，
    连接一断客户端就只能从头再来一遍。
    """
    transfer = _owned_transfer(transfer_id, session_id, user_id, store, instance.id)
    if transfer.direction != "pull":
        raise HTTPException(400, "只有 pull 方向能从会话这边下载")
    if transfer.state != "ready":
        raise HTTPException(409, f"还没准备好（{transfer.state}）")
    return _slice_response(store, transfer, offset, length)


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
    transfer = await asyncio.to_thread(_owned_transfer, transfer_id, session_id, user_id, store, instance.id)
    if transfer.direction != "push":
        raise HTTPException(400, "只有 push 方向需要 commit")
    if transfer.received != transfer.total_size:
        raise HTTPException(
            409, f"内容不完整：已收到 {transfer.received} / {transfer.total_size}"
        )
    if not await asyncio.to_thread(store.verify_checksum, transfer):
        await asyncio.to_thread(store.mark, transfer, "failed", "校验和不匹配")
        raise HTTPException(409, "校验和不匹配，内容在传输中损坏了")

    await asyncio.to_thread(store.mark, transfer, "delivering")
    try:
        await _rpc(
            registry,
            instance,
            "transfer_pull",
            {
                "transfer_id": transfer.id,
                "token": transfer.token,
                "path": transfer.remote_path,
                "endpoint": f"/api/daemon/transfers/{transfer.id}",
                "size": transfer.total_size,
                "chunk_size": DEFAULT_CHUNK_BYTES,
            },
            timeout=30,
        )
    except HTTPException as exc:
        await asyncio.to_thread(store.mark, transfer, "failed", str(exc.detail))
        if exc.status_code == 409 and "版本" in str(exc.detail):
            raise HTTPException(409, UPGRADE_CODE) from exc
        raise
    return _to_response(transfer)


@session_router.delete("/{transfer_id}", status_code=204)
def delete_transfer(
    transfer_id: str,
    session_id: str,
    instance: DaemonInstance = Depends(_operable_dep),
    user_id: str = Depends(deps.get_current_user_id),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> None:
    _owned_transfer(transfer_id, session_id, user_id, store, instance.id)
    store.delete(transfer_id)


daemon_router = APIRouter(prefix="/api/daemon/transfers", tags=["daemon"])


@daemon_router.put("/{transfer_id}/chunk")
async def upload_chunk_from_daemon(
    request: Request,
    transfer_id: str,
    token: str = Query(...),
    offset: int = Query(...),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    transfer = await asyncio.to_thread(_ticket_transfer, transfer_id, token, store)
    if transfer.direction != "pull":
        raise HTTPException(400, "只有 pull 方向能由电脑上传")
    data = await _read_bounded_body(request, transfer, offset)
    try:
        await asyncio.to_thread(store.append_chunk, transfer, offset, data)
    except TransferError as exc:
        raise HTTPException(409, str(exc)) from exc
    if transfer.received == transfer.total_size:
        if await asyncio.to_thread(store.verify_checksum, transfer):
            await asyncio.to_thread(store.mark, transfer, "ready")
        else:
            await asyncio.to_thread(store.mark, transfer, "failed", "校验和不匹配")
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
    return _slice_response(store, transfer, offset, length)


@daemon_router.get("/{transfer_id}/state")
def transfer_state_for_daemon(
    transfer_id: str,
    token: str = Query(...),
    store: ComputerTransferStore = Depends(deps.get_computer_transfer_store),
) -> TransferResponse:
    """电脑重试之前对齐续传点：上一块可能已经写进去了，只是应答没回来。"""
    transfer = _ticket_transfer(transfer_id, token, store)
    store.touch(transfer)
    return _to_response(transfer)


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
