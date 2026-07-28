"""Pure recovery decisions for durable Agent Board task runs."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from blade_agent.host.agent_board.models import AgentBoardTaskRunState
from blade_agent.host.sessions import SessionStatus


class TaskRunRecoveryAction(StrEnum):
    SKIP = "skip"
    DEFER = "defer"
    SCHEDULE = "schedule"
    RESET_AND_SCHEDULE = "reset_and_schedule"
    RESUME = "resume"
    RECONCILE_SESSION = "reconcile_session"
    FAIL_MISSING_SESSION = "fail_missing_session"
    STOP_SESSION = "stop_session"
    SETTLE_STOPPED = "settle_stopped"


@dataclass(frozen=True, slots=True)
class TaskRunRecoveryFacts:
    state: AgentBoardTaskRunState
    has_session: bool
    has_local_background: bool
    daemon_matches: bool
    runtime_available: bool
    session_status: SessionStatus | None


def plan_task_run_recovery(
    facts: TaskRunRecoveryFacts,
) -> TaskRunRecoveryAction:
    """Choose exactly one recovery action from persisted and local facts."""
    if not facts.daemon_matches:
        return TaskRunRecoveryAction.SKIP
    if (
        facts.state
        in {
            AgentBoardTaskRunState.STARTING,
            AgentBoardTaskRunState.RUNNING,
        }
        and facts.has_session
        and facts.has_local_background
    ):
        return TaskRunRecoveryAction.SKIP
    if facts.state == AgentBoardTaskRunState.STOPPING:
        return (
            TaskRunRecoveryAction.STOP_SESSION
            if facts.has_session
            else TaskRunRecoveryAction.SETTLE_STOPPED
        )
    if not facts.runtime_available:
        return TaskRunRecoveryAction.DEFER
    if facts.state == AgentBoardTaskRunState.QUEUED:
        return TaskRunRecoveryAction.SCHEDULE
    if (
        facts.state == AgentBoardTaskRunState.STARTING
        and not facts.has_session
    ):
        return TaskRunRecoveryAction.RESET_AND_SCHEDULE
    if not facts.has_session:
        return TaskRunRecoveryAction.SKIP
    if facts.session_status is None:
        return TaskRunRecoveryAction.FAIL_MISSING_SESSION
    if facts.session_status in {
        SessionStatus.COMPLETED,
        SessionStatus.FAILED,
    }:
        return TaskRunRecoveryAction.RECONCILE_SESSION
    return TaskRunRecoveryAction.RESUME
