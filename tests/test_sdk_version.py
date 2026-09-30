from __future__ import annotations

import pytest

from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.sdk_version import MIN_SDK_VERSION


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


class TestVersionEndpoint:
    def test_version_endpoint_uses_release_tag(self, tmp_path: Path, monkeypatch) -> None:
        monkeypatch.setenv("BLADE_AGENT_VERSION", "v1.2.3")
        with _make_client(tmp_path) as client:
            response = client.get("/api/version")

        assert response.status_code == 200
        assert response.json() == {
            "version": "1.2.3",
            "min_sdk": MIN_SDK_VERSION,
        }


class TestVersionNotValidated:
    """REST 与 Socket 两个通道都不做版本校验，声明为旧包名的接入方照常放行。"""

    def test_legacy_sdk_header_still_passes(self, tmp_path: Path) -> None:
        with _make_client(tmp_path) as client:
            response = client.get("/api/health", headers={"X-Blade-SDK": "agent-kit/1.1.0"})

        assert response.status_code == 200

    def test_plain_request_passes(self, tmp_path: Path) -> None:
        with _make_client(tmp_path) as client:
            response = client.get("/api/health")

        assert response.status_code == 200
