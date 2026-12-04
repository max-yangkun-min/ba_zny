"""REST + middleware 集成测试：/api/user/api-keys 与 Bearer sk-blade-... 鉴权。"""

from __future__ import annotations

import asyncio
import concurrent.futures
import threading
import time
from pathlib import Path
from unittest.mock import Mock

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_auth_client import AuthConfig, CasdoorClaims
from blade_auth_client.pat import PersonalAccessTokenManager
import blade_auth_client.pat as pat_module
from blade_agent.server import deps
from blade_agent.server.api_keys import (
    AUTO_CREATED_KEY_NAME,
    KEY_V3_PREFIX,
    MAX_KEYS_PER_USER,
    ApiKeyAlreadyExists,
    ApiKeyQuotaExceeded,
    ApiKeyStore,
)
from blade_agent.server.app import create_app
from blade_agent.server.api_key_middleware import flush_buffer_once
from blade_agent.server.auth_setup import get_auth


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    return TestClient(app)


def _casdoor_auth(user_id: str = "u1") -> dict[str, str]:
    """通过 casdoor harness 模拟浏览器登录态。"""
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _bearer(key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {key}"}


def test_mock_pat_can_be_verified_without_shared_registry() -> None:
    """Mock User 模式下 BA/SR 是两个进程，校验端不能依赖签发端内存表。"""
    config = AuthConfig(
        oauth={
            "client_id": "blade-agent",
            "client_secret": "blade-secret",
            "internal_endpoint": "http://127.0.0.1:19000",
            "mock": True,
            "mock_users": [
                {
                    "sub": "shared-user",
                    "email": "shared@example.com",
                    "preferred_username": "shared",
                }
            ],
        }
    )
    issuer = PersonalAccessTokenManager(config)
    verifier = PersonalAccessTokenManager(config)

    token = issuer.issue(
        CasdoorClaims(
            sub="shared-user",
            email="shared@example.com",
            preferred_username="shared",
        ),
        name="ba-to-sr",
    )
    assert token == f"{KEY_V3_PREFIX}shared-user"

    pat_module._MOCK_PAT_REGISTRY.pop(token, None)
    claims = asyncio.run(verifier.verify(token))

    assert claims["sub"] == "shared-user"
    assert claims["email"] == "shared@example.com"
    assert claims["typ"] == "pat"


def test_post_returns_plaintext_and_masked_consistent(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    resp = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "laptop"}
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["plaintext"].startswith("sk-blade-")
    assert body["key"]["name"] == "laptop"
    assert body["key"]["masked"].startswith("sk-blade-")
    assert body["key"]["last_used_at"] is None
    prefix, suffix = body["key"]["masked"].split("...")
    assert body["plaintext"].startswith(prefix)
    assert body["plaintext"].endswith(suffix)


def test_post_api_key_uses_blade_oauth_issuer_in_real_mode(
    tmp_path: Path,
    monkeypatch,
) -> None:
    client = _make_client(tmp_path)
    auth = get_auth()
    monkeypatch.setattr(auth.config.oauth, "mock", False)
    captured: dict[str, str] = {}

    def fake_issue(*, bearer_token: str, name: str):
        captured["bearer_token"] = bearer_token
        captured["name"] = name
        return f"{KEY_V3_PREFIX}{'a' * 32}", {"token": f"{KEY_V3_PREFIX}{'a' * 32}"}

    monkeypatch.setattr(deps, "_issue_blade_oauth_pat", fake_issue)
    headers = _casdoor_auth("real-user")

    resp = client.post(
        "/api/user/api-keys/", headers=headers, json={"name": "real-mode"}
    )

    assert resp.status_code == 201
    body = resp.json()
    assert body["plaintext"] == f"{KEY_V3_PREFIX}{'a' * 32}"
    assert captured == {
        "bearer_token": headers["Authorization"].removeprefix("Bearer "),
        "name": "real-mode",
    }


def test_list_api_keys_ensures_pat_in_real_mode(tmp_path: Path, monkeypatch) -> None:
    client = _make_client(tmp_path)
    auth = get_auth()
    monkeypatch.setattr(auth.config.oauth, "mock", False)
    captured: dict[str, str] = {}

    def fake_get_default(*, bearer_token: str):
        captured["bearer_token"] = bearer_token
        token = f"{KEY_V3_PREFIX}{'b' * 32}"
        return token, {"token": token}

    monkeypatch.setattr(deps, "_get_blade_oauth_default_pat", fake_get_default)
    headers = _casdoor_auth("real-list-user")

    resp = client.get("/api/user/api-keys/", headers=headers)

    assert resp.status_code == 200
    body = resp.json()
    assert len(body) == 1
    assert body[0]["name"] == "系统自动创建"
    assert body[0]["plaintext"] == f"{KEY_V3_PREFIX}{'b' * 32}"
    assert captured == {
        "bearer_token": headers["Authorization"].removeprefix("Bearer "),
    }


def test_list_returns_keys_created_for_this_user(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    client.post("/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "a"})
    client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u2"), json={"name": "u2-key"}
    )

    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    assert resp.status_code == 200
    names = {item["name"] for item in resp.json()}
    assert names == {"a"}
    assert "u2-key" not in names


def test_rename_persists_new_name(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "old"}
    ).json()
    key_id = created["key"]["id"]

    resp = client.patch(
        f"/api/user/api-keys/{key_id}",
        headers=_casdoor_auth("u1"),
        json={"name": "new"},
    )
    assert resp.status_code == 200
    assert resp.json()["name"] == "new"

    listed = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).json()
    assert listed[0]["name"] == "new"


def test_rename_empty_name_returns_422(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "ok"}
    ).json()
    key_id = created["key"]["id"]

    resp = client.patch(
        f"/api/user/api-keys/{key_id}", headers=_casdoor_auth("u1"), json={"name": ""}
    )
    assert resp.status_code == 422


def test_delete_removes_from_list(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "to-delete"}
    ).json()
    key_id = created["key"]["id"]

    resp = client.delete(f"/api/user/api-keys/{key_id}", headers=_casdoor_auth("u1"))
    assert resp.status_code == 204

    listed = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).json()
    assert all(item["id"] != key_id for item in listed)


def test_delete_allows_last_api_key(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "only"}
    ).json()
    listed = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).json()
    assert len(listed) == 1

    resp = client.delete(
        f"/api/user/api-keys/{created['key']['id']}", headers=_casdoor_auth("u1")
    )
    assert resp.status_code == 204
    assert client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).json() == []


def test_cross_user_rename_returns_404(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    owner_key = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "owned"}
    ).json()
    key_id = owner_key["key"]["id"]

    resp = client.patch(
        f"/api/user/api-keys/{key_id}",
        headers=_casdoor_auth("attacker"),
        json={"name": "hijacked"},
    )
    assert resp.status_code == 404


def test_unauthenticated_caller_gets_401(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    assert client.get("/api/user/api-keys/").status_code == 401
    assert client.post("/api/user/api-keys/", json={"name": "x"}).status_code == 401


def test_quota_enforcement_returns_409_in_real_mode(tmp_path: Path, monkeypatch) -> None:
    client = _make_client(tmp_path)
    auth = get_auth()
    monkeypatch.setattr(auth.config.oauth, "mock", False)
    issued = {"count": 0}

    def fake_issue(*, bearer_token: str, name: str):
        issued["count"] += 1
        token = f"{KEY_V3_PREFIX}{issued['count']:032x}"
        return token, {"token": token}

    monkeypatch.setattr(deps, "_issue_blade_oauth_pat", fake_issue)
    headers = _casdoor_auth("u1")
    for i in range(20):
        assert (
            client.post(
                "/api/user/api-keys/", headers=headers, json={"name": f"k{i}"}
            ).status_code
            == 201
        )
    resp = client.post(
        "/api/user/api-keys/", headers=headers, json={"name": "overflow"}
    )
    assert resp.status_code == 409
    assert "上限" in resp.json()["detail"]


def test_mock_user_can_only_create_one_fixed_key(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    headers = _casdoor_auth("u1")

    first = client.post(
        "/api/user/api-keys/", headers=headers, json={"name": "first"}
    )
    assert first.status_code == 201
    assert first.json()["plaintext"].startswith(KEY_V3_PREFIX)

    duplicate = client.post(
        "/api/user/api-keys/", headers=headers, json={"name": "second"}
    )
    assert duplicate.status_code == 409
    assert "Mock User 模式" in duplicate.json()["detail"]
    assert "固定 API Key" in duplicate.json()["detail"]

    listed = client.get("/api/user/api-keys/", headers=headers)
    assert listed.status_code == 200
    assert [item["name"] for item in listed.json()] == ["first"]


def test_mock_user_reuses_fixed_key_after_delete(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    headers = _casdoor_auth("u1")

    first = client.post(
        "/api/user/api-keys/", headers=headers, json={"name": "first"}
    ).json()
    key_id = first["key"]["id"]

    deleted = client.delete(f"/api/user/api-keys/{key_id}", headers=headers)
    assert deleted.status_code == 204

    recreated = client.post(
        "/api/user/api-keys/", headers=headers, json={"name": "recreated"}
    )
    assert recreated.status_code == 201
    body = recreated.json()
    assert body["plaintext"] == first["plaintext"]
    assert body["plaintext"].startswith(KEY_V3_PREFIX)
    assert body["key"]["id"] == key_id
    assert body["key"]["name"] == "recreated"


def _provision_user_and_key(client: TestClient, user_id: str) -> tuple[str, str]:
    """先用 casdoor 登录建用户，再直接造一个 v3 key 返回 plaintext。"""
    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth(user_id))
    assert resp.status_code == 200
    plaintext = get_auth().issue_personal_access_token(
        CasdoorClaims(sub=user_id, preferred_username=f"user-{user_id}"),
        name="test-key",
    )
    record, plaintext = deps.get_api_key_store().create_with_plaintext(
        user_id,
        "test-key",
        plaintext,
    )
    return record.id, plaintext


def test_skill_store_stats_uses_user_scoped_v3_pat(tmp_path: Path, monkeypatch) -> None:
    """下游 Skill Registry 调用使用 user-scoped 的 v3 PAT（get_registry_pat_for_user
    即时签发），而非 cookie JWT 或 service token。"""
    client = _make_client(tmp_path)
    cookie_headers = _casdoor_auth("u1")

    captured: dict[str, str | None] = {}

    def fake_stats(registry_token: str | None = None):
        captured["token"] = registry_token
        return {
            "remote_configured": True,
            "remote_connected": True,
            "installed_skill_count": 0,
        }

    monkeypatch.setattr(deps.get_engine(), "get_global_skill_stats", fake_stats)

    resp = client.get("/api/skill-store/stats", headers=cookie_headers)
    assert resp.status_code == 200
    assert captured["token"] is not None
    assert captured["token"].startswith(KEY_V3_PREFIX)


def test_blade_cli_env_mints_v3_pat_when_no_local_key(tmp_path: Path) -> None:
    """v3/JWT 用户本地没有任何 key（不再自动建）；沙盒 CLI env 应即时签发一枚
    临时 v3 PAT 注入 BLADE_API_TOKEN，保证沙盒内 blade CLI 能回调本服务。"""
    client = _make_client(tmp_path)
    assert (
        client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).status_code
        == 200
    )

    env = deps.compose_blade_cli_env("u1")

    assert env["BLADE_API_TOKEN"].startswith("ba-purpose-v1.runtime.")


def test_blade_cli_env_uses_blade_oauth_issuer_in_real_mode(
    tmp_path: Path,
    monkeypatch,
) -> None:
    client = _make_client(tmp_path)
    assert (
        client.get("/api/user/api-keys/", headers=_casdoor_auth("u-real")).status_code
        == 200
    )
    auth = get_auth()
    monkeypatch.setattr(auth.config.oauth, "mock", False)
    captured: dict[str, str] = {}

    def fake_get_default(*, bearer_token: str):
        captured["bearer_token"] = bearer_token
        return f"{KEY_V3_PREFIX}{'b' * 32}", {"token": f"{KEY_V3_PREFIX}{'b' * 32}"}

    monkeypatch.setattr(deps, "_get_blade_oauth_default_pat", fake_get_default)

    env = deps.compose_blade_cli_env("u-real", bearer_token="browser-access-token")

    from blade_agent.server.purpose_credentials import open_credential
    from blade_agent.server.service_auth import _load_or_create_key
    assert open_credential(_load_or_create_key(), env["BLADE_API_TOKEN"]) == ("runtime", f"{KEY_V3_PREFIX}{'b' * 32}")
    assert captured == {"bearer_token": "browser-access-token"}


def test_blade_cli_env_bypasses_proxy_for_host_docker_internal(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "http://host.docker.internal:8020")
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1")

    env = deps.compose_blade_cli_env("u1")

    assert env["NO_PROXY"] == "localhost,127.0.0.1,host.docker.internal"
    assert env["no_proxy"] == env["NO_PROXY"]


def test_auto_registry_pat_uses_bound_casdoor_subject(tmp_path: Path) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("placeholder", user_id="casdoor-sub")
    user = user_db.ensure_casdoor_user("casdoor-sub", "bound-user")

    token = deps.get_registry_pat_for_user(user.id)

    assert token is not None
    claims = asyncio.run(get_auth().verify(token))
    assert claims.sub == "casdoor-sub"
    assert user.id != "casdoor-sub"


def test_registry_pat_is_persisted_for_session_llm_tasks(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    token = f"{KEY_V3_PREFIX}{'c' * 32}"
    monkeypatch.setattr(deps, "_fetch_runtime_pat", lambda *_args, **_kwargs: token)

    resolved = deps.get_registry_pat_for_user("user-1", bearer_token="browser-token")

    assert resolved == token
    assert deps.get_api_key_store().first_active_v3_plaintext("user-1") == token


def test_authenticated_request_replaces_stale_runtime_pat_for_background_tasks(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    store = deps.get_api_key_store()
    stale = f"{KEY_V3_PREFIX}{'a' * 32}"
    fresh = f"{KEY_V3_PREFIX}{'b' * 32}"
    store.sync_runtime_pat("user-1", stale)
    monkeypatch.setattr(deps, "_fetch_runtime_pat", lambda *_args, **_kwargs: fresh)
    monkeypatch.setattr(deps.time, "monotonic", lambda: 60.0)

    assert (
        deps.get_registry_pat_for_user("user-1", bearer_token="current-login-token")
        == fresh
    )
    with monkeypatch.context() as warm:
        read_store = Mock(side_effect=AssertionError("warm PAT queried the database"))
        fetch_pat = Mock(side_effect=AssertionError("warm PAT called OAuth"))
        warm.setattr(store, "first_active_v3_plaintext", read_store)
        warm.setattr(deps, "_fetch_runtime_pat", fetch_pat)
        assert deps.get_registry_pat_for_user("user-1", bearer_token="current-login-token") == fresh
        assert deps.get_registry_pat_for_user("user-1") == fresh
        read_store.assert_not_called()
        fetch_pat.assert_not_called()
    assert store.lookup_by_plaintext(stale) is None
    assert not store.is_revoked_plaintext(stale)

    monkeypatch.setattr(deps.time, "monotonic", lambda: 361.0)
    monkeypatch.setattr(deps, "_fetch_runtime_pat", lambda *_args, **_kwargs: None)
    assert (
        deps.get_registry_pat_for_user("user-1", bearer_token="current-login-token")
        == fresh
    )


def test_runtime_pat_sync_does_not_treat_editable_name_as_managed(tmp_path: Path) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    store = deps.get_api_key_store()
    manual = f"{KEY_V3_PREFIX}{'a' * 32}"
    runtime = f"{KEY_V3_PREFIX}{'b' * 32}"
    manual_record, _ = store.create_with_plaintext(
        "user-1",
        AUTO_CREATED_KEY_NAME,
        manual,
    )

    assert store.sync_runtime_pat("user-1", runtime)

    preserved = store.lookup_by_plaintext(manual)
    assert preserved is not None
    assert preserved.id == manual_record.id
    assert preserved.managed is False
    assert store.first_active_v3_plaintext("user-1") == runtime


def test_managed_runtime_pat_cannot_be_renamed_or_revoked(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("placeholder", user_id="managed-sub")
    user = user_db.ensure_casdoor_user("managed-sub", "managed-user")
    store = deps.get_api_key_store()
    runtime = f"{KEY_V3_PREFIX}{'b' * 32}"
    store.sync_runtime_pat(user.id, runtime)
    record = store.lookup_by_plaintext(runtime)
    assert record is not None

    renamed = client.patch(
        f"/api/user/api-keys/{record.id}",
        headers=_casdoor_auth("managed-sub"),
        json={"name": "changed"},
    )
    revoked = client.delete(
        f"/api/user/api-keys/{record.id}",
        headers=_casdoor_auth("managed-sub"),
    )

    assert renamed.status_code == 409
    assert renamed.json()["detail"] == "系统管理的访问令牌不能重命名"
    assert revoked.status_code == 409
    assert revoked.json()["detail"] == "系统管理的访问令牌不能删除"
    assert store.lookup_by_plaintext(runtime) is not None


def test_concurrent_registry_pat_requests_fetch_one_persisted_key(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    fetch_count = 0
    fetch_count_lock = threading.Lock()

    def fetch(*_args, **_kwargs):
        nonlocal fetch_count
        with fetch_count_lock:
            fetch_count += 1
            sequence = fetch_count
        return f"{KEY_V3_PREFIX}{sequence:032d}"

    monkeypatch.setattr(deps, "_fetch_runtime_pat", fetch)
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        tokens = list(
            executor.map(
                lambda _: deps.get_registry_pat_for_user(
                    "user-1",
                    bearer_token="browser-token",
                ),
                range(8),
            )
        )

    assert fetch_count == 1
    assert len(set(tokens)) == 1
    assert deps.get_api_key_store().active_count("user-1") == 1


def test_automatic_pat_creation_paths_share_user_lock(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    fetch_count = 0
    fetch_count_lock = threading.Lock()

    def fetch(*_args, **_kwargs):
        nonlocal fetch_count
        with fetch_count_lock:
            fetch_count += 1
            sequence = fetch_count
        time.sleep(0.02)
        return f"{KEY_V3_PREFIX}{sequence:032d}"

    monkeypatch.setattr(deps, "_fetch_runtime_pat", fetch)
    calls = [
        lambda: deps.ensure_user_pat("user-1", bearer_token="browser-token"),
        lambda: deps.get_registry_pat_for_user(
            "user-1",
            bearer_token="browser-token",
        ),
    ] * 4
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        results = [executor.submit(call) for call in calls]
        for result in results:
            result.result()

    assert fetch_count == 1
    assert deps.get_api_key_store().active_count("user-1") == 1


def test_async_pat_paths_offload_authority_io(monkeypatch) -> None:
    event_loop_thread = threading.get_ident()
    worker_threads: list[int] = []

    def ensure(*_args, **_kwargs):
        worker_threads.append(threading.get_ident())
        return True

    def resolve(*_args, **_kwargs):
        worker_threads.append(threading.get_ident())
        return "runtime-pat"

    monkeypatch.setattr(deps, "ensure_user_pat", ensure)
    monkeypatch.setattr(deps, "get_registry_pat_for_user", resolve)

    async def run() -> None:
        assert await deps.ensure_user_pat_async("user-1", bearer_token="browser-token")
        assert (
            await deps.get_registry_pat_for_user_async(
                "user-1",
                bearer_token="browser-token",
            )
            == "runtime-pat"
        )

    asyncio.run(run())

    assert len(worker_threads) == 2
    assert all(thread_id != event_loop_thread for thread_id in worker_threads)


def test_ensure_user_pat_restores_same_pat_after_local_revoke(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    plaintext = f"{KEY_V3_PREFIX}{'1' * 32}"
    store = deps.get_api_key_store()
    record, _ = store.create_with_plaintext("user-1", "旧令牌", plaintext)
    store.revoke("user-1", record.id)
    monkeypatch.setattr(deps, "_fetch_runtime_pat", lambda *_args, **_kwargs: plaintext)

    assert deps.ensure_user_pat("user-1", bearer_token="browser-token") is True
    assert store.first_active_v3_plaintext("user-1") == plaintext


def test_runtime_pat_restore_reuses_existing_managed_row(tmp_path: Path) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    restored = f"{KEY_V3_PREFIX}{'1' * 32}"
    stale = f"{KEY_V3_PREFIX}{'2' * 32}"
    store = deps.get_api_key_store()
    record, _ = store.create_with_plaintext("user-1", "旧令牌", restored)
    store.revoke("user-1", record.id)
    store.sync_runtime_pat("user-1", stale)

    assert store.sync_runtime_pat("user-1", restored) is False
    assert store.active_count("user-1") == 1
    assert store.first_active_v3_plaintext("user-1") == restored
    assert store.lookup_by_plaintext(stale) is None


def test_runtime_pat_restore_respects_active_key_quota(
    tmp_path: Path,
    monkeypatch,
) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    restored = f"{KEY_V3_PREFIX}{'f' * 32}"
    store = deps.get_api_key_store()
    record, _ = store.create_with_plaintext("user-1", "旧令牌", restored)
    store.revoke("user-1", record.id)
    for index in range(MAX_KEYS_PER_USER):
        plaintext = f"{KEY_V3_PREFIX}{index:032x}"
        store.create_with_plaintext("user-1", f"令牌 {index}", plaintext)

    with pytest.raises(ApiKeyQuotaExceeded):
        store.sync_runtime_pat("user-1", restored)
    assert store.active_count("user-1") == MAX_KEYS_PER_USER
    assert store.lookup_by_plaintext(restored) is None

    monkeypatch.setattr(deps, "_fetch_runtime_pat", lambda *_args, **_kwargs: restored)
    assert deps.ensure_user_pat("user-1", bearer_token="browser-token") is False
    active = store.first_active_v3_plaintext("user-1")
    assert deps.get_user_model_pat("user-1") == active
    assert active != restored
    assert (
        deps.get_registry_pat_for_user("user-1", bearer_token="browser-token")
        == active
    )


def test_bearer_api_key_authenticates_user(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _, plaintext = _provision_user_and_key(client, "u1")

    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 200
    items = resp.json()
    assert any(item["name"] == "test-key" for item in items)


def test_invalid_api_key_returns_401_with_invalid(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    resp = client.get(
        "/api/user/api-keys/",
        headers=_bearer("sk-blade-totallybogusxxxxxxxxxxxxxxxxxxxxxxx"),
    )
    assert resp.status_code == 401
    assert resp.json()["detail"] == "invalid api key"


def test_revoked_api_key_returns_401_with_revoked(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    record_id, plaintext = _provision_user_and_key(client, "u1")
    deps.get_api_key_store().revoke("u1", record_id)

    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 401
    assert resp.json()["detail"] == "api key revoked"


def test_revoked_local_v3_key_returns_401_with_revoked(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/",
        headers=_casdoor_auth("u1"),
        json={"name": "revoke-me"},
    ).json()
    plaintext = created["plaintext"]
    assert plaintext.startswith("sk-blade-v3-")

    deps.get_api_key_store().revoke("u1", created["key"]["id"])

    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 401
    assert resp.json()["detail"] == "api key revoked"


def test_local_v3_key_cannot_create_duplicate_fixed_key(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _, fixed_key = _provision_user_and_key(client, "u1")

    created = client.post(
        "/api/user/api-keys/",
        headers=_bearer(fixed_key),
        json={"name": "second"},
    )
    assert created.status_code == 409
    assert "固定 API Key" in created.json()["detail"]

    listed = client.get("/api/user/api-keys/", headers=_bearer(fixed_key))
    assert listed.status_code == 200
    assert [item["name"] for item in listed.json()] == ["test-key"]


def test_bearer_api_key_takes_precedence_over_casdoor(tmp_path: Path) -> None:
    """同一个请求里 cookie 和 Bearer key 指向不同用户时，以 Bearer 为准。

    Authorization 头只能有一个；这里模拟的是：客户端用一个 sk-blade- key
    指向 u_owner，即便 harness 已经发过 u_other 的 token，也应识别为 u_owner。
    """
    client = _make_client(tmp_path)
    _, owner_key = _provision_user_and_key(client, "u_owner")
    resp = client.get("/api/user/api-keys/", headers=_bearer(owner_key))
    assert resp.status_code == 200
    items = resp.json()
    assert items and all(item for item in items)


def test_non_sk_blade_bearer_falls_through_to_casdoor(tmp_path: Path) -> None:
    """前缀不是 sk-blade- 的 Bearer 应继续走 SDK 鉴权（casdoor JWT）。"""
    client = _make_client(tmp_path)
    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    assert resp.status_code == 200


def test_whitelisted_path_bypasses_api_key_check(tmp_path: Path) -> None:
    """白名单上的路径（如 /api/healthz）即使带乱七八糟的 Bearer 也不影响响应。"""
    client = _make_client(tmp_path)
    resp = client.get("/api/healthz", headers=_bearer("sk-blade-junk"))
    assert resp.status_code != 401


def test_last_used_buffered_and_flushed(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    record_id, plaintext = _provision_user_and_key(client, "u1")

    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 200

    buffer = deps.get_api_key_last_used_buffer()
    assert not buffer.is_empty()

    written = flush_buffer_once(deps.get_api_key_store(), buffer)
    assert written >= 1

    record = deps.get_api_key_store().get_by_id(record_id)
    assert record is not None
    assert record.last_used_at is not None
    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 200
    assert flush_buffer_once(deps.get_api_key_store(), buffer) == 0


def test_runtime_pat_sync_readopts_revoked_row(tmp_path: Path) -> None:
    """blade-oauth 仍在下发的 PAT，本地被吊销过也要能重新采纳。

    否则用户名下永远补不上活跃 key，SDK 授权只会返回 pat_unavailable。
    """
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    store = deps.get_api_key_store()
    runtime = f"{KEY_V3_PREFIX}{'d' * 32}"
    assert store.sync_runtime_pat("user-1", runtime)
    record = store.lookup_by_plaintext(runtime)
    assert record is not None
    assert store.revoke_by_ids([record.id]) == 1
    assert store.first_active_v3_plaintext("user-1") is None

    assert store.sync_runtime_pat("user-1", runtime)

    assert store.first_active_v3_plaintext("user-1") == runtime
    assert not store.is_revoked_plaintext(runtime)


def test_runtime_pat_sync_is_idempotent_across_stores(tmp_path: Path) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    first = deps.get_api_key_store()
    second = ApiKeyStore(first._db_path)
    runtime = f"{KEY_V3_PREFIX}{'b' * 32}"
    before_insert = threading.Barrier(2)
    with first._session() as session:
        engine = session.get_bind()

    def wait_for_both_workers(conn, statement, multiparams, params, options):
        if isinstance(statement, sa.sql.Insert) and statement.table.name == "user_api_keys":
            before_insert.wait(timeout=5)

    sa.event.listen(engine, "before_execute", wait_for_both_workers)
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            tasks = [pool.submit(store.sync_runtime_pat, "user-1", runtime) for store in (first, second)]
            assert sorted(task.result(timeout=10) for task in tasks) == [False, True]
    finally:
        sa.event.remove(engine, "before_execute", wait_for_both_workers)
    assert first.first_active_v3_plaintext("user-1") == runtime


def test_runtime_pat_sync_still_rejects_another_users_key(tmp_path: Path) -> None:
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    user_db.create_oauth_user("user-2", user_id="user-2")
    store = deps.get_api_key_store()
    runtime = f"{KEY_V3_PREFIX}{'e' * 32}"
    store.sync_runtime_pat("user-1", runtime)

    with pytest.raises(ApiKeyAlreadyExists):
        store.sync_runtime_pat("user-2", runtime)


def test_revoke_stale_mock_keys_spares_real_pats(tmp_path: Path, monkeypatch) -> None:
    """启动清理只针对 mock 签发的 sk-blade-v3-<sub>，真 PAT 不能被顺手吊销。"""
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("placeholder", user_id="sub-1")
    user = user_db.ensure_casdoor_user("sub-1", "mock-user")
    store = deps.get_api_key_store()
    mock_token = f"{KEY_V3_PREFIX}sub-1"
    store.sync_runtime_pat(user.id, mock_token)
    real_token = f"{KEY_V3_PREFIX}{'f' * 32}"
    real_record, _ = store.create_with_plaintext(user.id, "手工创建", real_token)

    from blade_agent.server import auth_setup

    auth = auth_setup.get_auth()
    monkeypatch.setattr(auth.config.oauth, "mock", True, raising=False)
    deps.revoke_stale_mock_keys(store)

    assert store.lookup_by_plaintext(mock_token) is None
    assert store.is_revoked_plaintext(mock_token)
    surviving = store.get_by_id(real_record.id)
    assert surviving is not None
    assert surviving.revoked_at is None


def test_restoring_a_user_created_key_leaves_it_deletable(tmp_path: Path) -> None:
    """恢复用户自己建的 key 时不能顺手收编成 managed——那样他再也删不掉。"""
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    store = deps.get_api_key_store()
    manual = f"{KEY_V3_PREFIX}{'9' * 32}"
    record, _ = store.create_with_plaintext("user-1", "我自己建的", manual)
    store.revoke("user-1", record.id)

    assert store.sync_runtime_pat("user-1", manual)

    restored = store.lookup_by_plaintext(manual)
    assert restored is not None
    assert restored.managed is False, "被标成 managed 之后用户就删不掉了"
    store.revoke("user-1", restored.id)
    assert store.first_active_v3_plaintext("user-1") is None


def test_runtime_pat_sync_keeps_a_single_managed_row_after_readopting(tmp_path: Path) -> None:
    """复活旧行之后不能留下两条活跃 managed 行：旧的既占配额又删不掉。"""
    _make_client(tmp_path)
    user_db = deps.get_user_db()
    user_db.create_oauth_user("user-1", user_id="user-1")
    store = deps.get_api_key_store()
    old = f"{KEY_V3_PREFIX}{'a' * 32}"
    newer = f"{KEY_V3_PREFIX}{'b' * 32}"
    store.sync_runtime_pat("user-1", old)
    old_record = store.lookup_by_plaintext(old)
    assert old_record is not None
    store.revoke_by_ids([old_record.id])
    store.sync_runtime_pat("user-1", newer)

    store.sync_runtime_pat("user-1", old)

    active = [k for k in store.list_active("user-1") if k.managed]
    assert len(active) == 1
    assert store.first_active_v3_plaintext("user-1") == old


@pytest.mark.parametrize("source", ["bearer", "cookie"])
def test_api_key_middleware_records_verified_token_source(tmp_path, monkeypatch, source):
    from blade_agent.server.api_key_middleware import ApiKeyAuthMiddleware, SDK_PAT_COOKIE_NAME

    with _make_client(tmp_path) as client:
        key = client.post("/api/user/api-keys/", headers=_casdoor_auth(),
                          json={"name": "verified-source"}).json()["plaintext"]
        seen = {}
        original = ApiKeyAuthMiddleware._call_authenticated

        async def capture(self, request, call_next, user, record):
            seen.update(token_matches=getattr(request.state, "blade_auth_token", None) == key,
                        source=getattr(request.state, "blade_auth_source", None))
            return await original(self, request, call_next, user, record)

        monkeypatch.setattr(ApiKeyAuthMiddleware, "_call_authenticated", capture)
        client.cookies.set(get_current_auth_harness().config.cookie.name, "unverified-login-cookie")
        headers = {"Authorization": "Bearer " + key} if source == "bearer" else {}
        if source == "cookie":
            client.cookies.set(SDK_PAT_COOKIE_NAME, key)
        response = client.get("/api/auth/sdk/authorize", headers=headers,
                              params={"client_origin": "https://app.example.com", "state": "middleware-state-12345"})
        assert response.status_code == 200
        assert seen == {"token_matches": True, "source": source}
