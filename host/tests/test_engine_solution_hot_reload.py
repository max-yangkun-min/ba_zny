from __future__ import annotations

import pytest

from blade_agent.host.prompting.types import Present
from blade_agent.host.sessions import MODES, ModeId, SessionManager
from blade_agent.host.solutions import SolutionRegistry
from tests._helpers.history import bind_offline_history
from tests._helpers.replay import make_context_engine


@pytest.mark.asyncio
async def test_engine_reload_solution_registry_updates_chat(monkeypatch, tmp_path) -> None:
    """A retained query builds new solution instructions after each real reload.

    RuntimeQueryServices receives the current resolved Solution per query; it
    does not keep a mutable pointer to a retired Python chat orchestrator.
    """
    manager = SessionManager(tmp_path / "workspace", default_model="test-model")
    bind_offline_history(manager)
    manager.create_session("s1", "intent", user_id="alice", memory_enabled=False)
    engine = make_context_engine(tmp_path, manager)
    query = engine.runtime_services
    generation = engine._solution_registry_generation
    root = tmp_path / "solutions"
    role = root / "hot" / "roles" / "default"
    role.mkdir(parents=True)
    (root / "hot" / "solution.yaml").write_text(
        "id: hot\nname: Hot reload\nmanifest_version: 3\nversion: 0.1.0\n"
        "layout_type: default\nroles:\n  - default\n", encoding="utf-8",
    )
    (role / "role.yaml").write_text("id: default\nname: Default\nversion: 0.1.0\n", encoding="utf-8")
    prompt_path = role / "AGENTS.md.j2"
    calls = []

    def scan_builtin(*, skill_registry):
        calls.append(skill_registry)
        registry = SolutionRegistry()
        registry.scan(root, skill_registry=skill_registry)
        assert registry.list_invalid() == {}
        return registry

    monkeypatch.setattr(SolutionRegistry, "scan_builtin", scan_builtin)
    registries = []
    for version in ("VERSION ONE", "VERSION TWO"):
        prompt_path.write_text(version, encoding="utf-8")
        current = engine.reload_solution_registry()
        registries.append(current)
        assert engine.solution_registry is current
        prompt = query._build_prompt(
            message="show current rules", template=None,
            solution=engine.solution_registry.get("hot"), biz_role_id="default",
            session_id="s1", mode=MODES[ModeId.EXECUTING], session_user_id="alice",
            session_dir=manager.sandbox_workspace_for_session("s1"), tools=[],
        )
        assembled = await query._complete_prompt_assembly(prompt)
        rendered = "\n".join(str(item.result.value.content) for item in assembled.contexts
                             if isinstance(item.result, Present))
        assert version in rendered
        if version == "VERSION TWO":
            assert "VERSION ONE" not in rendered
    assert registries[0] is not registries[1]
    assert engine._solution_registry_generation == generation + 2
    assert calls == [engine._skill_registry, engine._skill_registry]
    assert not hasattr(engine, "_chat_orchestrator")
