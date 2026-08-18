from __future__ import annotations

import os
from typing import Any

from ._docker_helpers import (
    default_appmirrord_binary_path,
    default_blade_cli_binary_path,
    default_browserd_binary_path,
    default_chrome_cli_script_path,
    default_computer_cli_binary_path,
)
from ._docker_persistent import _build_persistent_container_name
from .container_spec import CONTAINER_AGENT_HOME
from .docker_runtime import collect_container_env
from .docker_utils import (
    PROXY_ENV_KEYS,
    apply_package_registry_env,
    rewrite_loopback_proxy,
)


def resolve_blade_cli_binary() -> Any:
    return default_blade_cli_binary_path(build_if_missing=True)


def resolve_browserd_binary() -> Any:
    return default_browserd_binary_path(build_if_missing=True)


def resolve_chrome_cli_script() -> Any:
    return default_chrome_cli_script_path()


def resolve_appmirrord_binary() -> Any:
    return default_appmirrord_binary_path(build_if_missing=True)


def resolve_computer_cli_binary() -> Any:
    return default_computer_cli_binary_path(build_if_missing=True)


def build_provider_container_name(
    *,
    is_persistent: bool,
    user_id: str | None,
    session_id: str,
    sandbox_type: str,
) -> str:
    del is_persistent, session_id
    assert user_id is not None
    return _build_persistent_container_name(user_id, sandbox_type)


def collect_provider_env(config: Any) -> dict[str, str]:
    env = collect_container_env(
        home=CONTAINER_AGENT_HOME,
        prefixes=config.env_passthrough_prefixes,
        environ=os.environ,
        proxy_env_keys=set(PROXY_ENV_KEYS),
        rewrite_proxy=rewrite_loopback_proxy,
    )
    apply_package_registry_env(
        env,
        pip_index_url=config.pip_index_url,
        npm_config_registry=config.npm_config_registry,
    )
    return env
