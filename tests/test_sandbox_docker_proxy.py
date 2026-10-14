from __future__ import annotations

import pytest

from blade_agent.host.sandbox.docker_utils import (
    rewrite_loopback_proxy,
)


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
