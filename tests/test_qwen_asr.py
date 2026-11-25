"""Qwen ASR 协议矩阵：外部服务全部由 respx stub 提供。"""

from __future__ import annotations

import json

import httpx
import pytest

from blade_agent.server.asr.base import AsrCallbacks
from blade_agent.server.asr.qwen import QwenAsrBridge, QwenAsrConfig

pytestmark = pytest.mark.respx(using="httpx")


class CallbackRecorder:
    def __init__(self) -> None:
        self.partial: list[str] = []
        self.final: list[str] = []
        self.errors: list[str] = []
        self.closed = 0

    def callbacks(self) -> AsrCallbacks:
        return AsrCallbacks(self.on_partial, self.on_final, self.on_error, self.on_closed)

    async def on_partial(self, text: str) -> None:
        self.partial.append(text)

    async def on_final(self, text: str) -> None:
        self.final.append(text)

    async def on_error(self, message: str) -> None:
        self.errors.append(message)

    async def on_closed(self) -> None:
        self.closed += 1


def _pcm() -> bytes:
    return b"\x00\x00" * 4000


@pytest.mark.asyncio
async def test_transcriptions_json_posts_multipart_and_emits_final(respx_mock) -> None:
    route = respx_mock.post("https://asr.example/v1/audio/transcriptions").mock(
        return_value=httpx.Response(200, json={"text": "你好"})
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(
            base_url="https://asr.example/v1", api_key="test-key", stream=False
        ),
        recorder.callbacks(),
    )

    await bridge.send_audio(_pcm(), is_last=True)

    assert route.called
    request = route.calls[0].request
    body = request.content
    assert b'name="file"' in body
    assert b'name="stream"' in body and b"false" in body
    assert recorder.final == ["你好"]
    assert recorder.errors == []
    assert recorder.closed == 1


@pytest.mark.asyncio
async def test_transcriptions_sse_emits_partial_and_final(respx_mock) -> None:
    stream = (
        'data: {"choices":[{"delta":{"content":"<asr_text>"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"</asr_text>"}}]}\n\n'
        "data: [DONE]\n\n"
    ).encode()
    route = respx_mock.post("https://asr.example/v1/audio/transcriptions").mock(
        return_value=httpx.Response(
            200, content=stream, headers={"content-type": "text/event-stream"}
        )
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(base_url="https://asr.example/v1", stream=True),
        recorder.callbacks(),
    )

    await bridge.send_audio(_pcm(), is_last=True)

    assert route.calls[0].request.content.find(b'name="stream"\r\n\r\ntrue') >= 0
    assert recorder.partial == ["你好"]
    assert recorder.final == ["你好"]
    assert recorder.errors == []


@pytest.mark.asyncio
async def test_chat_completions_json_uses_audio_message_and_choices_message(respx_mock) -> None:
    route = respx_mock.post("https://asr.example/v1/chat/completions").mock(
        return_value=httpx.Response(
            200,
            json={"choices": [{"message": {"content": "转写结果"}}]},
        )
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(
            base_url="https://asr.example/v1",
            api_mode="chat_completions",
            stream=False,
        ),
        recorder.callbacks(),
    )

    await bridge.send_audio(_pcm(), is_last=True)

    payload = json.loads(route.calls[0].request.content)
    assert payload["stream"] is False
    assert payload["messages"][0]["content"][0]["type"] == "audio_url"
    assert payload["messages"][0]["content"][0]["audio_url"]["url"].startswith(
        "data:audio/wav;base64,"
    )
    assert recorder.final == ["转写结果"]


@pytest.mark.asyncio
async def test_chat_completions_sse_reads_delta_content(respx_mock) -> None:
    stream = (
        'data: {"choices":[{"delta":{"content":"<asr_text>"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"流式"}}]}\n\n'
        'data: {"choices":[{"delta":{"content":"</asr_text>"}}]}\n\n'
        "data: [DONE]\n\n"
    ).encode()
    respx_mock.post("https://asr.example/v1/chat/completions").mock(
        return_value=httpx.Response(
            200, content=stream, headers={"content-type": "text/event-stream"}
        )
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(
            base_url="https://asr.example/v1",
            api_mode="chat_completions",
            stream=True,
        ),
        recorder.callbacks(),
    )

    await bridge.send_audio(_pcm(), is_last=True)

    assert recorder.partial == ["流式"]
    assert recorder.final == ["流式"]


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 404, 500])
async def test_http_error_emits_error_without_response_body(status: int, respx_mock) -> None:
    respx_mock.post("https://asr.example/v1/audio/transcriptions").mock(
        return_value=httpx.Response(status, content=b"secret response")
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(base_url="https://asr.example/v1", stream=False), recorder.callbacks()
    )

    await bridge.send_audio(_pcm(), is_last=True)

    assert recorder.final == []
    assert len(recorder.errors) == 1
    assert f"HTTP {status}" in recorder.errors[0]
    assert "secret response" not in recorder.errors[0]
    assert recorder.closed == 1


@pytest.mark.asyncio
async def test_invalid_json_missing_text_and_wrong_content_type_emit_error(respx_mock) -> None:
    route = respx_mock.post("https://asr.example/v1/audio/transcriptions")
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(base_url="https://asr.example/v1", stream=False), recorder.callbacks()
    )

    route.mock(return_value=httpx.Response(200, content=b"not-json", headers={"content-type": "text/plain"}))
    await bridge.send_audio(_pcm(), is_last=True)
    assert recorder.final == []
    assert "Content-Type" in recorder.errors[0]

    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(base_url="https://asr.example/v1", stream=False), recorder.callbacks()
    )
    route.mock(return_value=httpx.Response(200, json={"other": "value"}))
    await bridge.send_audio(_pcm(), is_last=True)
    assert recorder.final == []
    assert "missing string field 'text'" in recorder.errors[0]


@pytest.mark.asyncio
async def test_sse_protocol_errors_and_timeout_emit_error(respx_mock) -> None:
    respx_mock.post("https://asr.example/v1/audio/transcriptions").mock(
        return_value=httpx.Response(
            200,
            content=b'data: {"choices": [oops]}\n\n',
            headers={"content-type": "text/event-stream"},
        )
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(base_url="https://asr.example/v1", stream=True),
        recorder.callbacks(),
    )
    await bridge.send_audio(_pcm(), is_last=True)
    assert recorder.final == []
    assert "not valid JSON" in recorder.errors[0]

    class TimeoutClient:
        async def __aenter__(self) -> "TimeoutClient":
            return self

        async def __aexit__(self, *_: object) -> None:
            return None

        async def post(self, *_: object, **__: object) -> httpx.Response:
            raise httpx.ReadTimeout("stub timeout")

    original = httpx.AsyncClient
    httpx.AsyncClient = TimeoutClient  # type: ignore[assignment]
    try:
        recorder = CallbackRecorder()
        bridge = QwenAsrBridge(
            QwenAsrConfig(base_url="https://asr.example/v1", stream=False), recorder.callbacks()
        )
        await bridge.send_audio(_pcm(), is_last=True)
    finally:
        httpx.AsyncClient = original
    assert recorder.final == []
    assert recorder.errors


@pytest.mark.asyncio
async def test_chat_completion_asr_sends_runtime_identity(respx_mock, monkeypatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_VERSION", "test-release")
    route = respx_mock.post("https://asr.example/v1/chat/completions").mock(
        return_value=httpx.Response(200, json={"choices": [{"message": {"content": "OK"}}]}),
    )
    recorder = CallbackRecorder()
    bridge = QwenAsrBridge(
        QwenAsrConfig(base_url="https://asr.example/v1", api_mode="chat_completions", stream=False),
        recorder.callbacks(),
    )

    await bridge.send_audio(_pcm(), is_last=True)

    assert route.calls[0].request.headers.get_list("x-title") == ["Blade Agent test-release"]
    assert route.calls[0].request.headers["http-referer"] == "https://test-release.bladeai.com"
