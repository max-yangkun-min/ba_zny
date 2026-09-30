"""Stopped persistent sandboxes expire by actual stop time."""

import time
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from blade_agent.host.sandbox._docker_reaper import _reap_containers


def _container(name: str, stopped_seconds_ago: int | None) -> SimpleNamespace:
    finished_at = (
        datetime.fromtimestamp(
            time.time() - stopped_seconds_ago, timezone.utc
        ).isoformat()
        if stopped_seconds_ago is not None
        else ""
    )
    return SimpleNamespace(
        short_id=name,
        status="exited",
        labels={
            "blade.persistent": "true",
            "blade.user_id": f"user-{name}",
            "blade.sandbox_type": "default",
        },
        attrs={"State": {"FinishedAt": finished_at}},
        reload=Mock(),
        remove=Mock(),
    )


@pytest.mark.asyncio
async def test_reaper_removes_only_long_stopped_persistent_containers(tmp_path) -> None:
    expired = _container("expired", 25 * 60 * 60)
    recent = _container("recent", 60 * 60)
    unknown = _container("unknown", None)
    resumed = _container("resumed", 25 * 60 * 60)
    resumed.reload.side_effect = lambda: setattr(resumed, "status", "running")

    async def last_active(_container, *, grace_period_sec: int) -> float:
        return time.time()

    await _reap_containers(
        [expired, recent, unknown, resumed],
        timeout_sec=1800,
        grace_period_sec=300,
        read_last_active_func=last_active,
        on_reap=None, history_paths_for_user=lambda _user: [],
        port_lock_root=tmp_path,
    )

    expired.remove.assert_called_once_with()
    recent.remove.assert_not_called()
    unknown.remove.assert_not_called()
    resumed.remove.assert_not_called()


@pytest.mark.asyncio
async def test_reaper_releases_only_after_last_user_container_is_removed(tmp_path) -> None:
    first = _container("first", 25 * 60 * 60)
    second = _container("second", 25 * 60 * 60)
    second.labels["blade.user_id"] = first.labels["blade.user_id"]
    remaining = [first, second]
    first.remove.side_effect = lambda: remaining.remove(first)
    second.remove.side_effect = lambda: remaining.remove(second)
    client = SimpleNamespace(containers=SimpleNamespace(list=lambda **_: remaining.copy()))
    releases: list[str] = []

    async def last_active(_container, *, grace_period_sec: int) -> float:
        return time.time()

    await _reap_containers(
        [first, second],
        timeout_sec=1800,
        grace_period_sec=300,
        read_last_active_func=last_active,
        on_reap=None, history_paths_for_user=lambda _user: [],
        upgrade_client=client,
        port_lock_root=tmp_path,
        release_port_block=releases.append,
    )

    assert releases == [first.labels["blade.user_id"]]


@pytest.mark.asyncio
async def test_persistent_owner_snapshot_includes_stopped_containers(monkeypatch) -> None:
    from blade_agent.host.sandbox import _docker_reaper

    containers = [
        SimpleNamespace(labels={"blade.persistent": "true", "blade.user_id": "running"}),
        SimpleNamespace(labels={"blade.persistent": "true", "blade.user_id": "stopped"}),
    ]

    def list_containers(**kwargs):
        assert kwargs == {"filters": {"label": "blade.persistent=true"}, "all": True}
        return containers

    client = SimpleNamespace(containers=SimpleNamespace(list=list_containers))

    async def to_thread(func, *args, **kwargs):
        return func(*args, **kwargs)

    monkeypatch.setattr(_docker_reaper, "get_process_docker_client", lambda: client)
    monkeypatch.setattr(_docker_reaper, "docker_to_thread", to_thread)

    assert await _docker_reaper.list_persistent_user_ids() == {"running", "stopped"}
