"""远程电脑的大文件传输：分块、可续传、经 server 落盘中转。

为什么不走 daemon 的控制连接：那条 WebSocket 是共享的——心跳、终端流、原生事件、
所有 RPC 都在上面。WebSocket 没有多路复用，一条大消息会把整条连接堵住，连 ping/pong
都过不去；而在线判定就挂在心跳上（90 秒不刷新判离线），传一次大文件足以让那台电脑
在列表里"离线"。加上 JSON 只能装 base64（膨胀 4/3）和 uvicorn 16 MiB 的帧上限，
控制通道的天花板是 12 MB。

所以大文件另开一条独立的 HTTP 连接，方向仍然是 daemon 主动拨出去（它多半在 NAT 后面），
由控制连接下发一次性票据。

**中转记录只在内存里。** 服务端重启会丢，但重启同时也会断掉 daemon 的控制连接，
在架构上是一致的；续传要对付的是网络抖动，那种情况下记录还在。
"""

from __future__ import annotations

import hashlib
import os
import secrets
import shutil
import tempfile
import threading
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

# 2 GB。独立连接不受控制通道 16 MiB 帧上限约束，这个数是给磁盘中转和耐心划的线。
MAX_TRANSFER_BYTES = 2 * 1024 * 1024 * 1024
# 单块大小。太小则往返次数多，太大则一次失败要重传的多。
DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024
# 传输闲置多久算废弃，由清理任务回收临时文件。
TRANSFER_IDLE_TIMEOUT = timedelta(minutes=30)

TOKEN_BYTES = 32


def _now() -> datetime:
    return datetime.now(timezone.utc)


class TransferError(Exception):
    pass


@dataclass
class Transfer:
    """一次文件搬运。``direction`` 是站在会话这边说的。

    - ``pull``：远程电脑 → 会话工作区。daemon 往 server 上传，CLI 再来取。
    - ``push``：会话工作区 → 远程电脑。CLI 往 server 上传，daemon 再来取。
    """

    id: str
    token: str
    session_id: str
    daemon_id: str
    user_id: str
    direction: str
    remote_path: str
    total_size: int
    sha256: str | None
    temp_path: Path
    received: int = 0
    state: str = "uploading"
    error: str | None = None
    created_at: datetime = field(default_factory=_now)
    updated_at: datetime = field(default_factory=_now)

    @property
    def is_terminal(self) -> bool:
        return self.state in {"done", "failed"}


class ComputerTransferStore:
    """进程内的传输登记表。线程安全。"""

    def __init__(self, root: Path) -> None:
        self._root = root
        self._root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._transfers: dict[str, Transfer] = {}
        self._by_token: dict[str, str] = {}

    # ---- 生命周期 ----

    def create(
        self,
        *,
        session_id: str,
        daemon_id: str,
        user_id: str,
        direction: str,
        remote_path: str,
        total_size: int,
        sha256: str | None = None,
    ) -> Transfer:
        if direction not in {"push", "pull"}:
            raise TransferError(f"未知的传输方向：{direction}")
        if total_size < 0 or total_size > MAX_TRANSFER_BYTES:
            raise TransferError(
                f"文件大小超过 {MAX_TRANSFER_BYTES // (1024 * 1024 * 1024)} GB 上限"
            )
        transfer_id = f"tr_{secrets.token_hex(12)}"
        # 票据就是这条 HTTP 通道的全部凭据，必须不可猜。
        token = secrets.token_urlsafe(TOKEN_BYTES)
        handle, raw_path = tempfile.mkstemp(prefix=f"{transfer_id}-", dir=self._root)
        os.close(handle)
        transfer = Transfer(
            id=transfer_id,
            token=token,
            session_id=session_id,
            daemon_id=daemon_id,
            user_id=user_id,
            direction=direction,
            remote_path=remote_path,
            total_size=total_size,
            sha256=sha256,
            temp_path=Path(raw_path),
        )
        with self._lock:
            self._transfers[transfer_id] = transfer
            self._by_token[token] = transfer_id
        return transfer

    def get(self, transfer_id: str) -> Transfer | None:
        with self._lock:
            return self._transfers.get(transfer_id)

    def get_by_token(self, transfer_id: str, token: str) -> Transfer | None:
        """票据必须和 transfer 对上，光有 id 或光有票据都不行。"""
        with self._lock:
            owner = self._by_token.get(token)
            if owner is None or owner != transfer_id:
                return None
            return self._transfers.get(transfer_id)

    def delete(self, transfer_id: str) -> bool:
        with self._lock:
            transfer = self._transfers.pop(transfer_id, None)
            if transfer is None:
                return False
            self._by_token.pop(transfer.token, None)
        transfer.temp_path.unlink(missing_ok=True)
        return True

    # ---- 写入 ----

    def append_chunk(self, transfer: Transfer, offset: int, data: bytes) -> Transfer:
        """按 offset 顺序追加。乱序直接拒绝——续传的语义就是"从已提交处继续"。

        返回后 ``received`` 是权威的续传点：客户端断线重来时先读它，从那里接着传。
        """
        with self._lock:
            if transfer.is_terminal:
                raise TransferError(f"传输已结束（{transfer.state}），不能继续写入")
            if offset != transfer.received:
                raise TransferError(
                    f"块的位置对不上：期望从 {transfer.received} 开始，收到 {offset}"
                )
            if transfer.received + len(data) > transfer.total_size:
                raise TransferError("写入超过了声明的文件大小")
            with transfer.temp_path.open("ab") as handle:
                handle.write(data)
            transfer.received += len(data)
            transfer.updated_at = _now()
            return transfer

    def touch(self, transfer: Transfer) -> None:
        """标记这次传输仍在活动。

        闲置判定原来只在写入时刷新，**读完全不刷**：daemon 正在下载一个 push、
        或者 CLI 正在取一个 ready 的 pull，超过闲置阈值就会被当成废弃删掉，
        对方的下一个分块请求直接 404。2 GB / 30 分钟 ≈ 1.1 MB/s，慢于这个速度
        的链路必然失败——而两端客户端的超时都给到了小时级，等于自己打自己。
        """
        with self._lock:
            transfer.updated_at = _now()

    def mark(self, transfer: Transfer, state: str, error: str | None = None) -> Transfer:
        with self._lock:
            transfer.state = state
            transfer.error = error
            transfer.updated_at = _now()
            return transfer

    def verify_checksum(self, transfer: Transfer) -> bool:
        """声明了 sha256 才校验。中转落盘之后校验一次，别把损坏的内容再送出去。"""
        if not transfer.sha256:
            return True
        digest = hashlib.sha256()
        with transfer.temp_path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
        return digest.hexdigest() == transfer.sha256

    # ---- 清理 ----

    def sweep(self, *, now: datetime | None = None) -> int:
        """回收闲置太久的传输，以及磁盘上没有记录认领的孤儿文件。

        只扫内存记录是不够的：服务端重启之后记录全没了，上一轮留下的临时文件
        就再也没人认领，2 GB 一份堆在盘上。所以这里同时按磁盘扫一遍。
        """
        moment = now or _now()
        stale = [
            transfer_id
            for transfer_id, transfer in list(self._transfers.items())
            if moment - transfer.updated_at > TRANSFER_IDLE_TIMEOUT
        ]
        for transfer_id in stale:
            self.delete(transfer_id)

        known = {t.temp_path for t in self._transfers.values()}
        orphans = 0
        for path in self._root.glob("tr_*"):
            if path in known or not path.is_file():
                continue
            try:
                touched = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc)
            except OSError:
                continue
            if moment - touched > TRANSFER_IDLE_TIMEOUT:
                path.unlink(missing_ok=True)
                orphans += 1
        return len(stale) + orphans

    def sweep_orphans_on_start(self) -> int:
        """启动时清掉上一轮遗留的全部中转文件——它们已经没有任何记录认领了。"""
        removed = 0
        for path in self._root.glob("tr_*"):
            if path.is_file():
                path.unlink(missing_ok=True)
                removed += 1
        return removed

    def discard_all(self) -> None:
        """进程退出时清空中转目录。"""
        for transfer_id in list(self._transfers):
            self.delete(transfer_id)
        shutil.rmtree(self._root, ignore_errors=True)
