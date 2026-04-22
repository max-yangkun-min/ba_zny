from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.tool_host import SearchToolProvider

from tests.test_orchestrator_chat import _StubLLM
from tests.test_orchestrator_engine import _FileOnlyRuntime


class _FakeResponse:
    def __init__(
        self,
        payload: dict[str, Any],
        *,
        status_code: int = 200,
        url: str = "https://api.search.brave.com/res/v1/web/search",
    ) -> None:
        self._payload = payload
        self.status_code = status_code
        self.request = httpx.Request("GET", url)

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError(
                f"{self.status_code} error",
                request=self.request,
                response=httpx.Response(self.status_code, request=self.request),
            )

    def json(self) -> dict[str, Any]:
        return self._payload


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

            async def get(self, url: str, *, params: dict[str, Any]) -> _FakeResponse:
                factory.calls.append({"url": url, "params": params})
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
async def test_web_search_returns_results(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "web": {
                        "results": [
                            {
                                "title": "Blade Agent",
                                "url": "https://example.com/blade",
                                "description": "搜索结果摘要",
                            }
                        ]
                    }
                }
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.search.httpx.AsyncClient", factory)
    provider = SearchToolProvider(api_key="brave-key")

    result = await provider.call_tool(
        "WebSearch",
        {"query": "blade agent", "count": 50},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert json.loads(result.output) == [
        {
            "title": "Blade Agent",
            "url": "https://example.com/blade",
            "description": "搜索结果摘要",
        }
    ]
    assert factory.client_kwargs == [
        {
            "headers": {
                "Accept": "application/json",
                "X-Subscription-Token": "brave-key",
            }
        }
    ]
    assert factory.calls == [
        {
            "url": "https://api.search.brave.com/res/v1/web/search",
            "params": {"q": "blade agent", "count": 20},
        }
    ]


@pytest.mark.asyncio
async def test_web_fetch_returns_summary_when_available(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "web": {
                        "results": [
                            {
                                "title": "Brave Search",
                                "url": "https://example.com/brave",
                                "description": "Brave 简介",
                            }
                        ]
                    },
                    "summarizer": {"key": "summary-key-1"},
                }
            ),
            _FakeResponse(
                {
                    "summary": {
                        "text": "第一段摘要",
                    },
                    "enrichments": {
                        "results": [
                            {"summary": "第二段摘要"},
                        ]
                    },
                }
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.search.httpx.AsyncClient", factory)
    provider = SearchToolProvider(api_key="brave-key")

    result = await provider.call_tool(
        "WebFetch",
        {"query": "brave search"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert json.loads(result.output) == {
        "summary": "第一段摘要\n\n第二段摘要",
        "results": [
            {
                "title": "Brave Search",
                "url": "https://example.com/brave",
                "description": "Brave 简介",
            }
        ],
    }
    assert factory.calls == [
        {
            "url": "https://api.search.brave.com/res/v1/web/search",
            "params": {"q": "brave search", "summary": 1},
        },
        {
            "url": "https://api.search.brave.com/res/v1/summarizer/search",
            "params": {"key": "summary-key-1"},
        }
    ]


@pytest.mark.asyncio
async def test_web_fetch_returns_null_summary_when_missing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "web": {
                        "results": [
                            {
                                "title": "No Summary",
                                "url": "https://example.com/no-summary",
                                "description": "没有摘要",
                            }
                        ]
                    },
                    "summarizer": {},
                }
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.search.httpx.AsyncClient", factory)
    provider = SearchToolProvider(api_key="brave-key")

    result = await provider.call_tool(
        "WebFetch",
        {"query": "no summary"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert json.loads(result.output) == {
        "summary": None,
        "results": [
            {
                "title": "No Summary",
                "url": "https://example.com/no-summary",
                "description": "没有摘要",
            }
        ],
    }
    assert factory.calls == [
        {
            "url": "https://api.search.brave.com/res/v1/web/search",
            "params": {"q": "no summary", "summary": 1},
        }
    ]


@pytest.mark.asyncio
async def test_search_tool_returns_error_on_httpx_exception(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory(
        [
            httpx.ConnectError(
                "network down",
                request=httpx.Request("GET", "https://api.search.brave.com/res/v1/web/search"),
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.search.httpx.AsyncClient", factory)
    provider = SearchToolProvider(api_key="brave-key")

    result = await provider.call_tool(
        "WebSearch",
        {"query": "blade agent"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert json.loads(result.output) == {"error": "搜索失败: network down"}


@pytest.mark.asyncio
async def test_search_tool_uses_configured_base_url(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "web": {
                        "results": [
                            {
                                "title": "Blade Agent",
                                "url": "https://example.com/blade",
                                "description": "搜索结果摘要",
                            }
                        ]
                    }
                },
                url="https://search-proxy.example.com/res/v1/web/search",
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.search.httpx.AsyncClient", factory)
    provider = SearchToolProvider(
        api_key="brave-key",
        base_url="https://search-proxy.example.com/",
    )

    result = await provider.call_tool(
        "WebSearch",
        {"query": "blade agent"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert json.loads(result.output)[0]["title"] == "Blade Agent"
    assert factory.calls == [
        {
            "url": "https://search-proxy.example.com/res/v1/web/search",
            "params": {"q": "blade agent", "count": 5},
        }
    ]


@pytest.mark.asyncio
async def test_search_tool_logs_and_falls_back_when_exception_str_is_empty(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    factory = _AsyncClientFactory(
        [
            httpx.ConnectTimeout(
                "",
                request=httpx.Request("GET", "https://api.search.brave.com/res/v1/web/search"),
            )
        ]
    )
    monkeypatch.setattr("blade_agent.host.tool_host.search.httpx.AsyncClient", factory)
    provider = SearchToolProvider(api_key="brave-key")

    with caplog.at_level("WARNING", logger="blade_agent.host.tool_host.search"):
        result = await provider.call_tool(
            "WebSearch",
            {"query": "blade agent"},
            context=_context(tmp_path),
        )

    assert result.is_error is True
    assert json.loads(result.output) == {"error": "搜索失败: ConnectTimeout"}
    assert any("Brave search failed" in record.message for record in caplog.records)


def test_engine_does_not_register_search_provider_without_api_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.delenv("BRAVE_SEARCH_BASE_URL", raising=False)

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert "search" not in engine.tool_registry.provider_names()


def test_engine_does_not_register_search_provider_with_base_url_only(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.delenv("BRAVE_SEARCH_API_KEY", raising=False)
    monkeypatch.setenv("BRAVE_SEARCH_BASE_URL", "https://search-proxy.example.com")

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert "search" not in engine.tool_registry.provider_names()


def test_engine_registers_search_provider_with_api_key(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("BRAVE_SEARCH_API_KEY", "brave-key")

    engine = Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert "search" in engine.tool_registry.provider_names()


def test_engine_passes_configured_search_base_url(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    captured: dict[str, str] = {}

    class _FakeSearchToolProvider:
        name = "search"

        def __init__(self, api_key: str, *, base_url: str) -> None:
            captured["api_key"] = api_key
            captured["base_url"] = base_url

        def list_tools(self) -> list[Any]:
            return []

    monkeypatch.setenv("BRAVE_SEARCH_API_KEY", "brave-key")
    monkeypatch.setenv("BRAVE_SEARCH_BASE_URL", "https://search-proxy.example.com")
    monkeypatch.setattr("blade_agent.host.engine.SearchToolProvider", _FakeSearchToolProvider)

    Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )

    assert captured == {
        "api_key": "brave-key",
        "base_url": "https://search-proxy.example.com",
    }
