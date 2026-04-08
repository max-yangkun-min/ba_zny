from __future__ import annotations

from blade_agent.tui.widgets.messages import _render_mode_change


def test_projection_turn_widget_renders_planning_mode_change() -> None:
    assert _render_mode_change({"from": "executing", "to": "planning"}) == "--- 进入规划模式 ---"


def test_projection_turn_widget_renders_planning_exit_mode_change() -> None:
    assert _render_mode_change({"from": "planning", "to": "executing"}) == "--- 规划完成 ---"


def test_projection_turn_widget_renders_generic_mode_change() -> None:
    assert (
        _render_mode_change({"from": "executing", "to": "research"})
        == "--- 模式切换：executing -> research ---"
    )
