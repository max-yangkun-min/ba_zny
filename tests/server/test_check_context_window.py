from __future__ import annotations

from typing import Any

import httpx
import pytest

from blade_agent.host.llm.config import EngineConfig
from blade_agent.services.env_checks import check_context_window


class _FakeAsyncClient:
    def __init__(self, responses: list[httpx.Response]) -> None:
        self._responses = responses

    async def __aenter__(self) -> _FakeAsyncClient:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        return None

    async def post(self, url: str, *, json: dict[str, Any], headers: dict[str, str]) -> httpx.Response:
        assert url.endswith("/chat/completions")
        assert json["model"] == "test-model"
        assert "messages" in json
        assert "Authorization" in headers
        if not self._responses:
            raise AssertionError("no fake response left")
        return self._responses.pop(0)


def _response(status_code: int, body: dict[str, Any]) -> httpx.Response:
    request = httpx.Request("POST", "https://api.example.com/chat/completions")
    return httpx.Response(status_code, request=request, json=body)


def _install_new_client(monkeypatch: pytest.MonkeyPatch, responses: list[httpx.Response]) -> None:
    queue = responses

    def _factory(timeout: int = 30, verify: bool | None = None) -> _FakeAsyncClient:
        del timeout, verify
        return _FakeAsyncClient(queue)

    monkeypatch.setattr(check_context_window, "new_client", _factory)


def _make_cfg() -> EngineConfig:
    return EngineConfig(
        model="test-model",
        base_url="https://api.example.com",
        api_key="test-key",
    )


def test_format_latency_uses_adaptive_unit() -> None:
    assert check_context_window._format_latency(999) == "999 ms"
    assert check_context_window._format_latency(1_000).endswith(" s")
    assert check_context_window._format_latency(60_000).endswith(" min")


@pytest.mark.asyncio
async def test_probe_once_treats_http_200_error_as_overflow(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_new_client(
        monkeypatch,
        [
            _response(
                200,
                {
                    "error": {
                        "message": "maximum context length exceeded",
                        "code": "context_length_exceeded",
                    }
                },
            )
        ],
    )

    ok, reason, usage, overflow = await check_context_window._probe_once(_make_cfg(), 2048)

    assert ok is False
    assert overflow is True
    assert "context length" in reason.lower()
    assert usage == {}


@pytest.mark.asyncio
async def test_probe_once_treats_http_200_non_overflow_error_as_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_new_client(
        monkeypatch,
        [
            _response(
                200,
                {"error": {"message": "upstream provider internal error", "code": "internal_error"}},
            )
        ],
    )

    with pytest.raises(RuntimeError, match="模型返回错误"):
        await check_context_window._probe_once(_make_cfg(), 2048)


@pytest.mark.asyncio
async def test_run_records_real_usage_tokens_from_success_responses(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_new_client(
        monkeypatch,
        [
            _response(200, {"usage": {"prompt_tokens": 80, "total_tokens": 81}, "choices": [{}]}),
            _response(200, {"usage": {"prompt_tokens": 160, "total_tokens": 161}, "choices": [{}]}),
            _response(
                413,
                {"error": {"message": "prompt is too long", "code": "context_length_exceeded"}},
            ),
            _response(200, {"usage": {"prompt_tokens": 240, "total_tokens": 241}, "choices": [{}]}),
            _response(
                413,
                {"error": {"message": "token limit exceeded", "code": "context_length_exceeded"}},
            ),
        ],
    )
    monkeypatch.setattr(check_context_window, "_MIN_PROBE_TOKENS", 2)
    monkeypatch.setattr(check_context_window, "_MAX_PROBE_TOKENS", 8)
    monkeypatch.setattr(check_context_window, "_BINARY_SEARCH_STOP_GAP", 1)

    status, _message, config, _rec = await check_context_window.run(_make_cfg())

    assert status == "pass"
    assert config["estimated_max_total_tokens"] == 161
    assert config["estimated_max_prompt_tokens"] == 160
    assert config["estimated_max_probe_units"] == 4
    assert config["first_overflow_probe_units"] == 8
    attempts = config["probe_attempts"]
    assert isinstance(attempts, list) and attempts
    assert attempts[0]["actual_total_tokens"] == 81
    assert isinstance(attempts[0].get("latency_ms"), int)
    assert isinstance(attempts[0].get("latency"), str)


@pytest.mark.asyncio
async def test_run_stops_immediately_after_first_overflow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_new_client(
        monkeypatch,
        [
            _response(200, {"usage": {"prompt_tokens": 10_000, "total_tokens": 10_100}, "choices": [{}]}),
            _response(
                413,
                {"error": {"message": "prompt is too long", "code": "context_length_exceeded"}},
            ),
        ],
    )
    monkeypatch.setattr(check_context_window, "_MIN_PROBE_TOKENS", 10_000)
    monkeypatch.setattr(check_context_window, "_MAX_PROBE_TOKENS", 80_000)
    monkeypatch.setattr(check_context_window, "_BINARY_SEARCH_STOP_GAP", 5_000)

    cfg = EngineConfig(
        model="test-model",
        base_url="https://api.example.com",
        api_key="test-key",
        context_window=65_536,
    )
    status, _message, config, _rec = await check_context_window.run(cfg)

    assert status == "pass"
    assert config["estimated_max_total_tokens"] == 10_100
    assert config["first_overflow_probe_units"] == 65_435
    attempts = config["probe_attempts"]
    assert isinstance(attempts, list) and len(attempts) == 2
    assert attempts[1]["phase"] == "target_fast_path"
    overflow_attempts = [attempt for attempt in attempts if attempt.get("overflow") is True]
    assert overflow_attempts


@pytest.mark.asyncio
async def test_run_uses_target_fast_path_from_second_attempt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_new_client(
        monkeypatch,
        [
            _response(200, {"usage": {"prompt_tokens": 9_900, "total_tokens": 10_000}, "choices": [{}]}),
            _response(
                413,
                {"error": {"message": "maximum context length exceeded", "code": "context_length_exceeded"}},
            ),
        ],
    )
    monkeypatch.setattr(check_context_window, "_MIN_PROBE_TOKENS", 9_900)
    monkeypatch.setattr(check_context_window, "_MAX_PROBE_TOKENS", 20_000)
    monkeypatch.setattr(check_context_window, "_BINARY_SEARCH_STOP_GAP", 200)
    monkeypatch.setattr(check_context_window, "_TARGET_PROBE_ROUNDS", 0)

    cfg = EngineConfig(
        model="test-model",
        base_url="https://api.example.com",
        api_key="test-key",
        context_window=10_100,
    )
    status, _message, config, _rec = await check_context_window.run(cfg)

    assert status == "pass"
    attempts = config["probe_attempts"]
    assert isinstance(attempts, list)
    assert attempts[1]["phase"] == "target_fast_path"
    assert attempts[1]["probe_units"] == 9_999  # 10100 - (10000-9900) - 1


@pytest.mark.asyncio
async def test_run_recalculates_offset_every_success_round(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _install_new_client(
        monkeypatch,
        [
            _response(200, {"usage": {"prompt_tokens": 9_100, "total_tokens": 9_200}, "choices": [{}]}),
            _response(200, {"usage": {"prompt_tokens": 9_950, "total_tokens": 10_050}, "choices": [{}]}),
            _response(
                413,
                {"error": {"message": "maximum context length exceeded", "code": "context_length_exceeded"}},
            ),
        ],
    )
    monkeypatch.setattr(check_context_window, "_MIN_PROBE_TOKENS", 9_000)
    monkeypatch.setattr(check_context_window, "_MAX_PROBE_TOKENS", 20_000)

    cfg = EngineConfig(
        model="test-model",
        base_url="https://api.example.com",
        api_key="test-key",
        context_window=10_100,
    )
    status, _message, config, _rec = await check_context_window.run(cfg)

    assert status == "pass"
    attempts = config["probe_attempts"]
    assert isinstance(attempts, list) and len(attempts) == 3
    assert attempts[0]["probe_units"] == 9_000
    assert attempts[1]["probe_units"] == 9_899  # 10100 - (9200-9000) - 1
    assert attempts[2]["probe_units"] == 9_948  # 10100 - (10050-9899) - 1
    assert attempts[1]["phase"] == "target_fast_path"
