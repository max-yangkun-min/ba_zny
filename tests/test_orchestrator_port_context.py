from types import SimpleNamespace

from blade_agent.host.orchestrator.port_context import build_sandbox_port_mappings


class _SessionManager:
    def read_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        assert session_id == "session-1"
        return [
            {"container_port": port, "host_port": port} for port in range(21000, 21010)
        ]

    def port_inventory_for_session(self, session_id: str) -> dict[int, dict[str, str]]:
        assert session_id == "session-1"
        return {
            21000: {
                "state": "assigned",
                "service": "frontend",
                "env_var": "BLADE_FRONTEND_PORT",
            },
            21001: {"state": "occupied", "service": "", "env_var": ""},
        }


def test_sandbox_port_url_uses_current_browser_hostname() -> None:
    manager = _SessionManager()

    first = build_sandbox_port_mappings(
        manager,
        "session-1",
        lambda _session_id: SimpleNamespace(scheme="http", host="box"),
    )
    second = build_sandbox_port_mappings(
        manager,
        "session-1",
        lambda _session_id: SimpleNamespace(scheme="https", host="factory.example.com"),
    )

    assert len(first) == 10
    assert first[0].access_host == "box"
    assert first[0].access_url == "http://box:21000"
    assert first[0].state == "assigned"
    assert first[0].service == "frontend"
    assert first[0].env_var == "BLADE_FRONTEND_PORT"
    assert first[1].state == "occupied"
    assert first[-1].access_url == "http://box:21009"
    assert second[0].access_host == "factory.example.com"
    assert second[0].access_url == "https://factory.example.com:21000"


def test_daemon_runtime_hides_sandbox_port_block() -> None:
    manager = _SessionManager()
    manager.port_inventory_for_session = lambda _session_id: None  # type: ignore[method-assign]

    ports = build_sandbox_port_mappings(manager, "session-1", None)

    assert ports == ()
