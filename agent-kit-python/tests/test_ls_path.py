"""blade-agent-kit client helpers."""

from blade_agent_kit.client import _encode_ls_path


def test_encode_ls_path_root_dot() -> None:
    assert _encode_ls_path(".") == "%2E"
    assert _encode_ls_path("") == "%2E"


def test_encode_ls_path_nested() -> None:
    assert _encode_ls_path("workspace/foo") == "workspace%2Ffoo"
