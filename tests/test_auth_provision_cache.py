"""Provision 缓存：稳态不碰库，资料一变就回源，且不遮蔽凭证验证。"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from datetime import datetime, timezone

import pytest
from blade_auth_client import CasdoorClaims

from blade_agent.server import auth_setup
from blade_agent.server.auth import User
from blade_agent.server.auth_setup import (
    BladeAgentProvisioner,
    ProvisionCache,
    _provision_fingerprint,
)


def count_db_calls(user_db, monkeypatch) -> list[str]:
    """记录每次真正落到 users / oauth_accounts 的 provision。"""
    calls: list[str] = []
    original = user_db.ensure_casdoor_user_with_result

    def counted(casdoor_sub, username, *args, **kwargs):
        calls.append(casdoor_sub)
        return original(casdoor_sub, username, *args, **kwargs)

    monkeypatch.setattr(user_db, "ensure_casdoor_user_with_result", counted)
    return calls


@pytest.mark.asyncio
async def test_repeat_claims_never_touch_the_user_database(user_db, monkeypatch):
    provisioner = BladeAgentProvisioner(user_db)
    calls = count_db_calls(user_db, monkeypatch)
    claims = CasdoorClaims(sub="alice-sub", preferred_username="alice", name="爱丽丝")

    first = await provisioner.provision_user(claims)
    repeats = [await provisioner.provision_user(claims) for _ in range(5)]

    assert calls == ["alice-sub"]
    assert all(user.id == first.id for user in repeats)
    assert provisioner.cache.hits == 5
    assert provisioner.cache.misses == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changed",
    [
        pytest.param({"name": "新显示名"}, id="display-name"),
        pytest.param({"picture": "https://example/new.png"}, id="avatar"),
        pytest.param({"preferred_username": "alice2"}, id="username"),
    ],
)
async def test_profile_change_misses_and_resyncs(user_db, monkeypatch, changed):
    """键跟着 _provision_changes 比较的字段走，所以资料同步语义不变。"""
    provisioner = BladeAgentProvisioner(user_db)
    calls = count_db_calls(user_db, monkeypatch)
    base = {
        "sub": "alice-sub",
        "preferred_username": "alice",
        "name": "爱丽丝",
        "picture": "https://example/old.png",
    }
    user = await provisioner.provision_user(CasdoorClaims(**base))
    await provisioner.provision_user(CasdoorClaims(**base))
    assert calls == ["alice-sub"]

    await provisioner.provision_user(CasdoorClaims(**{**base, **changed}))

    assert calls == ["alice-sub", "alice-sub"]
    stored = user_db.get_by_id(user.id)
    assert stored is not None
    if "name" in changed:
        assert stored.display_name == changed["name"]
    if "picture" in changed:
        assert stored.avatar_url == changed["picture"]
    if "preferred_username" in changed:
        assert stored.username.startswith(changed["preferred_username"])


@pytest.mark.asyncio
async def test_expired_entry_returns_to_the_database(user_db, monkeypatch):
    now = 1000.0
    provisioner = BladeAgentProvisioner(user_db)
    provisioner.cache = ProvisionCache(ttl_seconds=60.0, clock=lambda: now)
    calls = count_db_calls(user_db, monkeypatch)
    claims = CasdoorClaims(sub="alice-sub", name="爱丽丝")

    await provisioner.provision_user(claims)
    await provisioner.provision_user(claims)
    assert calls == ["alice-sub"]

    now += 61.0
    await provisioner.provision_user(claims)
    assert calls == ["alice-sub", "alice-sub"]


@pytest.mark.asyncio
async def test_disabled_cache_provisions_every_request(user_db, monkeypatch):
    provisioner = BladeAgentProvisioner(user_db)
    provisioner.cache = ProvisionCache(ttl_seconds=0)
    calls = count_db_calls(user_db, monkeypatch)
    claims = CasdoorClaims(sub="alice-sub", name="爱丽丝")

    await provisioner.provision_user(claims)
    await provisioner.provision_user(claims)

    assert calls == ["alice-sub", "alice-sub"]


@pytest.mark.asyncio
async def test_one_person_two_credentials_share_a_single_entry(user_db, monkeypatch):
    """同一个人的 cookie 与 PAT 是两枚 token、一个 sub：验证走两次，落库只一次。"""
    monkeypatch.setattr(auth_setup, "_verify_provision_inflight", {})
    provisioner = BladeAgentProvisioner(user_db)
    calls = count_db_calls(user_db, monkeypatch)
    claims_by_token = {
        "cookie-jwt": CasdoorClaims(sub="alice-sub", preferred_username="alice"),
        "sk-blade-v3-pat": CasdoorClaims(sub="alice-sub", preferred_username="alice"),
    }
    verified: list[str] = []

    async def verify(token: str) -> CasdoorClaims:
        verified.append(token)
        return claims_by_token[token]

    monkeypatch.setattr(
        auth_setup,
        "_auth",
        SimpleNamespace(verify=verify, provision=provisioner.provision_user),
    )

    for token in ("cookie-jwt", "sk-blade-v3-pat", "cookie-jwt"):
        user, _ = await auth_setup.verify_and_provision(token)
        assert user.id == "alice-sub"

    # 缓存只挡住落库，凭证验证仍逐请求执行——这是它与 #2486 删掉的整包缓存的分界。
    assert verified == ["cookie-jwt", "sk-blade-v3-pat", "cookie-jwt"]
    assert calls == ["alice-sub"]


@pytest.mark.asyncio
async def test_concurrent_first_login_still_converges(user_db, monkeypatch):
    """并发首登都是 miss；缓存不改变"同一 sub 只建一个用户"的既有语义。"""
    provisioner = BladeAgentProvisioner(user_db)
    claims = CasdoorClaims(sub="alice-sub", preferred_username="alice")

    users = await asyncio.gather(
        *(provisioner.provision_user(claims) for _ in range(8))
    )

    assert {user.id for user in users} == {"alice-sub"}
    assert user_db.list_user_ids() == ["alice-sub"]


def test_entries_stay_bounded():
    cache = ProvisionCache(ttl_seconds=60.0, max_entries=2)
    users = []
    for index in range(4):
        claims = CasdoorClaims(sub=f"sub-{index}")
        user = User(id=claims.sub, username=claims.sub, created_at=datetime(2026, 1, 1, tzinfo=timezone.utc))
        users.append(user)
        cache.put(_provision_fingerprint(claims), user)

    assert len(cache._entries) <= 2
    # 淘汰按到期时间从早到晚，最后写入的一定还在。
    assert cache.get(_provision_fingerprint(CasdoorClaims(sub="sub-3"))) is users[-1]


def test_claims_without_subject_are_never_cached():
    cache = ProvisionCache()
    user = User(id="alice-sub", username="alice", created_at=datetime(2026, 1, 1, tzinfo=timezone.utc))

    assert _provision_fingerprint(CasdoorClaims(sub="")) is None
    cache.put(None, user)
    assert cache.get(None) is None
    assert not cache._entries
