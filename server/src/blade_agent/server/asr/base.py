"""ASR provider 的通用协议。

所有 provider 都把前端送来的 PCM16 / 16kHz / mono 音频流喂进来，通过 4 个 async
回调把识别结果吐出去。具体是 WebSocket 实时流式还是"先攒后送"的批式，由各个
provider 自己决定。
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Protocol


@dataclass(slots=True, frozen=True)
class AsrCallbacks:
    on_partial: Callable[[str], Awaitable[None]]
    on_final: Callable[[str], Awaitable[None]]
    on_error: Callable[[str], Awaitable[None]]
    on_closed: Callable[[], Awaitable[None]]


class AsrBridge(Protocol):
    """单个识别会话的生命周期：start → N × send_audio → stop。"""

    async def start(self) -> None:
        """建立会话（如果需要连接远端，在这里连）。"""

    async def send_audio(self, pcm: bytes, is_last: bool) -> None:
        """喂一段 PCM16 数据。末帧 is_last=True 最多一次。"""

    async def stop(self) -> None:
        """发末帧（如果还没发）并等待识别结束，幂等。"""
