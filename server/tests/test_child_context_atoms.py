"""The child query freezes domain atoms; Go owns publish/retain/remove."""
from types import SimpleNamespace

import pytest

from blade_agent.host.prompting.context_projector import ContextProjector
from blade_agent.host.prompting.types import (
    Absent, AssembledContext, ContextSource, ContextValue, Present, Unavailable,
)
from blade_agent.server.routes import internal_runner


@pytest.mark.asyncio
@pytest.mark.parametrize("empty", [False, True])
async def test_child_spec_returns_frozen_three_state_atoms(monkeypatch, tmp_path, empty):
    source = ContextSource(kind="test", form="diff", key="child")
    value = ContextValue(content="complete child value", source=source, display={"title": "Child"})
    atoms = () if empty else (
        AssembledContext("present", 1, Present(value), update_format="diff", injection_policy="once"),
        AssembledContext("absent", 2, Absent()),
        AssembledContext("unavailable", 3, Unavailable("timeout"), retained_value=value),
    )
    mode = SimpleNamespace(tool_filter=None)
    manager = SimpleNamespace(get_mode=lambda _: "executing", mode_manager=SimpleNamespace(get_spec=lambda _: mode))
    runtime = SimpleNamespace(
        _tool_registry=None, _build_prompt=lambda **_: "prompt snapshot",
        _workspace_context=lambda _: SimpleNamespace(host_path=tmp_path),
        _builtin_skills_resolver=None, _builtin_skills=(),
    )
    engine = SimpleNamespace(session_manager=manager, runtime_services=runtime, get_session_solution=lambda _: None)
    registry = SimpleNamespace(to_llm_schema=lambda: [], list_tools=lambda: [])
    monkeypatch.setattr(internal_runner, "_owned_session", lambda *_: SimpleNamespace(disable_tools=()))
    monkeypatch.setattr(internal_runner, "build_mode_tool_registry", lambda *_args, **_kwargs: registry)
    monkeypatch.setattr(internal_runner, "install_mcp_snapshot", lambda *_args, **_kwargs: None)
    def forbidden_project(*_args, **_kwargs):
        raise AssertionError("Python must not decide child Context records")
    monkeypatch.setattr(ContextProjector, "project", forbidden_project)
    async def assemble(*_args, **_kwargs):
        return SimpleNamespace(system_prompt="child system", contexts=atoms), None
    monkeypatch.setattr(internal_runner, "_assemble_context", assemble)
    result = await internal_runner.get_child_spec(
        internal_runner.ChildSpecLookup(session_id="session", user_id="user", loop_name="agent:test", prompt="task"),
        engine=engine,
    )
    assert result["context_loop_name"] == "agent:test"
    assert "context_records" not in result and "context_messages" not in result
    frozen = result["context_atoms"]
    assert frozen == [internal_runner._serialize_atom(item) for item in atoms]
    if empty:
        assert frozen == []
    else:
        assert [item["status"] for item in frozen] == ["present", "absent", "unavailable"]
        assert frozen[0]["value"]["content"] == "complete child value"
        assert frozen[2]["retained_value"]["content"] == "complete child value"
        source.data["mutated"] = True
        assert "mutated" not in frozen[0]["value"]["source"]["data"]
