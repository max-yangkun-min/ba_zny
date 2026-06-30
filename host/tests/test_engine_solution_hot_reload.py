from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from blade_agent.host.engine import Engine
from blade_agent.host.solutions import SolutionRegistry


class _Registry:
    def __init__(self, marker: str) -> None:
        self.marker = marker


def test_engine_reload_solution_registry_updates_chat(monkeypatch) -> None:
    calls: list[str] = []

    def scan_builtin(*, skill_registry, extra_roots=()):
        calls.append(skill_registry)
        return _Registry(f"registry-{len(calls)}")

    monkeypatch.setattr(SolutionRegistry, "scan_builtin", scan_builtin)
    engine = object.__new__(Engine)
    engine._skill_registry = "skills"
    engine._user_solutions_root = Path("solutions")
    engine._solution_registry = _Registry("old")
    engine._solution_registry_generation = 0
    engine._chat_orchestrator = SimpleNamespace(_solution_registry=engine._solution_registry)

    first = engine.reload_solution_registry()
    second = engine.reload_solution_registry()

    assert first.marker == "registry-1"
    assert second.marker == "registry-2"
    assert engine._solution_registry is second
    assert engine._chat_orchestrator._solution_registry is second
    assert engine._solution_registry_generation == 2
    assert calls == ["skills", "skills"]
