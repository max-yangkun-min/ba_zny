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
async def test_reaper_removes_only_long_stopped_persistent_containers() -> None:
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
        on_reap=None,
    )

    expired.remove.assert_called_once_with()
    recent.remove.assert_not_called()
    unknown.remove.assert_not_called()
    resumed.remove.assert_not_called()
