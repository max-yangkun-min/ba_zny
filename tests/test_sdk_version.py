from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from blade_agent.server.app import create_app
from blade_agent.server.sdk_version import (
    MIN_SDK_VERSION,
    SERVER_PROTOCOL_VERSION,
    SdkIdentity,
    check_sdk_identity,
    check_socket_auth,
    compare_versions,
    is_prerelease,
)


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir()
    skills.mkdir()
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


class TestVersionParsing:
    def test_compare_versions_by_component(self) -> None:
        assert compare_versions("1.1.1", "1.1.1") == 0
        assert compare_versions("1.1.0", "1.1.1") < 0
        assert compare_versions("1.2.0", "1.1.9") > 0
        assert compare_versions("2.0.0", "1.99.99") > 0

    def test_compare_ignores_prerelease_suffix(self) -> None:
        assert compare_versions("2.0.0-dev.3", "2.0.0") == 0
        assert compare_versions("2.0.0+local", "2.0.0") == 0

    def test_is_prerelease(self) -> None:
        assert not is_prerelease("2.0.0")
        assert is_prerelease("2.0.0-dev.3")
        assert is_prerelease("0.0.0+local")
        assert is_prerelease("unknown")


class TestVersionEndpoint:
    def test_version_endpoint_is_public(self, tmp_path: Path) -> None:
        with _make_client(tmp_path) as client:
            response = client.get("/api/version")

        assert response.status_code == 200
        assert response.json() == {
            "version": SERVER_PROTOCOL_VERSION,
            "min_sdk": MIN_SDK_VERSION,
        }


class TestServerToClientCheck:
    def test_undeclared_requests_pass(self) -> None:
        """未声明身份的握手一律放行：apps/web 迁移完成前也不声明，不能被误伤。"""
        assert check_sdk_identity(None) is None

    def test_legacy_agent_kit_rejected(self) -> None:
        detail = check_sdk_identity(SdkIdentity("agent-kit", "1.1.0"))
        assert detail is not None
        assert detail["code"] == "sdk_version_mismatch"
        assert detail["server_version"] == SERVER_PROTOCOL_VERSION
        assert "agent-client" in detail["hint"]

    def test_outdated_agent_client_rejected(self) -> None:
        detail = check_sdk_identity(SdkIdentity("agent-client", "1.0.0"))
        assert detail is not None
        assert detail["code"] == "sdk_version_mismatch"
        assert detail["client_sdk"] == "agent-client/1.0.0"

    def test_current_sdk_passes(self) -> None:
        assert check_sdk_identity(SdkIdentity("agent-client", MIN_SDK_VERSION)) is None
        assert check_sdk_identity(SdkIdentity("agent-client", "2.5.0")) is None

    def test_prerelease_sdk_not_blocked(self) -> None:
        assert check_sdk_identity(SdkIdentity("agent-client", "1.9.0-dev.2")) is None

    def test_unknown_sdk_implementation_passes(self) -> None:
        """第三方自建客户端不做版本假设。"""
        assert check_sdk_identity(SdkIdentity("my-own-client", "0.1.0")) is None


class TestSocketHandshakeCheck:
    def test_undeclared_handshake_passes(self) -> None:
        assert check_socket_auth(None) is None
        assert check_socket_auth({"token": "x"}) is None

    def test_legacy_handshake_rejected(self) -> None:
        detail = check_socket_auth({"token": "x", "sdk": "agent-kit", "sdk_version": "1.1.0"})
        assert detail is not None
        assert detail["code"] == "sdk_version_mismatch"

    def test_current_handshake_passes(self) -> None:
        auth = {"token": "x", "sdk": "agent-client", "sdk_version": MIN_SDK_VERSION}
        assert check_socket_auth(auth) is None

    def test_non_string_fields_ignored(self) -> None:
        assert check_socket_auth({"sdk": 1, "sdk_version": None}) is None


class TestRestNotValidated:
    """REST 通道不做版本校验：声明为旧包名的头也照常放行，只有 socket 握手会拦。"""

    def test_legacy_sdk_header_still_passes(self, tmp_path: Path) -> None:
        with _make_client(tmp_path) as client:
            response = client.get("/api/health", headers={"X-Blade-SDK": "agent-kit/1.1.0"})

        assert response.status_code == 200

    def test_plain_request_passes(self, tmp_path: Path) -> None:
        with _make_client(tmp_path) as client:
            response = client.get("/api/health")

        assert response.status_code == 200
