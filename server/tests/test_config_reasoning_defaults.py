from blade_agent.server.routes.config import _default_reasoning_level


def test_unconfigured_reasoning_defaults_to_medium() -> None:
    assert _default_reasoning_level(["minimal", "low", "medium", "high"]) == "medium"


def test_unconfigured_reasoning_uses_nearest_supported_level() -> None:
    assert _default_reasoning_level(["minimal", "low", "high"]) == "high"
    assert _default_reasoning_level(["minimal", "low"]) == "low"


def test_unconfigured_reasoning_without_levels_is_empty() -> None:
    assert _default_reasoning_level([]) == ""
