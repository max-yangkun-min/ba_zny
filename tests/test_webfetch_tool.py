from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.tool_host import JinaWebFetchProvider

from tests.test_orchestrator_chat import _StubLLM
from tests.test_orchestrator_engine import _FileOnlyRuntime


class _FakeResponse:
    def __init__(
        self,
        text: str,
        *,
        status_code: int = 200,
        url: str = "https://r.jina.ai/https://example.com/docs",
    ) -> None:
        self.text = text
        self.status_code = status_code
        self.request = httpx.Request("GET", url)

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError(
                f"{self.status_code} error",
                request=self.request,
                response=httpx.Response(self.status_code, request=self.request),
            )


class _AsyncClientFactory:
    def __init__(self, responses: list[_FakeResponse | Exception]) -> None:
        self._responses = list(responses)
        self.calls: list[dict[str, Any]] = []
        self.client_kwargs: list[dict[str, Any]] = []

    def __call__(self, **kwargs: Any):
        self.client_kwargs.append(kwargs)
        factory = self

        class _FakeAsyncClient:
            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
                return None

            async def get(self, url: str) -> _FakeResponse:
                factory.calls.append({"url": url})
                response = factory._responses.pop(0)
                if isinstance(response, Exception):
                    raise response
                return response

        return _FakeAsyncClient()


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
    )


@pytest.mark.asyncio
async def test_web_fetch_returns_markdown_and_passes_prompt(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory([_FakeResponse("# Title\n\nBody")])
    monkeypatch.setattr("blade_agent.host.tool_host.webfetch.httpx.AsyncClient", factory)
    provider = JinaWebFetchProvider(api_key="jina-key")

    result = await provider.call_tool(
        "WebFetch",
        {"url": "https://example.com/docs?x=1", "prompt": "pricing table"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert result.output == "# Title\n\nBody"
    assert factory.client_kwargs == [
        {
            "headers": {
                "Accept": "text/markdown",
                "Authorization": "Bearer jina-key",
                "X-Instruction": "pricing%20table",
            },
            "timeout": 60.0,
        }
    ]
    assert factory.calls == [
        {
            "url": "https://r.jina.ai/https://example.com/docs?x=1",
        }
    ]


@pytest.mark.asyncio
async def test_web_fetch_url_encodes_non_ascii_prompt(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory([_FakeResponse("# 标题")])
    monkeypatch.setattr("blade_agent.host.tool_host.webfetch.httpx.AsyncClient", factory)
    provider = JinaWebFetchProvider(api_key="jina-key")

    result = await provider.call_tool(
        "WebFetch",
        {"url": "https://example.com", "prompt": "查询"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert factory.client_kwargs[0]["headers"]["X-Instruction"] == "%E6%9F%A5%E8%AF%A2"


@pytest.mark.asyncio
async def test_web_fetch_requires_url(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory([])
    monkeypatch.setattr("blade_agent.host.tool_host.webfetch.httpx.AsyncClient", factory)
    provider = JinaWebFetchProvider(api_key="jina-key")

    result = await provider.call_tool("WebFetch", {}, context=_context(tmp_path))

    assert result.is_error is True
    assert json.loads(result.output) == {"error": "url 参数必填"}
    assert factory.calls == []


@pytest.mark.asyncio
async def test_web_fetch_returns_json_error_on_httpx_exception(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory(
        [
            httpx.ConnectError(
                "network down",
                request=httpx.Request("GET", "https://r.jina.ai/https://example.com/docs"),
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.webfetch.httpx.AsyncClient", factory)
    provider = JinaWebFetchProvider(api_key="jina-key")

    result = await provider.call_tool(
        "WebFetch",
        {"url": "https://example.com/docs"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert json.loads(result.output) == {"error": "网页读取失败: network down"}


def test_engine_does_not_register_webfetch_without_jina_api_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.delenv("JINA_API_KEY", raising=False)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert "webfetch" not in engine.tool_registry.provider_names()
    assert "webfetch:WebFetch" not in engine.tool_registry.list_runtime_names()


def test_engine_does_not_register_webfetch_with_blank_jina_api_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.setenv("JINA_API_KEY", "   ")

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert "webfetch" not in engine.tool_registry.provider_names()


def test_engine_registers_webfetch_with_jina_api_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.setenv("JINA_API_KEY", "jina-key")

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert "webfetch" in engine.tool_registry.provider_names()
    assert "webfetch:WebFetch" in engine.tool_registry.list_runtime_names()
    assert any(
        item["function"]["name"] == "WebFetch"
        for item in engine.tool_registry.to_llm_schema()
    )
