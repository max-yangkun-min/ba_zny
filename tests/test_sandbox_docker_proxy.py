from __future__ import annotations

import pytest

from blade_agent.host._engine_helpers import build_sandbox_config
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.sandbox.docker import DockerSandboxProvider, SandboxConfig
from blade_agent.host.sandbox.docker_utils import rewrite_loopback_proxy


@pytest.mark.parametrize(
    "value, expected",
    [
        ("http://127.0.0.1:7897", "http://host.docker.internal:7897"),
        ("http://localhost:7897/", "http://host.docker.internal:7897/"),
        ("https://[::1]:8443", "https://host.docker.internal:8443"),
        ("http://user:pass@127.0.0.1:7897", "http://user:pass@host.docker.internal:7897"),
        ("http://example.com:7897", "http://example.com:7897"),
        ("", ""),
        # 非数字端口（未展开的模板等）不得抛 ValueError，原样返回
        ("http://127.0.0.1:${PORT}", "http://127.0.0.1:${PORT}"),
        ("http://localhost:abc", "http://localhost:abc"),
    ],
)
def test_rewrite_loopback_proxy(value: str, expected: str) -> None:
    assert rewrite_loopback_proxy(value) == expected


def test_collect_env_rewrites_proxy(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:7897")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:7897")
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1")
    monkeypatch.setenv("http_proxy", "http://localhost:7897")

    provider = DockerSandboxProvider(
        root=tmp_path,
        session_id="s1",
        config=SandboxConfig(),
    )
    env = provider._collect_env()

    assert env["HTTP_PROXY"] == "http://host.docker.internal:7897"
    assert env["HTTPS_PROXY"] == "http://host.docker.internal:7897"
    assert env["http_proxy"] == "http://host.docker.internal:7897"
    # NO_PROXY 不是代理 URL，不改写
    assert env["NO_PROXY"] == "localhost,127.0.0.1"


def test_collect_env_skips_package_registries_by_default(tmp_path) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        session_id="s1",
        config=SandboxConfig(),
    )
    env = provider._collect_env()

    assert "PIP_INDEX_URL" not in env
    assert "PIP_TRUSTED_HOST" not in env
    assert "NPM_CONFIG_REGISTRY" not in env


def test_collect_env_injects_configured_registries(tmp_path) -> None:
    provider = DockerSandboxProvider(
        root=tmp_path,
        session_id="s1",
        config=SandboxConfig(
            pip_index_url="http://mirror.example.com/pypi/simple",
            npm_config_registry="http://mirror.example.com/npm/",
        ),
    )
    env = provider._collect_env()

    assert env["PIP_INDEX_URL"] == "http://mirror.example.com/pypi/simple"
    assert env["PIP_TRUSTED_HOST"] == "mirror.example.com"
    assert env["NPM_CONFIG_REGISTRY"] == "http://mirror.example.com/npm/"

def test_engine_config_passes_configured_registries_to_sandbox(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SANDBOX_PIP_INDEX_URL", "http://mirror.example.com/pypi/simple")
    monkeypatch.setenv("SANDBOX_NPM_CONFIG_REGISTRY", "http://mirror.example.com/npm/")

    config = build_sandbox_config(EngineConfig())

    assert config.pip_index_url == "http://mirror.example.com/pypi/simple"
    assert config.npm_config_registry == "http://mirror.example.com/npm/"


def test_default_sandbox_pids_limit_supports_fullstack_workloads() -> None:
    assert SandboxConfig().pids_limit == 2048
    assert build_sandbox_config(EngineConfig()).pids_limit == 2048
