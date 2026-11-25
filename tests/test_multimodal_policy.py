from __future__ import annotations


import httpx
import pytest

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.llm import model_capabilities
from blade_agent.host.orchestrator.multimodal_policy import (
    build_multimodal_policy,
)


@pytest.fixture(autouse=True)
def _isolate_capabilities_cache():
    model_capabilities.clear_model_capabilities_cache()
    yield
    model_capabilities.clear_model_capabilities_cache()


def test_multimodal_policy_uses_request_model_capabilities(monkeypatch) -> None:
    model_capabilities.clear_model_capability_overrides()
    monkeypatch.setenv("MODEL_ID", "text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "text-model", "input_modalities": ["text"]},
                    {"id": "vision-model", "input_modalities": ["text", "image"]},
                ]
            },
        ),
    )

    policy = build_multimodal_policy(
        profile=None,
        llm_config=LLMRequestConfig(model="vision-model"),
    )

    assert policy.model == "vision-model"
    assert policy.supports_image_input is True
    assert policy.source == "remote"


def test_multimodal_policy_resolves_provider_route_to_wire_model(monkeypatch) -> None:
    model_capabilities.clear_model_capability_overrides()
    remote_calls: list[str] = []

    def unexpected_remote_call(*args, **kwargs):
        remote_calls.append(str(args[0] if args else kwargs))
        raise AssertionError("已解析的图片能力不应再次请求模型目录")

    monkeypatch.setattr(model_capabilities.httpx, "get", unexpected_remote_call)
    route_id = "provider-openrouter::anthropic/claude-opus-4.8"
    profile = LLMProfile(
        model="anthropic/claude-opus-4.8",
        config_id=route_id,
        api_base="https://openrouter.ai/api/v1",
        supports_vision=True,
        model_capabilities_resolved=True,
    )

    policy = build_multimodal_policy(
        profile=profile,
        llm_config=LLMRequestConfig(model=route_id),
    )

    assert policy.model == "anthropic/claude-opus-4.8"
    assert policy.supports_image_input is True
    assert policy.source == "profile"
    assert remote_calls == []


def test_multimodal_policy_uses_unique_provider_prefixed_model_capabilities(monkeypatch) -> None:
    model_capabilities.clear_model_capability_overrides()
    monkeypatch.setenv("MODEL_ID", "qwen3.5-122b-int4")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "vllm-local/qwen3.5-122b-int4",
                        "architecture": {"input_modalities": ["text", "image"]},
                    }
                ]
            },
        ),
    )

    policy = build_multimodal_policy(
        profile=None,
        llm_config=LLMRequestConfig(model="qwen3.5-122b-int4"),
    )

    assert policy.supports_image_input is True
    assert policy.source == "remote"


def test_multimodal_policy_falls_back_to_text_only_when_capability_unknown(monkeypatch) -> None:
    model_capabilities.clear_model_capability_overrides()
    monkeypatch.setenv("MODEL_ID", "unknown-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(503, json={"error": "unavailable"}),
    )

    policy = build_multimodal_policy(
        profile=None,
        llm_config=LLMRequestConfig(model="unknown-model"),
    )

    assert policy.supports_image_input is False
    assert policy.source == "fallback"


def test_multimodal_policy_honors_runtime_text_only_override(monkeypatch) -> None:
    model_capabilities.clear_model_capability_overrides()
    monkeypatch.setenv("MODEL_ID", "vision-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    model_capabilities.mark_model_text_only("http://model.test/v1", "vision-model")

    policy = build_multimodal_policy(
        profile=None,
        llm_config=LLMRequestConfig(model="vision-model"),
    )

    assert policy.supports_image_input is False
    assert policy.source == "runtime"


def test_multimodal_policy_honors_resolved_profile_over_gateway_metadata(
    monkeypatch,
) -> None:
    model_capabilities.clear_model_capability_overrides()
    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "BladeAI/blade-max", "input_modalities": ["text"]},
                ]
            },
        ),
    )

    policy = build_multimodal_policy(
        profile=LLMProfile(
            model="BladeAI/blade-max",
            api_base="http://model.test/v1",
            supports_vision=True,
            model_capabilities_resolved=True,
        ),
        llm_config=LLMRequestConfig(model="BladeAI/blade-max"),
    )

    assert policy.supports_image_input is True
    assert policy.source == "profile"


def test_multimodal_policy_resolved_text_only_stays_disabled() -> None:
    """已解析 profile 声明不支持图片时，仍按配置直接拒绝。"""
    model_capabilities.clear_model_capability_overrides()
    policy = build_multimodal_policy(
        profile=LLMProfile(
            model="text-model",
            api_base="http://model.test/v1",
            supports_vision=False,
            model_capabilities_resolved=True,
        ),
        llm_config=LLMRequestConfig(model="text-model"),
    )

    assert policy.supports_image_input is False
    assert policy.source == "config"


def test_multimodal_policy_runtime_marker_beats_resolved_profile() -> None:
    """新鲜的运行期拒绝结果优先于已解析的能力声明。"""
    model_capabilities.clear_model_capability_overrides()
    model_capabilities.mark_model_text_only("http://model.test/v1", "gpt-vision")
    try:
        policy = build_multimodal_policy(
            profile=LLMProfile(
                model="gpt-vision",
                api_base="http://model.test/v1",
                supports_vision=True,
                model_capabilities_resolved=True,
            ),
            llm_config=LLMRequestConfig(model="gpt-vision"),
        )
        assert policy.supports_image_input is False
        assert policy.source == "runtime"
    finally:
        model_capabilities.clear_model_capability_overrides()


def test_multimodal_policy_keeps_name_guard_for_unresolved_capabilities() -> None:
    """未知能力的 DeepSeek V4 名字仍按纯文本处理，与 runner 的判定一致。"""
    model_capabilities.clear_model_capability_overrides()
    policy = build_multimodal_policy(
        profile=LLMProfile(
            model="deepseek-v4-pro",
            api_base="http://model.test/v1",
            supports_vision=True,
            model_capabilities_resolved=False,
        ),
        llm_config=LLMRequestConfig(model="deepseek-v4-pro"),
    )

    assert policy.supports_image_input is False
    assert policy.source == "known-text-only"


def test_multimodal_policy_honors_resolved_capability_over_name_guard() -> None:
    """用户或目录已给出结论时，名字猜测不得再把图片关掉（否则 Read 与输入框分叉）。"""
    model_capabilities.clear_model_capability_overrides()
    policy = build_multimodal_policy(
        profile=LLMProfile(
            model="deepseek-v4-pro",
            api_base="http://model.test/v1",
            supports_vision=True,
            model_capabilities_resolved=True,
        ),
        llm_config=LLMRequestConfig(model="deepseek-v4-pro"),
    )

    assert policy.supports_image_input is True
    assert policy.source == "profile"
