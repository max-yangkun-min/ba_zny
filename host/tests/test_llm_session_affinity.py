import httpx

from blade_agent.host.llm.client import _session_affinity_headers


def test_session_affinity_headers_include_all_supported_formats() -> None:
    headers = _session_affinity_headers({"X-Session-ID": "session-123"})

    assert headers["session_id"] == "session-123"
    assert headers["x-session-id"] == "session-123"
    assert headers["x-session-affinity"] == "session-123"
    assert headers["x-client-request-id"]
    assert httpx.Headers(headers).get_list("x-session-id") == ["session-123"]


def test_session_affinity_headers_replace_case_insensitive_variants() -> None:
    headers = _session_affinity_headers({
        "X-Session-ID": "session-123",
        "X-Session-Affinity": "old-affinity",
        "X-Client-Request-ID": "old-request",
    })

    assert httpx.Headers(headers).get_list("x-session-id") == ["session-123"]
    assert httpx.Headers(headers).get_list("x-session-affinity") == ["session-123"]
    assert httpx.Headers(headers).get_list("x-client-request-id") == [
        headers["x-client-request-id"]
    ]


def test_session_affinity_headers_use_trace_session_as_fallback() -> None:
    headers = _session_affinity_headers({"X-Trace-Session-Id": "session-456"})

    assert headers["session_id"] == "session-456"
    assert headers["x-session-id"] == "session-456"


def test_session_affinity_headers_do_not_change_requests_without_session() -> None:
    headers = {"X-User-ID": "user-1"}

    assert _session_affinity_headers(headers) == headers
