"""Admission previews must preserve state until the runner owns the run."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from blade_agent.host._engine_helpers import EngineHelperMixin
from blade_agent.host.orchestrator.start_transition import build_mode_transition
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.server.runner_start_transition import (
    commit_start_files,
    preview_start_transition,
)


@pytest.fixture
def transition_engine(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    history = JsonlHistoryStore(tmp_path, local_writes=True)
    history.append({"id": "old-answer", "kind": "message", "message": {"role": "assistant", "content": "old"}})
    index = SimpleNamespace(update_status=Mock())
    engine = SimpleNamespace(
        session_manager=SimpleNamespace(
            history_store=lambda sid: history,
            get_mode=lambda sid, **kwargs: "planning",
            sandbox_workspace_for_session=lambda sid: workspace,
            index=index,
        ),
        _build_plan_summary=EngineHelperMixin._build_plan_summary,
    )
    return engine, history, workspace


def test_mode_and_whatif_preview_is_read_only_and_keeps_order(transition_engine):
    engine, history, workspace = transition_engine
    (workspace / "PLAN.yaml").write_text("title: Test\nobjective: Ship safely\n", encoding="utf-8")
    (workspace / "step2_results").mkdir()
    before = history.all_entries()
    transition = preview_start_transition(
        engine, "s", "executing",
        {"from_step": 2, "deprecate_entry_ids": ["old-answer", "missing"]},
    )
    assert transition["branch_tip"] == history.active_branch
    assert transition["from_mode"] == "planning"
    assert transition["to_mode"] == "executing"
    assert [record["kind"] for record in transition["records"]] == [
        "plan_status", "planning_summary", "mode_change", "mark_deprecated",
    ]
    assert "Ship safely" in transition["plan_summary"]
    assert transition["records"][-1]["entry_ids"] == ["old-answer"]
    assert history.all_entries() == before
    assert history.deprecated_ids() == frozenset()
    assert (workspace / "step2_results").is_dir()
    engine.session_manager.index.update_status.assert_not_called()


def test_file_commit_reuses_whatif_boundaries_without_writing_history(transition_engine):
    engine, history, workspace = transition_engine
    for name in ("step1_keep", "step2_results", "step3-results", "notes"):
        (workspace / name).mkdir()
    before = history.all_entries()
    result = commit_start_files(engine, "s", {"from_step": 2})
    assert result == {"changed": True, "renamed_count": 2}
    assert (workspace / "step1_keep").is_dir()
    assert (workspace / "notes").is_dir()
    assert not (workspace / "step2_results").exists()
    assert len(list(workspace.glob("step2_results.deprecated_*"))) == 1
    assert len(list(workspace.glob("step3-results.deprecated_*"))) == 1
    assert history.all_entries() == before
    engine.session_manager.index.update_status.assert_not_called()


@pytest.mark.parametrize("from_mode,to_mode,kinds", [
    ("executing", "executing", []),
    ("executing", "planning", ["mode_change"]),
    ("planning", "executing", ["plan_status", "planning_summary", "mode_change"]),
])
def test_shared_mode_record_builder(from_mode, to_mode, kinds):
    result = build_mode_transition(from_mode, to_mode)
    assert [record["kind"] for record in result["records"]] == kinds


def test_invalid_whatif_preview_and_commit_leave_state_untouched(transition_engine):
    engine, history, workspace = transition_engine
    before = history.all_entries()
    for operation in (
        lambda: preview_start_transition(engine, "s", whatif={"from_step": 0}),
        lambda: commit_start_files(engine, "s", {"from_step": 0}),
    ):
        with pytest.raises(ValueError, match="positive"):
            operation()
    assert history.all_entries() == before
    assert list(workspace.iterdir()) == []


def test_preview_honors_explicit_inactive_branch(transition_engine):
    engine, history, _workspace = transition_engine
    history.append({"id": "other-branch", "kind": "message", "message": {"role": "user", "content": "other"}})
    resolve_mode = Mock(return_value="executing")
    engine.session_manager.get_mode = resolve_mode
    result = preview_start_transition(engine, "s", "planning", branch_tip="old-answer")
    assert history.active_branch == "other-branch"
    assert result["branch_tip"] == "old-answer"
    resolve_mode.assert_called_once_with("s", branch_tip="old-answer")
    assert result["records"] == [{"kind": "mode_change", "loop_name": "root", "data": {"from": "executing", "to": "planning"}}]


@pytest.mark.asyncio
async def test_internal_transition_routes_keep_owner_scope_and_protocol_paths(transition_engine):
    from fastapi import HTTPException
    from blade_agent.server.routes import internal_runner
    from blade_agent.server.runner_dispatch import ChatInput

    engine, history, workspace = transition_engine
    engine.get_session = lambda sid: SimpleNamespace(user_id="owner") if sid == "s" else None
    lookup = internal_runner.RunLookup(
        session_id="s", user_id="owner",
        input=ChatInput(mode_override="executing", branch_tip="old-answer", whatif={"from_step": 2}),
    )
    paths = {route.path for route in internal_runner.router.routes}
    assert "/internal/runner/start-transition-preview" in paths
    assert "/internal/runner/start-transition-files" in paths
    before = history.all_entries()
    preview = await internal_runner.preview_start_transition(lookup, engine=engine)
    assert preview["branch_tip"] == "old-answer"
    assert preview["to_mode"] == "executing"
    assert history.all_entries() == before
    (workspace / "step2_results").mkdir()
    intruder = lookup.model_copy(update={"user_id": "intruder"})
    for endpoint in (internal_runner.preview_start_transition, internal_runner.commit_start_transition_files):
        with pytest.raises(HTTPException) as error:
            await endpoint(intruder, engine=engine)
        assert error.value.status_code == 404
    assert (workspace / "step2_results").is_dir()
    result = await internal_runner.commit_start_transition_files(lookup, engine=engine)
    assert result == {"changed": True, "renamed_count": 1}
    assert history.all_entries() == before
