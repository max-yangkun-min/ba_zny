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
    sources_fingerprint,
    DEFAULT_WAIT_SECONDS,
    is_daemon_worker,
    is_multi_worker,
    prepare_once,
)


def _prepare_marker(workspace: Path, key: str) -> Path:
    return workspace / ".blade" / f"ready-{key}.json"


@pytest.fixture(autouse=True)
def _clear_worker_role_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Every test starts as a single-worker deployment unless it says otherwise."""
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER", raising=False)
    monkeypatch.delenv("BLADE_AGENT_DAEMON_WORKER_URL", raising=False)
    monkeypatch.delenv("BLADE_AGENT_WORKER_ID", raising=False)


def test_single_worker_prepares_itself_and_publishes(tmp_path: Path) -> None:
    """No peers means no waiting: the lone worker prepares and records it."""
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


def test_daemon_worker_is_the_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")

    assert is_daemon_worker()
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

    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")
    assert is_multi_worker()
    assert not is_daemon_worker()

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

    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")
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

    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")
    state["content"] = "second"
    calls: list[int] = []
    prepare_once(
        workspace_root=tmp_path,
        key="unit",
        prepare=lambda: calls.append(1),
        fingerprint_of=lambda: state["content"],
        wait_seconds=1.0,
    )

    # The owner never republishes in this test, so the waiter times out and
    # falls back to preparing rather than hanging.
    assert calls == [1]


def test_wait_times_out_into_preparing_instead_of_hanging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing owner must not leave a worker unable to serve.

    The convention is enforced by one worker owning the work; a hard gate would
    turn "the owner is slow or dead" into "this worker never becomes ready",
    which is strictly worse than racing a peer.
    """
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")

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


def test_wait_stays_under_the_supervisor_readiness_window() -> None:
    """The timeout is only useful if it can fire before the container restarts.

    The entrypoint allows 120 polls of 0.5s -- 60 seconds -- for a worker to
    bind its port, then kills every child and restarts. The wait blocks startup
    synchronously and two preparations run in sequence, so a timeout at or above
    that window could never reach its fallback: the container would restart
    first, which is the loop this module exists to stop.
    """
    supervisor_readiness_seconds = 120 * 0.5
    assert DEFAULT_WAIT_SECONDS * 2 < supervisor_readiness_seconds


def test_engine_fields_are_assigned_on_a_non_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The regression that made the first version of this change unusable.

    ``Engine.__init__`` assigns its two sandbox mount fields from
    ``prepare_once``'s return value. The first version passed ``prepare`` as a
    lambda whose side effect did that assignment, so a non-owner -- which never
    runs the callback -- left both fields unset and every sandbox creation
    raised ``AttributeError``. This reproduces the shape of those two call sites
    without building a whole Engine: an owner publishes, then a non-owner must
    come back with the same value.
    """
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    builtin = tmp_path / "builtin-src"
    builtin.mkdir()
    (builtin / "SKILL.md").write_text("body", encoding="utf-8")
    owner_result = workspace / ".builtin-skills"

    def prepare() -> Path:
        owner_result.mkdir(parents=True, exist_ok=True)
        return owner_result

    prepare_once(
        workspace_root=workspace,
        key="builtin-skills",
        prepare=prepare,
        fingerprint_of=lambda: "same",
    )

    # The owner is gone; this is a fresh HTTP worker starting against the
    # marker it left behind.
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")
    prepared_calls: list[int] = []

    def never_runs() -> Path:
        prepared_calls.append(1)
        return workspace / "wrong"

    mounted = prepare_once(
        workspace_root=workspace,
        key="builtin-skills",
        prepare=never_runs,
        fingerprint_of=lambda: "same",
    )

    assert prepared_calls == []
    assert mounted == owner_result, "非 owner 的 Engine 字段必须拿到 owner 的结果"


def test_stale_marker_from_an_earlier_run_does_not_satisfy_changed_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The workspace is a persistent volume, so a marker outlives the container.

    Without a source key the next start would read that marker and let every
    HTTP worker skip the wait while the owner rebuilt from new sources.
    """
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    source = tmp_path / "skills" / "alpha"
    source.mkdir(parents=True)
    (source / "SKILL.md").write_text("v1", encoding="utf-8")

    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    prepare_once(
        workspace_root=workspace,
        key="builtin-skills",
        prepare=lambda: workspace / ".builtin-skills",
        fingerprint_of=lambda: sources_fingerprint([source]),
    )

    # New image, same marker file still on the volume.
    (source / "SKILL.md").write_text("v2", encoding="utf-8")
    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")

    ran: list[str] = []
    result = prepare_once(
        workspace_root=workspace,
        key="builtin-skills",
        prepare=lambda: ran.append("prepared") or (workspace / ".builtin-skills"),
        fingerprint_of=lambda: sources_fingerprint([source]),
        wait_seconds=0.3,
    )
    # The non-owner must not have accepted the stale marker. With no live owner
    # it falls through to the timeout and prepares, which is the safe answer.
    assert ran == ["prepared"]
    assert result == workspace / ".builtin-skills"


def test_unchanged_sources_reuse_the_published_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    source = tmp_path / "skills" / "alpha"
    source.mkdir(parents=True)
    (source / "SKILL.md").write_text("v1", encoding="utf-8")
    published = workspace / ".builtin-skills"

    monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    prepare_once(
        workspace_root=workspace,
        key="builtin-skills",
        prepare=lambda: published,
        fingerprint_of=lambda: sources_fingerprint([source]),
    )

    monkeypatch.delenv("BLADE_AGENT_IS_DAEMON_WORKER")
    monkeypatch.setenv("BLADE_AGENT_DAEMON_WORKER_URL", "http://127.0.0.1:18028")
    ran: list[str] = []
    result = prepare_once(
        workspace_root=workspace,
        key="builtin-skills",
        prepare=lambda: ran.append("prepared") or published,
        fingerprint_of=lambda: sources_fingerprint([source]),
        wait_seconds=0.3,
    )
    assert ran == []
    assert result == published
