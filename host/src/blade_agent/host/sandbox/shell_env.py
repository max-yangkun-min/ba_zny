"""Shell quoting and container proxy URL formatting, independent of Docker SDK."""

import shlex
from urllib.parse import urlparse, urlunparse

HOST_GATEWAY_ALIAS = "host.docker.internal"
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def rewrite_loopback_proxy(value: str) -> str:
    """把 proxy URL 里的 loopback host 改写为 host.docker.internal。

    宿主的代理（如 Clash）监听在 127.0.0.1:xxxx，容器内的 127.0.0.1 指向容器自己，
    会 connection refused。Docker 提供 host.docker.internal 指向宿主网关。
    """
    if not value:
        return value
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


def shell_quote(value: str) -> str:
    return shlex.quote(value)
