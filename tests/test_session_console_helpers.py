from blade_agent.host.sessions import SessionStatus
from blade_agent.server.routes.sessions_helpers import derive_run_state


def test_derive_run_state_maps_live_and_stale_running_sessions() -> None:
    assert derive_run_state(SessionStatus.RUNNING, is_live=True) == "live"
    assert derive_run_state(SessionStatus.CREATED, is_live=False) == "stale"


def test_derive_run_state_maps_terminal_and_waiting_statuses() -> None:
    assert derive_run_state(SessionStatus.INTERRUPTED, is_live=False) == "interrupted"
    assert derive_run_state(SessionStatus.WAITING_FOR_INPUT, is_live=False) == "waiting"
    assert derive_run_state(SessionStatus.COMPLETED, is_live=False) == "completed"
    assert derive_run_state(SessionStatus.FAILED, is_live=False) == "failed"
