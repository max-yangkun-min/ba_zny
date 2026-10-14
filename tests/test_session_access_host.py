from __future__ import annotations

import pytest

from blade_agent.server.session_access import (
    SessionAccessHost,
    SessionAccessHostStore,
    extract_session_access_host,
)


def test_extract_session_access_host_prefers_forwarded_host_and_proto() -> None:
    access_host = extract_session_access_host(
        {
            "HTTP_X_FORWARDED_HOST": "app.example.com:443, proxy.internal",
            "HTTP_HOST": "localhost:5927",
            "HTTP_ORIGIN": "http://ignored.example.com",
            "HTTP_X_FORWARDED_PROTO": "https",
        }
    )

    assert access_host == SessionAccessHost(
        scheme="https", host="app.example.com", port=443
    )
    assert access_host.origin == "https://app.example.com:443"


def test_extract_session_access_host_uses_separate_forwarded_port() -> None:
    access_host = extract_session_access_host(
        {
            "HTTP_X_FORWARDED_HOST": "app.example.com",
            "HTTP_X_FORWARDED_PROTO": "https",
            "HTTP_X_FORWARDED_PORT": "8443, 443",
        }
    )

    assert access_host == SessionAccessHost(
        scheme="https", host="app.example.com", port=8443
    )
    assert access_host.origin == "https://app.example.com:8443"


def test_extract_session_access_host_applies_forwarded_port_to_host_header() -> None:
    access_host = extract_session_access_host(
        {
            "HTTP_HOST": "app.example.com",
            "HTTP_X_FORWARDED_PROTO": "https",
            "HTTP_X_FORWARDED_PORT": "8443",
        }
    )

    assert access_host == SessionAccessHost(
        scheme="https", host="app.example.com", port=8443
    )


def test_extract_session_access_host_ignores_isolated_forwarded_port() -> None:
    access_host = extract_session_access_host(
        {
            "HTTP_HOST": "app.example.com",
            "HTTP_X_FORWARDED_PORT": "8443",
        }
    )

    assert access_host == SessionAccessHost(scheme="http", host="app.example.com")


def test_extract_session_access_host_falls_back_to_host_then_origin() -> None:
    assert extract_session_access_host(
        {"HTTP_HOST": "localhost:5927"}
    ) == SessionAccessHost(
        scheme="http",
        host="localhost",
        port=5927,
    )
    assert extract_session_access_host(
        {"HTTP_ORIGIN": "https://desk.example.cn:8443"}
    ) == SessionAccessHost(
        scheme="https",
        host="desk.example.cn",
        port=8443,
    )


def test_extract_session_access_host_wraps_ipv6_host() -> None:
    access_host = extract_session_access_host({"HTTP_HOST": "[::1]:5927"})

    assert access_host == SessionAccessHost(scheme="http", host="[::1]", port=5927)
    assert access_host.origin == "http://[::1]:5927"


@pytest.mark.parametrize(
    "forwarded_host",
    ["bad host:443", "host.example.com/path", "user@host.example.com"],
)
def test_extract_session_access_host_rejects_invalid_forwarded_authority(
    forwarded_host: str,
) -> None:
    assert (
        extract_session_access_host(
            {
                "HTTP_X_FORWARDED_HOST": forwarded_host,
                "HTTP_X_FORWARDED_PROTO": "https",
            }
        )
        is None
    )


@pytest.mark.parametrize("forwarded_port", ["0", "65536", "+443", "４４３"])
def test_extract_session_access_host_rejects_invalid_forwarded_port(
    forwarded_port: str,
) -> None:
    assert (
        extract_session_access_host(
            {
                "HTTP_X_FORWARDED_HOST": "app.example.com",
                "HTTP_X_FORWARDED_PROTO": "https",
                "HTTP_X_FORWARDED_PORT": forwarded_port,
            }
        )
        is None
    )


def test_session_access_host_store_refreshes_per_connection(tmp_path) -> None:
    store = SessionAccessHostStore(tmp_path)
    store.set("s1", SessionAccessHost(scheme="http", host="first.example.com"))
    store.set("s1", SessionAccessHost(scheme="https", host="second.example.com"))

    assert store.get("s1") == SessionAccessHost(
        scheme="https", host="second.example.com"
    )
    assert store.get("another-session") is None
    assert SessionAccessHostStore(tmp_path).get("s1") == store.get("s1")
    store.clear("s1")
    assert SessionAccessHostStore(tmp_path).get("s1") is None
