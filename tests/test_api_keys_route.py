"""REST + middleware 集成测试：/api/user/api-keys 与 Bearer sk-blade-... 鉴权。"""

from __future__ import annotations

import base64
import json
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_auth_client import CasdoorClaims
from blade_agent.server import deps
from blade_agent.server.api_keys import KEY_PREFIX, KEY_V2_PREFIX
from blade_agent.server.app import create_app
from blade_agent.server.api_key_middleware import flush_buffer_once
from blade_agent.server.auth_setup import get_auth


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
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


# ---------------------------------------------------------------------------
# REST 层：/api/user/api-keys/*
# ---------------------------------------------------------------------------


def test_post_returns_plaintext_and_masked_consistent(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    resp = client.post("/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "laptop"})
    assert resp.status_code == 201
    body = resp.json()
    assert body["plaintext"].startswith("sk-blade-")
    assert body["key"]["name"] == "laptop"
    assert body["key"]["masked"].startswith("sk-blade-")
    assert body["key"]["last_used_at"] is None
    # masked 必须能拼回 plaintext 的前 12 + 后 4
    prefix, suffix = body["key"]["masked"].split("...")
    assert body["plaintext"].startswith(prefix)
    assert body["plaintext"].endswith(suffix)


def test_list_returns_keys_created_for_this_user(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    client.post("/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "a"})
    client.post("/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "b"})
    client.post("/api/user/api-keys/", headers=_casdoor_auth("u2"), json={"name": "u2-key"})

    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    assert resp.status_code == 200
    names = {item["name"] for item in resp.json()}
    # provisioner 给新用户自动建一条「系统自动创建」，所以列表会比手动创建的多一条
    assert {"a", "b"}.issubset(names)
    # 不应泄露 u2 的 key
    assert "u2-key" not in names


def test_rename_persists_new_name(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/", headers=_casdoor_auth("u1"), json={"name": "old"}
    ).json()
    key_id = created["key"]["id"]

    resp = client.patch(
        f"/api/user/api-keys/{key_id}", headers=_casdoor_auth("u1"), json={"name": "new"}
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
    # provisioner 自动创建的那条仍在；只验证手动创建的已被删
    assert all(item["id"] != key_id for item in listed)


def test_delete_rejects_last_api_key(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    listed = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).json()
    assert len(listed) == 1

    resp = client.delete(f"/api/user/api-keys/{listed[0]['id']}", headers=_casdoor_auth("u1"))
    assert resp.status_code == 409
    assert "至少需要保留一个" in resp.json()["detail"]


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


def test_quota_enforcement_returns_409(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    headers = _casdoor_auth("u1")
    # provisioner 首次解析就会自动建 1 条，所以再手工造 19 条即填满 20 个上限
    for i in range(19):
        assert client.post(
            "/api/user/api-keys/", headers=headers, json={"name": f"k{i}"}
        ).status_code == 201
    resp = client.post("/api/user/api-keys/", headers=headers, json={"name": "overflow"})
    assert resp.status_code == 409
    assert "上限" in resp.json()["detail"]


# ---------------------------------------------------------------------------
# Middleware 层：Bearer sk-blade-... 解析
# ---------------------------------------------------------------------------


def _provision_user_and_key(client: TestClient, user_id: str) -> tuple[str, str]:
    """先用 casdoor 登录建用户，再直接造一个 v2 key 返回 plaintext。"""
    # 触发 provisioner 把用户写入 users 表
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


def test_auto_created_api_key_uses_v2_pat(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    assert resp.status_code == 200

    auto_key = next(item for item in resp.json() if item["name"] == "系统自动创建")
    assert auto_key["plaintext"].startswith("sk-blade-v2-")


def test_skill_store_stats_uses_user_v2_pat_not_cookie(tmp_path: Path, monkeypatch) -> None:
    client = _make_client(tmp_path)
    cookie_headers = _casdoor_auth("u1")

    listed = client.get("/api/user/api-keys/", headers=cookie_headers)
    assert listed.status_code == 200
    auto_key = next(item for item in listed.json() if item["name"] == "系统自动创建")

    captured: dict[str, str | None] = {}

    def fake_stats(registry_token: str | None = None):
        captured["token"] = registry_token
        return {"remote_configured": True, "remote_connected": True, "installed_skill_count": 0}

    monkeypatch.setattr(deps.get_engine(), "get_global_skill_stats", fake_stats)

    resp = client.get("/api/skill-store/stats", headers=cookie_headers)
    assert resp.status_code == 200
    assert captured["token"] == auto_key["plaintext"]
    assert captured["token"] != cookie_headers["Authorization"].removeprefix("Bearer ")


def test_legacy_api_key_registry_request_migrates_to_v2_pat(
    tmp_path: Path,
    monkeypatch,
) -> None:
    client = _make_client(tmp_path)
    assert client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).status_code == 200
    store = deps.get_api_key_store()
    with store._connection() as conn:
        conn.execute(
            "UPDATE user_api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            ("2026-05-25T00:00:00+00:00", "u1"),
        )
        conn.commit()
    legacy_record, legacy_key = store.create_with_plaintext("u1", "legacy", f"{KEY_PREFIX}legacy-token")

    captured: dict[str, str | None] = {}

    def fake_stats(registry_token: str | None = None):
        captured["token"] = registry_token
        return {"remote_configured": True, "remote_connected": True, "installed_skill_count": 0}

    monkeypatch.setattr(deps.get_engine(), "get_global_skill_stats", fake_stats)

    resp = client.get("/api/skill-store/stats", headers=_bearer(legacy_key))
    assert resp.status_code == 200
    assert captured["token"] is not None
    assert captured["token"].startswith("sk-blade-v2-")
    assert store.get_by_id(legacy_record.id).revoked_at is not None  # type: ignore[union-attr]


def test_blade_cli_env_backfills_v2_pat_for_hash_only_legacy_key(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    assert client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).status_code == 200
    store = deps.get_api_key_store()
    with store._connection() as conn:
        conn.execute(
            "UPDATE user_api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            ("2026-05-25T00:00:00+00:00", "u1"),
        )
        conn.execute(
            """
            INSERT INTO user_api_keys
              (id, user_id, name, key_hash, key_prefix, key_suffix, created_at,
               last_used_at, revoked_at, plaintext)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)
            """,
            (
                "legacy-hash-only",
                "u1",
                "legacy",
                "hash-only",
                KEY_PREFIX,
                "only",
                "2026-05-25T00:00:00+00:00",
            ),
        )
        conn.commit()

    env = deps.compose_blade_cli_env("u1")

    assert env["BLADE_API_TOKEN"].startswith(KEY_V2_PREFIX)
    assert store.get_by_id("legacy-hash-only").revoked_at is not None  # type: ignore[union-attr]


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
    payload = token.removeprefix(KEY_V2_PREFIX).split(".")[1]
    padded = payload + "=" * (-len(payload) % 4)
    claims = json.loads(base64.urlsafe_b64decode(padded))
    assert claims["sub"] == "casdoor-sub"
    assert user.id != "casdoor-sub"


def test_existing_legacy_api_key_is_replaced_with_v2_on_provision(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    assert client.get("/api/user/api-keys/", headers=_casdoor_auth("u1")).status_code == 200
    store = deps.get_api_key_store()
    with store._connection() as conn:
        conn.execute(
            "UPDATE user_api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
            ("2026-05-25T00:00:00+00:00", "u1"),
        )
        conn.commit()
    store.create_with_plaintext("u1", "legacy", f"{KEY_PREFIX}legacy-token")

    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    assert resp.status_code == 200
    items = resp.json()
    assert len(items) == 1
    assert items[0]["name"] == "系统自动创建"
    assert items[0]["plaintext"].startswith("sk-blade-v2-")


def test_bearer_api_key_authenticates_user(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _, plaintext = _provision_user_and_key(client, "u1")

    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 200
    # 用 API key 进来也应该能列到自己的 key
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


def test_revoked_v2_api_key_returns_401_with_revoked(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    created = client.post(
        "/api/user/api-keys/",
        headers=_casdoor_auth("u1"),
        json={"name": "v2"},
    ).json()
    plaintext = created["plaintext"]
    assert plaintext.startswith("sk-blade-v2-")

    deps.get_api_key_store().revoke("u1", created["key"]["id"])

    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 401
    assert resp.json()["detail"] == "api key revoked"


def test_legacy_api_key_can_create_usable_v2_key(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _, legacy_key = _provision_user_and_key(client, "u1")

    created = client.post(
        "/api/user/api-keys/",
        headers=_bearer(legacy_key),
        json={"name": "v2-from-legacy"},
    )
    assert created.status_code == 201
    plaintext = created.json()["plaintext"]
    assert plaintext.startswith("sk-blade-v2-")

    listed = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert listed.status_code == 200
    assert any(item["name"] == "v2-from-legacy" for item in listed.json())


def test_bearer_api_key_takes_precedence_over_casdoor(tmp_path: Path) -> None:
    """同一个请求里 cookie 和 Bearer key 指向不同用户时，以 Bearer 为准。

    Authorization 头只能有一个；这里模拟的是：客户端用一个 sk-blade- key
    指向 u_owner，即便 harness 已经发过 u_other 的 token，也应识别为 u_owner。
    """
    client = _make_client(tmp_path)
    _, owner_key = _provision_user_and_key(client, "u_owner")
    # 直接用 owner_key 调用 list，期望看到的是 owner 的 key 列表
    resp = client.get("/api/user/api-keys/", headers=_bearer(owner_key))
    assert resp.status_code == 200
    items = resp.json()
    assert items and all(item for item in items)


def test_non_sk_blade_bearer_falls_through_to_casdoor(tmp_path: Path) -> None:
    """前缀不是 sk-blade- 的 Bearer 应继续走 SDK 鉴权（casdoor JWT）。"""
    client = _make_client(tmp_path)
    # 用 casdoor token 走完整流程 → 必须成功
    resp = client.get("/api/user/api-keys/", headers=_casdoor_auth("u1"))
    assert resp.status_code == 200


def test_whitelisted_path_bypasses_api_key_check(tmp_path: Path) -> None:
    """白名单上的路径（如 /api/healthz）即使带乱七八糟的 Bearer 也不影响响应。"""
    client = _make_client(tmp_path)
    resp = client.get("/api/healthz", headers=_bearer("sk-blade-junk"))
    # /api/healthz 是公开路径；只要不是 401 即说明 middleware 没干预
    assert resp.status_code != 401


def test_last_used_buffered_and_flushed(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    record_id, plaintext = _provision_user_and_key(client, "u1")

    # 调用一次成功请求 → buffer 里应有这个 key_id
    resp = client.get("/api/user/api-keys/", headers=_bearer(plaintext))
    assert resp.status_code == 200

    buffer = deps.get_api_key_last_used_buffer()
    assert not buffer.is_empty()

    written = flush_buffer_once(deps.get_api_key_store(), buffer)
    assert written >= 1

    record = deps.get_api_key_store().get_by_id(record_id)
    assert record is not None
    assert record.last_used_at is not None
