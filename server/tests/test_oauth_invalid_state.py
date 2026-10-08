from blade_agent.server.app import _is_invalid_oauth_state_detail


def test_invalid_oauth_state_variants_are_recognized() -> None:
    assert _is_invalid_oauth_state_detail("Invalid state")
    assert _is_invalid_oauth_state_detail("invalid_state")
    assert _is_invalid_oauth_state_detail("Invalid state: expired")


def test_unrelated_errors_are_not_rewritten() -> None:
    assert not _is_invalid_oauth_state_detail("invalid_grant")
    assert not _is_invalid_oauth_state_detail("Unauthorized")
