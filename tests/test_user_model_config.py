"""User-level model configuration shares the administrator handlers.

These tests pin the two properties that make the sharing safe: a user can only
reach their own settings, and the administrator-only surface is not mounted.
"""

from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host.llm.config import EngineConfig
from blade_agent.server import deps, personal_models
from blade_agent.server.auth import UserDB
from blade_agent.server.model_catalog import ModelCatalogService
from blade_agent.server.routes import admin_model_config, admin_model_probe
from blade_agent.server.routes.user_model_config import (
    USER_MODEL_CONFIG_PREFIX,
    build_user_app,
)
from blade_agent.server.runtime_model_config import RuntimeModelSettingsStore

from .test_runtime_model_config import _auth, _engine


def _lookup_for(user_id: str):
    from blade_agent.server.routes.internal_runner import ModelsConfigLookup

    return ModelsConfigLookup(user_id=user_id)


def _user_app(*, user_db: UserDB, store: RuntimeModelSettingsStore, user_id: str) -> TestClient:
    startup = EngineConfig(model="startup-model", base_url="")
    engine = _engine(startup)
    app = FastAPI()
    # A mounted sub-application does not inherit the parent's dependency
    # overrides, so each override is applied on the sub-app the router is built on.
    sub = build_user_app(admin_model_config.router, admin_model_probe.router)
    sub.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    sub.dependency_overrides[deps.get_user_db] = lambda: user_db
    sub.dependency_overrides[deps.get_engine] = lambda: engine
    sub.dependency_overrides[deps.get_runtime_model_config_store] = lambda: store
    sub.dependency_overrides[deps.get_model_catalog_service] = lambda: ModelCatalogService()
    sub.dependency_overrides[deps.get_startup_model_config] = lambda: startup
    app.mount(USER_MODEL_CONFIG_PREFIX, sub)
    return TestClient(app)


def construct_startup(config: EngineConfig) -> EngineConfig:
    return config


def test_user_surface_does_not_mount_admin_only_routes(user_db: UserDB) -> None:
    store = RuntimeModelSettingsStore(user_db)
    client = _user_app(user_db=user_db, store=store, user_id="alice")

    # Platform-wide connection and default-model management are not mounted.
    assert client.put(f"{USER_MODEL_CONFIG_PREFIX}/service", json={}).status_code == 404
    assert client.put(f"{USER_MODEL_CONFIG_PREFIX}/default/reset").status_code == 404
    # "sync-all" has no dedicated route here; it falls through to the provider
    # routes, where it is just an unknown provider id.
    assert client.post(f"{USER_MODEL_CONFIG_PREFIX}/providers/sync-all").status_code in (404, 405)
    # The user's own collection is reachable.
    assert client.get(f"{USER_MODEL_CONFIG_PREFIX}/").status_code == 200


def test_user_reads_only_their_own_settings(user_db: UserDB) -> None:
    store = RuntimeModelSettingsStore(user_db)
    alice = store.bound_to("alice")
    alice.save_settings(
        type(store.load_settings(EngineConfig()))(
            service_config=EngineConfig(
                model="alice-model", base_url="https://alice.example/v1"
            ),
            auth_mode="fixed_key",
        )
    )

    alice_client = _user_app(user_db=user_db, store=store, user_id="alice")
    bob_client = _user_app(user_db=user_db, store=store, user_id="bob")

    alice_view = alice_client.get(USER_MODEL_CONFIG_PREFIX).json()
    bob_view = bob_client.get(USER_MODEL_CONFIG_PREFIX).json()

    assert alice_view["service"]["base_url"] == "https://alice.example/v1"
    assert bob_view["service"]["base_url"] == ""
    # The platform configuration is untouched by a user's save.
    assert not store.has_saved_config()


def test_user_surface_requires_login(user_db: UserDB) -> None:
    store = RuntimeModelSettingsStore(user_db)
    client = _user_app(user_db=user_db, store=store, user_id="")
    assert client.get(USER_MODEL_CONFIG_PREFIX).status_code == 401


def test_user_save_does_not_touch_the_platform_engine(user_db: UserDB) -> None:
    """A user's provider must never replace the process-wide snapshot."""
    store = RuntimeModelSettingsStore(user_db)
    startup = EngineConfig(model="startup-model", base_url="")
    engine = _engine(startup)
    engine.applied.clear()

    sub = build_user_app(admin_model_config.router, admin_model_probe.router)
    sub.dependency_overrides[deps.get_current_auth] = lambda: _auth("alice")
    sub.dependency_overrides[deps.get_user_db] = lambda: user_db
    sub.dependency_overrides[deps.get_engine] = lambda: engine
    sub.dependency_overrides[deps.get_runtime_model_config_store] = lambda: store
    sub.dependency_overrides[deps.get_model_catalog_service] = lambda: ModelCatalogService()
    sub.dependency_overrides[deps.get_startup_model_config] = lambda: startup
    app = FastAPI()
    app.mount(USER_MODEL_CONFIG_PREFIX, sub)

    response = TestClient(app).post(
        f"{USER_MODEL_CONFIG_PREFIX}/providers",
        json={
            "name": "alice-service",
            "service": {
                "base_url": "https://alice.example/v1",
                "api_key": "",
                "thinking_request_format": "auto",
                "auth_mode": "none",
            },
            "headers": {},
            "enabled": True,
        },
    )

    # A provider with no key must be accepted: the user's key lives in Go's
    # encrypted store and is written after this call.
    assert response.status_code == 200, response.text
    assert engine.applied == []
    assert not store.has_saved_config()


def test_user_api_key_goes_to_the_credential_store(user_db: UserDB, monkeypatch) -> None:
    """The form is where a key is typed, but execution reads it from Go.

    Saving it only into the configuration left a rotation ineffective and kept a
    copy of the secret in the user's preferences.
    """
    store = RuntimeModelSettingsStore(user_db)
    written: list[dict[str, str]] = []
    monkeypatch.setattr(
        personal_models,
        "write_key",
        lambda user_id, provider_id, api_key, base_url: written.append(
            {"user": user_id, "provider": provider_id, "key": api_key, "base_url": base_url}
        ),
    )

    client = _user_app(user_db=user_db, store=store, user_id="alice")
    response = client.post(
        f"{USER_MODEL_CONFIG_PREFIX}/providers",
        json={
            "name": "alice-service",
            "service": {
                "base_url": "https://alice.example/v1",
                "api_key": "secret-key",
                "thinking_request_format": "auto",
                "auth_mode": "fixed_key",
            },
            "headers": {},
            "enabled": True,
        },
    )

    assert response.status_code == 200, response.text
    assert written == [
        {
            "user": "alice",
            "provider": response.json()["providers"][0]["id"],
            "key": "secret-key",
            "base_url": "https://alice.example/v1",
        }
    ]
    # The saved configuration must not carry the secret itself.
    saved = RuntimeModelSettingsStore(user_db).bound_to("alice")._read_raw()
    assert saved is not None
    assert "secret-key" not in saved


def test_removing_one_provider_forgets_its_credential(user_db: UserDB, monkeypatch) -> None:
    """A leftover key would be inherited by a later provider reusing the id."""
    store = RuntimeModelSettingsStore(user_db)
    forgotten: list[str] = []
    monkeypatch.setattr(
        personal_models,
        "forget_key",
        lambda user_id, provider_id: forgotten.append(provider_id),
    )
    client = _user_app(user_db=user_db, store=store, user_id="alice")
    created = [
        client.post(
            f"{USER_MODEL_CONFIG_PREFIX}/providers",
            json={
                "name": name,
                "service": {
                    "base_url": url,
                    "api_key": "",
                    "thinking_request_format": "auto",
                    "auth_mode": "none",
                },
                "headers": {},
                "enabled": True,
            },
        ).json()["providers"][-1]["id"]
        for name, url in (("first", "https://first.example/v1"), ("second", "https://second.example/v1"))
    ]

    response = client.delete(f"{USER_MODEL_CONFIG_PREFIX}/providers/{created[0]}")

    assert response.status_code == 200, response.text
    assert forgotten == [created[0]]


def test_one_key_serves_every_model_on_the_provider(monkeypatch) -> None:
    """The stored model name must not decide which model a request reaches.

    A key is stored once per provider; the model comes from the route the caller
    selected, so a second model on the same provider stays reachable.
    """
    from blade_agent.host.llm.config import EngineConfig as _Config

    monkeypatch.setattr(
        personal_models,
        "_lookup",
        lambda user_id, model_id, *, credentials=False: {
            "base_url": "https://service.example/v1",
            "model": "first-model",
            "context_window": 8192,
            "api_key": "secret",
        },
    )
    monkeypatch.setattr(
        personal_models,
        "configured_profile",
        lambda user_id, model_id: _Config(
            base_url="https://service.example/v1", api_key="", model=model_id
        ).create_profile(),
    )

    profile = personal_models.resolve_profile("alice", "provider-a::second-model")

    assert profile.model == "second-model"


def test_user_model_options_are_marked_personal(user_db: UserDB, monkeypatch) -> None:
    """The composer labels a user's own models so they are not mistaken for
    platform-provided ones."""
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.routes.internal_runner import _user_model_options, models_config_payload
    from blade_agent.server.runtime_model_config import (
        RuntimeModelOverride,
        RuntimeModelSettings,
        RuntimeProviderSpec,
    )

    store = RuntimeModelSettingsStore(user_db)
    service = EngineConfig(model="chat", base_url="https://alice.example/v1")
    store.bound_to("alice").save_settings(
        RuntimeModelSettings(
            service_config=service,
            auth_mode="fixed_key",
            active_provider_id="provider-1",
            providers=(
                RuntimeProviderSpec(
                    id="provider-1", name="alice-service",
                    service_config=service, auth_mode="fixed_key",
                ),
            ),
            model_overrides=(
                RuntimeModelOverride(
                    model_id="chat", config_id="provider-1::chat",
                    provider_id="provider-1", context_window=8192,
                ),
            ),
        )
    )
    monkeypatch.setattr(deps, "get_runtime_model_config_store", lambda: store)
    # Resolving the profile asks Go for the destination and credential.
    from unittest.mock import Mock

    client = Mock(base_url="http://127.0.0.1:18021/api/internal/runner/")
    client.request_sync.return_value = {
        "id": "provider-1::chat", "base_url": "https://alice.example/v1",
        "model": "chat", "context_window": 8192,
    }
    monkeypatch.setattr(deps, "get_runner_internal_client", lambda: client)

    options = _user_model_options("alice")
    assert options, "the saved model should be listed"

    payload = models_config_payload(_lookup_for("alice"), None)["payload"]
    marked = [entry for entry in payload["models"] if entry.get("personal")]
    assert marked, "the user's own model should carry the personal flag"

    # Bob has no models of his own; the flag never leaks between owners.
    assert _user_model_options("bob") == []
    assert not [
        entry
        for entry in models_config_payload(_lookup_for("bob"), None)["payload"]["models"]
        if entry.get("personal")
    ]


def test_user_can_remove_their_last_provider(user_db: UserDB) -> None:
    """A user has no platform service to keep: removing the last provider means
    they use only the models the platform offers."""
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.runtime_model_config import (
        RuntimeModelSettings,
        RuntimeProviderSpec,
    )

    store = RuntimeModelSettingsStore(user_db)
    service = EngineConfig(model="chat", base_url="https://alice.example/v1")
    store.bound_to("alice").save_settings(
        RuntimeModelSettings(
            service_config=service,
            auth_mode="none",
            active_provider_id="provider-1",
            providers=(
                RuntimeProviderSpec(
                    id="provider-1", name="alice-service",
                    service_config=service, auth_mode="none",
                ),
            ),
        )
    )

    client = _user_app(user_db=user_db, store=store, user_id="alice")
    response = client.delete(f"{USER_MODEL_CONFIG_PREFIX}/providers/provider-1")

    assert response.status_code == 200, response.text
    assert response.json()["providers"] == []
    assert not store.bound_to("alice").has_saved_config()


def test_user_cannot_delete_the_platform_provider_id(user_db: UserDB) -> None:
    """``default`` belongs to the platform service.

    A client that rendered a placeholder provider used to aim its delete here.
    """
    store = RuntimeModelSettingsStore(user_db)
    client = _user_app(user_db=user_db, store=store, user_id="alice")

    response = client.delete(f"{USER_MODEL_CONFIG_PREFIX}/providers/default")

    assert response.status_code == 404
    # Nothing was created for the attempt.
    assert not store.bound_to("alice").has_saved_config()


def test_a_user_without_configuration_sees_no_providers(user_db: UserDB) -> None:
    """Nothing saved means nothing shown.

    The platform falls back to its startup service when nothing is saved. A user
    must not: that would present a service they never configured as one of their
    own, with a delete button aimed at an id that does not exist.
    """
    store = RuntimeModelSettingsStore(user_db)
    client = _user_app(user_db=user_db, store=store, user_id="alice")

    view = client.get(f"{USER_MODEL_CONFIG_PREFIX}/").json()

    assert view["providers"] == []
    assert view["items"] == []
    assert view["service"]["base_url"] == ""


def test_adding_a_provider_does_not_persist_the_empty_placeholder(user_db: UserDB) -> None:
    """The stand-in used to represent "no providers" must never be saved.

    It has no address and no models; persisting it showed up as a service the
    user never configured, next to the one they just added.
    """
    store = RuntimeModelSettingsStore(user_db)
    client = _user_app(user_db=user_db, store=store, user_id="alice")

    created = client.post(
        f"{USER_MODEL_CONFIG_PREFIX}/providers",
        json={
            "name": "alice-service",
            "service": {
                "base_url": "https://alice.example/v1",
                "api_key": "",
                "thinking_request_format": "auto",
                "auth_mode": "none",
            },
            "headers": {},
            "enabled": True,
        },
    )
    assert created.status_code == 200, created.text

    from blade_agent.host.llm.config import EngineConfig

    stored = store.bound_to("alice").load_settings(EngineConfig())
    names = [provider.name for provider in stored.providers]
    assert "none" not in names
    assert "alice-service" in names
