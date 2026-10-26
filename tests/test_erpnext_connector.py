"""Connection cookies must stay bound to the origin that issued them."""
import importlib.util
import http.client
import urllib.error
import pytest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "erpnext_connector", Path(__file__).resolve().parents[1] / "tests/fixtures/connectors/erpnext/server.py"
)
assert spec and spec.loader
connector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(connector)


def test_saved_cookie_does_not_follow_changed_erp_origin():
    original = connector.ERP({"base_url": "https://erp.example"}, {})
    original.saved_cookie = "sid=test-only"
    state = original.state()
    assert connector.ERP({"base_url": "https://ERP.example:443/"}, state).saved_cookie == "sid=test-only"
    for endpoint in ("https://other.example", "http://erp.example", "https://erp.example:8443"):
        assert connector.ERP({"base_url": endpoint}, state).saved_cookie == ""


def test_unbound_cookie_cannot_be_restored():
    assert connector.ERP({"base_url": "https://erp.example"}, {"cookie": "sid=unbound"}).saved_cookie == ""


def test_saved_cookie_does_not_follow_another_tenant_path():
    original = connector.ERP({"base_url": "https://erp.example/tenant-a/"}, {})
    original.saved_cookie = "sid=tenant-a-only"
    state = original.state()
    assert connector.ERP({"base_url": "https://ERP.example:443/tenant-a"}, state).saved_cookie == "sid=tenant-a-only"
    assert connector.ERP({"base_url": "https://erp.example/tenant-b"}, state).saved_cookie == ""


@pytest.mark.parametrize("error", [
    urllib.error.HTTPError("https://erp.example", 502, "bad gateway", {}, None),
    urllib.error.HTTPError("https://erp.example", 504, "gateway timeout", {}, None),
    http.client.RemoteDisconnected("response lost"),
    http.client.IncompleteRead(b"partial"),
    OSError("connection reset"),
    ValueError("invalid JSON response"),
])
def test_non_idempotent_write_reports_unknown_outcome(monkeypatch, error):
    def interrupted(*args):
        raise error
    monkeypatch.setattr(connector, "call", interrupted)
    result = connector.dispatch({"method": "tools/call", "params": {"name": "todo_create"}})
    assert result["structuredContent"]["code"] == "OUTCOME_UNKNOWN"
    assert "勿直接重复创建" in result["content"][0]["text"]


@pytest.mark.parametrize("response", [None, [], "unexpected", {"message": []}])
def test_verification_malformed_json_is_a_structured_failure(monkeypatch, response):
    monkeypatch.setattr(connector.ERP, "request", lambda *args, **kwargs: response)
    result = connector.dispatch({"method": "tools/call", "params": {"name": "connection_verify", "_meta": {connector.NS + "credentials": {"base_url": "https://erp.example"}}}})
    assert result["isError"]
    assert result["structuredContent"]["code"] == "BUSINESS_ERROR"


@pytest.mark.parametrize("change", [{"username": "bob"}, {"password": "changed"}])
def test_saved_session_is_bound_to_configured_account(monkeypatch, change):
    credentials = {"base_url": "https://erp.example", "username": "alice", "password": "test-only"}
    original = connector.ERP(credentials, {})
    original.saved_cookie = "sid=alice-only"
    assert connector.ERP({**credentials, **change}, original.state()).saved_cookie == ""
