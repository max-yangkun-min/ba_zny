from __future__ import annotations

from blade_agent.host.sessions import JsonlHistoryStore, ModeId, ModeManager


def test_mode_manager_infers_planning_and_executing(tmp_path):
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    manager = ModeManager()

    assert manager.get_mode(store) == "executing"

    store.append({"kind": "planning_enter"})
    assert manager.get_mode(store) == "planning"

    store.append({"kind": "planning_exit", "data": {}})
    assert manager.get_mode(store) == "executing"


def test_mode_manager_prefers_latest_mode_change_in_mixed_history(tmp_path) -> None:
    store = JsonlHistoryStore(tmp_path / "session", local_writes=True)
    manager = ModeManager()

    store.append({"kind": "planning_enter"})
    store.append({"kind": "mode_change", "data": {"from": "planning", "to": "executing"}})
    store.append({"kind": "planning_enter"})

    assert manager.get_mode(store) == "planning"


def test_mode_manager_returns_planning_spec() -> None:
    manager = ModeManager()
    planning = manager.get_spec(ModeId.PLANNING)

    assert planning.id == ModeId.PLANNING
    assert planning.tool_filter.include_names == {
        "builtin:AskUserQuestion",
        "builtin:ExitPlanMode",
        "file_ops:Read",
        "file_ops:Write",
        "file_ops:Ls",
        "file_ops:Grep",
        "skill:ReadSkill",
        "bash:Bash",
    }
    assert planning.pause_on_tools == {
        "builtin:AskUserQuestion",
        "builtin:ExitPlanMode",
    }
    assert planning.max_turns == 300


def test_mode_manager_returns_executing_spec() -> None:
    manager = ModeManager()
    executing = manager.get_spec("executing")

    assert executing.id == ModeId.EXECUTING
    assert executing.tool_filter.include_names is None
    assert executing.pause_on_tools == {"builtin:AskUserQuestion"}
    assert executing.max_turns == 300
