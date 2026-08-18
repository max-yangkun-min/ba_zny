from __future__ import annotations

import json
from pathlib import Path

import pytest

import blade_agent.host.service_endpoints as endpoints_module
from blade_agent.host.service_endpoints import (
    PublicEndpointsError,
    ServiceNotConfigured,
    internal_service_urls,
    load_public_endpoints,
    optional_service_url,
    public_service_url,
    public_service_urls,
    service_url,
    validate_public_endpoints,
    validate_service_endpoints_at_startup,
)


def _clear_endpoint_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "BLADE_ENV",
        "BLADE_SERVICE_OS_URL",
        "BLADE_SERVICE_HUB_URL",
        "BLADE_SERVICE_AGENT_URL",
        "BLADE_SERVICE_OAUTH_URL",
        "BLADE_SERVICE_LLM_GATEWAY_URL",
        "BLADE_SERVICE_GITEA_URL",
        "BLADE_SERVICE_TILE_URL",
        "BLADE_OS_BASE_URL",
        "BLADE_HUB_URL",
        "SKILL_REGISTRY_URL",
        "BLADE_OAUTH_URL",
        "BLADE_PUBLIC_API_URL",
    ):
        monkeypatch.delenv(name, raising=False)


def test_internal_service_url_only_accepts_new_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    monkeypatch.setenv("BLADE_HUB_URL", "http://legacy-hub:8010/")
    assert optional_service_url("hub") is None
    with pytest.raises(ServiceNotConfigured, match="hub"):
        service_url("hub")

    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "http://new-hub:8010/")
    monkeypatch.setenv("BLADE_SERVICE_TILE_URL", "http://tile:8030/")
    assert service_url("hub") == "http://new-hub:8010"
    assert internal_service_urls() == {
        "hub": "http://new-hub:8010",
        "tile": "http://tile:8030",
    }

    with pytest.raises(ServiceNotConfigured, match="gitea"):
        service_url("gitea")

    monkeypatch.setenv("BLADE_SERVICE_GITEA_URL", "file:///tmp/gitea")
    with pytest.raises(PublicEndpointsError, match="完整的 HTTP"):
        service_url("gitea")


def test_public_endpoints_file_preserves_base_paths_and_shared_fields(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    path = tmp_path / "endpoints.json"
    path.write_text(
        json.dumps(
            {
                "services": {
                    "hub": "https://example.com/hub/",
                    "agent": "https://agent.example.com",
                    "futureService": "https://future.example.com",
                },
                "futureField": {"enabled": True},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", path)

    assert load_public_endpoints() == {
        "services": {
            "hub": "https://example.com/hub",
            "agent": "https://agent.example.com",
            "futureService": "https://future.example.com",
        },
        "futureField": {"enabled": True},
    }
    assert public_service_url("agent") == "https://agent.example.com"
    assert public_service_urls() == {
        "hub": "https://example.com/hub",
        "agent": "https://agent.example.com",
    }

    with pytest.raises(PublicEndpointsError, match="缺少 services"):
        validate_public_endpoints({"futureField": {}})
    with pytest.raises(PublicEndpointsError, match="query"):
        validate_public_endpoints({"services": {"hub": "https://hub.example.com?a=1"}})
    with pytest.raises(PublicEndpointsError, match="有效的 HTTP"):
        validate_public_endpoints({"services": {"hub": "https://hub.example.com:bad"}})
    with pytest.raises(PublicEndpointsError, match="有效的 HTTP"):
        validate_public_endpoints(
            {"services": {"hub": "https://hub.example.com:70000"}}
        )
    with pytest.raises(PublicEndpointsError, match="账号信息"):
        validate_public_endpoints(
            {"services": {"hub": "https://user:pass@hub.example.com"}}
        )
    with pytest.raises(PublicEndpointsError, match="agent.*不能包含路径"):
        validate_public_endpoints(
            {"services": {"agent": "https://example.com/blade"}}
        )
    with pytest.raises(PublicEndpointsError, match="反斜杠"):
        validate_public_endpoints(
            {"services": {"agent": "https://example.com\\blade"}}
        )


@pytest.mark.parametrize(
    "url",
    [
        "https://bad host",
        "https://%zz",
        "https://bad|host",
        "https://[v1.foo]",
        "https://127.0.0.999",
        "https://127.1",
        "https://0x7f.1",
        "https://xn--",
        "https://\u0300a.com",
    ],
)
def test_service_urls_reject_browser_unsupported_authorities(url: str) -> None:
    with pytest.raises(PublicEndpointsError):
        validate_public_endpoints({"services": {"tile": url}})


@pytest.mark.parametrize(
    "url",
    ["https://tile_server:8030", "https://例子.测试", "https://[2001:db8::1]:8443"],
)
def test_service_urls_accept_supported_internal_and_public_hosts(url: str) -> None:
    assert validate_public_endpoints({"services": {"tile": url}})["services"] == {
        "tile": url
    }


def test_startup_validates_configured_internal_services(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    path = tmp_path / "endpoints.json"
    path.write_text('{"services":{}}', encoding="utf-8")
    monkeypatch.setattr(endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", path)
    monkeypatch.setenv("BLADE_ENV", "production")
    monkeypatch.setenv("BLADE_SERVICE_TILE_URL", "not-a-url")

    with pytest.raises(PublicEndpointsError, match="BLADE_SERVICE_TILE_URL"):
        validate_service_endpoints_at_startup()


def test_production_without_file_fails_instead_of_projecting_or_falling_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    monkeypatch.setattr(
        endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    monkeypatch.setenv("BLADE_ENV", "production")
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "http://bh:8010")
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://agent.example.com")

    with pytest.raises(PublicEndpointsError, match="生产环境缺少"):
        load_public_endpoints()


def test_public_agent_url_does_not_fallback_to_sandbox_runtime_url(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    path = tmp_path / "endpoints.json"
    path.write_text('{"services":{"hub":"https://hub.example.com"}}', encoding="utf-8")
    monkeypatch.setattr(endpoints_module, "DEFAULT_PUBLIC_ENDPOINTS_PATH", path)
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://legacy-agent.example.com")

    assert public_service_url("agent") is None


def test_development_without_file_projects_explicit_service_urls(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    monkeypatch.setattr(
        endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    monkeypatch.setenv("BLADE_SERVICE_HUB_URL", "http://localhost:8010")
    monkeypatch.setenv("BLADE_SERVICE_OS_URL", "http://192.168.130.22")
    monkeypatch.setenv("BLADE_SERVICE_TILE_URL", "http://localhost:30022")

    assert load_public_endpoints() == {
        "services": {
            "os": "http://192.168.130.22",
            "hub": "http://localhost:8010",
            "tile": "http://localhost:30022",
        }
    }


def test_development_projection_ignores_legacy_internal_urls(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_endpoint_env(monkeypatch)
    monkeypatch.setattr(
        endpoints_module,
        "DEFAULT_PUBLIC_ENDPOINTS_PATH",
        tmp_path / "missing-endpoints.json",
    )
    monkeypatch.setenv("BLADE_HUB_URL", "http://bh:8010")
    monkeypatch.setenv("BLADE_OS_BASE_URL", "http://bos:80")

    assert load_public_endpoints() == {"services": {}}
