from blade_agent.server.runtime_selection import parse_native_runtime_selection


def test_parse_native_runtime_selection() -> None:
    assert parse_native_runtime_selection("native:dmi_123:rt_codex") == (
        "dmi_123",
        "rt_codex",
    )


def test_parse_native_runtime_selection_rejects_legacy_and_malformed_values() -> None:
    assert parse_native_runtime_selection("sandbox") is None
    assert parse_native_runtime_selection("dmi_123") is None
    assert parse_native_runtime_selection("native:dmi_123") is None
    assert parse_native_runtime_selection("native::rt_codex") is None
