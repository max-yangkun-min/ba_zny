"""Provision 的线程边界、取消与首次绑定回归。"""

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from blade_auth_client import CasdoorClaims
from fastapi import HTTPException

from blade_agent.server import auth as auth_module, auth_setup
from blade_agent.server.auth_setup import BladeAgentProvisioner
from auth_test_utils import get_current_auth_harness


@pytest.mark.asyncio
@pytest.mark.parametrize("finish", ["cancel", "timeout"])
async def test_slow_provision_keeps_loop_live_and_slot_until_worker_finishes(
    user_db, monkeypatch, finish, caplog
):
    provisioner = BladeAgentProvisioner(user_db)
    loop = asyncio.get_running_loop()
    started = asyncio.Event()
    release = threading.Event()
    original = user_db.ensure_casdoor_user_with_result
    calls = []

    def slow_db(*args, **kwargs):
        calls.append(threading.get_ident())
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5), "test did not release database worker"
        return original(*args, **kwargs)

    monkeypatch.setattr(user_db, "ensure_casdoor_user_with_result", slow_db)
    claims = CasdoorClaims(sub="shared-sub", name="Alice")
    first = asyncio.create_task(provisioner.provision_user(claims))
    tasks = [first]
    try:
        await asyncio.wait_for(started.wait(), 2)
        assert len(calls) == 1
        assert calls[0] != threading.get_ident()
        if finish == "cancel":
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
        else:
            with pytest.raises(HTTPException) as error:
                await first
            assert error.value.status_code == 503
            assert error.value.headers == {"Retry-After": "1"}
            assert "reason=execution_timeout" in caplog.text
        with pytest.raises(HTTPException) as error:
            await provisioner.provision_user(claims)
        assert error.value.status_code == 503
        assert error.value.headers == {"Retry-After": "1"}
        assert "reason=admission_timeout" in caplog.text
        assert len(calls) == 1
        second = asyncio.create_task(provisioner.provision_user(claims))
        waiting = asyncio.create_task(provisioner.provision_user(claims))
        tasks.extend([second, waiting])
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
        assert len(calls) == 2
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        await provisioner.aclose()


@pytest.mark.asyncio
async def test_provision_succeeds_while_default_executor_is_saturated(user_db, monkeypatch):
    loop = asyncio.get_running_loop()
    pool = ThreadPoolExecutor(max_workers=1)
    monkeypatch.setattr(loop, "_default_executor", pool)
    release = threading.Event()
    started = asyncio.Event()
    provisioner = BladeAgentProvisioner(user_db)

    def occupy_default_pool():
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5)

    occupied = loop.run_in_executor(None, occupy_default_pool)
    try:
        await asyncio.wait_for(started.wait(), 1)
        user = await provisioner.provision_user(CasdoorClaims(sub="isolated", name="Alice"))
        assert user.id == "isolated"
        assert user_db.get_casdoor_subject_for_user(user.id) == "isolated"
        assert not occupied.done()
    finally:
        release.set()
        await occupied
        await provisioner.aclose()
        pool.shutdown(wait=False)


@pytest.mark.asyncio
async def test_close_auth_drains_worker_without_blocking_loop_or_default_pool(user_db, monkeypatch):
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    release = threading.Event()
    provisioner = BladeAgentProvisioner(user_db)
    ensure = user_db.ensure_casdoor_user_with_result
    finished = []
    client_closed = []

    def paused_db(*args, **kwargs):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(5)
        try:
            return ensure(*args, **kwargs)
        finally:
            finished.append(True)

    async def close_client():
        assert finished == [True]
        client_closed.append(True)

    monkeypatch.setattr(user_db, "ensure_casdoor_user_with_result", paused_db)
    monkeypatch.setattr(auth_setup, "_auth", SimpleNamespace(provisioner=provisioner))
    monkeypatch.setattr(auth_setup, "_auth_http_client", SimpleNamespace(
        is_closed=False, aclose=close_client,
    ))
    request = asyncio.create_task(provisioner.provision_user(CasdoorClaims(sub="closing", name="Alice")))
    close = None
    try:
        await asyncio.wait_for(entered.wait(), 1)
        request.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request
        # Shutdown must not submit its blocking join to the shared executor.
        def reject_submission(*args, **kwargs):
            pytest.fail("shutdown submitted executor work")
        monkeypatch.setattr(loop, "run_in_executor", reject_submission)
        close = asyncio.create_task(auth_setup.close_auth())
        tick = asyncio.Event()
        loop.call_soon(tick.set)
        await tick.wait()
        assert provisioner._closed
        assert not close.done()
        assert not client_closed
        with pytest.raises(HTTPException) as error:
            await provisioner.provision_user(CasdoorClaims(sub="after-close"))
        assert error.value.status_code == 503
        release.set()
        await asyncio.wait_for(close, 1)
        assert client_closed == [True]
        assert user_db.list_user_ids() == []
        # Close remains safe when invoked again.
        await provisioner.aclose()
    finally:
        release.set()
        await asyncio.gather(request, *([close] if close else []), return_exceptions=True)
        await provisioner.aclose()


@pytest.mark.asyncio
async def test_concurrent_first_login_preserves_binding_profiles_and_mock_key(
    user_db, monkeypatch
):
    provisioner = get_current_auth_harness().build_auth(user_db).provisioner
    provisioner._is_mock_mode = True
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
    original = user_db._link_oauth

    def fail(*args):
        raise RuntimeError("database unavailable")

    monkeypatch.setattr(user_db, "_link_oauth", fail)
    claims = CasdoorClaims(sub="retry-sub", name="Retry")
    with pytest.raises(RuntimeError, match="database unavailable"):
        await provisioner.provision_user(claims)
    monkeypatch.setattr(user_db, "_link_oauth", original)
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

    async def run_without_request_deadline(db, work):
        assert db is user_db
        return await asyncio.to_thread(work, None, None)

    monkeypatch.setattr(agent_board, "run_org_work", run_without_request_deadline)
    monkeypatch.setattr(
        auth_module, "time", SimpleNamespace(monotonic=lambda: 0.0, sleep=time.sleep),
    )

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
        assert release.wait(10), "test did not release first login"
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
        get_current_auth_harness().build_auth(user_db).provisioner.provision_user(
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


def test_transaction_rollback_and_read_only_profile_path(user_db, monkeypatch):
    import sqlalchemy as sa
    from blade_agent.server.oauth.models import OAuthUserInfo
    from blade_agent.server.db_models import AuthUser, OAuthAccount

    original = user_db._link_oauth

    def fail(*args):
        raise RuntimeError("injected binding failure")

    monkeypatch.setattr(user_db, "_link_oauth", fail)
    with pytest.raises(RuntimeError, match="injected"):
        user_db.ensure_casdoor_user("atomic", "alice")
    with user_db._session() as s:
        assert s.scalar(sa.select(sa.func.count()).select_from(AuthUser)) == 0
        assert s.scalar(sa.select(sa.func.count()).select_from(OAuthAccount)) == 0
    monkeypatch.setattr(user_db, "_link_oauth", original)
    first = user_db.ensure_casdoor_user_with_result(
        "atomic", "alice", "avatar", display_name=" Alice "
    )
    assert first.user.display_name == "Alice"
    engine = user_db._sessionmaker.kw["bind"]
    statements = []

    def record(conn, cursor, statement, *args):
        statements.append(statement.upper())

    sa.event.listen(engine, "before_cursor_execute", record)
    try:
        assert (
            user_db.ensure_casdoor_user_with_result(
                "atomic", "alice", "avatar", display_name="Alice"
            ).user
            == first.user
        )
    finally:
        sa.event.remove(engine, "before_cursor_execute", record)
    assert not any(
        stmt.startswith(("INSERT", "UPDATE", "BEGIN IMMEDIATE")) for stmt in statements
    )
    cleared = user_db.ensure_casdoor_user_with_result(
        "atomic", "alice", display_name=None
    ).user
    assert cleared.avatar_url == "avatar"
    assert cleared.display_name is None
    with user_db._session() as s:
        with pytest.raises(ValueError, match="already bound"):
            user_db._link_oauth(
                s,
                "different",
                "casdoor",
                OAuthUserInfo(provider_user_id="atomic", username="alice"),
            )


def test_database_contention_has_bounded_budget(user_db):
    import time
    from blade_agent.server.auth import UserProvisionBusy

    engine = user_db._sessionmaker.kw["bind"]
    with engine.connect() as lock:
        lock.exec_driver_sql("BEGIN IMMEDIATE")
        started = time.monotonic()
        with pytest.raises(UserProvisionBusy):
            user_db.ensure_casdoor_user_with_result(
                "busy", "busy", deadline=started + 0.015
            )
        assert time.monotonic() - started < 1
        lock.rollback()
    assert user_db.list_user_ids() == []


@pytest.mark.asyncio
async def test_cancelled_late_checkout_never_creates_user(user_db, monkeypatch):
    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    finished = asyncio.Event()
    release = threading.Event()
    engine = user_db._sessionmaker.kw["bind"]
    connect = engine.connect
    provisioner = BladeAgentProvisioner(user_db)
    finish = provisioner._finish_provision

    def blocked_checkout(*args, **kwargs):
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(3)
        return connect(*args, **kwargs)

    def complete(work):
        finish(work)
        finished.set()

    monkeypatch.setattr(engine, "connect", blocked_checkout)
    monkeypatch.setattr(provisioner, "_finish_provision", complete)
    task = asyncio.create_task(provisioner.provision_user(CasdoorClaims(sub="cancelled-checkout", name="Alice")))
    try:
        await asyncio.wait_for(entered.wait(), 1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        release.set()
        await asyncio.wait_for(finished.wait(), 1)
        assert user_db.list_user_ids() == []
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_default_test_provisioner_keeps_real_mapping_without_request_budget(
    user_db, monkeypatch
):
    original = user_db.ensure_casdoor_user_with_result
    budgets = []

    def ensure(*args, **kwargs):
        budgets.append((kwargs.get("deadline"), kwargs.get("budget_seconds")))
        return original(*args, **kwargs)

    monkeypatch.setattr(user_db, "ensure_casdoor_user_with_result", ensure)
    auth = get_current_auth_harness().build_auth(user_db)
    user = await auth.provisioner.provision_user(
        CasdoorClaims(sub="fixture-user", name="Fixture User")
    )

    assert user.id == "fixture-user"
    assert budgets == [(None, 5.0)]


@pytest.mark.asyncio
async def test_default_test_provisioner_avoids_only_the_fixture_budget(
    user_db, monkeypatch
):
    # This branch intentionally tests the production budget, not fixture setup.
    user_db.set_provision_budget_seconds(0.5)
    def jump_after_budget() -> float:
        calls = 0

        def monotonic() -> float:
            nonlocal calls
            calls += 1
            return 0.0 if calls == 1 else 1.0

        return monotonic

    monkeypatch.setattr(
        auth_module,
        "time",
        SimpleNamespace(monotonic=jump_after_budget(), sleep=time.sleep),
    )
    with pytest.raises(HTTPException) as error:
        await BladeAgentProvisioner(user_db).provision_user(
            CasdoorClaims(sub="production-budget", name="Production Budget")
        )
    assert error.value.status_code == 503

    monkeypatch.setattr(
        auth_module,
        "time",
        SimpleNamespace(monotonic=jump_after_budget(), sleep=time.sleep),
    )
    auth = get_current_auth_harness().build_auth(user_db)
    direct_user = user_db.ensure_casdoor_user("fixture-direct", "Fixture Direct")
    user = await auth.provisioner.provision_user(
        CasdoorClaims(sub="fixture-budget", name="Fixture Budget")
    )

    assert direct_user.id == "fixture-direct"
    assert user.id == "fixture-budget"


def test_mock_login_does_not_restore_revoked_pat(user_db, monkeypatch):
    token = "sk-blade-v3-fixed-test"
    monkeypatch.setattr(auth_setup, "get_auth", lambda: SimpleNamespace(issue_personal_access_token=lambda *a, **kw: token))
    provisioner = BladeAgentProvisioner(user_db, is_mock_mode=True)
    claims = CasdoorClaims(sub="mock-sub", name="Alice")
    user = provisioner._provision_user_sync(claims)
    record = provisioner._api_key_store.lookup_by_plaintext(token)
    provisioner._api_key_store.revoke(user.id, record.id)
    provisioner._provision_user_sync(claims)
    assert provisioner._api_key_store.is_revoked_plaintext(token)


@pytest.mark.parametrize("existing_name", [None, "旧姓名"], ids=["new", "existing"])
def test_roster_persists_display_name_without_login(user_db, existing_name):
    from blade_agent.server.routes._org_directory import provision_roster_users

    if existing_name:
        user_db.ensure_casdoor_user("colleague", "fs_on_2bbbb42f9", display_name=existing_name)
    member = SimpleNamespace(id="colleague", username="fs_on_2bbbb42f9", avatar_url=None, display_name="郑宇")
    roster = SimpleNamespace(org_id="company", items=[member])
    assert provision_roster_users(user_db, roster) == {"colleague": "colleague"}
    assert user_db.get_by_id("colleague").display_name == "郑宇"

    engine = user_db._sessionmaker.kw["bind"]
    with engine.connect() as lock:
        lock.exec_driver_sql("BEGIN IMMEDIATE")
        assert provision_roster_users(user_db, roster) == {"colleague": "colleague"}
        member.display_name = " "
        assert provision_roster_users(user_db, roster) == {"colleague": "colleague"}
        lock.rollback()
    assert user_db.get_by_id("colleague").display_name == "郑宇"


def test_roster_org_sync_busy_is_bounded_and_retryable(user_db):
    import time
    from fastapi import HTTPException
    from blade_agent.server.routes._org_directory import provision_roster_users, sync_mock_org_ids

    user_db.ensure_casdoor_user("org-user", "Alice")
    roster = SimpleNamespace(org_id="new-org", items=[SimpleNamespace(id="org-user", username="Alice", avatar_url=None)])
    engine = user_db._sessionmaker.kw["bind"]
    with engine.connect() as lock:
        lock.exec_driver_sql("BEGIN IMMEDIATE")
        started = time.monotonic()
        with pytest.raises(HTTPException) as error:
            provision_roster_users(user_db, roster)
        assert time.monotonic() - started < 1
        assert error.value.status_code == 503
        assert error.value.headers == {"Retry-After": "1"}
        mock = SimpleNamespace(config=SimpleNamespace(oauth=SimpleNamespace(mock_users=[SimpleNamespace(sub="org-user", properties={"org_id": "new-org"})])))
        with pytest.raises(HTTPException) as error:
            sync_mock_org_ids(user_db, mock)
        assert error.value.status_code == 503
        lock.rollback()
    assert user_db.get_by_id("org-user").org_id == ""
    assert provision_roster_users(user_db, roster) == {"org-user": "org-user"}
    with engine.connect() as lock:
        lock.exec_driver_sql("BEGIN IMMEDIATE")
        assert provision_roster_users(user_db, roster) == {"org-user": "org-user"}
        lock.rollback()


def test_random_user_id_skips_dangling_binding_reservations(user_db, monkeypatch):
    import sqlalchemy as sa
    from blade_agent.server import auth
    from blade_agent.server.db_models import OAuthAccount
    from blade_agent.server.oauth.models import OAuthUserInfo

    with user_db._session() as session:
        session.execute(sa.insert(OAuthAccount).values(user_id="aaaaaaaaaaaa", provider="casdoor", provider_user_id="original", created_at="2026-01-01"))
        session.commit()
    candidates = iter(["aaaaaaaaaaaa", "bbbbbbbbbbbb"])
    monkeypatch.setattr(auth.uuid, "uuid4", lambda: SimpleNamespace(hex=next(candidates)))
    new_user = user_db.find_or_create_oauth_user("other", OAuthUserInfo(provider_user_id="new-sub", username="new-user"))
    assert new_user.id == "bbbbbbbbbbbb"
    restored = user_db.ensure_casdoor_user("original", "original")
    assert restored.id == "aaaaaaaaaaaa"
    assert new_user.id != restored.id


@pytest.mark.asyncio
async def test_exhausted_user_pool_returns_retryable_503(user_db, monkeypatch, caplog):
    import sqlalchemy as sa
    from sqlalchemy.orm import sessionmaker
    from fastapi import HTTPException

    engine = sa.create_engine(f"sqlite:///{user_db._db_path}", pool_size=1, max_overflow=0, pool_timeout=.015)
    monkeypatch.setattr(user_db, "_sessionmaker", sessionmaker(bind=engine))
    provisioner = BladeAgentProvisioner(user_db)
    try:
        with engine.connect():
            with pytest.raises(HTTPException) as error:
                await provisioner.provision_user(CasdoorClaims(sub="pool-busy", name="Alice"))
            assert error.value.status_code == 503
            assert error.value.headers == {"Retry-After": "1"}
            assert "reason=database_busy" in caplog.text
        assert user_db.list_user_ids() == []
    finally:
        await provisioner.aclose()
        engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["real", "mock"])
@pytest.mark.parametrize("route", ["resolve", "assignable"])
@pytest.mark.parametrize("finish", ["timeout", "cancel"])
async def test_roster_routes_bound_pool_checkout_and_keep_worker_slot(
    user_db, monkeypatch, mode, route, finish,
):
    import sqlalchemy as sa
    from sqlalchemy.orm import sessionmaker
    from fastapi import HTTPException
    from blade_agent.server.auth import AuthenticatedUser
    from blade_agent.server.routes import _org_directory, agent_board

    user_db.set_provision_budget_seconds(5)
    user_db.ensure_casdoor_user("actor", "Actor")
    if mode == "mock":
        user_db.ensure_casdoor_user("member", "Member")
    before = set(user_db.list_user_ids())
    engine = sa.create_engine(f"sqlite:///{user_db._db_path}", pool_size=1, max_overflow=0,
                              pool_timeout=30, connect_args={"check_same_thread": False})
    monkeypatch.setattr(user_db, "_sessionmaker", sessionmaker(bind=engine))
    monkeypatch.setattr(agent_board, "get_user_db", lambda: user_db)
    mock_users = [SimpleNamespace(sub=uid, properties={"org_id": "new-org"}) for uid in before]
    monkeypatch.setattr(agent_board, "get_auth", lambda: SimpleNamespace(config=SimpleNamespace(oauth=SimpleNamespace(mock=mode == "mock", mock_users=mock_users))))
    roster = SimpleNamespace(org_id="new-org", items=[SimpleNamespace(id="member", username="Member", avatar_url=None, display_name="Member")])
    async def fetch(*args):
        return roster
    monkeypatch.setattr(agent_board, "fetch_bo_roster", fetch)
    actor = AuthenticatedUser(user_id="actor", username="Actor", avatar_url=None)
    async def request():
        if route == "resolve":
            return await agent_board.resolve_member_ids(["member"], actor)
        return await agent_board.list_assignable_users(auth_user=actor)

    loop = asyncio.get_running_loop()
    entered = asyncio.Event()
    finished = asyncio.Event()
    connect = engine.connect
    executor = loop.run_in_executor
    submitted = []
    checkout_calls = []
    def observed_connect(*args, **kwargs):
        checkout_calls.append(threading.get_ident())
        loop.call_soon_threadsafe(entered.set)
        return connect(*args, **kwargs)
    def observed_executor(*args, **kwargs):
        future = executor(*args, **kwargs)
        submitted.append(future)
        future.add_done_callback(lambda _: finished.set())
        return future

    held = engine.connect()
    monkeypatch.setattr(engine, "connect", observed_connect)
    monkeypatch.setattr(loop, "run_in_executor", observed_executor)
    clock_now = loop.time()
    monkeypatch.setattr(loop, "time", lambda: clock_now)
    monkeypatch.setattr(
        _org_directory, "time", SimpleNamespace(monotonic=lambda: clock_now),
    )
    task = asyncio.create_task(request())
    try:
        await entered.wait()
        tick = asyncio.Event()
        loop.call_soon(tick.set)
        await tick.wait()
        assert checkout_calls == [checkout_calls[0]]
        assert checkout_calls[0] != threading.get_ident()
        if finish == "cancel":
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            clock_now += 1.0
            deadline_tick = asyncio.Event()
            loop.call_soon(deadline_tick.set)
            await deadline_tick.wait()
        else:
            clock_now += 1.0
            with pytest.raises(HTTPException) as error:
                await task
            assert error.value.status_code == 503
            assert error.value.headers == {"Retry-After": "1"}
        assert not finished.is_set()
        for _ in range(3):
            with pytest.raises(HTTPException) as error:
                await request()
            assert error.value.status_code == 503
        assert len(submitted) == 1
        assert len(checkout_calls) == 1
        held.close()
        await finished.wait()
        monkeypatch.setattr(engine, "connect", connect)
        assert set(user_db.list_user_ids()) == before
        assert all(user_db.get_by_id(uid).org_id == "" for uid in before)
    finally:
        held.close()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        if submitted:
            await asyncio.gather(*submitted, return_exceptions=True)
        engine.dispose()



def test_direct_functional_user_fixture_does_not_use_request_budget(user_db, monkeypatch):
    ticks = 0

    def scheduled_after_one_second():
        nonlocal ticks
        ticks += 1
        return 0.0 if ticks == 1 else 1.0

    monkeypatch.setattr(auth_module, "time", SimpleNamespace(
        monotonic=scheduled_after_one_second, sleep=time.sleep,
    ))
    # No build_auth call: direct DB setup has the same functional budget as HTTP fixtures.
    assert user_db.ensure_casdoor_user("fixture-direct", "Fixture Direct").id == "fixture-direct"
