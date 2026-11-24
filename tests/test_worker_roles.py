"""Single-point preparation belongs to one worker (host/worker_roles.py).

The failure these tests describe is not a wrong value but a wrong number of
writers: several workers preparing the same shared path at once, each deleting
what another is copying. That corrupts startup state without raising anything a
caller can act on, so the rules are pinned here rather than left to the mount
helpers to rediscover.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.worker_roles import (
    is_primary_worker,
    is_multi_worker,
    prepare_once,
)


def _prepare_marker(workspace: Path, key: str) -> Path:
    return workspace / ".blade" / f"ready-{key}.json"


@pytest.fixture(autouse=True)
def _clear_worker_role_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test starts as a single-worker deployment unless it says otherwise."""
    monkeypatch.delenv("BLADE_AGENT_PYTHON_WORKERS", raising=False)
    monkeypatch.delenv("BLADE_AGENT_WORKER_ID", raising=False)


@pytest.mark.parametrize("workers", [None, "invalid", "0", "1"])
def test_single_worker_prepares_itself_and_publishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workers: str | None
) -> None:
    """No peers means no waiting: the lone worker prepares and records it."""
    if workers is not None:
        monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", workers)
    prepared = tmp_path / "prepared"
    calls: list[int] = []
    result = prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: (calls.append(1), prepared)[1],
    )

    assert calls == [1]
    assert result == prepared
    assert _prepare_marker(tmp_path, "unit").is_file()
    assert not is_multi_worker()
    assert is_primary_worker()


def test_primary_worker_is_the_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    monkeypatch.setenv("BLADE_AGENT_WORKER_ID", "0")

    assert is_primary_worker()
    assert is_multi_worker()

    prepared = tmp_path / "prepared"
    calls: list[int] = []
    result = prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: (calls.append(1), prepared)[1],
    )
    assert calls == [1]
    assert result == prepared


def test_non_owner_receives_the_published_result_without_preparing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A non-owner must skip the work *and* still get the result.

    Skipping the callback is only half the contract. A caller assigns the field
    it needs from this return value, so a non-owner returning ``None`` would
    leave it unset and fail on first use, far from the startup code that caused
    it.
    """
    prepared = tmp_path / "prepared"
    prepare_once(
        workspace_root=tmp_path, key="unit", prepare=lambda: prepared
    )

    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    assert is_multi_worker()
    assert not is_primary_worker()

    calls: list[int] = []
    result = prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: (calls.append(1), tmp_path / "other")[1],
    )
    assert calls == [], "非 owner 不应重复准备共享路径"
    assert result == prepared, "非 owner 必须拿回 owner 发布的结果"


def test_none_result_round_trips_through_the_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """``None`` is a real answer (nothing to prepare), not a missing one."""
    prepare_once(workspace_root=tmp_path, key="unit", prepare=lambda: None)

    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    calls: list[int] = []
    result = prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: (calls.append(1), tmp_path)[1],
    )
    assert calls == []
    assert result is None


def test_stale_fingerprint_republishes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A changed source must not be hidden by a marker from an older run."""
    state = {"content": "first"}
    prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: None,
        fingerprint_of=lambda: state["content"],
    )

    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")
    state["content"] = "second"
    calls: list[int] = []
    prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: calls.append(1),
        fingerprint_of=lambda: state["content"],
        wait_seconds=1.0,
    )

    assert calls == [1]


def test_wait_times_out_into_preparing_instead_of_hanging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing owner must not leave a worker unable to serve.

    The convention is enforced by one worker owning the work; a hard gate would
    turn "the owner is slow or dead" into "this worker never becomes ready",
    which is strictly worse than racing a peer.
    """
    monkeypatch.setenv("BLADE_AGENT_PYTHON_WORKERS", "2")

    calls: list[int] = []
    prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: calls.append(1),
        wait_seconds=0.5,
    )
    assert calls == [1]


def test_marker_is_published_atomically(tmp_path: Path) -> None:
    """No partial marker may ever be visible: readers parse it as JSON."""
    prepare_once(workspace_root=tmp_path, key="unit", prepare=lambda: None)

    marker = _prepare_marker(tmp_path, "unit")
    leftovers = [
        entry.name
        for entry in marker.parent.iterdir()
        if entry.name.startswith(f".{marker.name}.")
    ]
    assert leftovers == []
