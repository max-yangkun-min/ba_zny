"""Qwen ASR bridge with explicit endpoint and response-mode selection.

The model name alone does not identify the wire protocol.  This module keeps
``audio_transcriptions`` and ``chat_completions`` as separate request builders
and only enables SSE parsing when ``stream`` is explicitly configured.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import wave
from dataclasses import dataclass, field
from typing import Any, Literal

import httpx

from blade_agent.host.llm.config import get_ssl_verify
from blade_agent.server.asr.base import AsrCallbacks

log = logging.getLogger(__name__)

QwenAsrApiMode = Literal["audio_transcriptions", "chat_completions"]
QWEN_ASR_HOTFIX_VERSION = "protocol-matrix-20260821"
_ASR_OPEN = "<asr_text>"
_ASR_CLOSE = "</asr_text>"
_MIN_PCM_BYTES = int(16000 * 0.2) * 2
_MAX_PCM_BYTES = 16000 * 2 * 60 * 5
_CONTROL_TOKENS = (_ASR_OPEN, _ASR_CLOSE, "language", "None")


@dataclass(slots=True)
class QwenAsrConfig:
    """Runtime settings for one Qwen ASR session."""

    base_url: str
    model: str = "qwen3-asr"
    language: str = "zh"
    api_key: str = ""
    api_mode: QwenAsrApiMode = "audio_transcriptions"
    # Existing private Qwen deployments rely on SSE unless an administrator
    # explicitly switches the runtime setting off.
    stream: bool = True
    request_timeout: float = 30.0
    probe_timeout: float = 5.0
    extra_form: dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.api_mode not in ("audio_transcriptions", "chat_completions"):
            raise ValueError(f"不支持的 Qwen 提交方式: {self.api_mode!r}")


class AsrBufferOverflow(RuntimeError):
    """Raised when one recording exceeds the in-memory safety limit."""


def _pcm16_mono_16k_to_wav(pcm: bytes) -> bytes:
    """Wrap the frontend's PCM16/16kHz/mono bytes in a WAV container."""

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(pcm)
    return buf.getvalue()


def _extract_asr_text(buffer: str) -> tuple[str, bool]:
    """Return visible text enclosed by the model's optional ASR tags."""

    start = buffer.find(_ASR_OPEN)
    if start < 0:
        return "", False
    inner = buffer[start + len(_ASR_OPEN) :]
    end = inner.find(_ASR_CLOSE)
    if end >= 0:
        return inner[:end], True
    return inner, False


def _fallback_strip_control(raw: str) -> str:
    """Clean control tokens when a provider omits ``<asr_text>`` tags."""

    cleaned = raw
    for token in _CONTROL_TOKENS:
        cleaned = cleaned.replace(token, " ")
    return " ".join(cleaned.split())


def _content_text(value: Any) -> str:
    """Extract text from OpenAI-style string or content-part values."""

    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    raise ValueError("Qwen ASR response content must be a string or list")


def _safe_error_message(exc: Exception) -> str:
    """Keep callback errors useful without echoing URLs or response bodies."""

    if isinstance(exc, httpx.TimeoutException):
        return "Qwen ASR request timed out"
    if isinstance(exc, httpx.HTTPError):
        return "Qwen ASR connection failed"
    return str(exc)


def _json_object(resp: httpx.Response) -> dict[str, Any]:
    """Decode and type-check a non-streaming JSON response."""

    try:
        payload = resp.json()
    except (ValueError, json.JSONDecodeError) as exc:
        raise ValueError("Qwen ASR response is not valid JSON") from exc
    if not isinstance(payload, dict):
        raise ValueError("Qwen ASR response JSON must be an object")
    return payload


class QwenAsrBridge:
    """Batch transcription bridge with optional SSE callbacks."""

    def __init__(self, config: QwenAsrConfig, callbacks: AsrCallbacks) -> None:
        self._config = config
        self._cb = callbacks
        self._buffer = bytearray()
        self._closed = False
        self._overflowed = False

    async def start(self) -> None:
        """Probe service reachability without guessing its ASR protocol."""

        url = self._config.base_url.rstrip("/") + "/models"
        headers = self._headers()
        try:
            async with httpx.AsyncClient(
                timeout=self._config.probe_timeout, verify=get_ssl_verify()
            ) as client:
                resp = await client.get(url, headers=headers)
                resp.raise_for_status()
        except httpx.HTTPError as exc:
            raise RuntimeError("无法连接 Qwen ASR 服务") from exc

    async def send_audio(self, pcm: bytes, is_last: bool) -> None:
        """Buffer PCM and submit once the caller marks the recording complete."""

        if self._closed or self._overflowed:
            return
        if pcm:
            if len(self._buffer) + len(pcm) > _MAX_PCM_BYTES:
                self._overflowed = True
                await self._cb.on_error("录音超过单段上限（5 分钟）")
                await self._cb.on_closed()
                self._closed = True
                return
            self._buffer.extend(pcm)
        if is_last:
            await self.stop()

    async def stop(self) -> None:
        """Submit the buffered recording and close callbacks exactly once."""

        if self._closed:
            return
        self._closed = True
        try:
            if len(self._buffer) < _MIN_PCM_BYTES:
                await self._cb.on_final("")
                return
            await self._transcribe(bytes(self._buffer))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("qwen asr request failed: %s", type(exc).__name__)
            await self._cb.on_error(_safe_error_message(exc))
        finally:
            await self._cb.on_closed()

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self._config.api_key:
            headers["Authorization"] = f"Bearer {self._config.api_key}"
        return headers

    async def _transcribe(self, pcm: bytes) -> None:
        wav = _pcm16_mono_16k_to_wav(pcm)
        if self._config.api_mode == "audio_transcriptions":
            await self._transcribe_audio_transcriptions(wav)
        else:
            await self._transcribe_chat_completions(wav)

    async def _transcribe_audio_transcriptions(self, wav: bytes) -> None:
        """Call multipart ``/audio/transcriptions`` and parse JSON or SSE."""

        url = self._config.base_url.rstrip("/") + "/audio/transcriptions"
        data = {
            "model": self._config.model,
            "language": self._config.language,
            "stream": str(self._config.stream).lower(),
            "response_format": "json",
            **self._config.extra_form,
        }
        files = {"file": ("speech.wav", wav, "audio/wav")}
        async with httpx.AsyncClient(
            timeout=self._config.request_timeout, verify=get_ssl_verify()
        ) as client:
            if self._config.stream:
                async with client.stream(
                    "POST", url, headers=self._headers(), data=data, files=files
                ) as resp:
                    await self._ensure_success(resp)
                    self._ensure_sse_content_type(resp)
                    emitted, raw, saw_tag = await self._consume_sse(resp)
                final_text = emitted.strip() if saw_tag else _fallback_strip_control(raw).strip()
                await self._cb.on_final(final_text)
                return
            resp = await client.post(url, headers=self._headers(), data=data, files=files)
            await self._ensure_success(resp)
            if "json" not in resp.headers.get("content-type", "").lower():
                raise ValueError("Qwen ASR response Content-Type is not JSON")
            payload = _json_object(resp)
            text = payload.get("text")
            if not isinstance(text, str):
                raise ValueError("Qwen ASR response is missing string field 'text'")
            await self._cb.on_final(text)

    async def _transcribe_chat_completions(self, wav: bytes) -> None:
        """Call JSON ``/chat/completions`` using an explicit audio_url part."""

        url = self._config.base_url.rstrip("/") + "/chat/completions"
        audio_data = base64.b64encode(wav).decode("ascii")
        payload = {
            "model": self._config.model,
            "messages": [
                {
                    "role": "user",
                    "content": [
                        {"type": "audio_url", "audio_url": {"url": f"data:audio/wav;base64,{audio_data}"}},
                        {"type": "text", "text": f"Transcribe this audio in {self._config.language}."},
                    ],
                }
            ],
            "stream": self._config.stream,
        }
        async with httpx.AsyncClient(
            timeout=self._config.request_timeout, verify=get_ssl_verify()
        ) as client:
            if self._config.stream:
                async with client.stream(
                    "POST", url, headers=self._headers(), json=payload
                ) as resp:
                    await self._ensure_success(resp)
                    self._ensure_sse_content_type(resp)
                    emitted, raw, saw_tag = await self._consume_sse(resp)
                final_text = emitted.strip() if saw_tag else _fallback_strip_control(raw).strip()
                await self._cb.on_final(final_text)
                return
            resp = await client.post(url, headers=self._headers(), json=payload)
            await self._ensure_success(resp)
            if "json" not in resp.headers.get("content-type", "").lower():
                raise ValueError("Qwen ASR response Content-Type is not JSON")
            body = _json_object(resp)
            choices = body.get("choices")
            if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
                raise ValueError("Qwen ASR response is missing 'choices'")
            message = choices[0].get("message")
            if not isinstance(message, dict) or "content" not in message:
                raise ValueError("Qwen ASR response is missing 'choices[0].message.content'")
            await self._cb.on_final(_content_text(message["content"]).strip())

    async def _ensure_success(self, resp: httpx.Response) -> None:
        if resp.status_code < 200 or resp.status_code >= 300:
            raise RuntimeError(f"Qwen ASR HTTP {resp.status_code}")

    @staticmethod
    def _ensure_sse_content_type(resp: httpx.Response) -> None:
        if "text/event-stream" not in resp.headers.get("content-type", "").lower():
            raise ValueError("Qwen ASR stream response Content-Type is not SSE")

    async def _consume_sse(self, resp: httpx.Response) -> tuple[str, str, bool]:
        """Parse SSE data lines; malformed JSON is an explicit protocol error."""

        raw = ""
        emitted = ""
        saw_tag = False
        lines = resp.aiter_lines()
        for line_number in range(1, 10_000_000):
            try:
                line = await lines.__anext__()
            except StopAsyncIteration:
                break
            if not line or not line.startswith("data:"):
                continue
            data = line[len("data:") :].strip()
            if not data:
                continue
            if data == "[DONE]":
                break
            try:
                chunk = json.loads(data)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Qwen ASR SSE line {line_number} is not valid JSON") from exc
            if not isinstance(chunk, dict):
                raise ValueError("Qwen ASR SSE payload must be an object")
            choices = chunk.get("choices")
            if not isinstance(choices, list):
                raise ValueError("Qwen ASR SSE payload is missing 'choices'")
            for choice in choices:
                if not isinstance(choice, dict):
                    raise ValueError("Qwen ASR SSE choice must be an object")
                delta = choice.get("delta")
                if not isinstance(delta, dict):
                    raise ValueError("Qwen ASR SSE choice is missing 'delta'")
                content = delta.get("content", "")
                if content is None:
                    continue
                piece = _content_text(content)
                raw += piece
            current, closed = _extract_asr_text(raw)
            if current or closed:
                saw_tag = True
            current = current.lstrip("\n")
            if current != emitted:
                emitted = current
                if not closed:
                    await self._cb.on_partial(emitted)
        return emitted, raw, saw_tag
