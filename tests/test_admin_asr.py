from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.asr.factory import is_asr_enabled
from blade_agent.server.asr.settings import AsrSettings, AsrSettingsStore
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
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


def test_unconfigured_asr_does_not_read_environment(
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

    assert body["enabled"] is False
    assert body["api_key_preview"] == ""
    assert body["source"] == "none"
    assert body["provider"] == "volcengine"
    assert "secret" not in str(body)


def test_legacy_key_is_not_used_as_complete_runtime_settings(user_db: UserDB) -> None:
    """旧记录的兼容规则尚未确定，不能把单个密钥猜成一套新配置。"""

    user_db.set_preference(PLATFORM_USER_ID, "asr.api_key", "legacy-key")

    store = AsrSettingsStore(user_db)

    assert store.load_saved() is None
    assert store.load().enabled is False


def test_saved_asr_key_is_used_immediately_and_can_disable(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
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


def test_admin_can_change_provider_protocol_and_stream_without_restart(
    user_db: UserDB,
) -> None:
    user_db.grant_admin("admin")
    store = AsrSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    response = client.put(
        "/api/admin/asr",
        json={
            "provider": "qwen",
            "api_key": "runtime-key",
            "base_url": "https://qwen.example/v1",
            "model": "qwen3-asr-custom",
            "language": "zh",
            "api_mode": "audio_transcriptions",
            "stream": True,
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["provider"] == "qwen"
    assert body["base_url"] == "https://qwen.example/v1"
    assert body["model"] == "qwen3-asr-custom"
    assert body["stream"] is True
    assert body["source"] == "saved"

    # The store is read again for the next recording; no process restart is involved.
    assert store.load().provider == "qwen"
    assert store.load().api_key == "runtime-key"
    assert store.load().stream is True


def test_switching_provider_without_new_key_clears_old_credential(
    user_db: UserDB,
) -> None:
    user_db.grant_admin("admin")
    store = AsrSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    client.put("/api/admin/asr", json={"api_key": "volc-key"})
    response = client.put(
        "/api/admin/asr",
        json={"provider": "qwen", "base_url": "https://qwen.example/v1"},
    )

    assert response.status_code == 200
    assert store.load().provider == "qwen"
    assert store.load().api_key == ""
    assert response.json()["enabled"] is True


def test_switching_provider_with_null_key_clears_old_credential(
    user_db: UserDB,
) -> None:
    user_db.grant_admin("admin")
    store = AsrSettingsStore(user_db)
    client = _client(user_db=user_db, store=store, user_id="admin")

    client.put("/api/admin/asr", json={"api_key": "volc-key"})
    response = client.put(
        "/api/admin/asr",
        json={"provider": "qwen", "base_url": "https://qwen.example/v1", "api_key": None},
    )

    assert response.status_code == 200
    assert store.load().api_key == ""


def test_unrelated_saved_update_preserves_hidden_url_components(
    user_db: UserDB,
) -> None:
    user_db.grant_admin("admin")
    store = AsrSettingsStore(user_db)
    store.save(
        AsrSettings(
            provider="qwen",
            api_key="key",
            base_url="https://user:password@asr.example/v1?tenant=one",
        )
    )
    client = _client(user_db=user_db, store=store, user_id="admin")

    response = client.put("/api/admin/asr", json={"model": "qwen3-asr-new"})

    assert response.status_code == 200
    assert store.load().base_url == "https://user:password@asr.example/v1?tenant=one"
    assert response.json()["base_url"] == "https://asr.example/v1"


def test_public_runtime_config_reads_latest_saved_key(
    user_db: UserDB, monkeypatch
) -> None:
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
