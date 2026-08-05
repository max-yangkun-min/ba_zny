"""Utilities shared by the Docker sandbox provider."""

from __future__ import annotations

import logging
import shlex
from typing import Any
from urllib.parse import urlparse, urlunparse

logger = logging.getLogger(__name__)

HOST_GATEWAY_ALIAS = "host.docker.internal"
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
PROXY_ENV_KEYS = {
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
    "http_proxy", "https_proxy", "all_proxy",
}

def apply_package_registry_env(
    env: dict[str, str],
    *,
    pip_index_url: str,
    npm_config_registry: str,
) -> None:
    """Inject package registry settings for sandbox containers."""

    if pip_index_url:
        env["PIP_INDEX_URL"] = pip_index_url
        parsed = urlparse(pip_index_url)
        host = parsed.hostname
        if parsed.scheme == "http" and host:
            env["PIP_TRUSTED_HOST"] = host
    if npm_config_registry:
        env["NPM_CONFIG_REGISTRY"] = npm_config_registry


def merge_package_registry_env(
    config: Any | None,
    env: dict[str, str] | None,
) -> dict[str, str]:
    """Add the provider's registry defaults while preserving caller overrides."""
    merged: dict[str, str] = {}
    if config is not None:
        pip_index_url = getattr(config, "pip_index_url", "")
        apply_package_registry_env(
            merged,
            pip_index_url=pip_index_url,
            npm_config_registry=getattr(config, "npm_config_registry", ""),
        )
        # Docker exec inherits variables baked into an existing container.
        # Explicitly clear the legacy trusted-host override for HTTPS sources.
        if pip_index_url:
            merged.setdefault("PIP_TRUSTED_HOST", "")
    merged.update(env or {})
    return merged


def rewrite_loopback_proxy(value: str) -> str:
    """把 proxy URL 里的 loopback host 改写为 host.docker.internal。

    宿主的代理（如 Clash）监听在 127.0.0.1:xxxx，容器内的 127.0.0.1 指向容器自己，
    会 connection refused。Docker 提供 host.docker.internal 指向宿主网关。
    """
    if not value:
        return value
    # urlparse 不会抛，但访问 .hostname / .port / .username / .password 在 netloc
    # 含非数字端口（如未展开的 ${PORT} 模板）时会 raise ValueError。整个解析过程
    # 统一兜底：任何异常都当作"不可改写"，保留原值，避免拖垮容器启动。
    try:
        parsed = urlparse(value)
        hostname = parsed.hostname
        if hostname not in _LOOPBACK_HOSTS:
            return value
        port = parsed.port
        username = parsed.username
        password = parsed.password
    except ValueError:
        return value
    netloc = HOST_GATEWAY_ALIAS
    if port is not None:
        netloc = f"{HOST_GATEWAY_ALIAS}:{port}"
    if username or password:
        auth = username or ""
        if password:
            auth = f"{auth}:{password}"
        netloc = f"{auth}@{netloc}"
    return urlunparse(parsed._replace(netloc=netloc))


def close_docker_stream(output_gen: Any) -> None:
    """Close a docker-py streaming generator and its underlying socket."""
    response = getattr(output_gen, "_response", None)
    if response is not None:
        raw = getattr(response, "raw", None)
        if raw is not None:
            sock = getattr(raw, "_fp", None) or getattr(raw, "fp", None)
            if sock is not None:
                close_sock = getattr(sock, "close", None)
                if callable(close_sock):
                    try:
                        close_sock()
                    except Exception:
                        logger.debug("关闭 Docker stream 底层 socket 失败", exc_info=True)
        resp_close = getattr(response, "close", None)
        if callable(resp_close):
            try:
                resp_close()
            except Exception:
                logger.debug("关闭 Docker stream response 失败", exc_info=True)

    close = getattr(output_gen, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            logger.debug("关闭 Docker stream generator 失败", exc_info=True)


def shell_quote(value: str) -> str:
    return shlex.quote(value)


def unwrap_exec_id(resp: Any) -> str:
    if isinstance(resp, str):
        return resp
    if isinstance(resp, dict):
        exec_id = resp.get("Id")
        if isinstance(exec_id, str) and exec_id:
            return exec_id
    raise ValueError(f"无法解析 exec id: {resp!r}")
