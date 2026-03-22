from blade_agent.tui.event_bridge import AGENT_COLORS, LoopColorMap


def test_root_loop_names_return_none() -> None:
    color_map = LoopColorMap()

    assert color_map.get("root") is None
    assert color_map.get("agent") is None
    assert color_map.get("") is None


def test_new_non_root_loop_name_gets_a_color() -> None:
    color_map = LoopColorMap()

    assert color_map.get("worker-1") == AGENT_COLORS[0]


def test_same_loop_name_returns_same_color() -> None:
    color_map = LoopColorMap()

    first = color_map.get("worker-1")
    second = color_map.get("worker-1")

    assert first == second


def test_different_loop_names_return_different_colors() -> None:
    color_map = LoopColorMap()

    first = color_map.get("worker-1")
    second = color_map.get("worker-2")

    assert first != second


def test_colors_cycle_after_more_than_eight_non_root_loop_names() -> None:
    color_map = LoopColorMap()

    assigned = [color_map.get(f"worker-{idx}") for idx in range(1, 10)]

    assert assigned[:8] == AGENT_COLORS
    assert assigned[8] == AGENT_COLORS[0]
