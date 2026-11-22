from __future__ import annotations

import asyncio
import json
from threading import get_ident
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI, HTTPException

from blade_agent.server import deps
from blade_agent.server import runner_finalization as finalization


def _title_route():
    app = FastAPI()
    app.include_router(finalization.create_finalization_router())
    return next(route.endpoint for route in app.routes if route.path == "/internal/runner/finalization/generate")


@pytest.mark.asyncio
async def test_session_title_route_requires_nonempty_text_fields() -> None:
    payload = {"session_id": "s1", "run_id": "r1", "task": "session_title", "model": "selected", "prompt": "用户请求"}
    for key in ("session_id", "run_id", "model", "prompt"):
        with pytest.raises(HTTPException) as error:
            await _title_route()({**payload, key: " "}, None)
        assert error.value.status_code == 422


@pytest.mark.asyncio
@pytest.mark.parametrize("result", ["title", "content_json", "malformed", "model_error", "resolver_error"])
async def test_session_title_route_uses_session_model_and_degrades(
    result: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    loop_thread = get_ident()
    response_payload = (
        {"content": json.dumps({"title": "  季度 \n 报告 " + "长" * 40})}
        if result == "content_json"
        else {"tool_calls": [{"function": {
            "name": "submit_session_title",
            "arguments": json.dumps({"title": "  季度 \n 报告 " + "长" * 40}) if result == "title" else "malformed",
        }}]}
    )
    complete = AsyncMock(return_value=response_payload)
    if result == "model_error":
        complete.side_effect = TimeoutError

    resolved = []

    def resolve(sid: str, model: str):
        resolved.append((sid, model, get_ident()))
        if result == "resolver_error":
            raise RuntimeError("no session credential")
        return SimpleNamespace(complete=complete)

    monkeypatch.setattr(deps, "get_engine", lambda: SimpleNamespace(_get_session_llm=resolve))
    request = SimpleNamespace(receive=AsyncMock(side_effect=_wait_for_disconnect))
    response = await _title_route()(
        {"task": "session_title", "session_id": "s1", "run_id": "r1", "model": "selected", "prompt": "  用户请求  "},
        request,
    )
    assert len(resolved) == 1
    sid, model, thread = resolved[0]
    assert (sid, model) == ("s1", "selected")
    assert thread != loop_thread
    if result in {"title", "content_json"}:
        assert response == {"title": ("季度 报告 " + "长" * 40)[:28]}
    else:
        assert response == {}
    if result == "resolver_error":
        complete.assert_not_awaited()
    else:
        complete.assert_awaited_once()
        args, kwargs = complete.await_args
        assert args[0][-1] == {"role": "user", "content": "用户请求"}
        assert kwargs["config"].model == "selected"
        assert set(kwargs["tools"][0]["function"]["parameters"]["properties"]) == {"title"}


async def _wait_for_disconnect():
    await asyncio.Future()
