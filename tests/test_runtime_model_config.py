from __future__ import annotations

from types import SimpleNamespace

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
from blade_agent.server.routes import admin_model_config
from blade_agent.server.runtime_model_config import (
    RuntimeModelOverride,
    RuntimeModelSettings,
    RuntimeModelSettingsStore,
)


@pytest.fixture(autouse=True)
def _ignore_local_model_api_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("API_KEY", raising=False)


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _engine(config: EngineConfig) -> SimpleNamespace:
    engine = SimpleNamespace(_config=config, applied=[], discovered=[])

    def apply_model_configs(configs, *, default_model: str) -> None:
        configs = tuple(configs)
        engine.applied.append((configs, default_model))
        engine._config = next(item for item in configs if item.model == default_model)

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


def test_catalog_keeps_all_non_asr_models_and_merges_sparse_overrides() -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(model="missing"),
        auth_mode="current_user",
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


def test_default_priority_and_stale_user_preference_cleanup() -> None:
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
    assert (
        resolve_new_session_model(
            settings,
            catalog,
            user_id="u1",
            preferences=preferences,
        )
        == "gateway/c"
    )
    assert preferences.deleted == [("u1", "preferred_model")]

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

    resolved = resolve_new_session_model(
        settings,
        catalog,
        user_id="u1",
        preferences=preferences,
    )

    assert resolved == "gateway/fallback"
    assert preferences.deleted == []


def test_catalog_stays_stale_until_refresh_succeeds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = RuntimeModelSettings(
        service_config=EngineConfig(
            model="auto", base_url="https://gateway.example/v1"
        ),
        auth_mode="current_user",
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
        auth_mode="current_user",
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


def test_validate_model_selection_uses_effective_catalog(
    user_db: UserDB, monkeypatch: pytest.MonkeyPatch
) -> None:
    startup = EngineConfig(model="auto", base_url="https://gateway.example/v1")
    store = RuntimeModelSettingsStore(user_db)
    engine = _engine(startup)
    monkeypatch.setattr(
        "blade_agent.server.model_catalog.fetch_model_capabilities",
        lambda **_kwargs: ExtractedModels(ids=["gateway/chat"]),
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
    with pytest.raises(ValueError, match="当前不可用"):
        deps.validate_model_selection("gateway/asr-or-unknown")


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
            ids=["gateway/c", "gateway/a", "gateway/b"],
            input_modalities_by_id={
                "gateway/a": ["text"],
                "gateway/b": ["text"],
                "gateway/c": ["text"],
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
    assert store.has_saved_config() is False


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
    configs, default_model = engine.applied[-1]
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
        catalog_service=SimpleNamespace(get=lambda _settings: catalog),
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
                }
            },
        )

    assert response.status_code == 200
    assert captured["api_key"] == expected_key
    assert captured["extra_headers"] == expected_headers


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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="default"),
        download_cache_path=skills,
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),
        download_cache_path=skills,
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),
        download_cache_path=skills,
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),
        download_cache_path=skills,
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="gateway", api_key=api_key),
        download_cache_path=skills,
    )
    engine.set_session_api_key_resolver(lambda _: "current-user-pat")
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="gateway", model_auth_mode="current_user"),
        download_cache_path=skills,
    )
    engine.set_session_api_key_resolver(lambda _: None)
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="gateway/default"),
        download_cache_path=skills,
    )
    resolved_users: list[str] = []
    engine.set_default_model_resolver(
        lambda user_id: resolved_users.append(user_id) or "gateway/default"
    )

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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(
            model="direct",
            api_key="provider-key",
            model_auth_mode="fixed_key",
        ),
        download_cache_path=skills,
    )
    engine.set_session_api_key_resolver(lambda _: "current-user-pat")
    session_id = engine.create_session("direct", model="direct")

    assert engine._get_session_llm(session_id) is engine._llm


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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),
        download_cache_path=skills,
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
    assert stale.supports_vision is True   # 回到环境级默认，旧结论不再一票否决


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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default"),
        download_cache_path=skills,
    )

    # 目录声明默认模型为纯文本
    engine.apply_discovered_model_capabilities(
        ExtractedModels(
            ids=["startup-default"],
            input_modalities_by_id={"startup-default": ["text"]},
            context_window_by_id={},
        )
    )
    assert engine.resolve_model_profile("startup-default").supports_vision is False

    fallback = engine.resolve_model_profile("unknown-model")
    assert fallback.supports_vision is True   # 回到环境级默认，而非默认模型的结论
    assert fallback.model_capabilities_resolved is False


def test_engine_baseline_ignores_startup_model_conclusion(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    """启动 config 已被合入默认模型的目录结论时，回退基线取服务级默认。"""
    default_profile = LLMProfile(
        model="startup-default",
        api_base="https://gateway.example/v1",
        supports_vision=False,   # 模拟 deps 把 text-only 默认模型的结论合进了 config
    )
    monkeypatch.setattr(EngineConfig, "create_profile", lambda _self: default_profile)
    monkeypatch.setattr(EngineConfig, "fast_profile", lambda _self: default_profile)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        # deps 会把合并前的服务级默认放进 vision_baseline
        config=EngineConfig(model="startup-default", vision_baseline=True),
        download_cache_path=skills,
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
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default", supports_vision=False),
        download_cache_path=skills,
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
        lambda _self: LLMProfile(
            model=_self.model or "startup-default",
            api_base="https://gateway.example/v1",
            supports_vision=_self.supports_vision,
        ),
    )
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup-default", supports_vision=True),
        download_cache_path=skills,
    )
    assert engine.resolve_model_profile("unknown-model").supports_vision is True

    engine.apply_model_config(
        EngineConfig(model="startup-default", supports_vision=False)
    )
    assert engine.resolve_model_profile("unknown-model").supports_vision is False
