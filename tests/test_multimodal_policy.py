from __future__ import annotations

import asyncio

import httpx

from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.llm import model_capabilities
from blade_agent.host.orchestrator import multimodal_policy
from blade_agent.host.orchestrator.multimodal_policy import (
    MultimodalPolicy,
    build_multimodal_policy,
    build_multimodal_policy_async,
)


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


def test_multimodal_policy_async_offloads_sync_capability_fetch(monkeypatch) -> None:
    calls: list[tuple[object, dict[str, object]]] = []

    async def fake_to_thread(func, /, **kwargs):
        calls.append((func, kwargs))
        return MultimodalPolicy(
            model="vision-model",
            supports_image_input=True,
            source="remote",
        )

    monkeypatch.setattr(multimodal_policy.asyncio, "to_thread", fake_to_thread)

    policy = asyncio.run(
        build_multimodal_policy_async(
            profile=None,
            llm_config=LLMRequestConfig(model="vision-model"),
        )
    )

    assert policy.supports_image_input is True
    assert calls == [
        (
            build_multimodal_policy,
            {"profile": None, "llm_config": LLMRequestConfig(model="vision-model")},
        )
    ]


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
    """运行期学到的"该模型拒收图片"优先于已解析的能力声明。"""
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
