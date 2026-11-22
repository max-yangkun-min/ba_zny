"""The authoritative RunSpec query synchronizes resources before freezing a run."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from blade_agent.host.sessions import SessionManager
from blade_agent.server import deps
from blade_agent.server.routes import internal_runner
from blade_agent.server.runner_dispatch import ChatInput
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine, bind_query_sandbox


@pytest.fixture
def query_engine(tmp_path, monkeypatch, offline_model_metadata):
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "task", user_id="alice")
    engine = make_context_engine(tmp_path, manager)
    bind_query_sandbox(engine, monkeypatch)
    engine._resources._go_plugins = SimpleNamespace(installed=AsyncMock(), package=AsyncMock())
    monkeypatch.setattr(deps, "_api_key_store", None)
    return engine


def _lookup(*, resume=False):
    return internal_runner.RunLookup(
        session_id="s1", user_id="alice", resume=resume,
        registry_token="request-scoped-fixture-token", input=ChatInput(message="hello"),
    )


@pytest.mark.asyncio
async def test_replay_prepares_tools_without_model_access(query_engine, monkeypatch):
    engine = query_engine
    engine.session_manager.update_replay_state("s1", {"status": "replay"})

    def unavailable_model(*args, **kwargs):
        raise AssertionError("tool-only replay must not resolve a model profile")

    monkeypatch.setattr(engine._resources.sync, "ensure", lambda _sid: pytest.fail("replay triggered resource sync"))
    monkeypatch.setattr(internal_runner, "resolve_user_model_profile", unavailable_model)
    lookup = internal_runner.PrepareLookup.model_validate(_lookup().model_dump(exclude_unset=True))
    lookup.input = lookup.input.model_copy(update={"start_reason": "replay"})
    prepared = await internal_runner.prepare_run(lookup, None, engine)
    assert prepared["spec"]["tools"]
    assert prepared["spec"]["provider"] is None
    assert set(prepared["credential"]) == {"blade_api_token"}
    assert "atoms" not in prepared


@pytest.mark.asyncio
async def test_prepare_only_schedules_plugins_for_fresh_runs(query_engine, monkeypatch):
    scheduled = []
    monkeypatch.setattr(query_engine._resources.sync, "ensure", scheduled.append)
    for reason, resume in [("user", False), ("user", True), ("manual-compaction", False)]:
        lookup = internal_runner.PrepareLookup.model_validate(_lookup(resume=resume).model_dump(exclude_unset=True))
        lookup.input = lookup.input.model_copy(update={"start_reason": reason})
        prepared = await internal_runner.prepare_run(lookup, None, query_engine)
        assert "configs" not in prepared
    assert scheduled == ["s1"]


@pytest.mark.asyncio
async def test_shared_home_instruction_changes_are_visible_on_each_prepare(query_engine, monkeypatch):
    from tests._helpers.latency import bind_shared_instruction_home
    engine = query_engine
    home = bind_shared_instruction_home(engine, monkeypatch, "s1", "alice")
    monkeypatch.setattr(engine._resources.sync, "ensure", lambda _sid: None)
    path = home / ".agents" / "AGENTS.md"
    lookup = internal_runner.PrepareLookup.model_validate(_lookup().model_dump(exclude_unset=True))
    for text in ("Shared instruction before", "Shared instruction after"):
        path.write_text(text, encoding="utf-8")
        result = await internal_runner.prepare_run(lookup, None, engine)
        atom = next(item for item in result["atoms"] if item["name"] == "agent-instructions-home")
        assert atom["status"] == "present"
        assert text in atom["value"]["content"]
