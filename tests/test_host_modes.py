from __future__ import annotations

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.sessions import JsonlHistoryStore, ModeManager, ModePolicy


class FakeRegistry:
    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(name="bash:exec", display_name="", description="", parameters={}),
            ToolSpec(name="file_ops:Read", display_name="", description="", parameters={}),
            ToolSpec(name="file_ops:Write", display_name="", description="", parameters={}),
            ToolSpec(name="file_ops:Ls", display_name="", description="", parameters={}),
            ToolSpec(name="skill:SearchSkills", display_name="", description="", parameters={}),
            ToolSpec(name="skill:GetSkillContent", display_name="", description="", parameters={}),
            ToolSpec(name="skill:RunSkillTool", display_name="", description="", parameters={}),
            ToolSpec(name="builtin:AskUserQuestion", display_name="", description="", parameters={}),
            ToolSpec(name="ExitPlanMode", display_name="", description="", parameters={}),
        ]


class FakeResolvingRegistry:
    def list_runtime_names(self) -> list[str]:
        return [
            "builtin:AskUserQuestion",
            "builtin:ExitPlanMode",
            "skill:SearchSkills",
        ]

    def resolve_from_llm(self, llm_tool_name: str) -> str | None:
        mapping = {
            "AskUserQuestion": "builtin:AskUserQuestion",
            "ExitPlanMode": "builtin:ExitPlanMode",
        }
        return mapping.get(llm_tool_name)


def test_mode_manager_infers_planning_and_executing(tmp_path):
    store = JsonlHistoryStore(tmp_path / "session")
    manager = ModeManager()

    assert manager.get_mode(store) == "executing"

    store.append({"kind": "planning_enter"})
    assert manager.get_mode(store) == "planning"

    store.append({"kind": "planning_exit", "data": {}})
    assert manager.get_mode(store) == "executing"


def test_mode_manager_default_policies_pause_on_expected_tools() -> None:
    manager = ModeManager()

    planning = manager.get_policy("planning")
    executing = manager.get_policy("executing")

    assert planning.allowed_tools == {
        "builtin:AskUserQuestion",
        "builtin:ExitPlanMode",
        "file_ops:Read",
        "file_ops:Write",
        "file_ops:Ls",
        "file_ops:Grep",
        "skill:SearchSkills",
        "skill:GetSkillContent",
    }
    assert planning.pause_on_tools == {"AskUserQuestion", "ExitPlanMode"}
    assert executing.pause_on_tools == {"AskUserQuestion"}


def test_mode_manager_resolves_policy_to_loop_params() -> None:
    manager = ModeManager(
        policies={
            "custom": ModePolicy(
                allowed_providers={"skill", "builtin"},
                disallowed_tools={"skill:SearchSkills"},
                pause_on_tools={"ExitPlanMode"},
                max_turns=7,
                require_exit_tool=True,
            )
        }
    )

    params = manager.resolve_loop_params(manager.get_policy("custom"), FakeRegistry())

    assert params["allowed_tools"] == {
        "builtin:AskUserQuestion",
        "skill:GetSkillContent",
        "skill:RunSkillTool",
        "ExitPlanMode",
    }
    assert params["pause_on_tools"] == {"ExitPlanMode"}
    assert params["max_turns"] == 7
    assert params["require_exit_tool"] is True


def test_mode_manager_resolves_pause_tools_to_runtime_names() -> None:
    manager = ModeManager()

    params = manager.resolve_loop_params(
        manager.get_policy("planning"),
        FakeResolvingRegistry(),
    )

    assert params["allowed_tools"] == {
        "builtin:AskUserQuestion",
        "builtin:ExitPlanMode",
        "skill:SearchSkills",
    }
    assert params["pause_on_tools"] == {
        "builtin:AskUserQuestion",
        "builtin:ExitPlanMode",
    }
