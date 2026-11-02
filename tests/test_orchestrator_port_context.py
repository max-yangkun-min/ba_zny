from types import SimpleNamespace

from blade_agent.host import app_domain
from blade_agent.host.orchestrator.port_context import (
    build_access_origin,
    build_sandbox_port_mappings,
)


class _SessionManager:
    def read_sandbox_ports(self, session_id: str) -> list[dict[str, int]]:
        assert session_id == "session-1"
        return [
            {"container_port": port, "host_port": port} for port in range(21000, 21010)
        ]

    def port_inventory_for_session(self, session_id: str) -> dict[int, dict[str, str]]:
        assert session_id == "session-1"
        return {
            21000: {"state": "assigned", "command": "node vite dev"},
            21001: {"state": "occupied", "command": ""},
        }


def test_sandbox_port_url_uses_current_browser_hostname(
    monkeypatch,
) -> None:
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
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
    assert not first[0].via_gateway
    assert first[0].state == "assigned"
    assert first[0].command == "node vite dev"
    assert first[1].state == "occupied"
    assert first[-1].access_url == "http://box:21009"
    assert second[0].access_host == "factory.example.com"
    assert second[0].access_url == "https://factory.example.com:21000"


def test_daemon_runtime_hides_sandbox_port_block() -> None:
    manager = _SessionManager()
    manager.port_inventory_for_session = lambda _session_id: None  # type: ignore[method-assign]

    ports = build_sandbox_port_mappings(manager, "session-1", None)

    assert ports == ()


def test_sandbox_port_mapping_uses_domain_access_url(monkeypatch) -> None:
    manager = _SessionManager()
    monkeypatch.setenv("BLADE_APP_DOMAIN", "example.com")
    monkeypatch.setattr(
        app_domain,
        "sandbox_port_url",
        lambda port, session_id, **_kwargs: f"https://{port}-{session_id}-test.example.com",
    )

    ports = build_sandbox_port_mappings(
        manager,
        "session-1",
        lambda _session_id: SimpleNamespace(
            scheme="https", host="blade.example.com"
        ),
    )

    assert ports[0].access_url == "https://21000-session-1-test.example.com"
    assert ports[0].via_gateway


def test_sandbox_port_mapping_preserves_registered_preview_path() -> None:
    manager = _SessionManager()
    manager.port_inventory_for_session = lambda _session_id: {
        21000: {
            "state": "assigned",
            "preview_url": "http://{HOST}:21000/docs/需求文档.html?view=compact",
        }
    }

    ports = build_sandbox_port_mappings(
        manager,
        "session-1",
        lambda _session_id: SimpleNamespace(scheme="http", host="browser.example.com"),
    )

    assert (
        ports[0].access_url
        == "http://browser.example.com:21000/docs/需求文档.html?view=compact"
    )


def test_sandbox_port_mapping_uses_current_scheme_for_registered_preview() -> None:
    manager = _SessionManager()
    manager.port_inventory_for_session = lambda _session_id: {
        21000: {
            "state": "assigned",
            "preview_url": "http://{HOST}:21000/docs/index.html",
        }
    }

    ports = build_sandbox_port_mappings(
        manager,
        "session-1",
        lambda _session_id: SimpleNamespace(
            scheme="https", host="browser.example.com"
        ),
    )

    assert ports[0].access_url == "https://browser.example.com:21000/docs/index.html"


def test_access_origin_preserves_request_port() -> None:
    assert (
        build_access_origin(
            SimpleNamespace(
                scheme="https",
                host="agent.example.com",
                port=8443,
            )
        )
        == "https://agent.example.com:8443"
    )


def test_old_registered_preview_rewrites_to_cross_node_gateway(monkeypatch):
    monkeypatch.delenv('BLADE_APP_DOMAIN', raising=False)
    monkeypatch.setenv('BLADE_SANDBOX_CLUSTER_URL', 'http://os.internal')
    monkeypatch.setenv('BLADE_PUBLIC_API_URL', 'https://agent.example.com')
    manager = _SessionManager()
    manager.port_inventory_for_session = lambda _: {21000: {'state': 'assigned', 'preview_url': 'http://{HOST}:21000/docs/index.html?q=1'}}
    ports = build_sandbox_port_mappings(manager, 'session-1', None)
    assert ports[0].access_url == 'https://agent.example.com:21000/docs/index.html?q=1'
    assert ports[0].via_gateway


def test_box_port_context_uses_browser_origin_without_public_config(monkeypatch):
    from blade_agent.host import service_endpoints
    monkeypatch.delenv("BLADE_APP_DOMAIN", raising=False)
    monkeypatch.delenv("BLADE_PUBLIC_API_URL", raising=False)
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "bss:19090")
    monkeypatch.setattr(service_endpoints, "public_service_url", lambda _name: None)
    manager = _SessionManager()
    manager.port_inventory_for_session = lambda _: {
        21000: {"state": "assigned", "preview_url": "/proxy/session-1/21000/docs/index.html?q=1"}
    }
    ports = build_sandbox_port_mappings(manager, "session-1", lambda _: SimpleNamespace(scheme="http", host="localhost", port=8020))
    assert ports[0].access_url == "http://localhost:21000/docs/index.html?q=1"
    assert ports[0].via_gateway
    assert ports[1].access_url == "http://localhost:21001/"
