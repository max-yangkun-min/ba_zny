from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import sqlalchemy as sa
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host._engine_runtime import UserHomeUnavailableError
from blade_agent.host.db_models import AppDevPortLeaseRow, SandboxPortPoolRow
from blade_agent.host.sandbox import app_ports
from blade_agent.server.routes import internal_sandbox_ports
from blade_agent.services.sandbox_port_pool import (
    DEFAULT_USER_BLOCK_SIZE,
    SandboxPortPool,
    configured_port_pool_settings,
)
from blade_agent.services.sandbox_port_reclaimer import (
    reclaim_stale_sandbox_port_blocks,
    release_user_sandbox_ports,
)


@pytest.fixture(autouse=True)
def assume_ports_bindable(monkeypatch: pytest.MonkeyPatch) -> None:
    from blade_agent.services import sandbox_port_pool

    monkeypatch.setattr(sandbox_port_pool, "_can_bind_port", lambda _p, _f: True)


def test_configured_port_pool_settings_and_custom_block_size(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("BLADE_SANDBOX_PORT_POOL_START", "30000")
    monkeypatch.setenv("BLADE_SANDBOX_PORT_POOL_END", "30039")
    monkeypatch.setenv("BLADE_SANDBOX_USER_PORT_BLOCK_SIZE", "4")

    start, end, size = configured_port_pool_settings()
    assert (start, end, size) == (30000, 30039, 4)
    assert app_ports.configured_app_port_range() == (30000, 30039)

    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=start,
        host_port_end=end,
        user_block_size=size,
    )
    block = pool.ensure_user_block("user-custom")
    assert [b.host_port for b in block] == [30000, 30001, 30002, 30003]

    restarted = SandboxPortPool(
        tmp_path / "sessions.db", host_port_start=start, host_port_end=end
    )
    assert restarted.ensure_user_block("user-custom") == block


def test_release_user_block_all_hosts_clears_every_partition(tmp_path: Path) -> None:
    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=21000,
        host_port_end=21019,
    )
    pool.ensure_user_block("retiring-user")
    pool.ensure_user_block("keep-user")

    with pool._sessionmaker() as session:
        session.add(
            SandboxPortPoolRow(
                host_id="remote-host-2",
                host_port=21000,
                user_id="retiring-user",
                allocated_at=100.0,
            )
        )
        session.add(
            AppDevPortLeaseRow(
                host_id="remote-host-2",
                scope_kind="session",
                scope_id="s-remote",
                runtime_user_id="retiring-user",
                host_port=21000,
                acquired_at="2026-01-01T00:00:00",
                created_at="2026-01-01T00:00:00",
                updated_at="2026-01-01T00:00:00",
            )
        )
        session.commit()

    released = pool.release_user_block_all_hosts("retiring-user")
    assert released == DEFAULT_USER_BLOCK_SIZE + 1
    assert pool.list_user_block("retiring-user") == []
    assert len(pool.list_user_block("keep-user")) == DEFAULT_USER_BLOCK_SIZE

    with pool._sessionmaker() as session:
        remaining_remote = session.execute(
            sa.select(SandboxPortPoolRow.user_id).where(
                SandboxPortPoolRow.host_id == "remote-host-2",
                SandboxPortPoolRow.host_port == 21000,
            )
        ).scalar_one()
        remaining_leases = session.execute(
            sa.select(AppDevPortLeaseRow).where(
                AppDevPortLeaseRow.runtime_user_id == "retiring-user"
            )
        ).all()
    assert remaining_remote is None
    assert remaining_leases == []


def test_reclaim_stale_blocks_only_releases_absent_and_revokes_bss(
    tmp_path: Path,
) -> None:
    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=21000,
        host_port_end=21039,
    )
    for uid in ("absent-user", "exists-user", "unknown-user", "fresh-user", "unmapped-user"):
        pool.ensure_user_block(uid)

    with pool._sessionmaker() as session:
        session.execute(
            sa.update(SandboxPortPoolRow)
            .where(
                SandboxPortPoolRow.user_id.in_(
                    ["absent-user", "exists-user", "unknown-user", "unmapped-user"]
                )
            )
            .values(allocated_at=100.0)
        )
        session.execute(
            sa.update(SandboxPortPoolRow)
            .where(SandboxPortPoolRow.user_id == "fresh-user")
            .values(allocated_at=2500.0)
        )
        session.commit()

    presence_map = {
        "sub-absent-user": "absent",
        "sub-exists-user": "exists",
        "sub-unknown-user": "unknown",
    }

    def resolve_subject(user_id: str) -> str:
        if user_id == "unmapped-user":
            raise UserHomeUnavailableError("missing subject")
        return f"sub-{user_id}"

    looked_up: list[str] = []
    revoked_calls: list[str] = []

    async def fake_lookup(subject: str) -> str:
        looked_up.append(subject)
        return presence_map[subject]

    async def fake_revoke(user_id: str) -> bool:
        revoked_calls.append(user_id)
        return True

    reclaimed = asyncio.run(
        reclaim_stale_sandbox_port_blocks(
            pool,
            tmp_path,
            resolve_subject=resolve_subject,
            lookup_sandbox=fake_lookup,  # type: ignore[arg-type]
            revoke_bss_ports=fake_revoke,
            idle_seconds=1800.0,
            now=2600.0,
        )
    )

    assert reclaimed == ["absent-user"]
    assert looked_up == list(presence_map)
    assert revoked_calls == ["sub-absent-user"]
    assert len(pool.list_user_block("unmapped-user")) == DEFAULT_USER_BLOCK_SIZE
    assert pool.list_user_block("absent-user") == []
    assert len(pool.list_user_block("exists-user")) == DEFAULT_USER_BLOCK_SIZE
    assert len(pool.list_user_block("unknown-user")) == DEFAULT_USER_BLOCK_SIZE
    assert len(pool.list_user_block("fresh-user")) == DEFAULT_USER_BLOCK_SIZE


def test_revoke_user_app_ports_calls_cluster_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://127.0.0.1:80")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "svc-token")

    captured: list[tuple[str, dict[str, object], dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        import json

        captured.append(
            (
                str(request.url),
                json.loads(request.content.decode() or "{}"),
                dict(request.headers),
            )
        )
        return httpx.Response(200, json={"userId": "u-1", "revokedPorts": [21000]})

    transport = httpx.MockTransport(handler)
    real_client = httpx.Client

    def fake_client(*args, **kwargs):
        kwargs.pop("verify", None)
        return real_client(*args, transport=transport, **kwargs)

    monkeypatch.setattr(app_ports.httpx, "Client", fake_client)

    assert app_ports.revoke_user_app_ports("u-1", [21000]) is True
    assert len(captured) == 1
    url, body, headers = captured[0]
    assert url == "http://127.0.0.1/api/v1/sandbox-cluster/users/u-1/revoke-app-ports"
    assert body == {"ports": [21000]}
    assert headers["authorization"] == "Bearer svc-token"


def test_internal_release_route_requires_service_auth_and_releases(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=21000,
        host_port_end=21019,
    )
    pool.ensure_user_block("del-user")
    pool.ensure_user_block("unmapped-user")

    revoked: list[str] = []

    async def fake_revoke(user_id: str) -> bool:
        revoked.append(user_id)
        return True

    def resolve_subject(user_id: str) -> str:
        if user_id != "del-user":
            raise UserHomeUnavailableError("missing subject")
        return "del-oauth-subject"

    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-secret")
    monkeypatch.setattr(internal_sandbox_ports.deps, "get_sandbox_port_pool", lambda: pool)
    monkeypatch.setattr(
        internal_sandbox_ports.deps,
        "get_engine",
        lambda: SimpleNamespace(_workspace=tmp_path, _sandbox_subject_for_user=resolve_subject),
    )
    async def patched_release(p, w, u, **kwargs):
        return await release_user_sandbox_ports(
            p,
            w,
            u,
            **kwargs,
            revoke_bss_ports=fake_revoke,
        )

    monkeypatch.setattr(internal_sandbox_ports, "release_user_sandbox_ports", patched_release)

    app = FastAPI()
    app.include_router(internal_sandbox_ports.router)
    client = TestClient(app)

    assert (
        client.post("/internal/sandbox-ports/users/del-user/release").status_code == 401
    )
    resp = client.post(
        "/internal/sandbox-ports/users/del-user/release",
        headers={"Authorization": "Bearer os-secret"},
        json={"all_hosts": True, "revoke_bss": True},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "userId": "del-user",
        "releasedPorts": DEFAULT_USER_BLOCK_SIZE,
        "bssRevoked": True,
    }
    assert pool.list_user_block("del-user") == []
    assert revoked == ["del-oauth-subject"]

    failed = client.post(
        "/internal/sandbox-ports/users/unmapped-user/release",
        headers={"Authorization": "Bearer os-secret"},
    )
    assert failed.status_code == 409
    assert len(pool.list_user_block("unmapped-user")) == DEFAULT_USER_BLOCK_SIZE
    assert revoked == ["del-oauth-subject"]

    # Idempotent repeat call succeeds with 0 released ports.
    repeat = client.post(
        "/internal/sandbox-ports/users/del-user/release",
        headers={"Authorization": "Bearer os-secret"},
    )
    assert repeat.status_code == 200
    assert repeat.json()["releasedPorts"] == 0


def test_reclaim_revokes_bss_while_holding_user_lifecycle_lock(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from contextlib import asynccontextmanager

    from blade_agent.services import sandbox_port_reclaimer

    pool = SandboxPortPool(
        tmp_path / "sessions.db",
        host_port_start=21000,
        host_port_end=21019,
    )
    pool.ensure_user_block("locked-user")
    with pool._sessionmaker() as session:
        session.execute(
            sa.update(SandboxPortPoolRow)
            .where(SandboxPortPoolRow.user_id == "locked-user")
            .values(allocated_at=100.0)
        )
        session.commit()

    events: list[str] = []

    @asynccontextmanager
    async def tracking_lock(_workspace: Path, user_id: str):
        events.append(f"lock_enter:{user_id}")
        try:
            yield
        finally:
            events.append(f"lock_exit:{user_id}")

    async def fake_lookup(user_id: str) -> str:
        events.append(f"lookup:{user_id}")
        return "absent"

    async def fake_revoke(user_id: str) -> bool:
        events.append(f"revoke:{user_id}")
        return True

    monkeypatch.setattr(sandbox_port_reclaimer, "user_port_lifecycle_lock", tracking_lock)

    reclaimed = asyncio.run(
        reclaim_stale_sandbox_port_blocks(
            pool,
            tmp_path,
            resolve_subject=lambda user_id: user_id,
            lookup_sandbox=fake_lookup,  # type: ignore[arg-type]
            revoke_bss_ports=fake_revoke,
            idle_seconds=1800.0,
            now=2600.0,
        )
    )

    assert reclaimed == ["locked-user"]
    assert events == [
        "lock_enter:locked-user",
        "lookup:locked-user",
        "revoke:locked-user",
        "lock_exit:locked-user",
    ]
