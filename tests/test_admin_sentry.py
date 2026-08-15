from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_sentry
from blade_agent.server.sentry_config import SentrySettings, SentrySettingsStore


def _record_apply(store: SentrySettingsStore, applied: list[SentrySettings], monkeypatch) -> None:
    def _apply(settings: SentrySettings, *, fail_open: bool = False) -> None:
        del fail_open
        applied.append(settings)

    monkeypatch.setattr(store, "apply", _apply)


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(*, user_db: UserDB, store: SentrySettingsStore, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(admin_sentry.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_sentry_store] = lambda: store
    return TestClient(app)


def test_unconfigured_sentry_falls_back_to_env(user_db: UserDB, monkeypatch) -> None:
    user_db.grant_admin("admin")
    monkeypatch.setenv("SENTRY_DSN", "https://key@example.invalid/1")
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "staging")
    store = SentrySettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    body = client.get("/api/admin/sentry").json()

    assert body["enabled"] is True
    assert body["source"] == "env"
    assert body["environment"] == "staging"
    assert store.load().environment == "staging"
    assert body["dsn_preview"].startswith("https://")
    assert "key" not in body["dsn_preview"]


def test_saved_disabled_settings_override_env_on_load(user_db: UserDB, monkeypatch) -> None:
    monkeypatch.setenv("SENTRY_DSN", "https://key@example.invalid/1")
    store = SentrySettingsStore(user_db)
    store.save(SentrySettings(dsn="", environment=""))

    loaded = store.load()
    assert loaded.dsn == ""
    assert loaded.enabled is False


def test_unsaved_fallback_keeps_blank_environment(user_db: UserDB, monkeypatch) -> None:
    monkeypatch.setenv("SENTRY_DSN", "https://key@example.invalid/1")
    monkeypatch.delenv("SENTRY_ENVIRONMENT", raising=False)
    store = SentrySettingsStore(user_db)

    assert store.load().environment == ""
    assert store.load().resolved_environment() in {"production", "development"}


def test_saved_empty_environment_does_not_fall_back_to_env_var(
    user_db: UserDB, monkeypatch
) -> None:
    monkeypatch.setenv("SENTRY_ENVIRONMENT", "staging")
    store = SentrySettingsStore(user_db)
    store.save(SentrySettings(dsn="https://abc@example.invalid/9", environment=""))

    resolved = store.load().resolved_environment()
    assert resolved in {"production", "development"}
    assert resolved != "staging"


def test_saved_sentry_reaches_sdk_without_a_restart(user_db: UserDB, monkeypatch) -> None:
    user_db.grant_admin("admin")
    applied: list[SentrySettings] = []
    store = SentrySettingsStore(user_db)
    _record_apply(store, applied, monkeypatch)
    client = _client(user_db=user_db, store=store, user_id="admin")

    response = client.put(
        "/api/admin/sentry",
        json={"dsn": "https://abc@example.invalid/9", "environment": "prod"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["enabled"] is True
    assert body["source"] == "saved"
    assert body["environment"] == "prod"
    assert applied == [
        SentrySettings(dsn="https://abc@example.invalid/9", environment="prod")
    ]
    assert store.load() == applied[0]


def test_updating_dsn_keeps_blank_environment(user_db: UserDB, monkeypatch) -> None:
    user_db.grant_admin("admin")
    applied: list[SentrySettings] = []
    store = SentrySettingsStore(user_db)
    store.save(SentrySettings(dsn="https://old@example.invalid/1", environment=""))
    _record_apply(store, applied, monkeypatch)
    client = _client(user_db=user_db, store=store, user_id="admin")

    body = client.put(
        "/api/admin/sentry",
        json={"dsn": "https://new@example.invalid/2"},
    ).json()

    assert body["environment"] == ""
    assert applied == [
        SentrySettings(dsn="https://new@example.invalid/2", environment="")
    ]


def test_clearing_dsn_disables_reporting(user_db: UserDB, monkeypatch) -> None:
    user_db.grant_admin("admin")
    applied: list[SentrySettings] = []
    store = SentrySettingsStore(user_db)
    store.save(SentrySettings(dsn="https://abc@example.invalid/9", environment="prod"))
    _record_apply(store, applied, monkeypatch)
    client = _client(user_db=user_db, store=store, user_id="admin")

    body = client.put("/api/admin/sentry", json={"dsn": ""}).json()

    assert body["enabled"] is False
    assert body["source"] == "saved"
    assert applied == [SentrySettings(dsn="", environment="prod")]


def test_save_failure_does_not_switch_the_live_client(user_db: UserDB, monkeypatch) -> None:
    applied: list[SentrySettings] = []
    store = SentrySettingsStore(user_db)
    _record_apply(store, applied, monkeypatch)

    def _boom(settings: SentrySettings) -> None:
        del settings
        raise RuntimeError("db locked")

    monkeypatch.setattr(store, "save", _boom)

    try:
        store.update(lambda current: SentrySettings(dsn="https://abc@example.invalid/9", environment="prod"))
    except RuntimeError:
        pass
    else:
        raise AssertionError("save failure should propagate")
    assert applied == []
    assert store.load_saved() is None


def test_invalid_dsn_is_rejected_before_save(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = SentrySettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    response = client.put("/api/admin/sentry", json={"dsn": "not-a-dsn"})

    assert response.status_code == 400
    assert store.load_saved() is None


def test_non_admin_cannot_change_sentry(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = SentrySettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="user")

    response = client.put("/api/admin/sentry", json={"dsn": "https://abc@example.invalid/9"})

    assert response.status_code == 403
    assert store.load_saved() is None
