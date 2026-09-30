"""The retained RunSpec query applies Engine's configured default turn limit."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine


@pytest.mark.asyncio
async def test_chat_orchestrator_uses_default_max_turns_for_default_mode_value(monkeypatch, tmp_path):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "intent", user_id="alice")
    engine = make_context_engine(tmp_path, manager)
    engine._config.max_turns = 42
    monkeypatch.setattr(deps, "get_session_runtime_index", lambda: SimpleNamespace(get=lambda _: None))
    lookup = internal_runner.RunLookup(session_id="s1", user_id="alice", input=internal_runner.ChatInput(message="hello"))
    spec = await asyncio.to_thread(internal_runner._run_spec, engine, lookup)
    assert manager.mode_manager.get_spec("executing").max_turns == 300
    assert engine.runtime_services._resolve_max_turns(manager.mode_manager.get_spec("executing")) == 42
    assert spec["max_turns"] == 42
