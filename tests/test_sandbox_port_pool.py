from __future__ import annotations

from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import time

import sqlalchemy as sa

import pytest

from blade_agent.services.sandbox_port_pool import (
    DEFAULT_USER_BLOCK_SIZE,
    RENEW_AFTER_SECONDS,
    SandboxPortPool,
    SandboxPortPoolExhausted,
)


@pytest.fixture(autouse=True)
def assume_test_ports_are_available(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.services import sandbox_port_pool

    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda _port, _family: True)


def _pool(tmp_path: Path, *, users: int = 2) -> SandboxPortPool:
    return SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=21000,
        host_port_end=21000 + DEFAULT_USER_BLOCK_SIZE * users - 1,
    )


def test_resolving_sandbox_ports_renews_existing_blocks_without_allocating(tmp_path: Path) -> None:
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _pool(tmp_path, users=1)
    assert pool.ensure_user_block("chat-only", allocate=False) == []
    block = pool.ensure_user_block("preview-user", unavailable_host_ports=set())
    assert pool.ensure_user_block("chat-only", allocate=False) == []

    with pool._sessionmaker() as session:
        session.execute(sa.update(SandboxPortPoolRow).values(allocated_at=100.0))
        session.commit()
    assert pool.ensure_user_block("preview-user", allocate=False) == block
    assert pool.release_if_stale("preview-user") == 0


def test_user_block_skips_an_occupied_port(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from blade_agent.services import sandbox_port_pool

    start = 21000
    occupied = start + DEFAULT_USER_BLOCK_SIZE - 1
    monkeypatch.setattr(
        sandbox_port_pool,
        "_can_bind_port",
        lambda port, _family: port != occupied,
    )
    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=start,
        host_port_end=occupied + DEFAULT_USER_BLOCK_SIZE,
    )

    block = pool.ensure_user_block("u1")

    assert [binding.host_port for binding in block] == list(
        range(occupied + 1, occupied + 1 + DEFAULT_USER_BLOCK_SIZE)
    )


def test_warmup_can_reserve_user_block_before_first_session(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    first = pool.ensure_user_block("u1", unavailable_host_ports=set())
    second = pool.ensure_user_block("u1", unavailable_host_ports=set())

    assert first == second
    assert len(first) == DEFAULT_USER_BLOCK_SIZE


def test_released_block_is_reused_without_a_stale_process_cache(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    first = pool.ensure_user_block("u1", unavailable_host_ports=set())
    other_worker = _pool(tmp_path)
    assert other_worker.release_user_block("u1") == DEFAULT_USER_BLOCK_SIZE
    assert pool.list_user_block("u1") == []
    assert pool.ensure_user_block("u2", unavailable_host_ports=set()) == first


@pytest.mark.parametrize("stale", [False, True], ids=["reset-or-reaper", "reconcile"])
def test_releasing_block_removes_only_its_user_port_leases(tmp_path: Path, stale: bool) -> None:
    from blade_agent.host.db_models import AppDevPortLeaseRow, SandboxPortPoolRow

    pool = _pool(tmp_path, users=2)
    block = pool.ensure_user_block("u1")
    block_port = block[0].host_port
    unrelated_port = block[-1].host_port + 1
    with pool._sessionmaker() as session:
        for host_id, user_id, port in (
            (pool._host_id, "u1", block_port),
            (pool._host_id, "u1", unrelated_port),
            (pool._host_id, "u2", block_port),
            ("another-host", "u1", block_port),
        ):
            session.add(AppDevPortLeaseRow(
                host_id=host_id,
                scope_kind="session",
                scope_id=f"{host_id}-{user_id}-{port}",
                runtime_user_id=user_id,
                host_port=port,
                acquired_at="2026-01-01T00:00:00",
                created_at="2026-01-01T00:00:00",
                updated_at="2026-01-01T00:00:00",
            ))
        if stale:
            session.execute(
                sa.update(SandboxPortPoolRow)
                .where(SandboxPortPoolRow.user_id == "u1")
                .values(allocated_at=100.0)
            )
        session.commit()

    released = pool.release_if_stale("u1", now=1000.0) if stale else pool.release_user_block("u1")

    assert released == DEFAULT_USER_BLOCK_SIZE
    with pool._sessionmaker() as session:
        remaining = set(session.execute(sa.select(
            AppDevPortLeaseRow.host_id,
            AppDevPortLeaseRow.runtime_user_id,
            AppDevPortLeaseRow.host_port,
        )).all())
    assert remaining == {
        (pool._host_id, "u1", unrelated_port),
        (pool._host_id, "u2", block_port),
        ("another-host", "u1", block_port),
    }


def test_different_users_receive_different_blocks(tmp_path: Path) -> None:
    pool = _pool(tmp_path)
    pool.ensure_user_block("u1", unavailable_host_ports=set())
    pool.ensure_user_block("u2", unavailable_host_ports=set())

    assert set(pool.list_user_block("u1")).isdisjoint(pool.list_user_block("u2"))


def test_user_block_exhaustion_is_explicit(tmp_path: Path) -> None:
    pool = _pool(tmp_path, users=1)
    pool.ensure_user_block("u1", unavailable_host_ports=set())

    with pytest.raises(SandboxPortPoolExhausted, match="端口池已耗尽"):
        pool.ensure_user_block("u2", unavailable_host_ports=set())


def test_reconcile_preserves_recent_and_live_blocks_and_releases_old_blocks(tmp_path: Path) -> None:
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _pool(tmp_path, users=4)
    blocks = {user: pool.ensure_user_block(user, unavailable_host_ports=set()) for user in ("recent", "old", "unknown", "live")}
    with pool._sessionmaker() as session:
        session.execute(
            sa.update(SandboxPortPoolRow)
            .where(SandboxPortPoolRow.user_id.in_(["old", "live"]))
            .values(allocated_at=100.0)
        )
        session.execute(
            sa.update(SandboxPortPoolRow)
            .where(SandboxPortPoolRow.user_id == "unknown")
            .values(allocated_at=None)
        )
        session.commit()

    assert pool.stale_user_ids(now=700.0) == {"old", "unknown", "live"}
    assert pool.release_if_stale("old", now=700.0) == DEFAULT_USER_BLOCK_SIZE
    assert pool.release_if_stale("unknown", now=700.0) == DEFAULT_USER_BLOCK_SIZE
    assert pool.list_user_block("recent") == blocks["recent"]
    assert pool.list_user_block("live") == blocks["live"]
    assert pool.list_user_block("old") == []
    assert pool.list_user_block("unknown") == []
    assert pool.ensure_user_block("next", unavailable_host_ports=set()) == blocks["old"]


def test_renewed_block_survives_concurrent_reconcile(tmp_path: Path) -> None:
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _pool(tmp_path, users=1)
    first = pool.ensure_user_block("u1", unavailable_host_ports=set())
    with pool._sessionmaker() as session:
        session.execute(sa.update(SandboxPortPoolRow).values(allocated_at=100.0))
        session.commit()

    with ThreadPoolExecutor(max_workers=2) as executor:
        renewed = executor.submit(pool.ensure_user_block, "u1", set())
        reconciled = executor.submit(pool.release_if_stale, "u1")
        renewed.result()
        reconciled.result()

    assert pool.list_user_block("u1") == first


def test_concurrent_release_and_allocation_do_not_overlap(tmp_path: Path) -> None:
    pool = _pool(tmp_path, users=2)
    pool.ensure_user_block("u1", unavailable_host_ports=set())
    with ThreadPoolExecutor(max_workers=2) as executor:
        releasing = executor.submit(pool.release_user_block, "u1")
        allocating = executor.submit(pool.ensure_user_block, "u2", set())
        assert releasing.result() == DEFAULT_USER_BLOCK_SIZE
        second = allocating.result()

    third = pool.ensure_user_block("u3", unavailable_host_ports=set())
    assert set(second).isdisjoint(third)
    assert pool.list_user_block("u1") == []


def test_container_creation_renews_even_a_recent_block(tmp_path: Path) -> None:
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _pool(tmp_path, users=1)
    pool.ensure_user_block("u1", unavailable_host_ports=set())
    previous = time.time() - 1
    with pool._sessionmaker() as session:
        session.execute(sa.update(SandboxPortPoolRow).values(allocated_at=previous))
        session.commit()

    pool.ensure_user_block("u1", renew=True)
    with pool._sessionmaker() as session:
        latest = session.execute(sa.select(sa.func.max(SandboxPortPoolRow.allocated_at))).scalar_one()
    assert latest > previous


def test_recent_block_is_read_without_global_lock_or_update(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _pool(tmp_path, users=1)
    block = pool.ensure_user_block("u1")
    previous = time.time() - 1
    with pool._sessionmaker() as session:
        session.execute(sa.update(SandboxPortPoolRow).values(allocated_at=previous))
        session.commit()

    def unexpected_lock(_session: object) -> None:
        raise AssertionError("recent block should not acquire the global pool lock")

    monkeypatch.setattr(pool, "_lock_pool", unexpected_lock)
    assert pool.ensure_user_block("u1") == block
    with pool._sessionmaker() as session:
        allocated_at = session.execute(sa.select(SandboxPortPoolRow.allocated_at)).scalars().all()
    assert allocated_at == [previous] * DEFAULT_USER_BLOCK_SIZE


def test_block_older_than_half_grace_period_is_renewed(tmp_path: Path) -> None:
    from blade_agent.host.db_models import SandboxPortPoolRow

    pool = _pool(tmp_path, users=1)
    block = pool.ensure_user_block("u1")
    previous = time.time() - RENEW_AFTER_SECONDS - 1
    with pool._sessionmaker() as session:
        session.execute(sa.update(SandboxPortPoolRow).values(allocated_at=previous))
        session.commit()

    assert pool.ensure_user_block("u1") == block
    with pool._sessionmaker() as session:
        allocated_at = session.execute(sa.select(SandboxPortPoolRow.allocated_at)).scalars().all()
    assert len(allocated_at) == DEFAULT_USER_BLOCK_SIZE
    assert all(value is not None and value > previous for value in allocated_at)


@pytest.mark.asyncio
async def test_reset_route_does_not_mutate_ba_port_pool(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from fastapi import HTTPException

    from blade_agent.server.routes import user_preferences

    pool = _pool(tmp_path, users=1)
    first = pool.ensure_user_block("u1", unavailable_host_ports=set())
    monkeypatch.setattr(user_preferences.deps, "get_sandbox_port_pool", lambda: pool)

    with pytest.raises(HTTPException) as exc:
        await user_preferences.reset_my_computer("u1")
    assert exc.value.status_code == 410
    assert pool.list_user_block("u1") == first


def test_bss_run_spec_does_not_read_docker_provider_fields(tmp_path) -> None:
    from blade_agent.host.sandbox.runner_spec import runner_sandbox_spec
    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    provider = SandboxServiceProvider(
        object(), user_id="ba-user-1", sandbox_user_id="oauth-sub-1",
        image_tag="v0.0.33", sandbox_type="default", session_id="s1",
        session_skill_root=tmp_path / ".blade" / "runtime" / "s1" / "skills",
    )

    assert runner_sandbox_spec(provider) == {
        "sandbox_service": {
            "user_id": "oauth-sub-1",
            "image_tag": "v0.0.33",
            "sandbox_type": "default",
        },
        "bg_wrapper_path": "/root/.blade/runtime/s1/supervisor/bg_wrapper.sh",
    }
    assert (tmp_path / ".blade" / "runtime" / "s1" / "supervisor" / "bg_wrapper.sh").is_file()


def test_forced_renewal_of_existing_block_does_not_lock_whole_pool(tmp_path, monkeypatch):
    pool = _pool(tmp_path)
    block = pool.ensure_user_block("u1")
    monkeypatch.setattr(pool, "_lock_pool", lambda _: pytest.fail("renewal only locks this user's rows"))
    assert pool.ensure_user_block("u1", renew=True) == block
