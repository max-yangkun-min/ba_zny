"""blade-agent-kit client helpers."""

from blade_agent_kit.client import BladeAgentClient, _encode_ls_path


def test_encode_ls_path_root_dot() -> None:
    assert _encode_ls_path(".") == "%2E"
    assert _encode_ls_path("") == "%2E"


def test_encode_ls_path_nested() -> None:
    assert _encode_ls_path("workspace/foo") == "workspace%2Ffoo"


def test_client_has_get_checkpoints() -> None:
    assert hasattr(BladeAgentClient, "get_checkpoints")
