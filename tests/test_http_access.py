"""Attribution must survive rejection/streaming without logging credentials."""

import asyncio
import json
from types import SimpleNamespace

import pytest

from blade_agent.server.http_access import HTTPAccessLog, origin
from scripts.summarize_http_access import summarize


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 401, 429])
async def test_attribution_redacts_and_correlates(status):
    records, messages = [], []
    rid = "a" * 32

    async def app(scope, receive, send):
        if status != 401:
            scope["state"]["blade_auth_user"] = SimpleNamespace(id="verified-user")
        scope["route"] = SimpleNamespace(path="/api/sessions/{id}/env")
        await send({"type": "http.response.start", "status": status, "headers": []})
        await send({"type": "http.response.body", "body": b"secret-body"})

    scope = {
        "type": "http",
        "method": "PUT",
        "path": "/api/sessions/session-1/env",
        "query_string": b"token=secret-query",
        "client": ("127.0.0.1", 123),
        "headers": [
            (b"x-request-id", rid.encode()),
            (b"authorization", b"Bearer secret-header"),
            (b"cookie", b"secret-cookie"),
            (b"x-user-id", b"forged-user"),
            (b"referer", b"http://127.0.0.1:21550/path?token=secret-referer"),
        ],
    }

    async def receive():
        return {"type": "http.request", "body": b"secret-env"}

    async def send(message):
        messages.append(message)

    await HTTPAccessLog(app, records.append)(scope, receive, send)
    record = records[0]
    assert record["request_id"] == rid
    assert dict(messages[0]["headers"])[b"x-request-id"] == rid.encode()
    assert record["user_id"] == ("" if status == 401 else "verified-user")
    assert record["referer_origin_claim"] == "http://127.0.0.1:21550"
    assert record["session_id"] == "session-1"
    assert "secret" not in json.dumps(records)
    assert "forged-user" not in json.dumps(records)


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [RuntimeError, asyncio.CancelledError])
async def test_exception_and_streaming_completion(error):
    records = []

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/event-stream")],
            }
        )
        assert not records
        raise error("disconnect")

    async def noop(*args):
        pass

    with pytest.raises(error):
        await HTTPAccessLog(app, records.append)(
            {"type": "http", "headers": [(b"x-request-id", b"forged")]}, noop, noop
        )
    assert records[0]["transport"] is True
    assert records[0]["completed"] is False
    assert len(records[0]["request_id"]) == 32


def test_origin_rejects_userinfo_and_invalid_port():
    assert origin("https://name:secret@example.com/path") == ""
    assert origin("https://example.com:bad/path") == ""
    assert origin("https://[::1]:8020/path?q=secret") == "https://[::1]:8020"


def test_summary_selects_one_layer():
    lines = ["ordinary log\n", "broken {json\n"] + [
        json.dumps(
            {
                "event": "http_access",
                "component": component,
                "route": "/api/sessions/{id}/env",
                "status": 429,
                "duration_ms": 10,
                "user_id": "u",
                "request_id": "a" * 32,
            }
        )
        for component in ["edge", "go", "python"]
    ]
    result = summarize(lines, "python")
    assert len(result) == 1
    assert result[0]["count"] == 1
    assert result[0]["statuses"] == {"429": 1}
    assert result[0]["p95_ms"] == 10


def test_full_queue_is_nonblocking():
    import queue
    from blade_agent.server.http_access import AccessWriter

    writer = AccessWriter.__new__(AccessWriter)
    writer.records = queue.Queue(1)
    writer.dropped = 0
    writer.emit({"first": True})
    for _ in range(10000):
        writer.emit({"ignored": True})
    assert writer.dropped == 10000
    assert writer.records.qsize() == 1


@pytest.mark.parametrize(
    "path",
    [
        "/share/secret",
        "/api/share/secret/media/asset",
        "/api/sessions/s1/share/secret",
        "/api/agent-board/projects/export/download/secret",
    ],
)
def test_path_credentials_are_redacted(path):
    from blade_agent.server.http_access import safe_path

    assert "secret" not in safe_path(path)
    assert "[redacted]" in safe_path(path)
