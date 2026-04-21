"""Volcengine (豆包 seed-ASR) 流式语音识别 WebSocket 桥接。

浏览器不能在 WebSocket 握手时设 HTTP header，火山网关又只读 header，所以这里用
服务端持有 API Key 连火山，前端通过 Socket.IO 发 PCM / 收识别事件即可。

协议细节源自火山文档 https://www.volcengine.com/docs/6561/1354869 ：
- wss://openspeech.bytedance.com/api/v3/sauc/bigmodel
- 鉴权 header：X-Api-Key / X-Api-Resource-Id / X-Api-Connect-Id
- 4 字节自定义帧头 + gzip 载荷；音频帧末帧 seq 取负
"""

from __future__ import annotations

import asyncio
import gzip
import json
import logging
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import websockets

log = logging.getLogger(__name__)

_ENDPOINT = "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel"

_MSG_FULL_CLIENT = 0x1
_MSG_AUDIO_ONLY = 0x2
_MSG_FULL_SERVER = 0x9
_MSG_SERVER_ACK = 0xB
_MSG_SERVER_ERROR = 0xF

_FLAG_POS_SEQ = 0x1
_FLAG_NEG_SEQ = 0x3

_HEADER_BYTE0 = 0x11
_HEADER_BYTE2_JSON_GZIP = 0x11
_HEADER_BYTE2_RAW_GZIP = 0x01


def _header(msg_type: int, flags: int, byte2: int) -> bytes:
    return bytes([_HEADER_BYTE0, (msg_type << 4) | flags, byte2, 0x00])


@dataclass(slots=True)
class AsrBridgeConfig:
    api_key: str
    resource_id: str = "volc.seedasr.sauc.duration"


class AsrBridge:
    """单个识别会话：连一次火山、透传音频、把识别结果回调出去。

    回调都是 async，由上层协程调度。上层负责 on_error 后停止向 send_audio 推数据。
    """

    def __init__(
        self,
        config: AsrBridgeConfig,
        on_partial: Callable[[str], Awaitable[None]],
        on_final: Callable[[str], Awaitable[None]],
        on_error: Callable[[str], Awaitable[None]],
        on_closed: Callable[[], Awaitable[None]],
    ) -> None:
        self._config = config
        self._on_partial = on_partial
        self._on_final = on_final
        self._on_error = on_error
        self._on_closed = on_closed
        self._ws: websockets.ClientConnection | None = None
        self._seq = 0
        self._reader_task: asyncio.Task[None] | None = None
        self._last_frame_sent = False
        self._closing = False

    async def start(self) -> None:
        """建 WebSocket，发首包配置，启动读循环。"""
        connect_id = str(uuid.uuid4())
        headers = {
            "X-Api-Key": self._config.api_key,
            "X-Api-Resource-Id": self._config.resource_id,
            "X-Api-Connect-Id": connect_id,
        }
        self._ws = await websockets.connect(
            _ENDPOINT,
            additional_headers=headers,
            max_size=1_000_000_000,
            open_timeout=5,
        )
        await self._send_config()
        self._reader_task = asyncio.create_task(self._reader_loop())

    async def send_audio(self, pcm: bytes, is_last: bool) -> None:
        """把一段 PCM16 发给火山。末帧 is_last=True 必须发一次且仅一次。"""
        if self._ws is None or self._closing:
            return
        if self._last_frame_sent:
            return
        payload = gzip.compress(pcm)
        self._seq += 1
        seq = -self._seq if is_last else self._seq
        flags = _FLAG_NEG_SEQ if is_last else _FLAG_POS_SEQ
        frame = (
            _header(_MSG_AUDIO_ONLY, flags, _HEADER_BYTE2_RAW_GZIP)
            + seq.to_bytes(4, "big", signed=True)
            + len(payload).to_bytes(4, "big")
            + payload
        )
        try:
            await self._ws.send(frame)
            if is_last:
                self._last_frame_sent = True
        except websockets.ConnectionClosed as exc:
            if is_last:
                self._last_frame_sent = True
            await self._on_error(f"与 ASR 服务的连接已断开: {exc}")

    async def stop(self) -> None:
        """发末帧并等服务端 final 返回后关闭；可重入幂等。"""
        if self._closing:
            return
        # 先发末帧，再标记 closing，避免 send_audio 里的 _closing 提前拒掉末帧
        await self.send_audio(b"", is_last=True)
        self._closing = True

        if self._reader_task is not None:
            try:
                await asyncio.wait_for(self._reader_task, timeout=3.0)
            except asyncio.TimeoutError:
                self._reader_task.cancel()
                try:
                    await self._reader_task
                except (asyncio.CancelledError, Exception):
                    pass
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:
                pass

    async def _send_config(self) -> None:
        assert self._ws is not None
        config = {
            "user": {"uid": "blade-agent-web"},
            "audio": {
                "format": "pcm",
                "rate": 16000,
                "bits": 16,
                "channel": 1,
                "codec": "raw",
            },
            "request": {
                "model_name": "bigmodel",
                "enable_punc": True,
                "result_type": "single",
            },
        }
        payload = gzip.compress(json.dumps(config).encode())
        self._seq += 1
        frame = (
            _header(_MSG_FULL_CLIENT, _FLAG_POS_SEQ, _HEADER_BYTE2_JSON_GZIP)
            + self._seq.to_bytes(4, "big", signed=True)
            + len(payload).to_bytes(4, "big")
            + payload
        )
        await self._ws.send(frame)

    async def _reader_loop(self) -> None:
        assert self._ws is not None
        try:
            async for msg in self._ws:
                if isinstance(msg, bytes):
                    should_stop = await self._handle_frame(msg)
                    if should_stop:
                        break
        except websockets.ConnectionClosed:
            pass
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.exception("asr reader loop error")
            await self._on_error(f"读 ASR 流失败: {exc}")
        finally:
            await self._on_closed()

    async def _handle_frame(self, data: bytes) -> bool:
        """解析一帧。返回 True 表示对方已发送 last-result，可以停读。"""
        if len(data) < 4:
            return False
        msg_type = (data[1] >> 4) & 0xF
        flags = data[1] & 0xF
        compression = data[2] & 0xF
        offset = 4
        if (flags & _FLAG_POS_SEQ) and offset + 4 <= len(data):
            offset += 4

        if msg_type == _MSG_SERVER_ERROR:
            if offset + 4 > len(data):
                return True
            code = int.from_bytes(data[offset : offset + 4], "big")
            offset += 4
            body = b""
            if offset + 4 <= len(data):
                size = int.from_bytes(data[offset : offset + 4], "big")
                offset += 4
                body = data[offset : offset + size]
                if compression == 0x1:
                    try:
                        body = gzip.decompress(body)
                    except Exception:
                        log.warning("asr server error: gzip decompress failed")
            message = body.decode(errors="replace") if body else f"服务端错误 code={code}"
            await self._on_error(message)
            return True

        if msg_type == _MSG_FULL_SERVER:
            if offset + 4 > len(data):
                await self._on_error("协议错误: payload 长度缺失")
                return True
            size = int.from_bytes(data[offset : offset + 4], "big")
            offset += 4
            body = data[offset : offset + size]
            if compression == 0x1:
                try:
                    body = gzip.decompress(body)
                except Exception:
                    await self._on_error("协议错误: gzip 解压失败")
                    return True
            text = body.decode(errors="replace")
            is_last = (flags & _FLAG_NEG_SEQ) == _FLAG_NEG_SEQ
            await self._dispatch_result(text, is_last=is_last)
            return is_last

        if msg_type == _MSG_SERVER_ACK:
            return False
        return False

    async def _dispatch_result(self, text: str, is_last: bool) -> None:
        if not text:
            return
        try:
            payload = json.loads(text)
        except json.JSONDecodeError:
            log.warning("asr payload not JSON: %r", text[:200])
            return
        result = payload.get("result") or {}
        cur = result.get("text") or ""
        if not cur:
            return
        if is_last:
            await self._on_final(cur)
        else:
            await self._on_partial(cur)
