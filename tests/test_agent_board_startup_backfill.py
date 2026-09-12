"""Startup backfills are single-point work shared by every user.

Several uvicorn workers build their own store, so every process used to run
these backfills at the same time against the same rows. On PostgreSQL that
deadlocked them against each other, the losing worker died before it could
bind its port, and the entrypoint restarted the whole container.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.host.agent_board.store import AgentBoardStore


def _seed_project(store: AgentBoardStore, name: str) -> int:
    project = store.create(
        user_id="u1",
        name=name,
        description="",
        workspace_path=f"/root/{name}",
        create_mode="blank",
    )
    return int(project.id)


def test_settled_database_needs_no_further_writes(tmp_path: Path) -> None:
    """The fingerprint reports nothing outstanding once the backfills ran.

    This is what removes the deadlock in steady state: the old
    implementation recomputed and rewrote every project's workspace_key on
    every boot, so there was always concurrent write traffic to collide on.
    """
    db = tmp_path / "board.db"
    store = AgentBoardStore(db)
    _seed_project(store, "alpha")
    _seed_project(store, "beta")

    settled = store._startup_backfill_fingerprint()
    assert settled == "0-0-0", settled

    # A second store over the same database must find nothing left to do.
    assert AgentBoardStore(db)._startup_backfill_fingerprint() == "0-0-0"


def test_workspace_key_backfill_only_touches_rows_that_differ(tmp_path: Path) -> None:
    db = tmp_path / "board.db"
    store = AgentBoardStore(db)
    _seed_project(store, "alpha")

    with store._sessionmaker() as session:
        assert store._outstanding_workspace_key_updates(session) == []


def test_fingerprint_comes_from_the_database_not_the_marker(tmp_path: Path) -> None:
    """A marker left by an earlier container run must not skip real work.

    The workspace is a persistent volume, so the marker outlives the
    container. Keying the check on live rows is what keeps a stale marker from
    telling a worker the database is ready when it is not.
    """
    db = tmp_path / "board.db"
    store = AgentBoardStore(db)
    _seed_project(store, "alpha")

    marker = db.parent / ".blade" / "ready-agent-board-backfills.json"
    assert marker.is_file(), "the owner publishes a marker for its peers"
    payload = json.loads(marker.read_text(encoding="utf-8"))
    assert payload["fingerprint"] == "0-0-0"

    # Re-open with outstanding work and a marker that claims otherwise.
    with store._sessionmaker() as session:
        session.execute(sa.text("DELETE FROM agent_board_project_member"))
        session.commit()
    assert store._startup_backfill_fingerprint() != "0-0-0", (
        "outstanding rows must be visible to the fingerprint even though the "
        "marker still says the work is done"
    )


@pytest.mark.parametrize("workers", ["1", "4"])
def test_single_worker_still_prepares_locally(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workers: str
) -> None:
    """A lone worker owns the work; a daemon worker owns it for the others."""
    if workers == "4":
        monkeypatch.setenv("BLADE_AGENT_IS_DAEMON_WORKER", "1")
    db = tmp_path / "board.db"
    store = AgentBoardStore(db)
    _seed_project(store, "alpha")
    assert store._startup_backfill_fingerprint() == "0-0-0"
