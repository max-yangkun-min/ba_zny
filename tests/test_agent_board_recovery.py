from __future__ import annotations

import pytest

from blade_agent.host.agent_board.models import AgentBoardTaskRunState
from blade_agent.host.sessions import SessionStatus
from blade_agent.server.routes._agent_board_recovery import (
    TaskRunRecoveryAction,
    TaskRunRecoveryFacts,
    plan_task_run_recovery,
)


@pytest.mark.parametrize(
    ("facts", "expected"),
    [
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.RUNNING,
                has_session=True,
                has_local_background=True,
                runtime_available=False,
                session_status=SessionStatus.RUNNING,
            ),
            TaskRunRecoveryAction.SKIP,
            id="already-running-locally",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.STOPPING,
                has_session=False,
                has_local_background=False,
                runtime_available=False,
                session_status=None,
            ),
            TaskRunRecoveryAction.SETTLE_STOPPED,
            id="stop-before-session",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.STOPPING,
                has_session=True,
                has_local_background=False,
                runtime_available=False,
                session_status=SessionStatus.RUNNING,
            ),
            TaskRunRecoveryAction.STOP_SESSION,
            id="stop-bound-session",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.QUEUED,
                has_session=False,
                has_local_background=False,
                runtime_available=False,
                session_status=None,
            ),
            TaskRunRecoveryAction.DEFER,
            id="queued-runtime-offline",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.QUEUED,
                has_session=False,
                has_local_background=False,
                runtime_available=True,
                session_status=None,
            ),
            TaskRunRecoveryAction.SCHEDULE,
            id="queued-runtime-ready",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.STARTING,
                has_session=False,
                has_local_background=False,
                runtime_available=True,
                session_status=None,
            ),
            TaskRunRecoveryAction.RESET_AND_SCHEDULE,
            id="starting-without-session",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.RUNNING,
                has_session=False,
                has_local_background=False,
                runtime_available=True,
                session_status=None,
            ),
            TaskRunRecoveryAction.SKIP,
            id="malformed-running-without-session",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.RUNNING,
                has_session=True,
                has_local_background=False,
                runtime_available=True,
                session_status=None,
            ),
            TaskRunRecoveryAction.FAIL_MISSING_SESSION,
            id="missing-session-index",
        ),
        *[
            pytest.param(
                TaskRunRecoveryFacts(
                    state=AgentBoardTaskRunState.RUNNING,
                    has_session=True,
                    has_local_background=False,
                    runtime_available=True,
                    session_status=status,
                ),
                TaskRunRecoveryAction.RECONCILE_SESSION,
                id=f"terminal-session-{status.value}",
            )
            for status in (
                SessionStatus.COMPLETED,
                SessionStatus.FAILED,
            )
        ],
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.RUNNING,
                has_session=True,
                has_local_background=False,
                runtime_available=True,
                session_status=SessionStatus.INTERRUPTED,
            ),
            TaskRunRecoveryAction.RESUME,
            id="resume-shutdown-interrupted-session",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.RUNNING,
                has_session=True,
                has_local_background=False,
                runtime_available=True,
                session_status=SessionStatus.RUNNING,
            ),
            TaskRunRecoveryAction.RESUME,
            id="resume-running-session",
        ),
        pytest.param(
            TaskRunRecoveryFacts(
                state=AgentBoardTaskRunState.STARTING,
                has_session=True,
                has_local_background=False,
                runtime_available=True,
                session_status=SessionStatus.CREATED,
            ),
            TaskRunRecoveryAction.RESUME,
            id="resume-starting-session",
        ),
    ],
)
def test_plan_task_run_recovery_matrix(
    facts: TaskRunRecoveryFacts,
    expected: TaskRunRecoveryAction,
) -> None:
    assert plan_task_run_recovery(facts) == expected
