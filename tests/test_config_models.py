from __future__ import annotations

import asyncio
import threading

from types import SimpleNamespace
from typing import cast

import httpx
import pytest
from fastapi import HTTPException, Request

from blade_agent.host.llm import LLMProfile, REASONING_LEVELS, model_capabilities
from blade_agent.server.model_options import parse_model_aliases
from blade_agent.server.model_catalog import EffectiveModel, EffectiveModelCatalog
from blade_agent.server.routes import config


@pytest.fixture(autouse=True)
def configure_models_test_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    config._clear_model_capability_overrides_for_tests()
    model_capabilities.clear_model_capabilities_cache()
    monkeypatch.setattr(
        config.deps,
        "get_engine",
        lambda: SimpleNamespace(_config=config.EngineConfig()),
    )


def _models_json() -> dict:
    """只保留这些用例关心的字段：默认模型与模型列表。"""
    result = config.get_models_config().model_dump(mode="json")
    result.pop("thinkingAvailable", None)
    result.pop("baseUrl", None)
    result.pop("defaultServiceModel", None)
    for item in result["models"]:
        item.pop("thinkingAvailable", None)
        item.pop("reasoningLevels", None)
        item.pop("defaultReasoningLevel", None)
        item.pop("serviceModelId", None)
    return result


def test_models_config_exposes_whether_user_thinking_switch_is_effective(
    monkeypatch,
) -> None:
    engine = SimpleNamespace(
        _config=config.EngineConfig(
            model="deepseek-chat",
            base_url="https://api.deepseek.com/v1",
            thinking_request_format="none",
        )
    )
    monkeypatch.setattr(
        config.deps,
        "get_engine",
        lambda: engine,
    )
    monkeypatch.setattr(config, "fetch_model_capabilities", lambda **_: None)

    assert config.get_models_config().thinkingAvailable is False

    engine._config = config.EngineConfig(
        model="qwen/qwen3.5-122b-a10b",
        base_url="https://openrouter.ai/api/v1",
        thinking_request_format="auto",
    )
    assert config.get_models_config().thinkingAvailable is True


def test_models_config_returns_default_and_remote_models(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-b")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("API_KEY", "secret")

    def fake_get(url: str, **kwargs):
        assert url == "http://model.test/v1/models"
        assert kwargs["headers"] == {"Authorization": "Bearer secret"}
        return httpx.Response(
            200,
            json={
                "data": [
                    {"id": "model-a"},
                    {"id": "model-b"},
                    {"id": "model-a"},
                    {"id": ""},
                    {"name": "invalid"},
                ],
            },
        )

    monkeypatch.setattr(model_capabilities.httpx, "get", fake_get)

    assert _models_json() == {
        "default": "model-b",
        "models": [
            {
                "id": "model-a",
                "label": "model-a",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "model-b",
                "label": "model-b",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
        ],
    }


def test_models_config_excludes_models_without_text_input(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "text-model", "input": ["text"]},
                    {"id": "vision-model", "input": ["image"]},
                    {"id": "mixed-model", "input": ["image", "text"]},
                    {"id": "legacy-model"},
                    {"id": "unknown-input-model", "input": "text"},
                    {"id": "speech-model", "kind": "asr", "input": ["audio"]},
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "text-model",
        "models": [
            {
                "id": "text-model",
                "label": "text-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "mixed-model",
                "label": "mixed-model",
                "inputModalities": ["image", "text"],
                "supportsImage": True,
            },
            {
                "id": "legacy-model",
                "label": "legacy-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "unknown-input-model",
                "label": "unknown-input-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
        ],
    }


def test_models_config_reads_openrouter_input_modalities(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "image-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "text-model",
                        "architecture": {"input_modalities": ["text"]},
                    },
                    {
                        "id": "image-model",
                        "architecture": {"input_modalities": ["image"]},
                    },
                    {
                        "id": "mixed-model",
                        "architecture": {"input_modalities": ["image", "text"]},
                    },
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "text-model",
        "models": [
            {
                "id": "text-model",
                "label": "text-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "mixed-model",
                "label": "mixed-model",
                "inputModalities": ["image", "text"],
                "supportsImage": True,
            },
        ],
    }


def test_models_config_reads_top_level_input_modalities(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "direct-vision-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "direct-text-model", "input_modalities": ["text"]},
                    {
                        "id": "direct-vision-model",
                        "input_modalities": ["text", "image"],
                    },
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "direct-vision-model",
        "models": [
            {
                "id": "direct-text-model",
                "label": "direct-text-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "direct-vision-model",
                "label": "direct-vision-model",
                "inputModalities": ["text", "image"],
                "supportsImage": True,
            },
        ],
    }


def test_models_config_does_not_infer_inputs_from_legacy_modality(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "mixed-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "text-model",
                        "architecture": {"modality": "text->text"},
                    },
                    {
                        "id": "mixed-model",
                        "architecture": {"modality": "text+image->text"},
                    },
                    {
                        "id": "image-model",
                        "architecture": {"modality": "image->text"},
                    },
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "mixed-model",
        "models": [
            {
                "id": "text-model",
                "label": "text-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "mixed-model",
                "label": "mixed-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "image-model",
                "label": "image-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
        ],
    }


def test_models_config_does_not_apply_default_vision_flag_to_entire_catalog(
    monkeypatch,
) -> None:
    monkeypatch.setenv("MODEL_ID", "vision-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("SUPPORTS_VISION", "false")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "vision-model",
                        "architecture": {"input_modalities": ["text", "image"]},
                    },
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "vision-model",
        "models": [
            {
                "id": "vision-model",
                "label": "vision-model",
                "inputModalities": ["text", "image"],
                "supportsImage": True,
            }
        ],
    }


def test_models_config_excludes_image_only_model_from_text_chat(
    monkeypatch,
) -> None:
    monkeypatch.setenv("MODEL_ID", "vision-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={"data": [{"id": "vision-model", "input": ["image"]}]},
        ),
    )

    assert _models_json() == {"default": "", "models": []}


def test_models_config_uses_gateway_default_when_startup_model_is_missing(
    monkeypatch,
) -> None:
    monkeypatch.setenv("MODEL_ID", "provider/default-text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "provider/other-text-model", "input": ["text"]},
                    {"id": "provider/vision-model", "input": ["image"]},
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "provider/other-text-model",
        "models": [
            {
                "id": "provider/other-text-model",
                "label": "provider/other-text-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
        ],
    }


def test_auto_model_selection_is_stable_and_excludes_asr(monkeypatch) -> None:
    payloads = [
        [
            {"id": "z-chat", "kind": "chat"},
            {"id": "speech", "kind": "asr"},
            {"id": "a-chat", "kind": "chat"},
        ],
        [
            {"id": "a-chat", "kind": "chat"},
            {"id": "z-chat", "kind": "chat"},
            {"id": "speech", "kind": "asr"},
        ],
    ]

    def fake_get(*args, **kwargs):
        return httpx.Response(200, json={"data": payloads.pop(0)})

    monkeypatch.setattr(model_capabilities.httpx, "get", fake_get)
    engine_config = config.EngineConfig(
        model="auto",
        base_url="http://model.test/v1",
    )

    assert engine_config._resolve_auto_model() == "a-chat"
    assert engine_config._resolve_auto_model() == "a-chat"


@pytest.mark.usefixtures("offline_model_metadata")
def test_models_config_exposes_model_service_base_url(monkeypatch) -> None:
    """业务应用要靠这个字段找到模型服务；网关地址各部署不同，推算不出来。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://gateway.test:31000/v1")

    assert config.get_models_config().baseUrl == "http://gateway.test:31000/v1"


@pytest.mark.usefixtures("offline_model_metadata")
def test_models_config_strips_credentials_from_base_url(monkeypatch) -> None:
    """这个字段所有登录用户都读得到，地址里带的用户名密码不能一起发出去。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "https://user:pass@models.example.com:8443/v1")

    assert config.get_models_config().baseUrl == "https://models.example.com:8443/v1"


def test_models_config_base_url_is_empty_when_unconfigured(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.delenv("BASE_URL", raising=False)

    assert config.get_models_config().baseUrl == ""


def test_models_config_degrades_to_default_when_base_url_missing(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.delenv("BASE_URL", raising=False)

    assert _models_json() == {
        "default": "env-model",
        "models": [
            {
                "id": "env-model",
                "label": "env-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }


def test_models_config_degrades_on_bad_response(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(200, json={"items": []}),
    )

    assert _models_json() == {
        "default": "env-model",
        "models": [
            {
                "id": "env-model",
                "label": "env-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }


def test_models_config_degrades_on_request_error(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")

    def fail(*args, **kwargs):
        raise httpx.ConnectError("offline")

    monkeypatch.setattr(model_capabilities.httpx, "get", fail)

    assert _models_json() == {
        "default": "env-model",
        "models": [
            {
                "id": "env-model",
                "label": "env-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }


def test_models_config_caches_remote_models_for_repeated_request(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-a")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    calls = 0

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": [{"id": f"model-{calls}"}]})

    monkeypatch.setattr(model_capabilities.httpx, "get", fake_get)

    first = _models_json()
    second = _models_json()

    assert first == {
        "default": "model-1",
        "models": [
            {
                "id": "model-1",
                "label": "model-1",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }
    assert second == {
        "default": "model-1",
        "models": [
            {
                "id": "model-1",
                "label": "model-1",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }
    assert calls == 1


def test_parse_model_aliases_uses_first_colon() -> None:
    assert parse_model_aliases("model-a:Alpha, provider/model-b:Beta:Plus, broken") == {
        "model-a": "Alpha",
        "provider/model-b": "Beta:Plus",
    }


def test_models_config_does_not_filter_gateway_models(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "provider/deepseek-v4")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "deepseek,kimi")
    monkeypatch.setenv("BLADE_MODEL_ALIASES", "provider/deepseek-v4:DeepSeek V4")

    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "provider/deepseek-v4"},
                    {"id": "anthropic/claude-opus"},
                    {"id": "moonshot/kimi-k2"},
                ]
            },
        ),
    )

    assert _models_json() == {
        "default": "provider/deepseek-v4",
        "models": [
            {
                "id": "provider/deepseek-v4",
                "label": "DeepSeek V4",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "anthropic/claude-opus",
                "label": "anthropic/claude-opus",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
            {
                "id": "moonshot/kimi-k2",
                "label": "moonshot/kimi-k2",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
        ],
    }


def test_models_config_only_applies_profiles_present_in_gateway_catalog(
    monkeypatch,
) -> None:
    profiles = (
        LLMProfile(
            model="gateway-vision",
            api_base="http://model.test/v1",
            supports_vision=True,
            thinking_request_format="auto",
        ),
        LLMProfile(
            model="ba-added",
            api_base="http://model.test/v1",
            supports_vision=False,
            thinking_request_format="none",
        ),
        LLMProfile(
            model="gateway-asr",
            api_base="http://model.test/v1",
            supports_vision=False,
            thinking_request_format="none",
        ),
    )
    engine = SimpleNamespace(
        _config=config.EngineConfig(
            model="gateway-vision",
            base_url="http://model.test/v1",
        ),
        _profile=profiles[0],
        configured_model_profiles=lambda: profiles,
    )
    monkeypatch.setattr(config.deps, "get_engine", lambda: engine)
    monkeypatch.setattr(
        model_capabilities.httpx,
        "get",
        lambda *args, **kwargs: httpx.Response(
            200,
            json={
                "data": [
                    {"id": "gateway-text", "input_modalities": ["text"]},
                    {"id": "gateway-vision", "input_modalities": ["text"]},
                    {"id": "qwen/qwen3.5-122b-a10b", "input_modalities": ["text"]},
                    {
                        "id": "anthropic/claude-opus-4.6:batch",
                        "input_modalities": ["text"],
                    },
                    {"id": "gateway-asr", "kind": "asr", "input_modalities": ["audio"]},
                ]
            },
        ),
    )

    result = config.get_models_config().model_dump(mode="json")

    assert result["default"] == "gateway-vision"
    assert [item["id"] for item in result["models"]] == [
        "gateway-text",
        "gateway-vision",
        "qwen/qwen3.5-122b-a10b",
    ]
    assert result["models"][1]["inputModalities"] == ["text", "image"]
    assert result["models"][2]["thinkingAvailable"] is True


def test_runtime_model_uses_explicit_dialect_for_thinking_levels() -> None:
    route_id = "provider-local/qwen3.5-122b-int4"
    profile = LLMProfile(
        model="qwen3.5-122b-int4",
        config_id=route_id,
        api_base="http://192.168.130.22:30001/v1",
        dialect="openai-reasoning",
        enable_thinking=True,
        reasoning_effort_map={"off": None, "xhigh": "high", "max": "high"},
    )
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(
                id=route_id,
                model_id="qwen3.5-122b-int4",
                provider_name="本地模型",
            ),
        )
    )

    result = config._build_runtime_models_config(route_id, catalog, (profile,))
    option = result.models[0]

    assert option.thinkingAvailable is True
    assert option.reasoningLevels == ["off", "xhigh", "max"]
    assert option.defaultReasoningLevel == "xhigh"


def test_explicit_reasoning_map_overrides_disabled_effort_capability() -> None:
    route_id = "provider-local/model"
    profile = LLMProfile(
        model="model",
        config_id=route_id,
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=True,
        supports_reasoning_effort=False,
        reasoning_effort_map={"low": "low", "high": None, "max": "max"},
    )
    catalog = EffectiveModelCatalog(
        models=(EffectiveModel(id=route_id, model_id="model", provider_name="服务"),)
    )

    result = config._build_runtime_models_config(route_id, catalog, (profile,))

    assert result.models[0].thinkingAvailable is True
    assert result.models[0].reasoningLevels == ["off", "low", "max"]


def test_manual_reasoning_map_enables_levels_after_no_thinking_detection() -> None:
    route_id = "provider-local/model"
    profile = LLMProfile(
        model="model",
        config_id=route_id,
        api_base="https://unknown-proxy.example/v1",
        dialect="default",
        enable_thinking=True,
        supports_reasoning_effort=False,
        reasoning_effort_map={"low": "low", "high": "high", "max": None},
    )
    catalog = EffectiveModelCatalog(
        models=(EffectiveModel(id=route_id, model_id="model", provider_name="服务"),)
    )

    result = config._build_runtime_models_config(route_id, catalog, (profile,))

    assert result.models[0].thinkingAvailable is True
    assert result.models[0].reasoningLevels == ["low", "high"]


@pytest.mark.parametrize(
    ("level_map", "off_mode_setting", "expected"),
    [
        (
            {
                "minimal": None,
                "low": "low",
                "medium": None,
                "high": "high",
                "xhigh": None,
                "max": None,
            },
            "",
            ["off", "low", "high"],
        ),
        (
            {
                "minimal": None,
                "low": "low",
                "medium": "medium",
                "high": "high",
                "xhigh": "xhigh",
                "max": None,
            },
            "unsupported",
            ["low", "medium", "high", "xhigh"],
        ),
    ],
)
def test_user_reasoning_levels_are_non_null_model_map_keys(
    level_map: dict[str, str | None],
    off_mode_setting: str,
    expected: list[str],
) -> None:
    route_id = "provider-local/model"
    profile = LLMProfile(
        model="model",
        config_id=route_id,
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=True,
        reasoning_effort_map=level_map,
        thinking_off_mode=off_mode_setting,
    )
    catalog = EffectiveModelCatalog(
        models=(EffectiveModel(id=route_id, model_id="model", provider_name="服务"),)
    )

    result = config._build_runtime_models_config(route_id, catalog, (profile,))

    assert result.models[0].reasoningLevels == expected


def test_model_with_all_reasoning_levels_disabled_remains_available() -> None:
    route_id = "provider-local/model"
    profile = LLMProfile(
        model="model",
        config_id=route_id,
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=True,
        reasoning_effort_map={level: None for level in REASONING_LEVELS},
    )
    catalog = EffectiveModelCatalog(
        models=(EffectiveModel(id=route_id, model_id="model", provider_name="服务"),)
    )

    result = config._build_runtime_models_config(route_id, catalog, (profile,))

    assert len(result.models) == 1
    assert result.models[0].id == route_id
    assert result.models[0].reasoningLevels == []
    assert result.models[0].defaultReasoningLevel == ""
    assert result.default == route_id


def test_model_with_thinking_disabled_ignores_stale_empty_level_map() -> None:
    route_id = "provider-local/model"
    profile = LLMProfile(
        model="model",
        config_id=route_id,
        api_base="https://openrouter.ai/api/v1",
        dialect="openrouter",
        enable_thinking=False,
        reasoning_effort_map={level: None for level in REASONING_LEVELS},
    )
    catalog = EffectiveModelCatalog(
        models=(EffectiveModel(id=route_id, model_id="model", provider_name="服务"),)
    )

    result = config._build_runtime_models_config(route_id, catalog, (profile,))

    assert len(result.models) == 1
    assert result.models[0].thinkingAvailable is False
    assert result.models[0].reasoningLevels == []
    assert result.default == route_id


def test_models_config_survives_a_non_numeric_port(monkeypatch) -> None:
    """占位符没替换这类地址不能把整个模型目录接口打成 500。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "https://user:pass@gw.internal:${PORT}/v1")

    assert config.get_models_config().baseUrl == ""


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_models_route_hides_gateway_address_from_anonymous_callers(
    monkeypatch,
) -> None:
    """这个接口鉴权失败会退回匿名，但内网模型服务地址不该匿名可读。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://gateway.internal:31000/v1")

    async def anonymous(_request):
        raise HTTPException(status_code=401, detail="Unauthorized")

    monkeypatch.setattr(config.deps, "get_current_auth", anonymous)

    result = await config.get_models_config_route(cast(Request, object()))

    assert result.baseUrl == ""
    assert result.models


@pytest.mark.usefixtures("offline_model_metadata")
def test_models_config_drops_query_secrets_from_base_url(monkeypatch, offline_model_metadata) -> None:
    """签名 URL / ?api_key=… 这类把凭据放查询串里的写法同样不能对外给。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "https://models.example.com/v1?api_key=secret#tok")
    metadata_requests = []

    def unavailable_catalog(request: httpx.Request) -> httpx.Response:
        assert request.method == "GET"
        assert request.url.host == "models.example.com"
        assert request.url.path == "/v1"
        metadata_requests.append(request)
        return httpx.Response(503)

    offline_model_metadata.transport = httpx.MockTransport(unavailable_catalog)
    assert config.get_models_config().baseUrl == "https://models.example.com/v1"
    assert metadata_requests


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_models_route_gives_address_to_authenticated_user_without_cached_pat(
    monkeypatch,
) -> None:
    """刚登录、PAT 还没同步过来的用户也该拿到地址——判据是认没认出人。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://gateway.internal:31000/v1")

    async def authed(_request):
        return SimpleNamespace(user_id="u1")

    monkeypatch.setattr(config.deps, "get_current_auth", authed)
    monkeypatch.setattr(config.deps, "get_user_model_pat", lambda _uid: "")

    result = await config.get_models_config_route(cast(Request, object()))

    assert result.baseUrl == "http://gateway.internal:31000/v1"


def test_extra_provider_models_do_not_claim_the_platform_service_name() -> None:
    """接了额外 provider 时，`id` 带 `provider-xxx::` 前缀，直接发给 baseUrl 会被拒。

    自建应用照 SDK 文档拿 `default` + `baseUrl` 组合出去调，命中的恰好是这种 id
    时，模型服务只会回一句「模型不存在」，接入方无从判断是自己写错还是平台没配。
    """
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(
                id="provider-abc123::deepseek-v4-flash",
                model_id="deepseek-v4-flash",
                provider_id="provider-abc123",
                provider_name="or",
            ),
            EffectiveModel(
                id="blade/qwen/qwen3.7-plus",
                model_id="blade/qwen/qwen3.7-plus",
                provider_name="网关",
            ),
        )
    )

    result = config._with_base_url(
        config._build_runtime_models_config(
            "provider-abc123::deepseek-v4-flash", catalog, ()
        ),
        "http://gateway.internal:30000/v1",
    )

    by_id = {option.id: option for option in result.models}
    assert by_id["provider-abc123::deepseek-v4-flash"].serviceModelId == ""
    assert by_id["blade/qwen/qwen3.7-plus"].serviceModelId == "blade/qwen/qwen3.7-plus"
    assert result.default == "provider-abc123::deepseek-v4-flash"
    assert result.defaultServiceModel == "blade/qwen/qwen3.7-plus"


def test_model_label_omits_provider_name_when_the_model_is_unambiguous() -> None:
    """标签只写模型名。

    Provider 显示名是给「不同服务提供同名模型」用的区分位。管理员没填时它会退化成
    模型服务地址的 hostname，无脑拼上去就会出现 `blade-pro · 127.0.0.1` 这种把
    部署细节写在用户脸上、又区分不了任何东西的标签。
    """
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(
                id="blade-pro", model_id="blade-pro", provider_name="127.0.0.1"
            ),
            EffectiveModel(id="fast", model_id="fast", provider_name="127.0.0.1"),
        )
    )

    result = config._build_runtime_models_config("blade-pro", catalog, ())

    assert [option.label for option in result.models] == ["blade-pro", "fast"]


def test_model_label_does_not_prefix_provider_id_for_provider_namespaced_model() -> (
    None
):
    """Provider IDs are routing metadata, not part of a model's display name.

    A gateway may legitimately advertise a namespaced model such as
    ``deepseek/deepseek-v4-flash-0731``.  Keep that real model ID intact, but
    do not synthesize another ``localds/`` prefix from the Provider ID.
    """
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(
                id="localds::deepseek/deepseek-v4-flash-0731",
                model_id="deepseek/deepseek-v4-flash-0731",
                provider_id="localds",
                provider_name="本地 DeepSeek 服务",
            ),
        )
    )

    result = config._build_runtime_models_config(
        "localds::deepseek/deepseek-v4-flash-0731", catalog, ()
    )

    assert result.models[0].id == "localds::deepseek/deepseek-v4-flash-0731"
    assert result.models[0].label == "deepseek/deepseek-v4-flash-0731"


def test_model_label_keeps_provider_name_when_two_services_share_a_model() -> None:
    """同名模型来自两个服务时，标签必须带上 Provider 名，否则下拉里两条一模一样。"""
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(id="glm-5.2", model_id="glm-5.2", provider_name="网关"),
            EffectiveModel(
                id="provider-abc123::glm-5.2",
                model_id="glm-5.2",
                provider_id="provider-abc123",
                provider_name="OpenRouter 内网代理",
            ),
        )
    )

    result = config._build_runtime_models_config("glm-5.2", catalog, ())

    assert [option.label for option in result.models] == [
        "glm-5.2 · 网关",
        "glm-5.2 · OpenRouter 内网代理",
    ]


def test_default_service_model_prefers_the_platform_default() -> None:
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(id="fast", model_id="fast", provider_name="网关"),
            EffectiveModel(id="pro", model_id="pro", provider_name="网关"),
        )
    )

    result = config._with_base_url(
        config._build_runtime_models_config("pro", catalog, ()),
        "http://gateway.internal:30000/v1",
    )

    assert result.defaultServiceModel == "pro"


@pytest.mark.asyncio
@pytest.mark.usefixtures("offline_model_metadata")
async def test_models_route_hides_service_model_names_from_anonymous_callers(
    monkeypatch,
) -> None:
    """地址、默认模型名、每个模型的服务端名字是一套东西，藏就整套藏。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://gateway.internal:31000/v1")

    async def anonymous(_request):
        raise HTTPException(status_code=401, detail="Unauthorized")

    monkeypatch.setattr(config.deps, "get_current_auth", anonymous)

    result = await config.get_models_config_route(cast(Request, object()))

    assert result.baseUrl == ""
    assert result.defaultServiceModel == ""
    assert result.models
    assert all(option.serviceModelId == "" for option in result.models)


def test_service_model_names_follow_the_active_provider() -> None:
    """`baseUrl` 给的是当前生效 Provider 的地址，模型归属要跟它比。

    默认 Provider 被删掉后平台会切到别的 Provider，这时 `id` 不带前缀的反而是
    调不通的那批——跟字面的 "default" 比会把两边都标反。
    """
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(
                id="local::qwen3.5",
                model_id="qwen3.5",
                provider_id="local",
                provider_name="本地",
            ),
            EffectiveModel(id="gpt-x", model_id="gpt-x", provider_name="旧网关"),
        )
    )

    result = config._with_base_url(
        config._build_runtime_models_config(
            "local::qwen3.5", catalog, (), service_provider_id="local"
        ),
        "http://192.168.130.22:30001/v1",
    )

    by_id = {option.id: option for option in result.models}
    assert by_id["local::qwen3.5"].serviceModelId == "qwen3.5"
    assert by_id["gpt-x"].serviceModelId == ""
    assert result.defaultServiceModel == "qwen3.5"


def test_unusable_base_url_takes_the_service_model_names_with_it(monkeypatch) -> None:
    """占位符没替换这类地址洗完是空的，模型名不能自己留下来。

    地址、默认模型名、每个模型的服务端名字是一套，接入方按 serviceModelId 过滤出
    "能直调"的模型，却拿不到地址，等于把无从判断的错误留给它。
    """
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "https://gw.internal:${PORT}/v1")

    result = config.get_models_config()

    assert result.baseUrl == ""
    assert result.defaultServiceModel == ""
    assert result.models
    assert all(option.serviceModelId == "" for option in result.models)


@pytest.mark.parametrize(
    ("auth_mode", "api_key"),
    [("fixed_key", "sk-or-v1-provider-secret"), ("none", "")],
    ids=["fixed_key", "none"],
)
@pytest.mark.usefixtures("offline_model_metadata")
def test_only_pat_callable_services_are_advertised_for_direct_calls(
    monkeypatch, auth_mode: str, api_key: str
) -> None:
    """这组字段的含义是"带自己的 Blade PAT 能直接调"，只有 current_user 满足。

    fixed_key 要服务端保管的密钥，PAT 调不通；none 压根不需要凭据，可接入方看到
    地址照样会带上 PAT，而那个地址可能是外部服务，PAT 就进了别人的日志。
    """
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "https://api.openrouter.ai/v1")
    monkeypatch.setenv("API_KEY", api_key)
    monkeypatch.setattr(config, "startup_model_auth_mode", lambda _key: auth_mode)

    result = config.get_models_config()

    assert result.baseUrl == ""
    assert result.defaultServiceModel == ""
    assert result.models
    assert all(option.serviceModelId == "" for option in result.models)


@pytest.mark.usefixtures("offline_model_metadata")
def test_blade_pat_provider_keeps_direct_service_fields(monkeypatch) -> None:
    """网关认的就是 Blade PAT（`sk-blade-` 或不要密钥）时才给直连那组字段。"""
    monkeypatch.setenv("MODEL_ID", "env-model")
    monkeypatch.setenv("BASE_URL", "http://gateway.internal:30000/v1")
    monkeypatch.setenv("API_KEY", "sk-blade-v3-abc")

    result = config.get_models_config()

    assert result.baseUrl == "http://gateway.internal:30000/v1"
    assert result.defaultServiceModel == "env-model"


@pytest.mark.parametrize("display_name", ["业务助手", ""])
def test_saved_model_display_name_reaches_chat_options(display_name: str) -> None:
    from blade_agent.server.model_catalog import build_effective_catalog
    from blade_agent.server.runtime_model_config import (
        RuntimeModelOverride,
        RuntimeModelSettings,
    )

    settings = RuntimeModelSettings(
        service_config=config.EngineConfig(model="model-id"),
        auth_mode="none",
        model_overrides=(RuntimeModelOverride("model-id", display_name=display_name),),
    )
    catalog = build_effective_catalog(
        settings, model_capabilities.ExtractedModels(ids=["model-id"])
    )
    result = config._build_runtime_models_config("model-id", catalog, ())

    assert result.models[0].label == (display_name or "model-id")
    assert result.models[0].id == "model-id"
    assert result.models[0].serviceModelId == "model-id"
    assert result.default == "model-id"


def test_model_label_disambiguates_display_names_instead_of_wire_ids() -> None:
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(id="one", display_name="助手", provider_name="服务一"),
            EffectiveModel(id="two", display_name="助手", provider_name="服务二"),
            EffectiveModel(
                id="p::one",
                model_id="one",
                display_name="分析师",
                provider_name="服务三",
            ),
        )
    )

    result = config._build_runtime_models_config("one", catalog, ())

    assert [option.label for option in result.models] == [
        "助手 · 服务一",
        "助手 · 服务二",
        "分析师",
    ]


@pytest.mark.parametrize("provider_name", ["同一服务", ""])
def test_model_label_distinguishes_duplicate_names_within_provider(
    provider_name: str,
) -> None:
    catalog = EffectiveModelCatalog(
        models=tuple(
            EffectiveModel(
                id=model_id, display_name="助手", provider_name=provider_name
            )
            for model_id in ("one", "two")
        )
    )

    result = config._build_runtime_models_config("one", catalog, ())

    base_label = "助手 · 同一服务" if provider_name else "助手"
    assert [option.label for option in result.models] == [
        f"{base_label} (one)",
        f"{base_label} (two)",
    ]
    assert [option.id for option in result.models] == ["one", "two"]


def test_model_label_avoids_collision_with_configured_id_suffix() -> None:
    catalog = EffectiveModelCatalog(
        models=(
            EffectiveModel(id="one", display_name="助手"),
            EffectiveModel(id="two", display_name="助手"),
            EffectiveModel(id="three", display_name="助手 (one)"),
        )
    )

    result = config._build_runtime_models_config("one", catalog, ())

    labels = [option.label for option in result.models]
    assert len(set(labels)) == 3
    assert labels[2] == "助手 (one)"
    assert [option.id for option in result.models] == ["one", "two", "three"]


@pytest.mark.asyncio
async def test_models_route_keeps_event_loop_live_during_blocking_probe(monkeypatch) -> None:
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    started = asyncio.Event()
    release = threading.Event()
    worker_threads = []

    async def authenticated(_request):
        return SimpleNamespace(user_id="u1")

    def blocking_probe(**_kwargs):
        worker_threads.append(threading.get_ident())
        loop.call_soon_threadsafe(started.set)
        release.wait(timeout=2)
        return config.ModelsConfig()

    monkeypatch.setattr(config.deps, "get_current_auth", authenticated)
    monkeypatch.setattr(config.deps, "get_user_model_pat", lambda _uid: "")
    monkeypatch.setattr(config, "get_models_config", blocking_probe)
    task = asyncio.create_task(config.get_models_config_route(cast(Request, object())))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        assert not task.done(), "blocked probe must not prevent the loop from running"
        assert len(worker_threads) == 1
        assert worker_threads[0] != loop_thread
    finally:
        release.set()
        await task
