"""Provision 的线程边界、取消与首次绑定回归。"""

import asyncio
import threading
from types import SimpleNamespace

import pytest
from blade_auth_client import CasdoorClaims

from blade_agent.server import auth_setup
from blade_agent.server.auth_setup import BladeAgentProvisioner


@pytest.mark.asyncio
async def test_slow_provision_keeps_loop_live_and_slot_until_worker_finishes(
    user_db, monkeypatch
):
    provisioner = BladeAgentProvisioner(user_db)
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    original = user_db.ensure_casdoor_user_with_result
    calls = []

    def slow_db(*args):
        calls.append(threading.get_ident())
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5), "test did not release database worker"
        return original(*args)

    monkeypatch.setattr(user_db, "ensure_casdoor_user_with_result", slow_db)
    claims = CasdoorClaims(sub="shared-sub", name="Alice")
    first = asyncio.create_task(provisioner.provision_user(claims))
    tasks = [first]
    try:
        await asyncio.wait_for(started.wait(), 2)
        assert len(calls) == 1
        assert calls[0] != threading.get_ident()
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        second = asyncio.create_task(provisioner.provision_user(claims))
        waiting = asyncio.create_task(provisioner.provision_user(claims))
        tasks.extend([second, waiting])
        # Let both requests reach the async queue while the worker is blocked.
        await asyncio.sleep(0)
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting
        assert len(calls) == 1
        assert not second.done()
        release.set()
        user = await asyncio.wait_for(second, 2)
        assert user.id == "shared-sub"
        assert user_db.list_user_ids() == [user.id]
        assert len(calls) == 2  # Cancelled waiter never submitted work.
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_concurrent_first_login_preserves_binding_profiles_and_mock_key(
    user_db, monkeypatch
):
    provisioner = BladeAgentProvisioner(user_db, is_mock_mode=True)
    monkeypatch.setattr(
        auth_setup,
        "get_auth",
        lambda: SimpleNamespace(
            issue_personal_access_token=lambda claims, **kw: (
                f"sk-blade-mock-{claims.sub}"
            )
        ),
    )
    claims = CasdoorClaims(sub="alice-sub", preferred_username="alice", name="爱丽丝")
    users = await asyncio.gather(
        *(provisioner.provision_user(claims) for _ in range(12))
    )
    assert {user.id for user in users} == {"alice-sub"}
    assert user_db.list_user_ids() == ["alice-sub"]
    assert user_db.get_casdoor_subject_for_user("alice-sub") == "alice-sub"
    assert len(provisioner._api_key_store.list_active("alice-sub")) == 1
    renamed = CasdoorClaims(
        sub="alice-sub", preferred_username="alice", name="新显示名"
    )
    await provisioner.provision_user(renamed)
    assert user_db.get_by_id("alice-sub").display_name == "新显示名"
    assert len(provisioner._api_key_store.list_active("alice-sub")) == 1
    other = await provisioner.provision_user(
        CasdoorClaims(sub="bob-sub", preferred_username="alice")
    )
    assert other.id != "alice-sub"
    assert other.username != "alice"


@pytest.mark.asyncio
async def test_provision_failure_releases_slot_for_retry(user_db, monkeypatch):
    provisioner = BladeAgentProvisioner(user_db)
    original = user_db.set_display_name

    def fail(*args):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(user_db, "set_display_name", fail)
    claims = CasdoorClaims(sub="retry-sub", name="Retry")
    with pytest.raises(RuntimeError, match="database unavailable"):
        await provisioner.provision_user(claims)
    monkeypatch.setattr(user_db, "set_display_name", original)
    user = await asyncio.wait_for(provisioner.provision_user(claims), 2)
    assert user_db.list_user_ids() == [user.id]
    assert user_db.get_by_id(user.id).display_name == "Retry"


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["resolve", "assignable"])
async def test_first_login_and_roster_share_userdb_boundary(
    user_db, monkeypatch, route
):
    import sqlalchemy as sa

    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.db_models import OAuthAccount
    from blade_agent.server.routes import agent_board

    loop = asyncio.get_running_loop()
    creating = asyncio.Event()
    roster_entered = asyncio.Event()
    release = threading.Event()
    create = user_db._create_oauth_user
    ensure = user_db.ensure_casdoor_user
    create_calls = []

    def paused_create(*args, **kwargs):
        create_calls.append(threading.get_ident())
        loop.call_soon_threadsafe(creating.set)
        assert release.wait(5), "test did not release first login"
        return create(*args, **kwargs)

    def roster_ensure(*args, **kwargs):
        assert threading.get_ident() != loop_thread
        loop.call_soon_threadsafe(roster_entered.set)
        return ensure(*args, **kwargs)

    roster = SimpleNamespace(
        org_id="org",
        items=[
            SimpleNamespace(
                id="shared-sub", username="Alice", avatar_url=None, display_name="Alice"
            )
        ],
    )

    async def fetch(*args):
        return roster

    monkeypatch.setattr(user_db, "_create_oauth_user", paused_create)
    monkeypatch.setattr(user_db, "ensure_casdoor_user", roster_ensure)
    monkeypatch.setattr(agent_board, "get_user_db", lambda: user_db)
    monkeypatch.setattr(
        agent_board,
        "get_auth",
        lambda: SimpleNamespace(
            config=SimpleNamespace(oauth=SimpleNamespace(mock=False))
        ),
    )
    monkeypatch.setattr(agent_board, "fetch_bo_roster", fetch)
    auth_user = AuthenticatedUser(user_id="actor", username="actor", avatar_url=None)
    loop_thread = threading.get_ident()
    login = asyncio.create_task(
        BladeAgentProvisioner(user_db).provision_user(
            CasdoorClaims(sub="shared-sub", name="Alice")
        )
    )
    tasks = [login]
    try:
        await asyncio.wait_for(creating.wait(), 2)
        pending = asyncio.create_task(
            agent_board.resolve_member_ids(["shared-sub"], auth_user)
            if route == "resolve"
            else agent_board.list_assignable_users(auth_user=auth_user)
        )
        tasks.append(pending)
        await asyncio.wait_for(roster_entered.wait(), 2)
        # Both entries are live while the first worker holds the domain lock.
        assert not pending.done()
        assert len(create_calls) == 1
        release.set()
        user, members = await asyncio.wait_for(asyncio.gather(login, pending), 2)
        assert user_db.list_user_ids() == [user.id]
        assert user.id == "shared-sub"
        assert len(create_calls) == 1
        assert (members if route == "resolve" else [m["id"] for m in members]) == [
            user.id
        ]
        with user_db._session() as session:
            assert (
                session.scalar(sa.select(sa.func.count()).select_from(OAuthAccount))
                == 1
            )
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
