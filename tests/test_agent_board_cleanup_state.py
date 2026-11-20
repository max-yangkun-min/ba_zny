"""Cleanup of a settled board run: the three gaps #4479 recorded.

Each test here corresponds to a way the old ``cleaned_at IS NULL`` test was
insufficient: it could not tell "never started" from "died halfway" from "must
not run any more", so the recovery scan had to either retry everything (deleting
a newer turn's work) or retry nothing (leaving background work running forever).
"""

from __future__ import annotations

from pathlib import Path

import pytest
import sqlalchemy as sa

from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.host.agent_board.models import (
    AgentBoardRunCleanupState,
    AgentBoardTaskRunState,
    AgentBoardTaskStatus,
)


@pytest.fixture()
def store(tmp_path: Path) -> AgentBoardStore:
    return AgentBoardStore(tmp_path / "board.db")


def _new_task(store: AgentBoardStore) -> tuple[int, int]:
    project = store.create(
        user_id="u1", name="p", description="", workspace_path="/w", create_mode="blank",
    )
    task = store.create_task(
        project.id, title="t", status=AgentBoardTaskStatus.TODO,
        assignee_type="agent", assignee_name="default",
        solution_id="app-dev", biz_role_id="default", origin_session_id="origin",
    )
    return project.id, task.id


def _terminal_run(
    store: AgentBoardStore, state: AgentBoardTaskRunState = AgentBoardTaskRunState.FAILED,
):
    project_id, task_id = _new_task(store)
    run = store.create_task_run(task_id, project_id)
    store.claim_task_run(run.id)
    store.bind_task_run_session(run.id, session_id="s1")
    store.mark_task_run_running(run.id)
    return store.finish_task_run(run.id, state=state, error="")


# --- state machine --------------------------------------------------------


def test_a_settled_run_starts_pending(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    assert run.cleanup_state == AgentBoardRunCleanupState.PENDING
    assert run.cleaned_at is None


def test_claim_takes_ownership_and_counts_the_attempt(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    claimed = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert claimed is not None
    run, claim = claimed
    assert run.cleanup_state == AgentBoardRunCleanupState.RUNNING
    assert run.cleanup_attempts == 1
    # The token the later state write is conditional on.
    assert claim == run.cleanup_lease_until


# Two workers scanning at once must not both stop the session and delete the same
# workspace: the claim is what makes that impossible, not the scan.
def test_a_claimed_run_cannot_be_claimed_again(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    assert store.claim_task_run_cleanup(run.id, lease_seconds=180) is not None
    assert store.claim_task_run_cleanup(run.id, lease_seconds=180) is None


# A process that dies mid-teardown leaves the row RUNNING. Its lease is what
# distinguishes "someone is working on it" from "someone died doing it".
def test_an_expired_lease_can_be_taken_over(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    store.claim_task_run_cleanup(run.id, lease_seconds=180)
    with store._sessionmaker() as s:
        from blade_agent.host.db_models import AgentBoardTaskRun as Row

        s.execute(
            sa.update(Row).where(Row.id == run.id)
            .values(cleanup_lease_until="2000-01-01T00:00:00+00:00")
        )
        s.commit()
    taken = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert taken is not None
    assert taken[0].cleanup_attempts == 2


def test_legacy_blocked_runs_are_reclaimed(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    store.claim_task_run_cleanup(run.id, lease_seconds=180)
    store.release_task_run_cleanup(run.id, state=AgentBoardRunCleanupState.BLOCKED)
    assert [candidate.id for candidate in store.list_runs_awaiting_cleanup()] == [run.id]
    assert store.claim_task_run_cleanup(run.id, lease_seconds=180) is not None


def test_done_runs_are_not_awaiting_cleanup(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    assert [r.id for r in store.list_runs_awaiting_cleanup()] == [run.id]
    store.mark_task_run_cleaned(run.id)
    assert store.list_runs_awaiting_cleanup() == []
    finished = store.get_task_run(run.id)
    assert finished.cleanup_state == AgentBoardRunCleanupState.DONE
    assert finished.cleaned_at is not None


# A failed attempt hands the row back so the next scan retries it. Without this
# the row stays RUNNING until its lease expires, which is a whole lease of
# nothing happening.
def test_a_failed_attempt_can_be_retried_immediately(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    store.claim_task_run_cleanup(run.id, lease_seconds=180)
    store.release_task_run_cleanup(run.id, state=AgentBoardRunCleanupState.PENDING)
    assert [r.id for r in store.list_runs_awaiting_cleanup()] == [run.id]
    retried = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert retried is not None and retried[0].cleanup_attempts == 2


# A run that is still going cannot have its teardown claimed, whatever the
# cleanup state says: settlement comes first.
def test_non_terminal_runs_cannot_be_claimed(store: AgentBoardStore) -> None:
    project_id, task_id = _new_task(store)
    run = store.create_task_run(task_id, project_id)
    assert store.claim_task_run_cleanup(run.id, lease_seconds=180) is None


# A worker whose lease expired must not overwrite the decision of the process
# that took over: it would mark someone else's in-progress teardown done, or
# reset their claim, and hide a real gap.
def test_a_stale_claim_cannot_mark_the_run_done(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    claimed = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert claimed is not None
    stale_claim = claimed[1]
    with store._sessionmaker() as s:
        from blade_agent.host.db_models import AgentBoardTaskRun as Row

        s.execute(
            sa.update(Row).where(Row.id == run.id)
            .values(cleanup_lease_until="2000-01-01T00:00:00+00:00")
        )
        s.commit()
    successor = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert successor is not None
    assert store.mark_task_run_cleaned(run.id, claim=stale_claim) is False
    # The successor's claim is untouched.
    assert store.get_task_run(run.id).cleanup_state == AgentBoardRunCleanupState.RUNNING
    assert store.mark_task_run_cleaned(run.id, claim=successor[1]) is True


def test_a_stale_claim_cannot_release_the_run(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    claimed = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert claimed is not None
    with store._sessionmaker() as s:
        from blade_agent.host.db_models import AgentBoardTaskRun as Row

        s.execute(
            sa.update(Row).where(Row.id == run.id)
            .values(cleanup_lease_until="2000-01-01T00:00:00+00:00")
        )
        s.commit()
    successor = store.claim_task_run_cleanup(run.id, lease_seconds=180)
    assert successor is not None
    assert store.release_task_run_cleanup(
        run.id, state=AgentBoardRunCleanupState.BLOCKED, claim=claimed[1],
    ) is False
    assert store.get_task_run(run.id).cleanup_state == AgentBoardRunCleanupState.RUNNING


# --- the runner run id, which the fence compares against ------------------


def test_runner_run_id_is_recorded_once(store: AgentBoardStore) -> None:
    run = _terminal_run(store)
    assert store.record_task_run_runner_id(run.id, "run-a") is True
    # A second delivery for the same board run must not overwrite the identity
    # the fence compares against.
    assert store.record_task_run_runner_id(run.id, "run-b") is False
    assert store.get_task_run(run.id).runner_run_id == "run-a"
