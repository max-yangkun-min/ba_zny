"""Qwen3-ASR（vLLM OpenAI 兼容网关）桥接。

Qwen3-ASR 是批式模型：必须把完整音频一次性 POST 到 `/v1/audio/transcriptions`，
不像 Volcengine 能边说边吐 partial。为了给用户"流式"观感，这里：

1. `send_audio` 阶段把 PCM16 帧累积到内存 buffer（有硬上限防 OOM）
2. `stop` 时把 buffer 打包成 WAV，带 `stream=true` 调 Qwen
3. vLLM 返回 SSE token 流，优先从 `<asr_text>...</asr_text>` 标签间抽文本；
   整流结束都没见到标签时，退化用整段累积文本作为 final，避免静默吞结果

这样用户"说完→松手→文字以打字机方式流入输入框"。
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
import wave
from dataclasses import dataclass, field

import httpx

from blade_agent.host.llm.config import get_ssl_verify
from blade_agent.server.asr.base import AsrCallbacks

log = logging.getLogger(__name__)

_ASR_OPEN = "<asr_text>"
_ASR_CLOSE = "</asr_text>"

# 少于 0.2 秒的音频直接丢弃，避免调 Qwen 只拿到空文本还浪费一次请求
_MIN_PCM_BYTES = int(16000 * 0.2) * 2  # 16kHz * 0.2s * 2 bytes
# 单会话最长 5 分钟（16k mono PCM16 ≈ 9.6 MB），防止漏关麦把 worker 顶到 OOM
_MAX_PCM_BYTES = 16000 * 2 * 60 * 5

# vLLM 在 <asr_text> 外常见的控制/模板 token，作为 fallback 时的清洗词表
_CONTROL_TOKENS = ("<asr_text>", "</asr_text>", "language", "None")


@dataclass(slots=True)
class QwenAsrConfig:
    base_url: str
    model: str = "qwen3-asr"
    language: str = "zh"
    api_key: str = ""
    request_timeout: float = 30.0
    probe_timeout: float = 5.0
    extra_form: dict[str, str] = field(default_factory=dict)


class AsrBufferOverflow(RuntimeError):
    """录音超出单会话上限。"""


def _pcm16_mono_16k_to_wav(pcm: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(pcm)
    return buf.getvalue()


def _extract_asr_text(buffer: str) -> tuple[str, bool]:
    """从累积的模型输出里提取 <asr_text>...</asr_text> 之间的内容。

    返回 (当前可见文本, 是否已闭合)。闭合后再增长也不会再拼上。
    """
    start = buffer.find(_ASR_OPEN)
    if start < 0:
        return "", False
    inner = buffer[start + len(_ASR_OPEN) :]
    end = inner.find(_ASR_CLOSE)
    if end >= 0:
        return inner[:end], True
    return inner, False


def _fallback_strip_control(raw: str) -> str:
    """整流结束仍未见到 <asr_text> 时，尽量从整段模型输出里还原出转写文本。"""
    cleaned = raw
    for token in _CONTROL_TOKENS:
        cleaned = cleaned.replace(token, " ")
    return " ".join(cleaned.split())


class QwenAsrBridge:
    """Qwen3-ASR 批式识别，伪流式返回。"""

    def __init__(self, config: QwenAsrConfig, callbacks: AsrCallbacks) -> None:
        self._config = config
        self._cb = callbacks
        self._buffer = bytearray()
        self._closed = False
        self._overflowed = False

    async def start(self) -> None:
        """探活：打一次 /models 确认服务可达，否则让上层立刻发 asr:error。"""
        url = self._config.base_url.rstrip("/") + "/models"
        headers: dict[str, str] = {}
        if self._config.api_key:
            headers["Authorization"] = f"Bearer {self._config.api_key}"
        try:
            async with httpx.AsyncClient(
                timeout=self._config.probe_timeout, verify=get_ssl_verify()
            ) as client:
                resp = await client.get(url, headers=headers)
                resp.raise_for_status()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"无法连接 Qwen ASR ({url}): {exc}") from exc

    async def send_audio(self, pcm: bytes, is_last: bool) -> None:
        if self._closed or self._overflowed:
            return
        if pcm:
            if len(self._buffer) + len(pcm) > _MAX_PCM_BYTES:
                self._overflowed = True
                await self._cb.on_error("录音超过单段上限（5 分钟），已自动停止")
                await self._cb.on_closed()
                self._closed = True
                return
            self._buffer.extend(pcm)
        if is_last:
            # 兼容调用方可能用 is_last=True 代替 stop()
            await self.stop()

    async def stop(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            if len(self._buffer) < _MIN_PCM_BYTES:
                await self._cb.on_final("")
                return
            await self._transcribe(bytes(self._buffer))
        except httpx.HTTPError as exc:
            log.warning("qwen asr http error: %s", exc)
            await self._cb.on_error(f"调用 Qwen ASR 失败: {exc}")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.exception("qwen asr unexpected error")
            await self._cb.on_error(f"Qwen ASR 异常: {exc}")
        finally:
            await self._cb.on_closed()

    async def _transcribe(self, pcm: bytes) -> None:
        wav = _pcm16_mono_16k_to_wav(pcm)
        url = self._config.base_url.rstrip("/") + "/audio/transcriptions"
        headers: dict[str, str] = {}
        if self._config.api_key:
            headers["Authorization"] = f"Bearer {self._config.api_key}"

        data: dict[str, str] = {
            "model": self._config.model,
            "language": self._config.language,
            "stream": "true",
            "response_format": "json",
        }
        data.update(self._config.extra_form)
        files = {"file": ("speech.wav", wav, "audio/wav")}

        async with httpx.AsyncClient(
            timeout=self._config.request_timeout, verify=get_ssl_verify()
        ) as client:
            async with client.stream(
                "POST", url, headers=headers, data=data, files=files
            ) as resp:
                if resp.status_code >= 400:
                    body = await resp.aread()
                    await self._cb.on_error(
                        f"Qwen ASR HTTP {resp.status_code}: "
                        f"{body.decode('utf-8', errors='replace')[:200]}"
                    )
                    return
                emitted, raw, saw_tag = await self._consume_sse(resp)

        if saw_tag:
            final_text = emitted.strip()
        else:
            # 标签缺失：用清洗过的整段 raw 作为 final，别静默吞结果
            final_text = _fallback_strip_control(raw).strip()
            if final_text:
                log.warning("qwen asr: <asr_text> tag missing, using raw fallback")
        await self._cb.on_final(final_text)

    async def _consume_sse(self, resp: httpx.Response) -> tuple[str, str, bool]:
        """读 SSE，返回 (可见文本, 全部 raw, 是否见过 asr_text 标签)。"""
        raw = ""
        emitted = ""
        saw_tag = False
        async for line in resp.aiter_lines():
            if not line or not line.startswith("data:"):
                continue
            data = line[len("data:") :].strip()
            if not data or data == "[DONE]":
                continue
            try:
                chunk = json.loads(data)
            except json.JSONDecodeError:
                log.warning("qwen asr: non-JSON sse line: %r", line[:200])
                continue
            for choice in chunk.get("choices") or []:
                delta = (choice.get("delta") or {}).get("content") or ""
                if delta:
                    raw += delta
            current, closed = _extract_asr_text(raw)
            if current or closed:
                saw_tag = True
            current = current.lstrip("\n")
            if current != emitted:
                emitted = current
                if not closed:
                    await self._cb.on_partial(emitted)
        return emitted, raw, saw_tag
