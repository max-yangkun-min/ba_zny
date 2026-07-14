from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host.llm import model_capabilities
from blade_agent.server.model_options import parse_allowed_model_patterns, parse_model_aliases
from blade_agent.server.routes import config


@pytest.fixture(autouse=True)
def configure_models_test_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    config._clear_models_cache_for_tests()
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


def test_models_config_only_includes_text_input_models(monkeypatch) -> None:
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
    monkeypatch.setenv("MODEL_ID", "text-model")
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


def test_models_config_supports_vision_false_overrides_remote_modalities(monkeypatch) -> None:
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
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }


def test_models_config_does_not_fallback_when_all_remote_models_are_non_text(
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


def test_models_config_keeps_allowed_default_when_remote_omits_it(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "provider/default-text-model")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    monkeypatch.setenv("BLADE_ALLOWED_MODELS", "default-text-model")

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
        "default": "provider/default-text-model",
        "models": [
            {
                "id": "provider/default-text-model",
                "label": "provider/default-text-model",
                "inputModalities": ["text"],
                "supportsImage": False,
            }
        ],
    }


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


def test_models_config_caches_remote_models_for_ten_minutes(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-a")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    now = 1000.0
    calls = 0

    monkeypatch.setattr(model_capabilities.time, "monotonic", lambda: now)

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": [{"id": f"model-{calls}"}]})

    monkeypatch.setattr(model_capabilities.httpx, "get", fake_get)

    first = _models_json()
    second = _models_json()

    expected = {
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
    assert first == expected
    assert second == expected
    assert calls == 1


def test_models_config_refreshes_cache_after_ttl(monkeypatch) -> None:
    monkeypatch.setenv("MODEL_ID", "model-a")
    monkeypatch.setenv("BASE_URL", "http://model.test/v1")
    now = 1000.0
    calls = 0

    monkeypatch.setattr(model_capabilities.time, "monotonic", lambda: now)

    def fake_get(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(200, json={"data": [{"id": f"model-{calls}"}]})

    monkeypatch.setattr(model_capabilities.httpx, "get", fake_get)

    first = _models_json()
    now += model_capabilities.MODEL_CAPABILITIES_CACHE_TTL_SECONDS + 1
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


def test_parse_allowed_model_patterns() -> None:
    assert parse_allowed_model_patterns(" deepseek, claude-sonnet,, kimi ") == [
        "deepseek",
        "claude-sonnet",
        "kimi",
    ]


def test_parse_model_aliases_uses_first_colon() -> None:
    assert parse_model_aliases("model-a:Alpha, provider/model-b:Beta:Plus, broken") == {
        "model-a": "Alpha",
        "provider/model-b": "Beta:Plus",
    }


def test_models_config_filters_and_labels_models(monkeypatch) -> None:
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
                "id": "moonshot/kimi-k2",
                "label": "moonshot/kimi-k2",
                "inputModalities": ["text"],
                "supportsImage": False,
            },
        ],
    }
