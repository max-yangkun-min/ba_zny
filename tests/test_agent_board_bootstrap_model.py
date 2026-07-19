"""Agent Board must share the Engine's new-session model resolver."""

from __future__ import annotations

from types import SimpleNamespace

from blade_agent.server.routes import _agent_board_bootstrap as bootstrap


def test_bootstrap_uses_engine_default_model_resolver(monkeypatch) -> None:
    engine = SimpleNamespace(resolve_default_model=lambda user_id: f"resolved/{user_id}")
    monkeypatch.setattr(bootstrap, "get_engine", lambda: engine)

    assert bootstrap.resolve_bootstrap_model("u1") == "resolved/u1"
