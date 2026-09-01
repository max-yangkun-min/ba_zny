from __future__ import annotations

import hashlib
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


def safe_endpoint_file_key(raw: str) -> str:
    """把任意字符串（会话 ID / OAuth subject）编码成碰撞抵抗的端口/token 文件名键。

    旧实现是"非法字符替换成 `_` 再截断到定长"——不是单射：`alice/example` 和
    `alice_example` 替换后变成同一个字符串；超长 OAuth subject 只要前 128 字符
    相同、后面不同也会被截成同一个键。两种情况都会导致后一个用户的端口/token
    文件覆盖前一个用户的——校验会话归属的那层逻辑（`_appmirrord_base()`/
    browserd 对应逻辑）通过之后，实际读到的却是被覆盖的键，把 A 的鉴权 token
    发给 B，或者把 B 的实时画面暴露给 A（跨用户隔离是平台强制安全边界，见
    AGENTS.md「设计不变量」）。改用完整原始字符串的哈希摘要做文件名键，
    任意长度输入都能得到定长、碰撞概率可忽略的结果。
    """
    return hashlib.sha256((raw or "anon").encode("utf-8")).hexdigest()


def build_provider_container_name(
    *,
    is_persistent: bool,
    user_id: str | None,
    session_id: str,
    sandbox_type: str,
) -> str:
    if is_persistent:
        assert user_id is not None
        return _build_persistent_container_name(user_id, sandbox_type)
    token = hashlib.sha256((session_id or "temporary").encode("utf-8")).hexdigest()[:20]
    return f"blade-temp-{token}-{sandbox_type}"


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
