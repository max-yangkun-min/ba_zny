"""Offline contract and wire tests for the bundled GitHub MCP proxy."""

import importlib.util
import io
import json
import sys
import urllib.error
from email.message import Message
from pathlib import Path
from unittest.mock import Mock

import pytest

ROOT = Path(__file__).resolve().parents[1] / "builtin/connectors/github"
spec = importlib.util.spec_from_file_location("github_connector", ROOT / "server.py")
github = importlib.util.module_from_spec(spec)
spec.loader.exec_module(github)


def invoke(name="get_me", token="private-token"):
    return github.dispatch({"method": "tools/call", "params": {
        "name": name, "arguments": {}, "_meta": {github.NS + "credentials": {"token": token}},
    }})


def test_reviewed_tools_match_operations():
    plugin = json.loads((ROOT / "plugin.json").read_text())
    operations = plugin["extensions"]["cn.com.bladeai.agent"]["connector"]["operations"]
    snapshot = github.snapshot()
    assert len(snapshot) == len(operations) == 25
    assert {tool["name"] for tool in snapshot} == {ref["tool"] for ref in operations}
    listed = github.dispatch({"method": "tools/list"})["tools"]
    assert len(listed) == 28
    for tool in listed[:25]:
        assert tool["description"].startswith(github.CONFIRM) == (tool["name"] in github.WRITE_TOOLS)


def test_unknown_tool_and_missing_token_do_not_call_remote(monkeypatch):
    request = Mock()
    monkeypatch.setattr(github, "request", request)
    assert invoke("delete_repository")["structuredContent"]["code"] == "UNKNOWN_OPERATION"
    assert invoke(token="")["_meta"][github.NS + "auth"]["status"] == "login_required"
    request.assert_not_called()


@pytest.mark.parametrize("sse", [True, False], ids=["sse", "json"])
def test_wire_credentials_and_response(monkeypatch, sse):
    result = {"content": [{"type": "text", "text": "ok"}], "custom": "unchanged"}
    message = json.dumps({"jsonrpc": "2.0", "id": 1, "result": result})
    payload = f": ping\n\ndata: {message}\n\n" if sse else message
    response = io.BytesIO(payload.encode())
    response.headers = Message()
    response.headers["Content-Type"] = "text/event-stream" if sse else "application/json"
    opener = Mock()
    opener.open.return_value = response
    monkeypatch.setattr(github.urllib.request, "build_opener", lambda *args: opener)
    assert invoke(token=" \nprivate-token\r\n ") == result
    request = opener.open.call_args.args[0]
    headers = {key.lower(): value for key, value in request.header_items()}
    assert headers["authorization"] == "Bearer private-token"
    assert headers["mcp-protocol-version"] == "2025-06-18"
    assert headers["accept"] == "application/json, text/event-stream"
    assert request.full_url == github.ENDPOINT
    assert json.loads(request.data)["params"] == {"name": "get_me", "arguments": {}}
    assert b"private-token" not in request.data


@pytest.mark.parametrize("status", [401, 403])
def test_http_auth_failure_is_safe(monkeypatch, status):
    monkeypatch.setattr(github, "request", Mock(side_effect=urllib.error.HTTPError(github.ENDPOINT, status, "private-token", {}, None)))
    result = invoke()
    assert result["_meta"][github.NS + "auth"] == {"status": "login_required"}
    assert "private-token" not in json.dumps(result)


@pytest.mark.parametrize("action", ["connect", "verify"])
def test_lifecycle_uses_account_login(monkeypatch, action):
    remote = Mock(return_value={"content": [{"type": "text", "text": '{"login":"octocat"}'}]})
    monkeypatch.setattr(github, "request", remote)
    assert invoke("connection_" + action)["structuredContent"] == {"status": "connected", "account": {"label": "octocat"}}
    remote.assert_called_once_with("private-token", "tools/call", {"name": "get_me", "arguments": {}})


def test_disconnect_needs_no_credentials(monkeypatch):
    remote = Mock()
    monkeypatch.setattr(github, "request", remote)
    result = invoke("connection_disconnect", token="")
    assert result["structuredContent"]["status"] == "disconnected"
    assert result["_meta"][github.NS + "connection_state"] == {}
    remote.assert_not_called()


def test_failed_write_has_unknown_outcome(monkeypatch):
    monkeypatch.setattr(github, "request", Mock(side_effect=urllib.error.URLError("private-token")))
    result = invoke("create_pull_request")
    assert result["structuredContent"]["code"] == "OUTCOME_UNKNOWN"
    assert "private-token" not in json.dumps(result)


def test_refresh_requires_all_tools_and_preserves_official_fields(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    # Other tests may have cached the repository's unrelated server namespace.
    monkeypatch.setitem(sys.modules, "server", github)
    refresh_spec = importlib.util.spec_from_file_location("refresh_github_tools", ROOT / "scripts/refresh_tools.py")
    refresh = importlib.util.module_from_spec(refresh_spec)
    refresh_spec.loader.exec_module(refresh)
    official = github.snapshot()
    remote = Mock(return_value={"tools": [*official, {"name": "delete_repository"}]})
    monkeypatch.setattr(refresh, "request", remote)
    assert refresh.refresh("private-token") == official
    remote.return_value = {"tools": official[:-1]}
    with pytest.raises(ValueError, match="缺少工具"):
        refresh.refresh("private-token")


def test_http_business_failure_is_not_reported_as_network(monkeypatch):
    monkeypatch.setattr(github, "request", Mock(side_effect=urllib.error.HTTPError(github.ENDPOINT, 422, "private-token", {}, None)))
    result = invoke("create_pull_request")
    assert result["structuredContent"]["code"] == "BUSINESS_ERROR"
    assert result["structuredContent"]["http_status"] == 422
    assert "HTTP 422" in result["structuredContent"]["message"]
    assert "HTTP 422" in result["content"][0]["text"]
    assert "private-token" not in json.dumps(result)


def test_stdio_replies_to_invalid_request_and_initializes_without_version():
    messages = [
        {"id": 1, "method": "initialize"},
        {"id": 2, "method": "initialize", "params": ["private-token"]},
        {"id": 3, "method": "ping"},
    ]
    output = io.StringIO()
    github.main(io.StringIO("".join(json.dumps(message) + "\n" for message in messages)), output)
    replies = [json.loads(line) for line in output.getvalue().splitlines()]
    assert replies[0]["result"]["protocolVersion"] == github.PROTOCOL
    assert replies[1] == {"jsonrpc": "2.0", "id": 2, "error": {"code": -32602, "message": "Invalid request parameters"}}
    assert replies[2] == {"jsonrpc": "2.0", "id": 3, "result": {}}
    assert "private-token" not in output.getvalue()


def test_tool_calls_and_listing_do_not_reload_snapshot(monkeypatch):
    monkeypatch.setattr(github.Path, "read_text", Mock(side_effect=AssertionError("snapshot reloaded")))
    monkeypatch.setattr(github, "request", Mock(return_value={"content": []}))
    assert len(github.dispatch({"method": "tools/list"})["tools"]) == 28
    assert invoke() == {"content": []}
    assert invoke() == {"content": []}



@pytest.mark.parametrize("error", [KeyError, TypeError])
def test_stdio_dispatch_errors_reply_without_details(monkeypatch, error):
    monkeypatch.setattr(github, "dispatch", Mock(side_effect=error("private-token")))
    output = io.StringIO()
    github.main(io.StringIO('{"id": 7, "method": "initialize"}\n'), output)
    assert json.loads(output.getvalue()) == {
        "jsonrpc": "2.0", "id": 7,
        "error": {"code": -32602, "message": "Invalid request parameters"},
    }


@pytest.mark.parametrize("status", [408, 429])
def test_http_retryable_write_failure_keeps_unknown_outcome(monkeypatch, status):
    monkeypatch.setattr(github, "request", Mock(side_effect=urllib.error.HTTPError(github.ENDPOINT, status, "private-token", {}, None)))
    result = invoke("create_pull_request")
    assert result["structuredContent"]["code"] == "OUTCOME_UNKNOWN"
    assert result["structuredContent"]["http_status"] == status
    assert f"HTTP {status}" in result["content"][0]["text"]
    assert "private-token" not in json.dumps(result)
