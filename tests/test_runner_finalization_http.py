"""Finalization must release HTTP capacity through the real receive middleware."""

import asyncio

import httpx
import pytest
from fastapi import FastAPI, Request
from starlette.middleware.base import BaseHTTPMiddleware

from blade_agent.server.http_admission import HTTPAdmission, HTTPBudgets, Limits, overload_response
from blade_agent.server.runner_finalization import _until_disconnect


@pytest.mark.asyncio
@pytest.mark.parametrize("failed", [False, True], ids=["success", "failure"])
async def test_finished_finalization_releases_http_capacity(failed):
    app = FastAPI()

    async def passthrough(request, call_next):
        return await call_next(request)

    # Match the receive wrappers from auth and session-owner middleware.
    for _ in range(2):
        app.add_middleware(BaseHTTPMiddleware, dispatch=passthrough)

    @app.post("/internal/runner/finalization/generate")
    async def generate(request: Request):
        await request.json()

        async def work():
            await asyncio.sleep(0)
            if failed:
                raise RuntimeError("finalization failed")
            return {"records": []}

        return await _until_disconnect(request, work())

    budgets = HTTPBudgets({"finalization": Limits(2, 1)})

    async def reject(scope, receive, send):
        await overload_response()(scope, receive, send)

    transport = httpx.ASGITransport(
        app=HTTPAdmission(app, budgets=budgets, rejection_app=reject),
        raise_app_exceptions=False,
    )
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # More requests than slots also checks that later finalizations can enter.
        for _ in range(3):
            response = await asyncio.wait_for(
                client.post("/internal/runner/finalization/generate", json={}), 1
            )
            assert response.status_code == (500 if failed else 200)
            assert budgets.active["finalization"] == 0
            assert budgets.active.get("ordinary", 0) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("category,retryable", [
    ("model_not_found", False), ("authentication", False),
    ("rate_limit", True), ("upstream_unavailable", True),
])
async def test_provider_failure_is_a_controlled_response(monkeypatch, category, retryable):
    from fastapi import FastAPI
    from blade_agent.server import runner_finalization, deps, service_auth
    from blade_agent.host.llm.errors import ProviderLLMError

    async def fail(*args):
        raise ProviderLLMError(category, "private upstream message", retryable=retryable)

    async def run_without_disconnect(request, generation):
        return await generation

    monkeypatch.setattr(deps, "get_engine", lambda: object())
    monkeypatch.setattr(runner_finalization, "generate_finalization", fail)
    monkeypatch.setattr(runner_finalization, "_until_disconnect", run_without_disconnect)
    app = FastAPI()
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    app.include_router(runner_finalization.create_finalization_router())
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/internal/runner/finalization/generate", json={
            "session_id": "s", "run_id": "r", "run_end": {"run_id": "r"}, "task": "memory",
        })
    assert response.status_code == 503
    assert response.json() == {"detail": {"category": category, "retryable": retryable}}
    assert "private" not in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc_factory,expected_category,expected_retryable",
    [
        (
            lambda: __import__(
                "blade_agent.host.llm.errors", fromlist=["ContextLengthExceeded"]
            ).ContextLengthExceeded("This model's maximum context length is 128000 tokens; secret-key-123"),
            "context_length_exceeded",
            False,
        ),
        (
            lambda: __import__(
                "blade_agent.host.llm.errors", fromlist=["ImageInputUnsupported"]
            ).ImageInputUnsupported("当前模型不支持图片输入 secret-key-123"),
            "image_input_unsupported",
            False,
        ),
        (
            lambda: __import__(
                "blade_agent.host.llm.errors", fromlist=["IncompleteStreamError"]
            ).IncompleteStreamError("stream truncated mid-frame secret-key-123"),
            "incomplete_stream",
            True,
        ),
        (
            lambda: __import__(
                "blade_agent.host.llm.errors", fromlist=["EmptyResponseError"]
            ).EmptyResponseError("empty model response secret-key-123"),
            "empty_response",
            True,
        ),
        (
            lambda: __import__("openai", fromlist=["APIStatusError"]).APIStatusError(
                "Prompt too long secret-key-123",
                response=httpx.Response(
                    413,
                    json={"error": {"code": "context_length_exceeded", "message": "Prompt too long secret-key-123"}},
                    request=httpx.Request("POST", "https://llm.example/v1/chat/completions"),
                ),
                body={"error": {"code": "context_length_exceeded", "message": "Prompt too long secret-key-123"}},
            ),
            "context_length_exceeded",
            False,
        ),
        (
            lambda: __import__("openai", fromlist=["BadRequestError"]).BadRequestError(
                "Invalid request schema secret-key-123",
                response=httpx.Response(
                    400,
                    json={"error": {"type": "invalid_request_error", "message": "Invalid request schema secret-key-123"}},
                    request=httpx.Request("POST", "https://llm.example/v1/chat/completions"),
                ),
                body={"error": {"type": "invalid_request_error", "message": "Invalid request schema secret-key-123"}},
            ),
            "invalid_request",
            False,
        ),
    ],
)
async def test_semantic_and_stream_llm_errors_return_controlled_503_without_traceback(
    monkeypatch, caplog, exc_factory, expected_category, expected_retryable
):
    import logging
    from types import SimpleNamespace
    from blade_agent.server import deps, runner_finalization, service_auth

    class _FakeLLM:
        async def complete(self, *args, **kwargs):
            raise exc_factory()

    class _FakeEngine:
        _memory_store = object()
        _memory_service = object()

        def get_session(self, session_id: str):
            return SimpleNamespace(
                id=session_id,
                user_id="u1",
                memory_enabled=True,
                solution_id="",
                biz_role_id="",
                intent="已有标题",
            )

        def _get_session_llm(self, session_id: str, model: str | None = None):
            return _FakeLLM()

    monkeypatch.setattr(deps, "get_engine", lambda: _FakeEngine())
    monkeypatch.setattr(runner_finalization, "is_low_value_session", lambda _msgs: False)
    monkeypatch.setattr(
        runner_finalization,
        "should_start_memory_review",
        lambda _pending: SimpleNamespace(should_review=True, reason="ready"),
    )

    app = FastAPI()
    app.dependency_overrides[service_auth.require_service_auth] = lambda: None
    app.include_router(runner_finalization.create_finalization_router())

    caplog.set_level(logging.WARNING, logger=runner_finalization.__name__)
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        response = await client.post(
            "/internal/runner/finalization/generate",
            json={
                "session_id": "s-overflow",
                "run_id": "r-overflow",
                "task": "memory",
                "run_end": {"run_id": "r-overflow", "status": "completed", "timestamp": 1700000000},
                "entries": [
                    {
                        "id": "u1",
                        "kind": "message",
                        "log_seq": 1,
                        "message": {"role": "user", "content": "请记住我的偏好"},
                    },
                    {
                        "id": "a1",
                        "parent_id": "u1",
                        "kind": "message",
                        "log_seq": 2,
                        "message": {"role": "assistant", "content": "好的，已了解"},
                    },
                ],
            },
        )

    assert response.status_code == 503
    assert response.json() == {
        "detail": {"category": expected_category, "retryable": expected_retryable}
    }
    assert "secret-key-123" not in response.text
    assert "secret-key-123" not in caplog.text
    assert "Traceback" not in caplog.text
    matching = [
        rec for rec in caplog.records if "Finalization LLM failure classified" in rec.getMessage()
    ]
    assert len(matching) == 1
    assert matching[0].exc_info is None
