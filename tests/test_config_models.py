from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host.llm import LLMProfile, REASONING_LEVELS, model_capabilities
from blade_agent.server.model_options import parse_model_aliases
from blade_agent.server.model_catalog import EffectiveModel, EffectiveModelCatalog
from blade_agent.server.routes import config


@pytest.fixture(autouse=True)
def configure_models_test_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    config._clear_model_capability_overrides_for_tests()
    monkeypatch.setattr(
        config.deps,
        "get_engine",
        lambda: SimpleNamespace(_config=config.EngineConfig()),
    )


def _models_json() -> dict:
    result = config.get_models_config().model_dump(mode="json")
    result.pop("thinkingAvailable", None)
    for item in result["models"]:
        item.pop("thinkingAvailable", None)
        item.pop("reasoningLevels", None)
        item.pop("defaultReasoningLevel", None)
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
    # 图片专用模型即使是服务默认，也不能成为文本聊天的默认模型。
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


def test_models_config_fetches_remote_models_for_every_request(monkeypatch) -> None:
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
        "default": "model-2",
        "models": [
            {
                "id": "model-2",
                "label": "model-2",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }
    assert calls == 2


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
    assert option.reasoningLevels == ["xhigh", "max"]
    # 管理员未设默认档位时不发明最低档：空串表示开启思考但不发送档位。
    assert option.defaultReasoningLevel == ""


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
    assert result.models[0].reasoningLevels == ["low", "max"]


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
    ("level_map", "expected"),
    [
        (
            {
                "off": "none",
                "minimal": None,
                "low": "low",
                "medium": None,
                "high": "high",
                "xhigh": None,
                "max": None,
            },
            ["off", "low", "high"],
        ),
        (
            {
                "off": None,
                "minimal": None,
                "low": "low",
                "medium": "medium",
                "high": "high",
                "xhigh": "xhigh",
                "max": None,
            },
            ["low", "medium", "high", "xhigh"],
        ),
    ],
)
def test_user_reasoning_levels_are_non_null_model_map_keys(
    level_map: dict[str, str | None],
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
