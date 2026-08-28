from __future__ import annotations

from blade_agent.server.asr.base import AsrCallbacks
from blade_agent.server.asr.factory import (
    AsrProviderNotConfigured,
    build_asr_bridge,
    is_asr_enabled,
)
from blade_agent.server.asr.settings import AsrSettings


async def _noop_text(_: str) -> None:
    pass


async def _noop_closed() -> None:
    pass


CALLBACKS = AsrCallbacks(
    on_partial=_noop_text,
    on_final=_noop_text,
    on_error=_noop_text,
    on_closed=_noop_closed,
)


def test_asr_environment_variables_are_ignored(monkeypatch) -> None:
    monkeypatch.setenv("ASR_PROVIDER", "qwen")
    monkeypatch.setenv("ASR_API_KEY", "environment-key")
    monkeypatch.setenv("ASR_BASE_URL", "https://environment.invalid/v1")
    monkeypatch.setenv("QWEN_ASR_API_KEY", "legacy-key")

    assert is_asr_enabled() is False
    try:
        build_asr_bridge(CALLBACKS)
    except AsrProviderNotConfigured as exc:
        assert "豆包 Seed-ASR 服务密钥" in str(exc)
    else:
        raise AssertionError("ASR environment variables must not enable the bridge")


def test_runtime_settings_are_used_without_restart() -> None:
    settings = AsrSettings(
        provider="qwen",
        api_key="runtime-key",
        base_url="https://runtime.example/v1",
        model="runtime-model",
        language="en",
        api_mode="audio_transcriptions",
        stream=False,
    )
    bridge = build_asr_bridge(CALLBACKS, settings=settings)

    assert bridge._config.base_url == "https://runtime.example/v1"
    assert bridge._config.model == "runtime-model"
    assert bridge._config.language == "en"
    assert bridge._config.api_key == "runtime-key"
    assert bridge._config.stream is False


def test_volcengine_uses_runtime_endpoint_and_resource() -> None:
    settings = AsrSettings(
        provider="volcengine",
        api_key="speech-app-key",
        base_url="wss://openspeech.bytedance.com/api/v3/sauc/bigmodel",
        resource_id="volc.seedasr.sauc.duration",
    )
    bridge = build_asr_bridge(CALLBACKS, settings=settings)

    assert bridge._config.api_key == "speech-app-key"
    assert bridge._config.endpoint.endswith("/api/v3/sauc/bigmodel")
    assert bridge._config.resource_id == "volc.seedasr.sauc.duration"


def test_default_settings_are_disabled() -> None:
    settings = AsrSettings()

    assert settings.enabled is False
    assert is_asr_enabled(settings=settings) is False
