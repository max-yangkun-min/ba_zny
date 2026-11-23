from __future__ import annotations

import pytest

from blade_agent.host.prompting.builtin.browser_capability import load_browser_capability
from blade_agent.host.prompting.context_projector import context_revision
from blade_agent.host.prompting.types import ContextLoadContext, ContextServices, Present


@pytest.mark.asyncio
async def test_browser_policy_context_changes_without_user_text_or_retry_guidance():
    policy = {"enabled": True, "source": "sandbox"}
    async def fetch(_ctx):
        return policy
    ctx = ContextLoadContext(snapshot=None, session_id="s1", user_id="u1", loop_name="root", start_reason="user_message", services=ContextServices(browser_capability=fetch))
    allowed = await load_browser_capability(ctx)
    policy["enabled"] = False
    disabled = await load_browser_capability(ctx)
    same = await load_browser_capability(ctx)
    assert isinstance(disabled, Present)
    assert disabled.value.source.form == "diff"
    assert "BROWSER_DISABLED; retryable=false" in disabled.value.content
    assert "Independent HTTP/search APIs" in disabled.value.content
    assert disabled == same
    assert context_revision(allowed.value.source, allowed.value.content) != context_revision(disabled.value.source, disabled.value.content)
    assert ctx.user_message is None


@pytest.mark.asyncio
async def test_policy_read_failure_replaces_previously_allowed_context():
    async def fetch(_ctx):
        raise OSError("control unavailable")
    ctx = ContextLoadContext(snapshot=None, session_id="s1", user_id="u1", loop_name="root", start_reason="user_message", services=ContextServices(browser_capability=fetch))
    result = await load_browser_capability(ctx)
    assert isinstance(result, Present)
    assert "temporarily unavailable" in result.value.content
    assert "Do not retry Chrome" in result.value.content


@pytest.mark.asyncio
async def test_capability_metadata_uses_verified_subject_without_allocating(monkeypatch):
    import threading

    import httpx
    from blade_agent.host.sandbox import browser_capability as reader
    requests = []
    def handle(request):
        requests.append(request)
        assert request.method == "GET"
        assert request.url.path == "/api/v1/sandbox-cluster/browser-policy/verified-subject"
        assert request.headers["authorization"] == "Bearer service-only"
        return httpx.Response(200, json={"enabled": False, "source": "global", "reason": "BROWSER_DISABLED", "revision": "policy"})
    client = httpx.AsyncClient
    create_ssl_context = httpx.create_ssl_context
    loop_thread = threading.get_ident()

    def load_ca_certificates(**kwargs):
        assert threading.get_ident() != loop_thread
        return create_ssl_context(**kwargs)

    monkeypatch.setattr(reader.httpx, "create_ssl_context", load_ca_certificates)
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://control.test")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "service-only")
    monkeypatch.setattr(reader.httpx, "AsyncClient", lambda **kwargs: client(transport=httpx.MockTransport(handle), **kwargs))
    result = await reader.read_browser_capability("verified-subject")
    assert result["enabled"] is False
    assert len(requests) == 1
