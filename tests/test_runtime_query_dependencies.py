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
        # The name may change after needs_title, including in another worker.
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


@pytest.mark.asyncio
@pytest.mark.parametrize("solution_id,wanted", [("app-dev", True), ("general", False)])
async def test_host_finalization_uses_injected_callbacks_off_thread(monkeypatch, solution_id, wanted):
    from unittest.mock import Mock
    from blade_agent.host.engine import Engine
    from blade_agent.host.project_title import ProjectTitleCallbacks
    from blade_agent.core.runtime.types import LLMRequestConfig
    import blade_agent.host.engine as engine_module

    loop_thread = threading.get_ident()
    calls = []

    def needs_title(session_id):
        calls.append(("lookup", session_id, threading.get_ident()))
        return True

    def update_title(session_id, title):
        calls.append(("update", session_id, threading.get_ident()))
        assert title == "Generated"
        return 1, title

    async def generate(_llm, _conversation, **kwargs):
        assert kwargs.get("needs_project_title", False) is wanted
        return {"project_title": "Generated"}

    monkeypatch.setattr(engine_module, "generate_conversation_followup", generate)
    history = SimpleNamespace(all_entries=lambda: [], entries=lambda: [], append_annotation=Mock())
    engine = Engine.__new__(Engine)
    engine.get_session = lambda sid: SimpleNamespace(intent="Session title", solution_id=solution_id)
    engine._session_manager = SimpleNamespace(history_store=lambda sid: history)
    engine._pending_early_titles = {}
    engine._project_title_callbacks = ProjectTitleCallbacks(needs_title, update_title)
    engine._get_session_llm = lambda *_args: object()
    assert await engine.finalize_pending_session_title("session", {
        "needs_title": False, "llm_config": LLMRequestConfig(model="model"),
    }) is None
    assert [item[0] for item in calls] == (["lookup", "update"] if wanted else [])
    assert all(item[1] == "session" and item[2] != loop_thread for item in calls)
    if wanted:
        assert history.append_annotation.call_args.args[0]["data"]["project_name"] == "Generated"


def test_instruction_runtime_resolves_explicit_session_and_retains_closing_guard(tmp_path):
    from blade_agent.host.engine import Engine
    from blade_agent.host.sessions.index import SessionIndex
    from blade_agent.host.sessions.runtime_index import SessionRuntimeIndex, RuntimeLifecycleError

    sessions = SessionIndex(tmp_path)
    sessions.create("session", "title")
    index = SessionRuntimeIndex(tmp_path)
    index.bind("session", "daemon", daemon_id="desktop")
    seen = []
    bound = SimpleNamespace(run_command=lambda *_args: None)

    def runtime_for_session(session_id):
        seen.append(session_id)
        binding = index.get(session_id)
        if binding is None:
            raise ValueError("Unknown session identity")
        return bound

    engine = Engine.__new__(Engine)
    engine._execution_runtime = SimpleNamespace(runtime_for_session=runtime_for_session)
    services = query(instruction_runtime_resolver=engine._instruction_runtime_for_session)
    assert services._instruction_runtime_resolver("session") is bound
    with pytest.raises(ValueError, match="identity"):
        services._instruction_runtime_resolver("wrong-session")
    index.begin_close("session")
    with pytest.raises(RuntimeLifecycleError, match="关闭"):
        services._instruction_runtime_resolver("session")
    assert seen == ["session", "wrong-session", "session"]
