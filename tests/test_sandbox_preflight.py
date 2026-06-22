from __future__ import annotations

import sys

import pytest

from blade_agent.host.sandbox.preflight import (
    SandboxPreflightError,
    run_sandbox_preflight,
)


class _FakeImages:
    def __init__(self, *, missing: bool = False) -> None:
        self.missing = missing

    def get(self, image: str) -> object:
        if self.missing:
            import docker.errors

            raise docker.errors.ImageNotFound("missing")
        return {"image": image}


class _FakeDockerClient:
    def __init__(self, *, ping_error: Exception | None = None, missing: bool = False) -> None:
        self.ping_error = ping_error
        self.images = _FakeImages(missing=missing)

    def ping(self) -> bool:
        if self.ping_error is not None:
            raise self.ping_error
        return True

    def version(self) -> dict[str, str]:
        return {"Version": "25.0"}

    def close(self) -> None:
        return None


def test_sandbox_preflight_passes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("docker.from_env", lambda: _FakeDockerClient())

    result = run_sandbox_preflight("blade-sandbox:test")

    assert result.image == "blade-sandbox:test"
    assert result.docker_version == "25.0"


def test_sandbox_preflight_fails_without_image() -> None:
    with pytest.raises(SandboxPreflightError, match="SANDBOX_IMAGE"):
        run_sandbox_preflight("")


def test_sandbox_preflight_fails_without_docker_sdk(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "docker", None)

    with pytest.raises(SandboxPreflightError, match="docker SDK"):
        run_sandbox_preflight("blade-sandbox:test")


def test_sandbox_preflight_fails_when_daemon_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "docker.from_env",
        lambda: _FakeDockerClient(ping_error=RuntimeError("permission denied")),
    )

    with pytest.raises(SandboxPreflightError, match="Docker daemon"):
        run_sandbox_preflight("blade-sandbox:test")


def test_sandbox_preflight_fails_when_image_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("docker.from_env", lambda: _FakeDockerClient(missing=True))

    with pytest.raises(SandboxPreflightError, match="沙盒镜像不存在"):
        run_sandbox_preflight("blade-sandbox:test")
