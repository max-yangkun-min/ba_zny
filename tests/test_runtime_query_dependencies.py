"""Queries can run with only their actual domain services."""
from dataclasses import FrozenInstanceError
from types import SimpleNamespace
import threading

import pytest

from blade_agent.host.orchestrator.runtime_services import RuntimeQueryConfig, RuntimeQueryServices
from blade_agent.host.sessions.modes import EXECUTING_MODE
from blade_agent.server.deps import _project_title_callbacks
from blade_agent.host.agent_board.store import AgentBoardStore


def query(**kwargs):
    return RuntimeQueryServices(
        config=RuntimeQueryConfig("model", 42, 0.75),
        session_manager=SimpleNamespace(sandbox_skill_root=lambda sid: sid),
        tool_registry=SimpleNamespace(),
        prompt_builder=SimpleNamespace(),
        **kwargs,
    )


def test_query_config_is_a_snapshot_without_an_engine():
    services = query()
    assert services._resolve_max_turns(EXECUTING_MODE) == 42
    assert services.config.default_model == "model"
    assert not hasattr(services, "_llm")
    with pytest.raises(FrozenInstanceError):
        services.config.max_turns = 99


@pytest.mark.asyncio
async def test_context_queries_pass_session_identity_and_offload_reads(tmp_path):
    loop_thread = threading.get_ident()
    seen = []

    def profile(session_id):
        seen.append((session_id, threading.get_ident()))
        return "profile"

    services = query(user_profile_resolver=profile)
    context = services._build_context_services(session_id="actual-session", user_workspace=tmp_path)
    assert await context.user_profile(None) == "profile"
    assert seen[0][0] == "actual-session"
    assert seen[0][1] != loop_thread


@pytest.mark.parametrize("name", ["", "User title"])
def test_project_title_callback_preserves_names_and_uses_cas(tmp_path, name):
    store = AgentBoardStore(tmp_path / ".sessions.db")
    project = store.create("user", name, "", str(tmp_path), "session")
    store.add_session(project.id, "session", "root", "", "app-dev", "")
    callbacks = _project_title_callbacks(store)
    assert callbacks.needs_title("session") is (not name)
    assert callbacks.needs_title("missing") is False
    assert callbacks.update_if_empty("missing", "Generated") is None
    if name:
        assert callbacks.update_if_empty("session", "Generated") is None
        assert store.get_by_session("session").name == name
    else:
        other = AgentBoardStore(tmp_path / ".sessions.db")
        other.update_name_if_matches(project.id, "user", expected_name="", name="User raced")
        assert callbacks.update_if_empty("session", "Generated") is None
        assert store.get_by_session("session").name == "User raced"


def test_project_title_callback_updates_an_empty_name_once(tmp_path):
    store = AgentBoardStore(tmp_path / ".sessions.db")
    project = store.create("user", "", "", str(tmp_path), "session")
    store.add_session(project.id, "session", "root", "", "app-dev", "")
    callback = _project_title_callbacks(store)
    assert callback.update_if_empty("session", "Generated") == (project.id, "Generated")
    assert callback.update_if_empty("session", "Later") is None
