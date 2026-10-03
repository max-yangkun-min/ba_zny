"""The retained tool policy is frozen into each submitted run spec."""
from __future__ import annotations

import importlib
from types import SimpleNamespace

import pytest

from blade_agent.host.sessions import SessionManager
from blade_agent.host.tool_host import bash
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.parametrize("enabled", [False, True])
def test_run_spec_freezes_existing_mkdir_policy(tmp_path, monkeypatch, enabled):
    manager = SessionManager(tmp_path / "workspace")
    bind_offline_history(manager)
    manager.create_session("policy01", "policy fixture", user_id="u")
    engine = make_context_engine(tmp_path, manager)
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    monkeypatch.setattr(bash, "_ENFORCE_NO_SPACE_PATHS", enabled)
    lookup = internal_runner.RunLookup(session_id="policy01", user_id="u", input=internal_runner.ChatInput(message="fixture input"))
    spec = internal_runner._run_spec(engine, lookup)
    assert spec["enforce_no_space_paths"] is enabled
    monkeypatch.setattr(bash, "_ENFORCE_NO_SPACE_PATHS", not enabled)
    assert spec["enforce_no_space_paths"] is enabled
    assert internal_runner._run_spec(engine, lookup)["enforce_no_space_paths"] is not enabled


@pytest.mark.parametrize("raw,enabled", [(None, True), ("0", False), ("false", False), ("NO", False), ("off", False), ("1", True), (" false ", True)])
def test_mkdir_policy_keeps_existing_environment_defaults(monkeypatch, raw, enabled):
    with monkeypatch.context() as scoped:
        if raw is None:
            scoped.delenv("BLADE_ENFORCE_NO_SPACE_PATHS", raising=False)
        else:
            scoped.setenv("BLADE_ENFORCE_NO_SPACE_PATHS", raw)
        importlib.reload(bash)
        assert bash.enforce_no_space_paths() is enabled
    importlib.reload(bash)
