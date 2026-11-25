from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest

from blade_agent.host.llm import config
from blade_agent.host.llm.app_identity import merge_app_identity_headers
from blade_agent.host.llm.errors import normalize_provider_error, safe_http_error_message
from blade_agent.host.llm.probes import ModelProbeRunner
from blade_agent.server.routes.registry import _upstream_error_detail
from blade_agent.services.env_checks._common import build_auth_headers


@pytest.mark.parametrize(
    ("status", "body", "category", "retryable", "detail"),
    [
        (403, {"error": {"code": "blade_agent_required"}}, "blade_agent_required", False, "未识别"),
        (429, {"code": "rate_limit", "type": "insufficient_quota"}, "billing", False, "余额不足"),
        (403, "User accountoverdueerror", "billing", False, "余额不足"),
        (400, {"detail": "quota has exceeded the limit"}, "billing", False, "余额不足"),
        (503, {"code": "model_transitioning"}, "model_transitioning", True, "切换"),
        (503, {"type": "capability_unavailable"}, "capability_unavailable", True, "暂时不可用"),
        (503, {"error": {"code": "billing_unavailable"}}, "billing_unavailable", True, "计费"),
        (403, {"type": "permission_denied"}, "capability_required", False, "尚未开通"),
        (403, "forbidden", "forbidden", False, "拒绝访问"),
        (400, {"error": "data_inspection_failed"}, "content_filter", False, "内容审核"),
        (408, "", "timeout", True, "超时"),
        (413, "", "payload_too_large", False, "附件过大"),
        (404, {"type": "resource_not_found"}, "resource_not_found", False, "接口或资源"),
        (404, {"error": "model not found"}, "model_not_found", False, "未开放或不存在"),
    ],
)
def test_normalization_reads_httpx_response_body(status, body, category, retryable, detail):
    request = httpx.Request("POST", "https://model.test/v1/chat/completions")
    response = (
        httpx.Response(status, text=body, request=request)
        if isinstance(body, str) else httpx.Response(status, json=body, request=request)
    )
    with pytest.raises(httpx.HTTPStatusError) as raised:
        response.raise_for_status()

    normalized = normalize_provider_error(raised.value)

    assert normalized is not None
    assert (normalized.category, normalized.retryable) == (category, retryable)
    assert detail in normalized.user_message
    assert detail in safe_http_error_message(status, body)


@pytest.mark.parametrize("message", [
    "<html>Gateway error</html>",
    "Token is Bearer short-secret",
    "api_key=short",
    "Cookie: sid=private",
    "connect to https://user:pass@router.internal:8080",
    "endpoint 10.0.0.9:8080 refused",
    "cannot open files/private/settings.json",
    r"cannot open C:\private\settings",
    "Traceback (most recent call last):",
    "internal\u202eerror",
])
def test_unknown_errors_drop_sensitive_summaries(message):
    assert safe_http_error_message(422, {"error": {"message": message}}) == "模型服务返回错误（HTTP 422）"
    assert _upstream_error_detail(httpx.Response(422, json={"detail": message})) == "Blade Hub 返回错误（HTTP 422）"


def test_unknown_errors_keep_safe_limited_structured_or_plain_summary():
    assert safe_http_error_message(422, {"detail": "Unsupported option"}) == "模型服务返回错误（HTTP 422）：Unsupported option"
    assert safe_http_error_message(418, "Unexpected upstream rejection").endswith("Unexpected upstream rejection")
    assert safe_http_error_message(422, {"error": "测" * 200}).endswith("测" * 160)
    assert "个人模型" in safe_http_error_message(402, {}, auth_mode="personal_key")
    assert "管理员" in safe_http_error_message(402, {})


def test_runtime_identity_is_merged_across_profile_and_env_checks(monkeypatch):
    monkeypatch.setenv("BLADE_AGENT_VERSION", "2026-test")
    overrides = {"x-title": "Private client", "X-TITLE": "", "http-referer": " "}
    expected = {
        "X-Title": "Private client",
        "HTTP-Referer": "https://2026-test.bladeai.com",
    }
    cfg = config.EngineConfig(model="demo", provider_headers=overrides)
    assert merge_app_identity_headers(overrides) == expected
    assert cfg.create_profile().extra_headers == expected
    assert build_auth_headers(cfg) == {"Content-Type": "application/json", **expected}


@pytest.mark.parametrize("status", [402, 403, None])
def test_tool_validation_unavailable_is_not_cached_as_verified(status, monkeypatch, caplog):
    base = f"https://{uuid4().hex}.test/v1"
    monkeypatch.setenv("BLADE_AGENT_VERSION", "test")

    def respond(url, *, headers, **_kwargs):
        assert headers["X-Title"] == "Blade Agent test"
        if status is None:
            raise httpx.ConnectError("Bearer private")
        return httpx.Response(
            status, json={"code": "blade_agent_required"} if status == 403 else {},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(config.httpx, "post", respond)
    assert config.verify_tool_call(base, "demo") is None
    assert f"{base}|demo" not in config._tool_call_verified
    assert ("余额不足" if status == 402 else "未识别" if status == 403 else "无法连接") in caplog.text
    assert "Bearer private" not in caplog.text


@pytest.mark.asyncio
async def test_probe_detects_error_frame_even_after_usable_sse_and_masks_url():
    calls = []

    def respond(request):
        calls.append(request)
        frames = [
            {"choices": [{"delta": {"content": "ok"}, "finish_reason": "stop"}]},
            {"error": {"code": "blade_agent_required", "message": "Bearer secret"}},
        ]
        return httpx.Response(200, text="".join(f"data: {json.dumps(frame)}\n\n" for frame in frames))

    runner = ModelProbeRunner(
        base_url="https://alice:password@model.test/v1?token=secret&api_key=secret",
        api_key="", model="demo",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        result = await runner._probe_basic_completion(client)

    assert len(calls) == 1
    assert calls[0].url.path == "/v1/chat/completions"
    assert result.status == "fail"
    assert "未识别" in result.conclusion
    assert "Bearer secret" not in str(result.response)
    assert runner._active_exchanges[0]["request"]["url"] == "https://model.test/v1/chat/completions"


@pytest.mark.parametrize(("status", "body", "expected"), [
    (402, {"error": {"message": "credit balance is too low"}}, "余额不足"),
    (403, {"error": {"code": "blade_agent_required"}}, "未识别"),
    (429, {"error": "rate limit"}, "过于频繁"),
    (503, {"type": "billing_unavailable"}, "计费服务"),
])
@pytest.mark.asyncio
async def test_system_failures_cannot_prove_format_strictness_or_disable_vision(status, body, expected):
    runner = ModelProbeRunner(base_url="https://model.test/v1", api_key="", model="demo", retry_backoff=0)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: httpx.Response(status, json=body))
    ) as client:
        strict = await runner._probe_strictness(client)
        thinking = await runner._probe_thinking_format(client)
        off = await runner._probe_thinking_off(client, "openrouter_reasoning")
        vision = await runner._probe_vision(client, None, False)

    assert strict.status == "warn" and expected in strict.detail
    assert thinking.status == "fail" and thinking.suggests == {} and expected in thinking.conclusion
    assert off.status == "warn" and expected in off.detail
    assert vision.status == "warn" and vision.suggests == {} and expected in vision.detail


@pytest.mark.asyncio
async def test_connectivity_checks_model_list_and_stops_on_billing():
    runner = ModelProbeRunner(base_url="https://model.test/v1", api_key="", model="demo")
    responses = iter([httpx.Response(200, text="<html>Proxy</html>"), httpx.Response(402)])
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _: next(responses))
    ) as client:
        invalid = await runner._probe_connectivity(client)
        billing = await runner._probe_connectivity(client)

    assert invalid.status == "warn"
    assert "模型列表" in invalid.conclusion
    assert billing.status == "fail"
    assert "余额不足" in billing.conclusion


@pytest.mark.asyncio
async def test_tool_probes_keep_capabilities_when_gateway_access_is_denied():
    requests = []

    def respond(request):
        body = json.loads(request.content)
        requests.append(body)
        if "tool_choice" in body or body["messages"][-1]["role"] == "tool":
            return httpx.Response(403, json={"code": "blade_agent_required"})
        event = {"choices": [{"delta": {"tool_calls": [{
            "index": 0, "id": "call_1",
            "function": {"name": "read_file", "arguments": "{}"},
        }]}, "finish_reason": "tool_calls"}]}
        return httpx.Response(200, text=f"data: {json.dumps(event)}\n\n")

    runner = ModelProbeRunner(base_url="https://model.test/v1", api_key="", model="demo")
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        choice = await runner._probe_tool_call(client)
        continuation = await runner._probe_tool_continuation(client, "none")

    assert len(requests) == 3
    assert choice.status == "warn" and "未识别" in choice.detail
    assert "supports_tool_choice" not in choice.suggests
    assert continuation.status == "warn" and "未识别" in continuation.detail
    assert continuation.suggests == {}


@pytest.mark.asyncio
async def test_thinking_format_reports_failed_off_requests():
    def respond(request):
        body = json.loads(request.content)
        if body.get("reasoning", {}).get("effort") == "none":
            return httpx.Response(429, json={"error": "rate limit"})
        delta = {"content": "ok"}
        if body.get("reasoning", {}).get("effort"):
            delta["reasoning_content"] = "reasoning"
        event = {"choices": [{"delta": delta, "finish_reason": "stop"}]}
        return httpx.Response(200, text=f"data: {json.dumps(event)}\n\n")

    runner = ModelProbeRunner(
        base_url="https://model.test/v1", api_key="", model="demo",
        dialect_hint="openrouter", retry_backoff=0,
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        result = await runner._probe_thinking_format(client)

    assert result.status == "warn" and "过于频繁" in result.detail
    assert result.suggests == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("stream_error", [False, True])
async def test_runtime_does_not_retry_quota_errors(monkeypatch, stream_error):
    from blade_agent.host.llm.client import OpenAICompatLLMClient
    from blade_agent.host.llm.errors import ProviderLLMError

    calls = []

    def respond(request):
        calls.append(request)
        error = {"error": {"type": "insufficient_quota"}}
        if stream_error:
            return httpx.Response(
                200, headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(error)}\n\n",
            )
        return httpx.Response(429, json=error)

    class MockClient(httpx.AsyncClient):
        def __init__(self, **kwargs):
            kwargs["transport"] = httpx.MockTransport(respond)
            super().__init__(**kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", MockClient)
    client = OpenAICompatLLMClient(
        config.LLMProfile(api_base="https://model.test/v1", model="demo", api_key="secret"),
    )
    with pytest.raises(ProviderLLMError) as raised:
        await client.complete([{"role": "user", "content": "hi"}])

    assert raised.value.category == "billing"
    assert len(calls) == 1
