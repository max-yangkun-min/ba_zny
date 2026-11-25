import json
from types import SimpleNamespace
from threading import get_ident

import httpx
import pytest

from blade_agent.host.llm.config import LLMProfile
from blade_agent.server.routes import llm


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["secret", ""])
async def test_completion_forwards_tools_with_user_credentials_off_loop(monkeypatch, key):
    main_thread = get_ident()
    seen = []
    def resolve(model, user_id):
        assert get_ident() != main_thread
        assert (model, user_id) == ('provider::model', 'alice')
        return LLMProfile(api_base='https://model.test/v1', model='wire-model', api_key=key, extra_headers={'X-User-ID': 'alice'}, extra_body={}, request_timeout_seconds=30)
    monkeypatch.setattr(llm, 'resolve_profile', resolve)
    def upstream(request):
        seen.append(json.loads(request.content))
        assert request.headers.get('authorization') == ('Bearer secret' if key else None)
        assert request.headers['x-user-id'] == 'alice'
        return httpx.Response(200, json={'id': 'completion-1', 'object': 'chat.completion', 'created': 1, 'model': 'wire-model', 'choices': [{'index': 0, 'finish_reason': 'tool_calls', 'message': {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'call-1', 'type': 'function', 'function': {'name': 'title', 'arguments': '{"showInActivities":false}'}}]}}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}})
    original = httpx.AsyncClient
    class MockClient(original):
        def __init__(self, **kwargs):
            kwargs["transport"] = httpx.MockTransport(upstream)
            super().__init__(**kwargs)
    monkeypatch.setattr(llm.httpx, 'AsyncClient', MockClient)
    body = llm.ChatCompletionRequest(model='provider::model', messages=[{'role': 'user', 'content': '记住'}], tools=[{'type': 'function', 'function': {'name': 'title', 'parameters': {'type': 'object'}}}], tool_choice='required')
    result = await llm.create_chat_completion(body, SimpleNamespace(user_id='alice'))
    assert result.choices[0].message.tool_calls[0].function.arguments == '{"showInActivities":false}'
    assert result.usage.total_tokens == 15
    assert len(seen) == 1
    assert seen[0]['tools'] == body.tools
    assert seen[0]['model'] == 'wire-model'
    assert seen[0]['stream'] is False


def test_streaming_is_rejected():
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        llm.ChatCompletionRequest(model='test', messages=[{'role': 'user', 'content': 'hi'}], stream=True)


@pytest.mark.asyncio
async def test_route_requires_authentication(monkeypatch):
    from fastapi import FastAPI, HTTPException
    from blade_agent.server import deps
    app = FastAPI()
    app.include_router(llm.router)
    async def reject():
        raise HTTPException(401, 'Unauthorized')
    app.dependency_overrides[deps.get_current_auth] = reject
    monkeypatch.setattr(llm, 'resolve_profile', lambda *_: pytest.fail('unauthenticated model call'))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        response = await client.post('/api/llm/chat/completions', json={'model': 'test', 'messages': [{'role': 'user', 'content': 'hi'}]})
    assert response.status_code == 401


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "payload", "expected_status", "detail"),
    [
        (400, {"error": "Unknown parameter"}, 400, "Unknown parameter"),
        (401, {}, 401, "身份验证失败"),
        (402, {}, 402, "余额不足"),
        (403, {"code": "blade_agent_required"}, 403, "未识别当前 Blade Agent"),
        (404, {"code": "model_not_found"}, 404, "模型未开放或不存在"),
        (413, {}, 413, "附件过大"),
        (422, {"detail": "Bearer private"}, 422, "HTTP 422"),
        (429, {"type": "insufficient_quota"}, 429, "余额不足"),
        (500, {"detail": "Unknown gateway error"}, 502, "HTTP 500"),
        (503, {"code": "billing_unavailable"}, 503, "计费服务"),
        (None, httpx.ReadTimeout("private"), 504, "超时"),
        (None, httpx.ConnectError("private"), 502, "无法连接"),
    ],
)
async def test_proxy_forwards_status_and_safe_detail(monkeypatch, status, payload, expected_status, detail):
    from fastapi import HTTPException

    monkeypatch.setattr(llm, "resolve_profile", lambda *_: LLMProfile(
        api_base="https://model.test/v1", model="demo", api_key="private",
    ))

    def upstream(_request):
        if isinstance(payload, Exception):
            raise payload
        return httpx.Response(status, json=payload)

    original = httpx.AsyncClient

    class MockClient(original):
        def __init__(self, **kwargs):
            kwargs["transport"] = httpx.MockTransport(upstream)
            super().__init__(**kwargs)

    monkeypatch.setattr(llm.httpx, "AsyncClient", MockClient)
    body = llm.ChatCompletionRequest(model="demo", messages=[{"role": "user", "content": "hi"}])
    with pytest.raises(HTTPException) as raised:
        await llm.create_chat_completion(body, SimpleNamespace(user_id="alice"))
    assert raised.value.status_code == expected_status
    assert detail in raised.value.detail
    assert "private" not in raised.value.detail
