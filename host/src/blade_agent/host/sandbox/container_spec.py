"""Shared Docker container settings for sandbox-like containers."""

from __future__ import annotations

import os
import ipaddress
from dataclasses import dataclass, field
from typing import Any

from .docker_runtime import collect_container_env, resolve_container_user
from .docker_utils import (
    HOST_GATEWAY_ALIAS,
    PROXY_ENV_KEYS,
    apply_package_registry_env,
    rewrite_loopback_proxy,
)
from ..container_paths import CONTAINER_AGENT_HOME
from ..network_env import NetworkEnv, resolve_registry


@dataclass(frozen=True, slots=True)
class SandboxContainerSpecConfig:
    pip_index_url: str = ""
    npm_config_registry: str = ""
    env_passthrough_prefixes: list[str] = field(default_factory=lambda: [
        "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
        "http_proxy", "https_proxy", "no_proxy",
    ])


@dataclass(frozen=True, slots=True)
class SandboxContainerSpec:
    user: str | None
    working_dir: str
    environment: dict[str, str]
    extra_hosts: dict[str, str]


def build_sandbox_container_spec(
    config: SandboxContainerSpecConfig | Any,
    *,
    workspace_path: str,
    environ: dict[str, str] | None = None,
    network_env: NetworkEnv | None = None,
) -> SandboxContainerSpec:
    """Build the container settings that deploy containers must share with sandboxes."""

    pip_url = config.pip_index_url
    npm_url = config.npm_config_registry
    if network_env is not None:
        pip_url, npm_url = resolve_registry(
            configured_pip=pip_url,
            configured_npm=npm_url,
            network_env=network_env,
        )
    env = collect_container_env(
        home=CONTAINER_AGENT_HOME,
        prefixes=config.env_passthrough_prefixes,
        environ=os.environ if environ is None else environ,
        proxy_env_keys=set(PROXY_ENV_KEYS),
        rewrite_proxy=rewrite_loopback_proxy,
    )
    apply_package_registry_env(
        env,
        pip_index_url=pip_url,
        npm_config_registry=npm_url,
    )
    return SandboxContainerSpec(
        user=resolve_container_user(),
        working_dir=workspace_path,
        environment=env,
        extra_hosts={HOST_GATEWAY_ALIAS: "host-gateway"},
    )


# P3 is an internal execution channel, separate from user dev-server ports.
RUNNER_DAEMON_PORT = 9225


def runner_daemon_publish_host() -> str:
    """Reuse the existing Docker host routing, but never expose execution publicly."""
    host = os.environ.get("BLADE_BROWSERD_PUBLISH_HOST", "127.0.0.1")
    address = ipaddress.ip_address(host)
    if address.is_unspecified or address.is_multicast or not (address.is_loopback or address.is_private):
        raise ValueError("sandbox execution port requires an internal publish address")
    return host
