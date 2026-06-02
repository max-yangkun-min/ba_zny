"""Shared Docker container settings for sandbox-like containers."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

from .docker_runtime import collect_container_env, resolve_container_user
from .docker_utils import (
    HOST_GATEWAY_ALIAS,
    PROXY_ENV_KEYS,
    apply_package_registry_env,
    rewrite_loopback_proxy,
)

WORKSPACE_MOUNT_PATH = "/workspace"
CONTAINER_AGENT_HOME = f"{WORKSPACE_MOUNT_PATH}/.home"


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
    environ: dict[str, str] | None = None,
) -> SandboxContainerSpec:
    """Build the container settings that deploy containers must share with sandboxes."""

    env = collect_container_env(
        home=CONTAINER_AGENT_HOME,
        prefixes=config.env_passthrough_prefixes,
        environ=os.environ if environ is None else environ,
        proxy_env_keys=set(PROXY_ENV_KEYS),
        rewrite_proxy=rewrite_loopback_proxy,
    )
    apply_package_registry_env(
        env,
        pip_index_url=config.pip_index_url,
        npm_config_registry=config.npm_config_registry,
    )
    return SandboxContainerSpec(
        user=resolve_container_user(),
        working_dir=WORKSPACE_MOUNT_PATH,
        environment=env,
        extra_hosts={HOST_GATEWAY_ALIAS: "host-gateway"},
    )
