from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host import Engine
from blade_agent.host.llm.client import OpenAICompatLLMClient, RuntimeLLMClient
from blade_agent.host.llm.config import EngineConfig, LLMProfile
from blade_agent.host.llm.model_capabilities import ExtractedModels
from blade_agent.host.llm.session_client import SessionScopedLLMClient
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_model_config
from blade_agent.server.routes import config as config_route
from blade_agent.server.runtime_model_config import (
    STARTUP_MODEL_CONFIG_ID,
    RuntimeModelConfigEntry,
    RuntimeModelConfigSet,
    RuntimeModelConfigStore,
)


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _engine(config: EngineConfig) -> SimpleNamespace:
    engine = SimpleNamespace(_config=config, applied=[])

    def apply_model_configs(configs, *, default_model: str) -> None:
        configs = tuple(configs)
        engine.applied.append((configs, default_model))
        engine._config = next(item for item in configs if item.model == default_model)

    engine.apply_model_configs = apply_model_configs
    return engine


def _client(
    *,
    user_db: UserDB,
    engine: SimpleNamespace,
    store: RuntimeModelConfigStore,
    user_id: str,
) -> TestClient:
    app = FastAPI()
    app.include_router(admin_model_config.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_engine] = lambda: engine
    app.dependency_overrides[deps.get_runtime_model_config_store] = lambda: store
    return TestClient(app)


def _body(model: str) -> dict:
    return {
        "model": {"id": model, "context_window": 128_000, "supports_vision": True},
    }


def _service_body(
    *,
    base_url: str = "https://provider.example/v1",
    api_key: str | None = None,
) -> dict:
    service = {"base_url": base_url, "thinking_request_format": "auto"}
    if api_key is not None:
        service["api_key"] = api_key
    return service


def test_store_uses_startup_config_then_restores_multiple_configs(
    user_db: UserDB,
) -> None:
    store = RuntimeModelConfigStore(user_db)
    startup = EngineConfig(model="startup", api_key="startup-key")
    initial = store.load(startup)
    assert initial.default_entry.config.model == "startup"
    assert store.has_saved_config() is False

    saved = RuntimeModelConfigSet(
        entries=(
            RuntimeModelConfigEntry(
                "one", EngineConfig(model="model-one", api_key="key-1")
            ),
            RuntimeModelConfigEntry(
                "two",
                EngineConfig(model="model-two", api_key="key-1", enable_thinking=False),
            ),
        ),
        default_config_id="two",
    )
    store.save(saved)
    restored = store.load(startup)

    assert [entry.config.model for entry in restored.entries] == [
        "model-one",
        "model-two",
    ]
    assert restored.default_entry.config.model == "model-two"
    raw = user_db.get_preference("__platform__", "llm.runtime_config")
    assert raw is not None
    payload = json.loads(raw)
    assert payload["version"] == 3
    assert payload["service"]["api_key"] == "key-1"
    assert [item["config"]["model"] for item in payload["models"]] == [
        "model-one",
        "model-two",
    ]
    assert "enable_thinking" not in raw


def test_store_allows_empty_unsaved_startup_model(user_db: UserDB) -> None:
    initial = RuntimeModelConfigStore(user_db).load(EngineConfig(model=""))

    assert initial.default_config_id == STARTUP_MODEL_CONFIG_ID
    assert initial.default_entry.config.model == ""


def test_config_set_rejects_empty_saved_model() -> None:
    with pytest.raises(ValueError, match="模型名称不能为空"):
        RuntimeModelConfigSet(
            entries=(RuntimeModelConfigEntry("saved", EngineConfig(model="")),),
            default_config_id="saved",
        )


def test_store_loads_legacy_flat_config(user_db: UserDB) -> None:
    user_db.set_preference(
        "__platform__",
        "llm.runtime_config",
        json.dumps({"model": "legacy", "api_key": "secret"}),
    )
    restored = RuntimeModelConfigStore(user_db).load(EngineConfig(model="startup"))
    assert restored.default_config_id == STARTUP_MODEL_CONFIG_ID
    assert restored.default_entry.config.model == "legacy"


def test_store_migrates_v2_configs_to_default_model_service(user_db: UserDB) -> None:
    user_db.set_preference(
        "__platform__",
        "llm.runtime_config",
        json.dumps(
            {
                "version": 2,
                "default_config_id": "two",
                "configs": [
                    {
                        "id": "one",
                        "config": {
                            "model": "model-one",
                            "base_url": "https://old-one.example/v1",
                            "api_key": "key-one",
                            "context_window": 32_000,
                        },
                    },
                    {
                        "id": "two",
                        "config": {
                            "model": "model-two",
                            "base_url": "https://default.example/v1",
                            "api_key": "default-key",
                            "context_window": 128_000,
                        },
                    },
                ],
            }
        ),
    )

    restored = RuntimeModelConfigStore(user_db).load(EngineConfig(model="startup"))

    assert restored.default_config_id == "two"
    assert [
        (entry.config.model, entry.config.base_url, entry.config.api_key)
        for entry in restored.entries
    ] == [
        ("model-one", "https://default.example/v1", "default-key"),
        ("model-two", "https://default.example/v1", "default-key"),
    ]


def test_admin_api_crud_default_and_masks_keys(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="old",
            base_url="https://provider.example/v1",
            api_key="old-secret",
        )
    )

    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        before = client.get("/api/admin/model-config")
        updated = client.put(
            f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}",
            json=_body("first"),
        )
        created = client.post("/api/admin/model-config", json=_body("second"))
        second_id = next(
            item["id"]
            for item in created.json()["items"]
            if item["model"]["id"] == "second"
        )
        defaulted = client.put(f"/api/admin/model-config/{second_id}/default")
        deleted = client.delete(f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}")

    assert before.status_code == 200
    assert "old-secret" not in before.text
    assert "api_key" not in before.json()["service"]
    assert before.json()["service"]["api_key_configured"] is True
    assert updated.status_code == 200
    assert engine.applied[0][0][0].api_key == "old-secret"
    assert created.status_code == 200
    assert defaulted.json()["default_config_id"] == second_id
    assert deleted.json()["items"][0]["model"]["id"] == "second"
    assert deleted.json()["service"]["api_key_configured"] is True


def test_admin_api_create_replaces_empty_startup_config(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(model="", base_url="https://provider.example/v1")
    )

    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        created = client.post(
            "/api/admin/model-config",
            json=_body("first"),
        )

    assert created.status_code == 200
    assert [item["model"]["id"] for item in created.json()["items"]] == ["first"]
    assert created.json()["default_config_id"] == created.json()["items"][0]["id"]
    assert engine._config.model == "first"


def test_admin_api_rejects_model_save_without_service(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(EngineConfig(model="existing", base_url=""))

    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        created = client.post("/api/admin/model-config", json=_body("new"))
        updated = client.put(
            f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}",
            json=_body("renamed"),
        )

    assert created.status_code == 422
    assert updated.status_code == 422
    assert created.json()["detail"] == "请先保存模型服务连接"
    assert updated.json()["detail"] == "请先保存模型服务连接"
    assert engine.applied == []
    assert store.has_saved_config() is False


def test_admin_api_does_not_persist_config_rejected_by_engine(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(model="existing", base_url="https://provider.example/v1")
    )

    def reject_configs(configs, *, default_model: str) -> None:
        raise ValueError("invalid runtime model configs")

    engine.apply_model_configs = reject_configs
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        with pytest.raises(ValueError, match="invalid runtime model configs"):
            client.post("/api/admin/model-config", json=_body("rejected"))

    assert store.has_saved_config() is False


def test_admin_api_drops_saved_key_when_service_url_changes(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://old-provider.example/v1",
            api_key="saved-key",
        )
    )

    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        updated = client.put(
            "/api/admin/model-config/service",
            json=_service_body(base_url="https://new-provider.example/v1"),
        )

    assert updated.status_code == 200
    assert engine.applied[-1][0][0].api_key == ""


def test_admin_api_rejects_duplicate_and_last_delete(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(model="only", base_url="https://provider.example/v1")
    )
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        duplicate = client.post("/api/admin/model-config", json=_body("only"))
        last_delete = client.delete(
            f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}"
        )
    assert duplicate.status_code == 409
    assert last_delete.status_code == 422


def test_non_admin_cannot_manage_or_probe_model_config(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(EngineConfig(model="model"))
    with _client(user_db=user_db, engine=engine, store=store, user_id="user") as client:
        assert client.get("/api/admin/model-config").status_code == 403
        assert (
            client.post("/api/admin/model-config", json=_body("new")).status_code == 403
        )
        assert (
            client.put(
                f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}", json=_body("new")
            ).status_code
            == 403
        )
        assert (
            client.put(
                "/api/admin/model-config/service",
                json=_service_body(),
            ).status_code
            == 403
        )
        assert (
            client.delete(
                f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}"
            ).status_code
            == 403
        )
        probe = {"model_id": "model"}
        assert (
            client.post("/api/admin/model-config/test", json=probe).status_code == 403
        )
        assert (
            client.post(
                "/api/admin/model-config/candidates",
                json={"service": _service_body()},
            ).status_code
            == 403
        )


def test_model_candidates_use_saved_key_for_same_service_without_side_effects(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://openrouter.ai/api/v1",
            api_key="saved-key",
        )
    )
    seen = {}

    def fetch(**kwargs):
        seen.update(kwargs)
        return ExtractedModels(
            ids=["model-a", "model-b"],
            input_modalities_by_id={
                "model-a": ["text"],
                "model-b": ["text", "image"],
            },
        )

    monkeypatch.setattr(admin_model_config, "fetch_model_capabilities", fetch)
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.post(
            "/api/admin/model-config/candidates",
            json={
                "service": {"base_url": "https://openrouter.ai/api/v1"},
            },
        )

    assert response.status_code == 200
    assert response.json() == {
        "service_name": "OpenRouter",
        "models": ["model-a", "model-b"],
    }
    assert seen == {
        "base_url": "https://openrouter.ai/api/v1",
        "api_key": "saved-key",
        "timeout": 10,
        "force_refresh": True,
    }
    assert store.has_saved_config() is False
    assert engine.applied == []


def test_model_candidates_do_not_send_saved_key_to_changed_service(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://saved.example/v1",
            api_key="saved-key",
        )
    )
    seen = {}

    def fetch(**kwargs):
        seen.update(kwargs)
        return ExtractedModels(ids=["model-a"], input_modalities_by_id={})

    monkeypatch.setattr(admin_model_config, "fetch_model_capabilities", fetch)
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.post(
            "/api/admin/model-config/candidates",
            json={
                "service": {"base_url": "https://new-provider.example/v1"},
            },
        )

    assert response.status_code == 200
    assert seen["api_key"] == ""


def test_model_candidates_report_failure_without_leaking_key(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(EngineConfig(model="saved"))
    monkeypatch.setattr(
        admin_model_config, "fetch_model_capabilities", lambda **_: None
    )

    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.post(
            "/api/admin/model-config/candidates",
            json={
                "service": {
                    "base_url": "https://provider.example/v1",
                    "api_key": "candidate-secret",
                }
            },
        )

    assert response.status_code == 422
    assert "无法读取候选模型" in response.json()["detail"]
    assert "candidate-secret" not in response.text


def test_model_candidates_prefer_draft_key_over_saved_key(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://openrouter.ai/api/v1",
            api_key="saved-key",
        )
    )
    seen = {}

    def fetch(**kwargs):
        seen.update(kwargs)
        return ExtractedModels(
            ids=["draft-model"],
            input_modalities_by_id={"draft-model": ["text"]},
        )

    monkeypatch.setattr(admin_model_config, "fetch_model_capabilities", fetch)
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.post(
            "/api/admin/model-config/candidates",
            json={
                "service": {
                    "base_url": "https://provider.example/v1",
                    "api_key": "draft-key",
                },
            },
        )

    assert response.status_code == 200
    assert seen["api_key"] == "draft-key"


def test_detect_context_window_uses_selected_saved_key_without_saving(
    user_db: UserDB, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://openrouter.ai/api/v1",
            api_key="saved-key",
        )
    )
    seen = {}

    def fetch(**kwargs):
        seen.update(kwargs)
        return ExtractedModels(
            ids=["org/draft"],
            input_modalities_by_id={"org/draft": ["text"]},
            context_window_by_id={"org/draft": 131_072},
        )

    monkeypatch.setattr(admin_model_config, "fetch_model_capabilities", fetch)
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.post(
            "/api/admin/model-config/detect-context-window",
            json={
                "model_id": "draft",
            },
        )
    assert response.status_code == 200
    assert response.json()["context_window"] == 131_072
    assert seen["api_key"] == "saved-key"
    assert store.has_saved_config() is False


def test_model_config_test_uses_saved_service_without_saving(
    user_db: UserDB,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://api.openai.com/v1",
            api_key="saved-key",
        )
    )
    seen = {}

    def post(url: str, **kwargs):
        seen["url"] = url
        seen.update(kwargs)
        return httpx.Response(200, json={"choices": [{"message": {"content": "OK"}}]})

    monkeypatch.setattr(admin_model_config.httpx, "post", post)
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.post(
            "/api/admin/model-config/test",
            json={
                "model_id": "draft",
            },
        )
    assert response.status_code == 200
    assert seen["url"] == "https://api.openai.com/v1/chat/completions"
    assert seen["headers"]["Authorization"] == "Bearer saved-key"
    assert store.has_saved_config() is False


def test_model_service_update_propagates_to_all_models(
    user_db: UserDB,
) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(
        EngineConfig(
            model="saved",
            base_url="https://saved.example/v1",
            api_key="saved-key",
        )
    )
    store.save(
        RuntimeModelConfigSet(
            entries=(
                RuntimeModelConfigEntry("one", engine._config),
                RuntimeModelConfigEntry(
                    "two",
                    EngineConfig(
                        model="second",
                        base_url="https://saved.example/v1",
                        api_key="saved-key",
                    ),
                ),
            ),
            default_config_id="one",
        )
    )
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.put(
            "/api/admin/model-config/service",
            json=_service_body(
                base_url="https://new-provider.example/v1",
                api_key="new-key",
            ),
        )

    assert response.status_code == 200
    applied, default_model = engine.applied[-1]
    assert default_model == "saved"
    assert [(item.model, item.base_url, item.api_key) for item in applied] == [
        ("saved", "https://new-provider.example/v1", "new-key"),
        ("second", "https://new-provider.example/v1", "new-key"),
    ]


def test_model_config_rejects_zero_context_window(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = RuntimeModelConfigStore(user_db)
    engine = _engine(EngineConfig(model="model"))
    body = _body("model")
    body["model"]["context_window"] = 0
    with _client(
        user_db=user_db, engine=engine, store=store, user_id="admin"
    ) as client:
        response = client.put(
            f"/api/admin/model-config/{STARTUP_MODEL_CONFIG_ID}", json=body
        )
    assert response.status_code == 422


def test_public_model_list_only_exposes_configured_models(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    profiles = (
        LLMProfile(
            model="text",
            api_base="https://api.openai.com/v1",
            supports_vision=False,
            thinking_request_format="none",
        ),
        LLMProfile(
            model="vision",
            api_base="https://openrouter.ai/api/v1",
            supports_vision=True,
            thinking_request_format="openrouter_reasoning",
        ),
    )
    engine = SimpleNamespace(
        _config=EngineConfig(model="vision"), configured_model_profiles=lambda: profiles
    )
    monkeypatch.setattr(deps, "get_engine", lambda: engine)
    result = config_route.get_models_config().model_dump(mode="json")
    assert result["default"] == "vision"
    assert [item["id"] for item in result["models"]] == ["text", "vision"]
    assert [item["thinkingAvailable"] for item in result["models"]] == [False, True]


def test_public_model_list_omits_empty_startup_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    profile = LLMProfile(model="", api_base="", supports_vision=True)
    engine = SimpleNamespace(
        _config=EngineConfig(model=""),
        configured_model_profiles=lambda: (profile,),
    )
    monkeypatch.setattr(deps, "get_engine", lambda: engine)

    result = config_route.get_models_config().model_dump(mode="json")

    assert result["default"] == ""
    assert result["models"] == []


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
    await client.complete([{"role": "user", "content": "one"}])
    from blade_agent.core.runtime.types import LLMRequestConfig

    await client.complete(
        [{"role": "user", "content": "two"}], config=LLMRequestConfig(model="second")
    )
    assert [(item.model, item.api_base, item.api_key) for item in seen] == [
        ("first", "https://first.example/v1", "key-1"),
        ("second", "https://second.example/v1", "key-2"),
    ]


@pytest.mark.asyncio
async def test_runtime_llm_client_replaces_stale_model_after_profile_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fallback = LLMProfile(
        model="default",
        api_base="https://default.example/v1",
        api_key="default-key",
    )
    seen: list[str | None] = []

    async def fake_complete(self, messages, **kwargs):
        config = kwargs.get("config")
        seen.append(config.model if config is not None else None)
        return {"role": "assistant", "content": "ok"}

    monkeypatch.setattr(OpenAICompatLLMClient, "complete", fake_complete)
    client = RuntimeLLMClient(
        lambda: fallback,
        profile_resolver=lambda _: fallback,
    )
    from blade_agent.core.runtime.types import LLMRequestConfig

    await client.complete(
        [{"role": "user", "content": "hello"}],
        config=LLMRequestConfig(model="deleted-model"),
    )

    assert seen == ["default"]


def test_engine_applies_multiple_model_profiles_without_restart(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    def profile_for(config: EngineConfig) -> LLMProfile:
        return LLMProfile(
            model=config.model,
            api_base=config.base_url,
            api_key=config.api_key,
            context_window=config.context_window,
            context_window_source="configured",
            supports_vision=config.supports_vision,
            enable_thinking=config.enable_thinking,
            thinking_request_format=config.thinking_request_format,
        )

    monkeypatch.setattr(EngineConfig, "create_profile", profile_for)
    monkeypatch.setattr(EngineConfig, "fast_profile", profile_for)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="old"),
        download_cache_path=skills,
    )
    engine.apply_model_configs(
        (
            EngineConfig(
                model="first",
                base_url="https://first.example/v1",
                context_window=32_000,
            ),
            EngineConfig(
                model="second",
                base_url="https://second.example/v1",
                context_window=256_000,
            ),
        ),
        default_model="second",
    )
    session_id = engine.create_session("new", user_id="user")
    assert engine._profile.model == "second"
    assert engine.resolve_model_profile("first").api_base == "https://first.example/v1"
    assert engine.session_manager.get_session_config(session_id).model == "second"
    assert engine.get_context_stats(session_id)["context_window"] == 256_000


@pytest.mark.parametrize("default_model", ["gateway", "direct"])
def test_session_auth_mode_follows_selected_model(
    default_model: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    def profile_for(config: EngineConfig) -> LLMProfile:
        return LLMProfile(
            model=config.model,
            api_base=config.base_url,
            api_key=config.api_key,
        )

    monkeypatch.setattr(EngineConfig, "create_profile", profile_for)
    monkeypatch.setattr(EngineConfig, "fast_profile", profile_for)
    skills = tmp_path / "skills"
    skills.mkdir()
    engine = Engine(
        skill_source_paths=[skills],
        workspace_path=tmp_path / "workspace",
        config=EngineConfig(model="startup", api_key="startup-key"),
        download_cache_path=skills,
    )
    engine.apply_model_configs(
        (
            EngineConfig(model="gateway", api_key=""),
            EngineConfig(model="direct", api_key="provider-key"),
        ),
        default_model=default_model,
    )
    engine.set_session_api_key_resolver(lambda _: "user-pat")
    gateway_session = engine.create_session("gateway", model="gateway")
    direct_session = engine.create_session("direct", model="direct")

    gateway_llm = engine._get_session_llm(gateway_session)
    direct_llm = engine._get_session_llm(direct_session)

    assert isinstance(gateway_llm, SessionScopedLLMClient)
    assert gateway_llm.session_api_key == "user-pat"
    assert direct_llm is engine._llm
    assert engine._get_session_llm(gateway_session, "direct") is engine._llm
    override_gateway_llm = engine._get_session_llm(direct_session, "gateway")
    assert isinstance(override_gateway_llm, SessionScopedLLMClient)
    assert override_gateway_llm.session_api_key == "user-pat"
