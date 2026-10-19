"""跨机沙盒中的 Blade CLI 应回连 BA 的公开地址。"""

import json
from pathlib import Path

import pytest

import blade_agent.host.service_endpoints as endpoints
from blade_agent.server import deps


def test_cli_uses_public_agent_endpoint_without_explicit_override(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "endpoints.json"
    path.write_text(
        json.dumps({"services": {"agent": "https://agent.example.com"}}),
        encoding="utf-8",
    )
    monkeypatch.setattr(endpoints, "DEFAULT_PUBLIC_ENDPOINTS_PATH", path)
    monkeypatch.delenv("BLADE_PUBLIC_API_URL", raising=False)
    monkeypatch.setattr(deps, "_get_or_refresh_token", lambda *a, **kw: None)

    env = deps.compose_blade_cli_env("test-user")
    assert env["BLADE_API_URL"] == "https://agent.example.com"


def test_explicit_cli_public_url_overrides_endpoint_document(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "endpoints.json"
    path.write_text(
        json.dumps({"services": {"agent": "https://agent.example.com"}}),
        encoding="utf-8",
    )
    monkeypatch.setattr(endpoints, "DEFAULT_PUBLIC_ENDPOINTS_PATH", path)
    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://agent-override.example.com")
    monkeypatch.setattr(deps, "_get_or_refresh_token", lambda *a, **kw: None)

    env = deps.compose_blade_cli_env("test-user")
    assert env["BLADE_API_URL"] == "https://agent-override.example.com"
