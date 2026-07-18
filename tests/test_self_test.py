from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.host.self_test import run_engine_self_test


class _FakeLLM:
    def __init__(self, response: dict[str, Any] | Exception) -> None:
        self.response = response

    async def complete(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        del args, kwargs
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class _FakeResponse:
    status_code = 200

    def raise_for_status(self) -> None:
        return None


class _FakeClient:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *args: Any) -> None:
        del args

    async def get(self, *args: Any, **kwargs: Any) -> _FakeResponse:
        del args, kwargs
        return _FakeResponse()


def _engine(response: dict[str, Any] | Exception, *, remote: bool = True):
    return SimpleNamespace(
        _profile=SimpleNamespace(model="fake-model", context_window=0),
        _llm=_FakeLLM(response),
        skill_registry=SimpleNamespace(
            remote_configured=remote,
            _registry_url="https://hub.example" if remote else "",
        ),
    )


@pytest.mark.asyncio
async def test_self_test_checks_llm_and_blade_hub(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "blade_agent.host.self_test.httpx.AsyncClient",
        lambda *args, **kwargs: _FakeClient(),
    )

    result = await run_engine_self_test(_engine({"content": "OK"}))

    assert result["status"] == "healthy"
    assert [step["name"] for step in result["steps"]] == [
        "大模型响应",
        "Blade Hub 连通",
    ]


@pytest.mark.asyncio
async def test_self_test_reports_llm_and_hub_failures() -> None:
    result = await run_engine_self_test(_engine(RuntimeError("boom"), remote=False))

    assert result["status"] == "unhealthy"
    assert [step["status"] for step in result["steps"]] == ["unhealthy", "unhealthy"]
