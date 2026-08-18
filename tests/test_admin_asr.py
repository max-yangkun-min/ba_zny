from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.asr.factory import is_asr_enabled
from blade_agent.server.asr.settings import AsrSettings, AsrSettingsStore
from blade_agent.server.auth import AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_asr, config


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(*, user_db: UserDB, store: AsrSettingsStore, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(admin_asr.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[admin_asr._get_store] = lambda: store
    return TestClient(app)


def test_unconfigured_asr_falls_back_to_env_without_exposing_key(
    user_db: UserDB, monkeypatch
) -> None:
    user_db.grant_admin("admin")
    monkeypatch.setenv("ASR_API_KEY", "secret-runtime-key")
    store = AsrSettingsStore(user_db)

    body = (
        _client(user_db=user_db, store=store, user_id="admin")
        .get("/api/admin/asr")
        .json()
    )

    assert body == {
        "enabled": True,
        "api_key_preview": "******-key",
        "source": "env",
    }
    assert "secret" not in str(body)


def test_saved_asr_key_is_used_immediately_and_can_disable_env_fallback(
    user_db: UserDB, monkeypatch
) -> None:
    user_db.grant_admin("admin")
    monkeypatch.setenv("ASR_API_KEY", "env-key")
    store = AsrSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    saved = client.put("/api/admin/asr", json={"api_key": "new-runtime-key"}).json()

    assert saved["enabled"] is True
    assert saved["source"] == "saved"
    assert store.load() == AsrSettings(api_key="new-runtime-key")
    assert is_asr_enabled("volcengine", api_key=store.load().api_key) is True

    disabled = client.put("/api/admin/asr", json={"api_key": ""}).json()

    assert disabled["enabled"] is False
    assert disabled["source"] == "saved"
    assert store.load() == AsrSettings(api_key="")
    assert is_asr_enabled("volcengine", api_key=store.load().api_key) is False


def test_public_runtime_config_reads_latest_saved_key(
    user_db: UserDB, monkeypatch
) -> None:
    monkeypatch.setenv("ASR_PROVIDER", "volcengine")
    monkeypatch.setenv("ASR_API_KEY", "env-key")
    store = AsrSettingsStore(user_db)
    monkeypatch.setattr(config.deps, "get_user_db", lambda: user_db)

    store.save(AsrSettings(api_key=""))
    assert config.get_runtime_config().asrEnabled is False

    store.save(AsrSettings(api_key="runtime-key"))
    assert config.get_runtime_config().asrEnabled is True


def test_non_admin_cannot_change_asr_key(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    store = AsrSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="user")

    response = client.put("/api/admin/asr", json={"api_key": "secret"})

    assert response.status_code == 403
    assert store.load_saved() is None
