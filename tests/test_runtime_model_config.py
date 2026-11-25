from __future__ import annotations

from types import SimpleNamespace

from tests._helpers.history import bind_offline_history

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host import Engine
from blade_agent.host.llm.client import OpenAICompatLLMClient, RuntimeLLMClient
from blade_agent.host.llm.config import EngineConfig, LLMProfile
from blade_agent.host.llm import model_capabilities
from blade_agent.host.llm.model_capabilities import ExtractedModels
from blade_agent.host.llm.session_client import SessionScopedLLMClient
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.model_catalog import (
    ModelCatalogService,
    build_effective_catalog,
    resolve_new_session_model,
    resolve_platform_default,
)
from blade_agent.server.routes import admin_model_config, admin_model_probe
from blade_agent.server.routes import config as config_routes
from blade_agent.server.runtime_model_config import (
    RuntimeModelOverride,
    RuntimeProviderSpec,
    RuntimeModelSettings,
    RuntimeModelSettingsStore,
    make_model_config_id,
)


pytestmark = pytest.mark.usefixtures("offline_model_http")


@pytest.fixture(autouse=True)
def _ignore_local_model_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("API_KEY", raising=False)


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _engine(config: EngineConfig) -> SimpleNamespace:
    engine = SimpleNamespace(_config=config, applied=[], discovered=[])

    def apply_model_configs(
        configs, *, default_model: str, service_config=None, provider_baselines=None
    ) -> None:
        configs = tuple(configs)
        engine.applied.append((configs, default_model, service_config))
        engine._config = next(
            item
            for item in configs
            if item.model_config_id == default_model or item.model == default_model
        )

    engine.apply_model_configs = apply_model_configs
    engine.apply_discovered_model_capabilities = engine.discovered.append
    return engine


def _client(
    *,
    user_db: UserDB,
    engine: SimpleNamespace,
    store: RuntimeModelSettingsStore,
    catalog_service: ModelCatalogService,
    startup: EngineConfig,
    user_id: str,
) -> TestClient:
    app = FastAPI()
    app.include_router(admin_model_config.router)
    app.include_router(admin_model_probe.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_model_config_store] = lambda: store
    app.dependency_overrides[deps.get_model_catalog_service] = lambda: catalog_service
    app.dependency_overrides[deps.get_startup_model_config] = lambda: startup
    return TestClient(app)


def test_settings_store_is_read_only_until_admin_saves(user_db: UserDB) -> None:
    store = RuntimeModelSettingsStore(user_db)
    startup = EngineConfig(
        model="env-model",
        base_url="https://gateway.example/v1",
        api_key="sk-blade-v3-stale",
    )

    settings = store.load_settings(startup)

    assert settings.admin_default_model_id is None
    assert settings.model_overrides == ()
    assert settings.auth_mode == "current_user"
    assert settings.service_config.api_key == ""
    assert store.has_saved_config() is False


def test_settings_store_round_trips_chat_availability(user_db: UserDB) -> None:
    store = RuntimeModelSettingsStore(user_db)
    startup = EngineConfig(model="gateway/model")
    override = RuntimeModelOverride(
        model_id="gateway/model",
        config_id="gateway/model",
        enabled=False,
        chat_availability="unhealthy",
        chat_availability_reason="上游返回空响应",
        disabled_by="system",
        disabled_reason="连续 3 次即时聊天检测失败",
        disabled_at="2026-07-30T10:00:00+00:00",
        consecutive_chat_failures=3,
        last_probe_at="2026-07-30T10:00:00+00:00",
    )
    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="none",
            model_overrides=(override,),
        )
    )

    loaded = store.load_settings(startup).get_override("gateway/model")

    assert loaded == override


def test_settings_create_default_provider_from_startup_config() -> None:
    service = EngineConfig(
        model="gateway/model",
        base_url="https://gateway.example/v1",
        model_auth_mode="current_user",
    )

    settings = RuntimeModelSettings(
        service_config=service,
        auth_mode="current_user",
    )

    assert settings.active_provider_id == "default"
    assert len(settings.providers) == 1
    assert settings.providers[0].id == "default"
    assert settings.providers[0].service_config == service


def test_settings_store_round_trips_multiple_providers(user_db: UserDB) -> None:
    store = RuntimeModelSettingsStore(user_db)
    startup = EngineConfig(model="fallback")
    gateway = EngineConfig(
        model="shared/model",
        base_url="https://gateway.example/v1",
        model_auth_mode="current_user",
    )
    direct = EngineConfig(
        model="shared/model",
        base_url="https://direct.example/v1",
        api_key="provider-key",
        model_auth_mode="fixed_key",
    )
    settings = RuntimeModelSettings(
        service_config=gateway,
        auth_mode="current_user",
        service_overridden=True,
        admin_default_model_id="direct::shared/model",
        active_provider_id="gateway",
        providers=(
            RuntimeProviderSpec(
                id="gateway",
                name="公司网关",
                service_config=gateway,
                auth_mode="current_user",
                headers={"X-Source": "blade"},
            ),
            RuntimeProviderSpec(
                id="direct",
                name="模型服务",
                service_config=direct,
                auth_mode="fixed_key",
                last_synced_at="2026-07-28T10:00:00Z",
            ),
        ),
        model_overrides=(
            RuntimeModelOverride(
                model_id="shared/model",
                provider_id="gateway",
                display_name="共享模型（网关）",
            ),
            RuntimeModelOverride(
                model_id="shared/model",
                provider_id="direct",
                display_name="共享模型（直连）",
            ),
        ),
    )

    store.save_settings(settings)
    loaded = store.load_settings(startup)

    assert loaded.active_provider_id == "gateway"
    assert loaded.admin_default_model_id == "direct::shared/model"
    assert [item.id for item in loaded.providers] == ["gateway", "direct"]
    assert loaded.providers[0].headers == {"X-Source": "blade"}
    assert loaded.providers[1].service_config.api_key == "provider-key"
    assert [item.route_id for item in loaded.model_overrides] == [
        "gateway::shared/model",
        "direct::shared/model",
    ]


def test_admin_can_add_provider_with_same_raw_model_and_apply_both_routes(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="shared/model",
        base_url="https://gateway.example/v1",
        api_key="gateway-key",
        model_auth_mode="fixed_key",
    )
    engine = _engine(startup)
    store = RuntimeModelSettingsStore(user_db)

    def fake_fetch_model_capabilities(**_kwargs):
        return ExtractedModels(ids=["shared/model"])

    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        fake_fetch_model_capabilities,
    )

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.post(
            "/api/admin/model-config/providers",
            json={
                "name": "直连服务",
                "service": {
                    "base_url": "https://direct.example/v1",
                    "api_key": "direct-key",
                    "auth_mode": "fixed_key",
                    "thinking_request_format": "auto",
                },
                "headers": {"X-Provider": "direct"},
            },
        )

    assert response.status_code == 200
    payload = response.json()
    assert len(payload["providers"]) == 2
    direct_provider = next(
        item for item in payload["providers"] if item["name"] == "直连服务"
    )
    assert {item["model"]["id"] for item in payload["items"]} == {
        "shared/model"
    }
    assert {item["id"] for item in payload["items"]} == {
        "shared/model",
        f'{direct_provider["id"]}::shared/model',
    }
    configs, default_model, _service = engine.applied[-1]
    assert default_model == "shared/model"
    assert {
        (item.model_config_id, item.model, item.base_url)
        for item in configs
    } == {
        ("shared/model", "shared/model", "https://gateway.example/v1"),
    }
    direct_model = next(
        item
        for item in payload["items"]
        if item["id"] == f'{direct_provider["id"]}::shared/model'
    )["model"]
    assert direct_model["enabled"] is False
    assert direct_model["chat_availability"] == "unknown"


def test_openrouter_model_changes_ignore_offline_qwen_provider(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    model_id = "anthropic/claude-fable-5"
    route_id = f"openrouter::{model_id}"
    openrouter = EngineConfig(
        model=model_id,
        base_url="https://openrouter.ai/api/v1",
        api_key="openrouter-key",
        model_auth_mode="fixed_key",
    )
    qwen = EngineConfig(
        model="qwen-local",
        base_url="http://qwen.internal/v1",
        model_auth_mode="none",
    )
    settings = RuntimeModelSettings(
        service_config=openrouter,
        auth_mode="fixed_key",
        active_provider_id="openrouter",
        providers=(
            RuntimeProviderSpec(
                id="openrouter",
                name="OpenRouter",
                service_config=openrouter,
                auth_mode="fixed_key",
            ),
            RuntimeProviderSpec(
                id="qwen",
                name="本地 Qwen",
                service_config=qwen,
                auth_mode="none",
            ),
        ),
        admin_default_model_id=route_id,
        model_overrides=(
            RuntimeModelOverride(
                model_id=model_id,
                config_id=route_id,
                provider_id="openrouter",
                enabled=True,
                chat_availability="available",
            ),
        ),
    )
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(settings)
    requested_urls: list[str] = []

    def fake_fetch_model_capabilities(*, base_url: str, **_kwargs):
        requested_urls.append(base_url)
        if base_url == openrouter.base_url:
            return ExtractedModels(ids=[model_id])
        raise AssertionError("保存 OpenRouter 模型时不应请求离线的本地 Qwen")

    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        fake_fetch_model_capabilities,
    )

    with _client(
        user_db=user_db,
        engine=_engine(openrouter),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=openrouter,
        user_id="admin",
    ) as client:
        response = client.put(
            f"/api/admin/model-config/models/{route_id}",
            json={
                "model": {
                    "id": model_id,
                    "provider_id": "openrouter",
                    "enabled": True,
                    "context_window": 1_000_000,
                    "supports_vision": True,
                }
            },
        )
        probe_response = client.post(
            "/api/admin/model-config/probe-suite/apply",
            json={
                "model_id": route_id,
                "chat_availability": "available",
                "summary": "流式回复正常",
            },
        )

    assert response.status_code == 200
    assert probe_response.status_code == 200
    assert requested_urls
    assert set(requested_urls) == {openrouter.base_url}
    saved = store.load_settings(openrouter).get_override(route_id)
    assert saved is not None and saved.enabled is True


def test_deleting_active_provider_switches_to_default_models_provider(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    openrouter = EngineConfig(
        model="openrouter/model",
        base_url="https://openrouter.example/v1",
        api_key="openrouter-key",
        model_auth_mode="fixed_key",
    )
    local = EngineConfig(
        model="qwen-local",
        base_url="http://local.example/v1",
        model_auth_mode="none",
    )
    local_route = "local::qwen-local"
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(
            service_config=openrouter,
            auth_mode="fixed_key",
            service_overridden=True,
            admin_default_model_id=local_route,
            active_provider_id="default",
            providers=(
                RuntimeProviderSpec(
                    id="default",
                    name="OpenRouter",
                    service_config=openrouter,
                    auth_mode="fixed_key",
                ),
                RuntimeProviderSpec(
                    id="local",
                    name="本地模型",
                    service_config=local,
                    auth_mode="none",
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="openrouter/model",
                    provider_id="default",
                ),
                RuntimeModelOverride(
                    model_id="qwen-local",
                    config_id=local_route,
                    provider_id="local",
                ),
            ),
        )
    )

    requested_urls: list[str] = []

    def fake_fetch_model_capabilities(*, base_url: str, **_kwargs):
        requested_urls.append(base_url)
        return ExtractedModels(
            ids=["qwen-local"] if "local.example" in base_url else ["openrouter/model"]
        )

    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        fake_fetch_model_capabilities,
    )
    engine = _engine(openrouter)
    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=openrouter,
        user_id="admin",
    ) as client:
        response = client.delete("/api/admin/model-config/providers/default")

    assert response.status_code == 200
    payload = response.json()
    assert payload["active_provider_id"] == "local"
    assert [item["id"] for item in payload["providers"]] == ["local"]
    loaded = store.load_settings(openrouter)
    assert loaded.active_provider_id == "local"
    assert loaded.service_config.base_url == "http://local.example/v1"
    assert loaded.admin_default_model_id == local_route
    assert [item.route_id for item in loaded.model_overrides] == [local_route]
    assert requested_urls == [local.base_url]


def test_cannot_delete_provider_that_owns_platform_default_model(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="default/model",
        base_url="https://default.example/v1",
        model_auth_mode="none",
    )
    other = EngineConfig(
        model="other/model",
        base_url="https://other.example/v1",
        model_auth_mode="none",
    )
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="none",
            admin_default_model_id="default/model",
            providers=(
                RuntimeProviderSpec(
                    id="default",
                    name="默认模型服务",
                    service_config=startup,
                    auth_mode="none",
                ),
                RuntimeProviderSpec(
                    id="other",
                    name="其他模型服务",
                    service_config=other,
                    auth_mode="none",
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="default/model",
                    provider_id="default",
                ),
            ),
        )
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["default/model", "other/model"]),
    )

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.delete("/api/admin/model-config/providers/default")

    assert response.status_code == 422
    assert response.json()["detail"] == "请先更换默认模型"


def test_cannot_delete_the_last_provider(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="only/model",
        base_url="https://only.example/v1",
        model_auth_mode="none",
    )
    store = RuntimeModelSettingsStore(user_db)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["only/model"]),
    )

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.delete("/api/admin/model-config/providers/default")

    assert response.status_code == 422
    assert response.json()["detail"] == "至少需要保留一个 Provider"


def test_same_raw_model_id_has_distinct_provider_route_ids() -> None:
    assert make_model_config_id("gateway", "shared/model") == "gateway::shared/model"
    assert make_model_config_id("direct", "shared/model") == "direct::shared/model"


def test_settings_reject_duplicate_model_route_ids() -> None:
    service = EngineConfig(model="shared/model")
    with pytest.raises(ValueError, match="模型路由"):
        RuntimeModelSettings(
            service_config=service,
            auth_mode="none",
            model_overrides=(
                RuntimeModelOverride("first", config_id="same-route"),
                RuntimeModelOverride("second", config_id="same-route"),
            ),
        )


def test_settings_reject_model_with_unknown_provider() -> None:
    with pytest.raises(ValueError, match="不存在的 Provider"):
        RuntimeModelSettings(
            service_config=EngineConfig(model="shared/model"),
            auth_mode="none",
            model_overrides=(
                RuntimeModelOverride("shared/model", provider_id="missing"),
            ),
        )


def test_catalog_keeps_all_non_asr_models_and_merges_sparse_overrides() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="missing"),
        auth_mode="fixed_key",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/vision",
                context_window=256000,
                supports_vision=True,
            ),
            RuntimeModelOverride("ba/custom", context_window=64000, custom=True),
            RuntimeModelOverride("gateway/asr", context_window=1000, custom=True),
            RuntimeModelOverride("gateway/removed", context_window=32000),
        ),
    )
    capabilities = ExtractedModels(
        ids=["gateway/z", "gateway/vision", "gateway/a"],
        asr_ids={"gateway/asr"},
        input_modalities_by_id={
            "gateway/a": ["text"],
            "gateway/z": ["text"],
            "gateway/vision": ["text"],
            "gateway/asr": ["audio"],
        },
    )

    catalog = build_effective_catalog(settings, capabilities)

    assert list(catalog.ids) == [
        "ba/custom",
        "gateway/a",
        "gateway/vision",
        "gateway/z",
    ]
    vision = catalog.get("gateway/vision")
    assert vision is not None
    assert vision.supports_vision is True
    assert vision.context_window == 256000
    assert vision.overridden is True


def test_catalog_without_snapshot_preserves_saved_gateway_overrides() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="auto"),
        auth_mode="none",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/saved",
                enabled=True,
                chat_availability="available",
                context_window=128000,
            ),
        ),
    )

    catalog = build_effective_catalog(settings, None, incomplete=True)

    saved = catalog.get("gateway/saved")
    assert saved is not None
    assert saved.enabled is True
    assert saved.context_window == 128000
    assert catalog.incomplete is True


def test_inconclusive_probe_does_not_override_provider_reasoning_declaration() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="gateway/reasoning"),
        auth_mode="none",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/reasoning",
                supports_reasoning=False,
                probed_at="2026-08-21T09:00:00Z",
            ),
        ),
    )
    capabilities = ExtractedModels(
        ids=["gateway/reasoning"],
        reasoning_by_id={"gateway/reasoning": True},
    )

    model = build_effective_catalog(settings, capabilities).get("gateway/reasoning")

    assert model is not None
    assert model.supports_reasoning is True
    assert model.reasoning_capability_probed is False


def test_manual_reasoning_map_overrides_provider_declaration_without_probe() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="gateway/reasoning"),
        auth_mode="none",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/reasoning",
                reasoning_effort_map={"high": "custom-high"},
            ),
        ),
    )
    capabilities = ExtractedModels(
        ids=["gateway/reasoning"],
        reasoning_effort_map_by_id={
            "gateway/reasoning": {"high": "high", "xhigh": "xhigh"}
        },
    )

    model = build_effective_catalog(settings, capabilities).get("gateway/reasoning")

    assert model is not None
    assert model.reasoning_effort_map == {"high": "custom-high"}
    assert model.supports_reasoning is True


def test_catalog_marks_batch_only_models_unavailable_for_chat() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="auto"),
        auth_mode="current_user",
    )
    catalog = build_effective_catalog(
        settings,
        ExtractedModels(
            ids=["anthropic/claude-opus-4.6:batch", "deepseek/deepseek-v4-flash"]
        ),
    )

    batch = catalog.get("anthropic/claude-opus-4.6:batch")
    chat = catalog.get("deepseek/deepseek-v4-flash")

    assert batch is not None
    assert batch.enabled is False
    assert batch.chat_availability == "unsupported"
    assert batch.disabled_reason == "该模型仅支持批处理"
    assert batch.chat_available is False
    assert chat is not None and chat.chat_available is True
    assert resolve_platform_default(settings, catalog) == (
        "deepseek/deepseek-v4-flash",
        "gateway",
    )


def test_catalog_requires_text_input_for_chat_and_recovers_when_reenabled() -> None:
    capabilities = ExtractedModels(
        ids=["gateway/vision", "gateway/text"],
        input_modalities_by_id={
            "gateway/vision": ["text", "image"],
            "gateway/text": ["text"],
        },
    )
    disabled_settings = RuntimeModelSettings(
        service_config=EngineConfig(model="gateway/vision"),
        auth_mode="current_user",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/vision",
                enabled=True,
                supports_text=False,
                supports_vision=True,
            ),
            RuntimeModelOverride(
                "gateway/text",
                enabled=True,
                supports_text=False,
            ),
        ),
    )

    disabled_catalog = build_effective_catalog(disabled_settings, capabilities)
    vision = disabled_catalog.get("gateway/vision")
    text = disabled_catalog.get("gateway/text")

    assert vision is not None
    assert vision.input_modalities == ("image",)
    assert vision.supports_text is False
    assert vision.configured_enabled is True
    assert vision.enabled is False
    assert vision.chat_availability == "unsupported"
    assert vision.disabled_reason == "未启用文本输入，不能用于对话"
    assert vision.chat_available is False
    assert text is not None
    assert text.input_modalities == ()
    assert text.chat_available is False
    assert resolve_platform_default(disabled_settings, disabled_catalog) == (
        "",
        "none",
    )

    enabled_settings = RuntimeModelSettings(
        service_config=disabled_settings.service_config,
        auth_mode="current_user",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/vision",
                enabled=True,
                supports_text=True,
                supports_vision=True,
            ),
        ),
    )
    enabled = build_effective_catalog(enabled_settings, capabilities).get(
        "gateway/vision"
    )

    assert enabled is not None
    assert enabled.enabled is True
    assert enabled.chat_availability == "available"
    assert enabled.chat_available is True


def test_catalog_context_window_priority_is_default_then_gateway_then_explicit() -> None:
    capabilities = ExtractedModels(
        ids=["gateway/a", "gateway/b"],
        context_window_by_id={
            "gateway/a": 225000,
            "gateway/b": 225000,
        },
    )
    discovered_catalog = build_effective_catalog(
        RuntimeModelSettings(
            service_config=EngineConfig(model="gateway/a", context_window=0),
            auth_mode="current_user",
        ),
        capabilities,
    )
    discovered = discovered_catalog.get("gateway/a")
    assert discovered is not None
    assert discovered.context_window == 225000

    explicit_catalog = build_effective_catalog(
        RuntimeModelSettings(
            service_config=EngineConfig(model="gateway/a", context_window=128000),
            auth_mode="current_user",
            model_overrides=(
                RuntimeModelOverride("gateway/b", context_window=64000),
            ),
        ),
        capabilities,
    )

    gateway_default = explicit_catalog.get("gateway/a")
    assert gateway_default is not None
    assert gateway_default.context_window == 128000

    user_overridden = explicit_catalog.get("gateway/b")
    assert user_overridden is not None
    assert user_overridden.context_window == 64000


def test_default_priority_and_unavailable_preference_requires_selection() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="gateway/b"),
        auth_mode="current_user",
        admin_default_model_id="gateway/c",
    )
    catalog = build_effective_catalog(
        settings,
        ExtractedModels(
            ids=["gateway/c", "gateway/b", "gateway/a"],
            input_modalities_by_id={
                "gateway/a": ["text"],
                "gateway/b": ["text"],
                "gateway/c": ["text"],
            },
        ),
    )
    preferences = SimpleNamespace(
        value="gateway/removed",
        deleted=[],
        get_preference=lambda _user_id, _key: preferences.value,
        delete_preference=lambda user_id, key: preferences.deleted.append(
            (user_id, key)
        ),
    )

    assert resolve_platform_default(settings, catalog) == ("gateway/c", "admin")
    with pytest.raises(ValueError, match="当前不可用"):
        resolve_new_session_model(settings, catalog, user_id="u1", preferences=preferences)
    assert preferences.deleted == []

    preferences.value = "gateway/a"
    assert (
        resolve_new_session_model(
            settings,
            catalog,
            user_id="u1",
            preferences=preferences,
        )
        == "gateway/a"
    )


def test_incomplete_catalog_preserves_user_preference() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="gateway/fallback"),
        auth_mode="current_user",
    )
    catalog = build_effective_catalog(settings, None, incomplete=True)
    preferences = SimpleNamespace(
        get_preference=lambda _user_id, _key: "gateway/preferred",
        deleted=[],
        delete_preference=lambda user_id, key: preferences.deleted.append(
            (user_id, key)
        ),
    )

    with pytest.raises(ValueError, match="暂时不可用"):
        resolve_new_session_model(settings, catalog, user_id="u1", preferences=preferences)
    assert preferences.deleted == []


def test_catalog_stays_stale_until_refresh_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(
            model="auto", base_url="https://gateway.example/v1"
        ),
        auth_mode="fixed_key",
    )
    responses = iter(
        [
            ExtractedModels(ids=["gateway/a"]),
            None,
            ExtractedModels(ids=["gateway/b"]),
        ]
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: next(responses),
    )
    service = ModelCatalogService(refresh_seconds=60)

    assert service.get(settings, force_refresh=True).stale is False
    assert service.get(settings, force_refresh=True).stale is True
    cached = service.get(settings)
    assert cached.stale is True
    assert cached.ids == ("gateway/a",)
    refreshed = service.get(settings, force_refresh=True)
    assert refreshed.stale is False
    assert refreshed.ids == ("gateway/b",)


def test_catalog_backs_off_after_failed_refresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(
            model="auto", base_url="https://gateway.example/v1"
        ),
        auth_mode="fixed_key",
    )
    responses = iter([ExtractedModels(ids=["gateway/a"]), None])
    attempts = []

    def fetch(**_kwargs):
        attempts.append(True)
        return next(responses)

    now = iter([0.0, 61.0, 62.0])
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities", fetch
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.time.monotonic", lambda: next(now)
    )
    service = ModelCatalogService(refresh_seconds=60)

    assert service.get(settings).stale is False
    assert service.get(settings).stale is True
    cached = service.get(settings)

    assert cached.stale is True
    assert cached.ids == ("gateway/a",)
    assert len(attempts) == 2


@pytest.mark.parametrize("refresh", ["window", "forced", "invalidated"])
def test_catalog_backs_off_after_first_failed_probe(monkeypatch, refresh: str) -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="auto", base_url="https://gateway.example/v1"),
        auth_mode="fixed_key",
    )
    clock = [0.0]
    attempts = []
    responses = iter([None, ExtractedModels(ids=["gateway/recovered"])])

    def fetch(**kwargs):
        attempts.append(kwargs)
        return next(responses)

    monkeypatch.setattr("blade_agent.server.model_catalog.fetch_model_capabilities", fetch)
    monkeypatch.setattr("blade_agent.server.model_catalog.time.monotonic", lambda: clock[0])
    service = ModelCatalogService(refresh_seconds=30)
    first = service.get(settings)
    assert first.incomplete is True
    assert first.stale is False
    clock[0] = 29.0
    for _ in range(100):
        assert service.get(settings) == first
    assert len(attempts) == 1

    if refresh == "window":
        clock[0] = 30.0
    elif refresh == "invalidated":
        service.invalidate()
    recovered = service.get(settings, force_refresh=refresh == "forced")
    assert len(attempts) == 2
    assert recovered.ids == ("gateway/recovered",)
    assert recovered.incomplete is False
    assert recovered.stale is False


def test_validate_model_selection_uses_effective_catalog(
    user_db: UserDB, monkeypatch: pytest.MonkeyPatch
) -> None:
    startup = EngineConfig(model="auto", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(
            ids=["gateway/chat", "anthropic/claude-opus-4.6:batch"]
        ),
    )
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)
    monkeypatch.setattr(deps, "get_startup_model_config", lambda: startup)
    monkeypatch.setattr(
        deps,
        "get_model_catalog_service",
        lambda: ModelCatalogService(refresh_seconds=0),
    )
    monkeypatch.setattr(deps, "get_engine", lambda: engine)

    assert deps.validate_model_selection(" gateway/chat ") == "gateway/chat"
    assert deps.resolve_session_model("gateway/chat") == "gateway/chat"
    with pytest.raises(ValueError, match="重新选择"):
        deps.resolve_session_model("gateway/removed")
    with pytest.raises(ValueError, match="当前不可用"):
        deps.validate_model_selection("anthropic/claude-opus-4.6:batch")
    with pytest.raises(ValueError, match="当前不可用"):
        deps.validate_model_selection("gateway/asr-or-unknown")

    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="current_user",
            model_overrides=(
                RuntimeModelOverride(
                    "gateway/chat",
                    enabled=True,
                    supports_text=False,
                ),
            ),
        )
    )
    with pytest.raises(ValueError, match="当前不可用"):
        deps.validate_model_selection("gateway/chat")
    with pytest.raises(ValueError) as exc_info:
        deps.resolve_session_model("gateway/chat")
    assert "重新选择" in str(exc_info.value)


def test_validate_model_selection_applies_current_user_catalog_capabilities(
    user_db: UserDB, monkeypatch: pytest.MonkeyPatch
) -> None:
    startup = EngineConfig(
        model="gateway/chat",
        base_url="https://gateway.example/v1",
        supports_vision=False,
    )
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(service_config=startup, auth_mode="current_user")
    )
    engine = _engine(startup)
    captured: dict = {}

    def fetch(**kwargs):
        captured.update(kwargs)
        return ExtractedModels(
            ids=["gateway/chat"],
            input_modalities_by_id={"gateway/chat": ["text", "image"]},
        )

    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities", fetch
    )
    monkeypatch.setattr(deps, "get_user_model_pat", lambda _user_id: "user-pat")
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)
    monkeypatch.setattr(deps, "get_startup_model_config", lambda: startup)
    monkeypatch.setattr(
        deps,
        "get_model_catalog_service",
        lambda: ModelCatalogService(refresh_seconds=0),
    )
    monkeypatch.setattr(deps, "get_engine", lambda: engine)

    assert deps.validate_model_selection("gateway/chat", "user-1") == "gateway/chat"
    assert captured["api_key"] == "user-pat"
    assert captured["extra_headers"] == {"X-User-ID": "user-1"}
    assert engine.discovered[-1].supports_image("gateway/chat") is True


def test_admin_page_reads_full_catalog_without_saving(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="auto",
        base_url="https://gateway.example/v1",
        api_key="sk-blade-v3-old",
    )
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setenv("BLADE_MODEL_ALIASES", "gateway/b:财务分析模型")
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(
            ids=[
                "gateway/c",
                "gateway/a",
                "gateway/b",
                "anthropic/claude-opus-4.6:batch",
            ],
            input_modalities_by_id={
                "gateway/a": ["text"],
                "gateway/b": ["text"],
                "gateway/c": ["text"],
                "anthropic/claude-opus-4.6:batch": ["text"],
            },
        ),
    )
    catalog_service = ModelCatalogService(refresh_seconds=0)

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=catalog_service,
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.get("/api/admin/model-config")

    assert response.status_code == 200
    assert [item["id"] for item in response.json()["items"]] == [
        "anthropic/claude-opus-4.6:batch",
        "gateway/a",
        "gateway/b",
        "gateway/c",
    ]
    assert response.json()["default_model_id"] == "gateway/a"
    assert response.json()["default_source"] == "gateway"
    assert response.json()["service"]["auth_mode"] == "current_user"
    labels = {item["id"]: item["model"]["label"] for item in response.json()["items"]}
    assert labels["gateway/a"] == "gateway/a"
    assert labels["gateway/b"] == "财务分析模型"
    batch = response.json()["items"][0]["model"]
    assert batch["enabled"] is False
    assert batch["chat_availability"] == "unsupported"
    assert batch["disabled_reason"] == "该模型仅支持批处理"
    assert store.has_saved_config() is False


def test_admin_keeps_enabled_intent_but_chat_catalog_excludes_non_text_model(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/vision", base_url="https://gateway.example/v1")
    settings = RuntimeModelSettings(
        service_config=startup,
        auth_mode="current_user",
        model_overrides=(
            RuntimeModelOverride(
                "gateway/vision",
                enabled=True,
                supports_text=False,
                supports_vision=True,
            ),
        ),
    )
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(settings)
    engine = _engine(startup)
    capabilities = ExtractedModels(
        ids=["gateway/vision"],
        input_modalities_by_id={"gateway/vision": ["text", "image"]},
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: capabilities,
    )

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        admin_response = client.get("/api/admin/model-config")

    assert admin_response.status_code == 200
    model = admin_response.json()["items"][0]["model"]
    assert model["enabled"] is True
    assert model["supports_text"] is False
    assert model["supports_vision"] is True
    assert model["chat_availability"] == "unsupported"
    assert model["disabled_reason"] == "未启用文本输入，不能用于对话"
    catalog = build_effective_catalog(settings, capabilities)
    chat_config = config_routes._build_runtime_models_config("", catalog, ())
    assert chat_config.default == ""
    assert chat_config.models == []


def test_admin_default_does_not_create_model_override(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    models = ExtractedModels(
        ids=["gateway/a", "gateway/b"],
        input_modalities_by_id={"gateway/a": ["text"], "gateway/b": ["text"]},
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: models,
    )
    catalog_service = ModelCatalogService(refresh_seconds=0)

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=catalog_service,
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/default",
            json={"model_id": "gateway/b"},
        )

    assert response.status_code == 200
    settings = store.load_settings(startup)
    assert settings.admin_default_model_id == "gateway/b"
    assert settings.model_overrides == ()
    assert response.json()["default_source"] == "admin"


def test_admin_default_keeps_startup_fixed_key(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="gateway/a",
        base_url="https://gateway.example/v1",
        api_key="startup-key",
    )
    store = RuntimeModelSettingsStore(user_db)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a", "gateway/b"]),
    )

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/default",
            json={"model_id": "gateway/b"},
        )

    assert response.status_code == 200
    settings = store.load_settings(startup)
    assert settings.service_overridden is False
    assert settings.auth_mode == "fixed_key"
    assert settings.service_config.api_key == "startup-key"


def test_admin_page_exposes_unavailable_saved_default(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(
        RuntimeModelSettings(
            service_config=startup,
            auth_mode="current_user",
            admin_default_model_id="gateway/removed",
        )
    )
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(
            ids=["gateway/a"],
            input_modalities_by_id={"gateway/a": ["text"]},
        ),
    )

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.get("/api/admin/model-config")

    assert response.status_code == 200
    assert response.json()["default_model_id"] == "gateway/a"
    assert response.json()["default_source"] == "startup"
    assert response.json()["admin_default_model_id"] == "gateway/removed"
    assert response.json()["admin_default_available"] is False


def test_admin_service_save_rejects_empty_incomplete_catalog(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="auto", base_url="https://old.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: None,
    )

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json={
                "base_url": "https://new.example/v1",
                "auth_mode": "none",
                "thinking_request_format": "auto",
            },
        )

    assert response.status_code == 422
    assert "刷新模型列表" in response.json()["detail"]
    assert store.has_saved_config() is False
    assert engine._config.base_url == "https://old.example/v1"


def test_admin_service_save_rejects_incomplete_catalog(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="gateway/startup",
        base_url="https://old.example/v1",
    )
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: None,
    )

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json={
                "base_url": "https://unreachable.example/v1",
                "auth_mode": "none",
                "thinking_request_format": "auto",
            },
        )

    assert response.status_code == 422
    assert "刷新模型列表" in response.json()["detail"]
    assert store.has_saved_config() is False
    assert engine._config.base_url == "https://old.example/v1"


def test_admin_service_save_rejects_stale_catalog(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="gateway/a",
        base_url="https://gateway.example/v1",
        api_key="old-key",
    )
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    responses = iter([ExtractedModels(ids=["gateway/a"]), None])
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: next(responses),
    )
    catalog_service = ModelCatalogService(refresh_seconds=60)
    catalog_service.get(store.load_settings(startup), force_refresh=True)

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=catalog_service,
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json={
                "base_url": startup.base_url,
                "api_key": "invalid-key",
                "auth_mode": "fixed_key",
                "thinking_request_format": "auto",
            },
        )

    assert response.status_code == 422
    assert "刷新模型列表" in response.json()["detail"]
    assert store.has_saved_config() is False
    assert engine._config.api_key == "old-key"


def test_admin_none_auth_clears_saved_fixed_key(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="gateway/a",
        base_url="https://gateway.example/v1",
        api_key="saved-fixed-key",
    )
    store = RuntimeModelSettingsStore(user_db)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a"]),
    )

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json={
                "base_url": startup.base_url,
                "auth_mode": "none",
                "thinking_request_format": "auto",
            },
        )

    assert response.status_code == 200
    saved = store.load_settings(startup)
    assert saved.auth_mode == "none"
    assert saved.service_config.api_key == ""


def test_admin_save_keeps_configured_context_window_when_gateway_omits_it(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="gateway/a",
        base_url="https://gateway.example/v1",
        context_window=32000,
    )
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/a"]),
    )

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/default",
            json={"model_id": "gateway/a"},
        )

    assert response.status_code == 200
    configs, default_model, _ = engine.applied[-1]
    assert default_model == "gateway/a"
    assert configs[0].context_window == 32000


def test_admin_fixed_key_auth_requires_key(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json={
                "base_url": startup.base_url,
                "auth_mode": "fixed_key",
                "thinking_request_format": "auto",
            },
        )

    assert response.status_code == 422
    assert response.json()["detail"] == "固定密钥模式必须填写 API Key"
    assert store.has_saved_config() is False


def test_gateway_model_edit_keeps_capability_override_sparse(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(
            ids=["gateway/a", "gateway/unknown-window"],
            input_modalities_by_id={
                "gateway/a": ["text"],
                "gateway/unknown-window": ["text"],
            },
            context_window_by_id={"gateway/a": 128000},
        ),
    )

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=ModelCatalogService(refresh_seconds=0),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.put(
            "/api/admin/model-config/models/gateway/a",
            json={
                "model": {
                    "id": "gateway/a",
                    "context_window": 128000,
                    "supports_vision": True,
                }
            },
        )
        unknown_window_response = client.put(
            "/api/admin/model-config/models/gateway/unknown-window",
            json={
                "model": {
                    "id": "gateway/unknown-window",
                    "context_window": None,
                    "supports_vision": True,
                }
            },
        )

    assert response.status_code == 200
    assert unknown_window_response.status_code == 200
    overrides = {
        item.model_id: item for item in store.load_settings(startup).model_overrides
    }
    assert overrides["gateway/a"].context_window is None
    assert overrides["gateway/a"].supports_vision is True
    assert overrides["gateway/unknown-window"].context_window is None
    assert overrides["gateway/unknown-window"].supports_vision is True
    assert engine.discovered[-1].supports_image("gateway/a") is True


def test_new_session_refresh_applies_catalog_to_engine(user_db: UserDB) -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="auto"),
        auth_mode="current_user",
    )
    catalog = build_effective_catalog(
        settings,
        ExtractedModels(
            ids=["gateway/new"],
            input_modalities_by_id={"gateway/new": ["text", "image"]},
        ),
    )
    engine = SimpleNamespace(applied=[])
    engine.apply_discovered_model_capabilities = engine.applied.append

    resolved = deps._resolve_engine_default_model(
        engine=engine,
        settings_store=SimpleNamespace(load_settings=lambda _startup: settings),
        catalog_service=SimpleNamespace(get=lambda _settings, **_kwargs: catalog),
        startup_config=EngineConfig(model="auto"),
        user_db=user_db,
        user_id="u1",
    )

    assert resolved == "gateway/new"
    assert engine.applied[0].supports_image("gateway/new") is True


def test_admin_gateway_override_delete_restores_gateway_model(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    settings = RuntimeModelSettings(
        service_config=startup,
        auth_mode="current_user",
        model_overrides=(RuntimeModelOverride("gateway/a", 128000, True),),
    )
    store.save_settings(settings)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(
            ids=["gateway/a"],
            input_modalities_by_id={"gateway/a": ["text"]},
        ),
    )
    catalog_service = ModelCatalogService(refresh_seconds=0)

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=catalog_service,
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.delete("/api/admin/model-config/models/gateway/a")

    assert response.status_code == 200
    assert response.json()["items"][0]["id"] == "gateway/a"
    assert response.json()["items"][0]["overridden"] is False


def test_admin_gateway_probe_requires_current_user_pat(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    catalog_service = ModelCatalogService()
    monkeypatch.setattr(deps, "get_user_model_pat", lambda _user_id: None)

    with _client(
        user_db=user_db,
        engine=engine,
        store=store,
        catalog_service=catalog_service,
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.post(
            "/api/admin/model-config/test",
            json={"model_id": "gateway/a"},
        )

    assert response.status_code == 422
    assert "生成访问令牌" in response.json()["detail"]


def test_admin_gateway_probe_sends_user_pat_and_user_id(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    captured: dict = {}

    def fake_post(url, **kwargs):
        captured.update(url=url, **kwargs)
        return SimpleNamespace(
            status_code=200,
            json=lambda: {"choices": [{"message": {"content": "OK"}}]},
        )

    monkeypatch.setattr(deps, "get_user_model_pat", lambda _user_id: "user-pat")
    monkeypatch.setattr(admin_model_config.httpx, "post", fake_post)

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=store,
        catalog_service=ModelCatalogService(),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.post(
            "/api/admin/model-config/test",
            json={"model_id": "gateway/a"},
        )

    assert response.status_code == 200
    assert captured["headers"]["Authorization"] == "Bearer user-pat"
    assert captured["headers"]["X-User-ID"] == "admin"


@pytest.mark.parametrize(
    ("auth_mode", "expected_key", "expected_headers"),
    [
        ("fixed_key", "saved-fixed-key", {}),
        ("current_user", "user-pat", {"X-User-ID": "admin"}),
        ("none", "", {}),
    ],
)
def test_candidate_probe_uses_submitted_auth_mode(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
    auth_mode: str,
    expected_key: str,
    expected_headers: dict[str, str],
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(
        model="gateway/a",
        base_url="https://gateway.example/v1",
        api_key="saved-fixed-key",
    )
    captured: dict = {}

    def fake_fetch(**kwargs):
        captured.update(kwargs)
        return ExtractedModels(ids=["gateway/a"])

    monkeypatch.setattr(deps, "get_user_model_pat", lambda _user_id: "user-pat")
    monkeypatch.setattr(admin_model_config, "fetch_model_capabilities", fake_fetch)
    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=RuntimeModelSettingsStore(user_db),
        catalog_service=ModelCatalogService(),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.post(
            "/api/admin/model-config/candidates",
            json={
                "service": {
                    "base_url": startup.base_url,
                    "auth_mode": auth_mode,
                    "thinking_request_format": "auto",
                },
                "headers": {"X-Tenant": "finance"},
            },
        )

    assert response.status_code == 200
    assert captured["api_key"] == expected_key
    assert captured["extra_headers"] == {"X-Tenant": "finance", **expected_headers}


def test_context_window_probe_uses_current_user_auth(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    captured: dict = {}

    def fake_fetch(**kwargs):
        captured.update(kwargs)
        return ExtractedModels(
            ids=["gateway/a"],
            input_modalities_by_id={"gateway/a": ["text"]},
            context_window_by_id={"gateway/a": 32000},
        )

    monkeypatch.setattr(deps, "get_user_model_pat", lambda _user_id: "user-pat")
    monkeypatch.setattr(admin_model_config, "fetch_model_capabilities", fake_fetch)

    with _client(
        user_db=user_db,
        engine=_engine(startup),
        store=RuntimeModelSettingsStore(user_db),
        catalog_service=ModelCatalogService(),
        startup=startup,
        user_id="admin",
    ) as client:
        response = client.post(
            "/api/admin/model-config/detect-context-window",
            json={"model_id": "gateway/a"},
        )

    assert response.status_code == 200
    assert response.json()["context_window"] == 32000
    assert captured["api_key"] == "user-pat"
    assert captured["extra_headers"] == {"X-User-ID": "admin"}


@pytest.mark.asyncio
async def test_runtime_llm_client_routes_each_model_to_its_profile(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = LLMProfile(
        model="first", api_base="https://first.example/v1", api_key="key-1"
    )
    second = LLMProfile(
        model="second", api_base="https://second.example/v1", api_key="key-2"
    )
    seen = []

    async def fake_complete(self, messages, **kwargs):
        seen.append(self._profile)
        return {"role": "assistant", "content": "ok"}

    monkeypatch.setattr(OpenAICompatLLMClient, "complete", fake_complete)
    client = RuntimeLLMClient(
        lambda: first,
        profile_resolver=lambda model: second if model == "second" else first,
    )
    from blade_agent.core.runtime.types import LLMRequestConfig

    await client.complete([{"role": "user", "content": "one"}])
    await client.complete(
        [{"role": "user", "content": "two"}], config=LLMRequestConfig(model="second")
    )
    assert [(item.model, item.api_base, item.api_key) for item in seen] == [
        ("first", "https://first.example/v1", "key-1"),
        ("second", "https://second.example/v1", "key-2"),
    ]


@pytest.mark.asyncio
async def test_runtime_llm_client_routes_same_raw_model_by_config_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.core.runtime.types import LLMRequestConfig

    gateway = LLMProfile(
        config_id="gateway::shared/model",
        model="shared/model",
        api_base="https://gateway.example/v1",
    )
    direct = LLMProfile(
        config_id="direct::shared/model",
        model="shared/model",
        api_base="https://direct.example/v1",
    )
    profiles = {gateway.config_id: gateway, direct.config_id: direct}
    seen: list[tuple[str, str, str, str]] = []

    async def fake_complete(self, messages, **kwargs):
        del messages
        seen.append(
            (
                self._profile.config_id,
                self._profile.model,
                self._profile.api_base,
                kwargs["config"].model,
            )
        )
        return {"role": "assistant", "content": "ok"}

    monkeypatch.setattr(OpenAICompatLLMClient, "complete", fake_complete)
    client = RuntimeLLMClient(
        lambda: gateway,
        profile_resolver=lambda route_id: profiles[route_id or gateway.config_id],
    )

    await client.complete(
        [{"role": "user", "content": "one"}],
        config=LLMRequestConfig(model=gateway.config_id),
    )
    await client.complete(
        [{"role": "user", "content": "two"}],
        config=LLMRequestConfig(model=direct.config_id),
    )

    assert client.default_model == "gateway::shared/model"
    assert seen == [
        (
            "gateway::shared/model",
            "shared/model",
            "https://gateway.example/v1",
            "shared/model",
        ),
        (
            "direct::shared/model",
            "shared/model",
            "https://direct.example/v1",
            "shared/model",
        ),
    ]


def test_engine_preserves_unlisted_historical_model(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    profile = LLMProfile(model="default", api_base="https://gateway.example/v1")
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="default"),

    )

    resolved = engine.resolve_model_profile("removed-model")

    assert resolved.model == "removed-model"
    assert resolved.api_base == "https://gateway.example/v1"


def test_engine_routes_discovered_model_through_default_service(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        api_key="gateway-key",
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),

    )
    engine.apply_discovered_model_capabilities(
        ExtractedModels(
            ids=["gateway-discovered"],
            input_modalities_by_id={"gateway-discovered": ["text", "image"]},
            context_window_by_id={"gateway-discovered": 32000},
        )
    )

    discovered = engine.resolve_model_profile("gateway-discovered")

    assert discovered.model == "gateway-discovered"
    assert discovered.context_window == 32000
    assert discovered.supports_vision is True


def test_engine_refreshes_default_model_capabilities(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        context_window=4096,
        supports_vision=False,
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),

    )

    engine.apply_discovered_model_capabilities(
        ExtractedModels(
            ids=["startup-default"],
            input_modalities_by_id={"startup-default": ["text", "image"]},
            context_window_by_id={"startup-default": 128000},
        )
    )

    refreshed = engine.resolve_model_profile("startup-default")
    assert refreshed.context_window == 128000
    assert refreshed.context_window_source == "discovered"
    assert refreshed.supports_vision is True
    assert refreshed.model_capabilities_resolved is True
    assert engine._profile is refreshed
    assert (
        engine.resolve_model_profile("unknown-model").model_capabilities_resolved
        is False
    )


def test_engine_clears_text_only_override_only_on_positive_capability_transition(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        supports_vision=False,
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),

    )
    text_only = ExtractedModels(
        ids=["startup-default"],
        input_modalities_by_id={"startup-default": ["text"]},
    )
    vision = ExtractedModels(
        ids=["startup-default"],
        input_modalities_by_id={"startup-default": ["text", "image"]},
    )
    api_base = "https://gateway.example/v1"

    model_capabilities.clear_model_capability_overrides()
    try:
        model_capabilities.mark_model_text_only(api_base, "startup-default")
        engine.apply_discovered_model_capabilities(vision)
        assert not model_capabilities.is_model_marked_text_only(
            api_base,
            "startup-default",
        )

        model_capabilities.mark_model_text_only(api_base, "startup-default")
        engine.apply_discovered_model_capabilities(vision)
        assert model_capabilities.is_model_marked_text_only(
            api_base,
            "startup-default",
        )

        engine.apply_discovered_model_capabilities(text_only)
        engine.apply_discovered_model_capabilities(vision)
        assert not model_capabilities.is_model_marked_text_only(
            api_base,
            "startup-default",
        )
    finally:
        model_capabilities.clear_model_capability_overrides()


@pytest.mark.parametrize("api_key", ["", "sk-blade-v3-stale"])
def test_blade_gateway_auth_uses_session_pat(
    api_key: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    def profile_for(config: EngineConfig) -> LLMProfile:
        return LLMProfile(
            model=config.model,
            api_base=config.base_url,
            api_key=config.api_key,
            model_auth_mode=config.model_auth_mode,
        )

    monkeypatch.setattr(EngineConfig, "create_profile", profile_for)
    monkeypatch.setattr(EngineConfig, "fast_profile", profile_for)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="gateway", api_key=api_key),

    )
    engine.set_session_api_key_resolver(lambda _: "current-user-pat")
    bind_offline_history(engine.session_manager)
    session_id = engine.create_session("gateway", model="gateway")

    session_llm = engine._get_session_llm(session_id)

    assert isinstance(session_llm, SessionScopedLLMClient)
    assert session_llm.session_api_key == "current-user-pat"


def test_blade_gateway_missing_pat_points_to_settings(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    profile = LLMProfile(model="gateway", model_auth_mode="current_user")
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="gateway", model_auth_mode="current_user"),

    )
    engine.set_session_api_key_resolver(lambda _: None)
    bind_offline_history(engine.session_manager)
    session_id = engine.create_session("gateway", model="gateway")

    with pytest.raises(RuntimeError, match="设置页面生成访问令牌"):
        engine._get_session_llm(session_id)


def test_explicit_new_session_model_skips_default_resolver(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    profile = LLMProfile(model="gateway/default")
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="gateway/default"),

    )
    resolved_users: list[str] = []
    engine.set_default_model_resolver(
        lambda user_id: resolved_users.append(user_id) or "gateway/default"
    )

    bind_offline_history(engine.session_manager)
    session_id = engine.create_session(
        "explicit",
        user_id="u1",
        model="gateway/explicit",
    )

    assert resolved_users == []
    assert engine.get_session(session_id).model == "gateway/explicit"


def test_fixed_key_model_does_not_use_session_pat(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    profile = LLMProfile(model="direct", api_key="provider-key")
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="direct",
            api_key="provider-key",
            model_auth_mode="fixed_key",
        ),

    )
    engine.set_session_api_key_resolver(lambda _: "current-user-pat")
    bind_offline_history(engine.session_manager)
    session_id = engine.create_session("direct", model="direct")

    client = engine._get_session_llm(session_id)
    assert client.default_model == "direct"
    assert client.session_api_key == ""


@pytest.mark.asyncio
async def test_session_gateway_request_includes_authenticated_user_id() -> None:
    class RecordingLLM:
        default_model = "gateway"

        async def complete(self, messages, **kwargs):
            del messages
            self.config = kwargs["config"]
            return {"choices": []}

    inner = RecordingLLM()
    client = SessionScopedLLMClient(inner, "current-user-pat", user_id="user-123")

    await client.complete([{"role": "user", "content": "hello"}])

    assert inner.config.api_key == "current-user-pat"
    assert inner.config.extra_headers == {"X-User-ID": "user-123"}


def test_engine_clears_resolved_flag_for_models_removed_from_catalog(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """模型从有效目录消失后，不能继续带着过期的能力结论。"""
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),

    )

    engine.apply_discovered_model_capabilities(
        ExtractedModels(
            ids=["startup-default"],
            input_modalities_by_id={"startup-default": ["text", "image"]},
            context_window_by_id={},
        )
    )
    assert engine.resolve_model_profile("startup-default").model_capabilities_resolved is True

    engine.apply_discovered_model_capabilities(
        ExtractedModels(ids=["other-model"], input_modalities_by_id={}, context_window_by_id={})
    )

    stale = engine.resolve_model_profile("startup-default")
    assert stale.model_capabilities_resolved is False
    assert stale.supports_vision is True


def test_engine_unknown_model_fallback_uses_env_vision_default(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """默认模型的 supports_vision 结论不得随回退 profile 泄漏给未知模型。"""
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        supports_vision=True,
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),

    )

    engine.apply_discovered_model_capabilities(
        ExtractedModels(
            ids=["startup-default"],
            input_modalities_by_id={"startup-default": ["text"]},
            context_window_by_id={},
        )
    )
    assert engine.resolve_model_profile("startup-default").supports_vision is False

    fallback = engine.resolve_model_profile("unknown-model")
    assert fallback.supports_vision is True
    assert fallback.model_capabilities_resolved is False


def test_engine_baseline_ignores_startup_model_conclusion(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """启动 config 已被合入默认模型的目录结论时，回退基线取服务级默认。"""
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        supports_vision=False,
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default", vision_baseline=True),

    )

    fallback = engine.resolve_model_profile("unknown-model")
    assert fallback.supports_vision is True
    assert fallback.model_capabilities_resolved is False


def test_engine_baseline_respects_explicit_embedder_disable(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """嵌入方显式构造 supports_vision=False（未设 baseline）时，回退保持禁用。"""
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        supports_vision=False,
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default", supports_vision=False),

    )

    fallback = engine.resolve_model_profile("unknown-model")
    assert fallback.supports_vision is False


def test_engine_baseline_refreshes_on_apply_model_configs(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """运行期换配置后，未知模型回退基线随之刷新，不停留在构造时的值。"""
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        supports_vision=True,
    )
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    monkeypatch.setattr(
        EngineConfig,
        "create_profile",
        lambda _self, **_kwargs: LLMProfile(
            model=_self.model or "startup-default",
            api_base="https://gateway.example/v1",
            supports_vision=_self.supports_vision,
        ),
    )
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(

        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default", supports_vision=True),

    )
    assert engine.resolve_model_profile("unknown-model").supports_vision is True

    engine.apply_model_config(
        EngineConfig(model="startup-default", supports_vision=False)
    )
    assert engine.resolve_model_profile("unknown-model").supports_vision is False


def test_user_catalog_cannot_restore_revoked_models_from_overrides_or_stale_cache(monkeypatch):
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="premium", base_url="https://gateway.example/v1"),
        auth_mode="current_user",
        model_overrides=(RuntimeModelOverride("premium", custom=True),),
    )
    replies = {"alice": ExtractedModels(ids=["premium"]), "bob": ExtractedModels(ids=[])}
    seen = []
    def fetch(**kwargs):
        seen.append(kwargs)
        return replies[kwargs["api_key"]]
    monkeypatch.setattr("blade_agent.server.model_catalog.fetch_model_capabilities", fetch)
    service = ModelCatalogService()
    assert service.get(settings, user_auth=("alice", {"X-User-ID": "alice"})).ids == ("premium",)
    assert service.get(settings, user_auth=("bob", {"X-User-ID": "bob"})).ids == ()
    replies["alice"] = None
    failed = service.get(settings, user_auth=("alice", {"X-User-ID": "alice"}), force_refresh=True)
    assert failed.ids == ()
    assert failed.incomplete
    replies["alice"] = ExtractedModels(ids=[])
    revoked = service.get(settings, user_auth=("alice", {"X-User-ID": "alice"}), force_refresh=True)
    assert revoked.ids == ()
    assert not revoked.incomplete
    assert all(item["force_refresh"] for item in seen)


def test_settings_store_isolates_owners(user_db: UserDB) -> None:
    from blade_agent.server.auth import PLATFORM_USER_ID

    admin = RuntimeModelSettingsStore(user_db)
    alice = admin.bound_to("alice")
    bob = admin.bound_to("bob")
    clean = EngineConfig(model="shared-model", base_url="")

    alice.save_settings(
        RuntimeModelSettings(
            service_config=EngineConfig(
                model="alice-model", base_url="https://alice.example/v1"
            ),
            auth_mode="fixed_key",
        )
    )
    assert alice.has_saved_config() is True
    assert bob.has_saved_config() is False
    assert admin.has_saved_config() is False
    assert alice.load_settings(clean).service_config.base_url == "https://alice.example/v1"
    # Another owner's saved config never leaks into reads or the platform default;
    # they fall back to the startup configuration instead.
    assert bob.load_settings(clean).service_config.base_url == ""
    assert admin.load_settings(clean).service_config.base_url == ""
    assert admin.owner == PLATFORM_USER_ID


def test_cold_runner_profile_discovers_only_selected_provider_with_current_pat(
    monkeypatch: pytest.MonkeyPatch,
    user_db: UserDB,
) -> None:
    from blade_agent.server.routes.internal_runner import _read_model_profile
    from blade_agent.host.runner_reads import runner_read_scope

    default = EngineConfig(model="auto", base_url="https://default.example/v1", model_auth_mode="none")
    second = EngineConfig(model="auto", base_url="https://second.example/v1", model_auth_mode="current_user")
    settings = RuntimeModelSettings(
        service_config=default,
        auth_mode="none",
        providers=(
            RuntimeProviderSpec("default", "Default", default, "none"),
            RuntimeProviderSpec("second", "Second", second, "current_user", {"X-Route": "second"}),
        ),
    )
    store = RuntimeModelSettingsStore(user_db)
    store.save_settings(settings)
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)
    monkeypatch.setattr(deps, "get_startup_model_config", lambda: default)
    tokens = {"alice": "alice-pat", "bob": "bob-pat"}
    monkeypatch.setattr(deps, "_api_key_store", SimpleNamespace(first_active_v3_plaintext=tokens.get))
    calls = []

    def discover(*, base_url, api_key, extra_headers, **_kwargs):
        calls.append((base_url, api_key, extra_headers))
        model = "shared" if api_key != "bob-pat" else "other"
        return ExtractedModels(
            ids=[model], backend="vllm", input_modalities_by_id={model: ["text", "image"]},
            context_window_by_id={model: 32000},
        )

    monkeypatch.setattr("blade_agent.server.model_catalog.fetch_model_capabilities", discover)
    catalog = ModelCatalogService()
    monkeypatch.setattr(deps, "get_model_catalog_service", lambda: catalog)
    engine = SimpleNamespace(_probe_model_service_at_init=False)

    with runner_read_scope():
        profile = _read_model_profile(engine, "second::shared", "alice")
        assert _read_model_profile(engine, "second::shared", "alice") is profile
    assert profile.model == "shared"
    assert profile.config_id == "second::shared"
    assert profile.api_base == second.base_url
    assert profile.api_key == "alice-pat"
    assert profile.supports_vision
    assert profile.backend == "vllm"
    assert profile.context_window == 32000
    assert calls == [(second.base_url, "alice-pat", {"X-Route": "second", "X-User-ID": "alice"})]

    from fastapi import HTTPException

    with pytest.raises(HTTPException) as exc:
        _read_model_profile(engine, "second::shared", "bob")
    assert exc.value.status_code == 422
    assert _read_model_profile(engine, "auto", "alice").model == "shared"
    assert [call[0] for call in calls] == [second.base_url, second.base_url, default.base_url]


def test_admin_model_test_preserves_gateway_reason_and_app_identity(user_db, monkeypatch):
    import httpx

    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1")
    monkeypatch.setattr(deps, "get_user_model_pat", lambda _user_id: "user-pat")
    monkeypatch.setenv("BLADE_AGENT_VERSION", "test-release")

    def upstream(_url, *, headers, **_kwargs):
        assert httpx.Headers(headers).get_list("x-title") == ["Blade Agent test-release"]
        assert headers["X-User-ID"] == "admin"
        return httpx.Response(403, json={"error": {"code": "blade_agent_required"}})

    monkeypatch.setattr(admin_model_config.httpx, "post", upstream)
    with _client(
        user_db=user_db, engine=_engine(startup), store=RuntimeModelSettingsStore(user_db),
        catalog_service=ModelCatalogService(), startup=startup, user_id="admin",
    ) as client:
        response = client.post("/api/admin/model-config/test", json={"model_id": "gateway/a"})

    assert response.status_code == 422
    assert "未识别当前 Blade Agent" in response.json()["detail"]


def test_catalog_reports_refresh_failure_even_when_using_stale_data(user_db, monkeypatch):
    import httpx

    user_db.grant_admin("admin")
    startup = EngineConfig(model="gateway/a", base_url="https://gateway.example/v1", api_key="fixed")
    store = RuntimeModelSettingsStore(user_db)
    monkeypatch.setattr(deps, "_runtime_model_config_store", store)
    monkeypatch.setattr(deps, "_startup_model_config", startup)
    settings = store.load_settings(startup)
    catalog = ModelCatalogService()
    responses = iter([
        httpx.Response(200, json={"data": [{"id": "gateway/a"}]}),
        httpx.Response(402, json={"type": "insufficient_balance"}),
        httpx.Response(200, text="not json"),
        httpx.Response(403, json={"code": "blade_agent_required"}),
        httpx.Response(429, json={"type": "insufficient_quota"}),
    ])
    monkeypatch.setattr(model_capabilities.httpx, "get", lambda *_a, **_kw: next(responses))

    assert catalog.get(settings, force_refresh=True).ids == ("gateway/a",)
    assert catalog.get(settings, force_refresh=True).stale
    provider_id = settings.get_provider().id

    with _client(
        user_db=user_db, engine=_engine(startup), store=store,
        catalog_service=catalog, startup=startup, user_id="admin",
    ) as client:
        collection = client.get("/api/admin/model-config").json()
        bad_listing = client.post("/api/admin/model-config/candidates", json={
            "service": {"base_url": "https://another.example/v1", "auth_mode": "fixed_key"},
        })
        model_capabilities.clear_model_capabilities_cache()
        blocked_listing = client.post("/api/admin/model-config/detect-context-window", json={
            "model_id": "gateway/a",
        })
        sync = client.post(f"/api/admin/model-config/providers/{provider_id}/sync")

    assert collection["catalog_stale"] is True
    assert "余额不足" in collection["provider_errors"][provider_id]
    assert bad_listing.status_code == blocked_listing.status_code == 422
    assert "有效的 JSON" in bad_listing.json()["detail"]
    assert "未识别当前 Blade Agent" in blocked_listing.json()["detail"]
    assert sync.status_code == 422
    assert "余额不足" in sync.json()["detail"]
