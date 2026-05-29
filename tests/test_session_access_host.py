from __future__ import annotations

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

    assert access_host == SessionAccessHost(scheme="https", host="app.example.com")


def test_extract_session_access_host_falls_back_to_host_then_origin() -> None:
    assert extract_session_access_host({"HTTP_HOST": "localhost:5927"}) == SessionAccessHost(
        scheme="http",
        host="localhost",
    )
    assert extract_session_access_host({"HTTP_ORIGIN": "https://desk.example.cn:8443"}) == SessionAccessHost(
        scheme="https",
        host="desk.example.cn",
    )


def test_extract_session_access_host_wraps_ipv6_host() -> None:
    access_host = extract_session_access_host({"HTTP_HOST": "[::1]:5927"})

    assert access_host == SessionAccessHost(scheme="http", host="[::1]")


def test_session_access_host_store_refreshes_per_connection() -> None:
    store = SessionAccessHostStore()
    store.set("s1", SessionAccessHost(scheme="http", host="first.example.com"))
    store.set("s1", SessionAccessHost(scheme="https", host="second.example.com"))

    assert store.get("s1") == SessionAccessHost(scheme="https", host="second.example.com")
