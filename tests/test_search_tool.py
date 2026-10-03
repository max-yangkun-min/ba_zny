from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.engine import Engine
from blade_agent.host.llm import EngineConfig
from blade_agent.host.tool_host import (
    SearchToolProvider,
    WebAccessConfig,
    WebFetchProvider,
)

from tests._helpers.engine import _StubLLM, _FileOnlyRuntime

_CONFIG = WebAccessConfig(api_key="exa-key")


class _FakeResponse:
    def __init__(self, payload: dict[str, Any], *, status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code
        self.request = httpx.Request("POST", "https://api.exa.ai/search")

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

            async def post(self, url: str, *, json: dict[str, Any]) -> _FakeResponse:
                factory.calls.append({"url": url, "body": json})
                response = factory._responses.pop(0)
                if isinstance(response, Exception):
                    raise response
                return response

        return _FakeAsyncClient()


def _patch(monkeypatch: pytest.MonkeyPatch, factory: _AsyncClientFactory) -> None:
    monkeypatch.setattr(
        "blade_agent.host.tool_host.web.exa_client.httpx.AsyncClient", factory
    )


def _context(tmp_path: Path) -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(tmp_path))


@pytest.mark.asyncio
async def test_web_search_maps_filters_and_returns_results(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "results": [
                        {
                            "title": "增值税加计抵减",
                            "url": "https://www.chinatax.gov.cn/a.htm",
                            "text": "政策正文片段",
                            "publishedDate": "2026-02-03T00:00:00.000Z",
                        }
                    ],
                    "costDollars": {"total": 0.007},
                }
            )
        ]
    )
    _patch(monkeypatch, factory)

    result = await SearchToolProvider(lambda: _CONFIG).call_tool(
        "search:WebSearch",
        {
            "description": "查政策",
            "query": "增值税加计抵减",
            "count": 3,
            "domains": ["chinatax.gov.cn"],
            "published_after": "2026-01-01",
        },
        context=_context(tmp_path),
    )

    assert result.is_error is False
    body = factory.calls[0]["body"]
    assert factory.calls[0]["url"] == "https://api.exa.ai/search"
    assert body["numResults"] == 3
    assert body["includeDomains"] == ["chinatax.gov.cn"]
    # 只写日期时补成 Exa 要的 ISO 8601，否则过滤条件会被整条忽略。
    assert body["startPublishedDate"] == "2026-01-01T00:00:00.000Z"
    assert factory.client_kwargs[0]["headers"]["x-api-key"] == "exa-key"

    payload = json.loads(result.output)
    assert payload[0]["url"] == "https://www.chinatax.gov.cn/a.htm"
    assert payload[0]["text"] == "政策正文片段"


@pytest.mark.asyncio
async def test_web_search_reports_auth_failure(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _patch(monkeypatch, _AsyncClientFactory([_FakeResponse({}, status_code=401)]))

    result = await SearchToolProvider(lambda: _CONFIG).call_tool(
        "search:WebSearch",
        {"description": "查资料", "query": "test"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    # 分类要落到 auth，不能表现成"网上没有结果"。
    assert "auth" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_web_fetch_surfaces_per_url_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Exa 抓不到时整体仍是 HTTP 200，错误只在 statuses 里。"""
    _patch(
        monkeypatch,
        _AsyncClientFactory(
            [
                _FakeResponse(
                    {
                        "results": [],
                        "statuses": [
                            {
                                "id": "https://www.mof.gov.cn",
                                "status": "error",
                                "error": {"message": "fetch failed"},
                            }
                        ],
                    }
                )
            ]
        ),
    )

    result = await WebFetchProvider(lambda: _CONFIG).call_tool(
        "webfetch:WebFetch",
        {"description": "读网页", "url": "https://www.mof.gov.cn"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert "fetch failed" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_web_fetch_tells_agent_when_content_is_cached(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "results": [
                        {
                            "url": "https://example.com/policy",
                            "title": "公告",
                            "text": "正文",
                        }
                    ],
                    "statuses": [
                        {
                            "id": "https://example.com/policy",
                            "status": "success",
                            "source": "cached",
                        }
                    ],
                }
            )
        ]
    )
    _patch(monkeypatch, factory)

    result = await WebFetchProvider(lambda: _CONFIG).call_tool(
        "webfetch:WebFetch",
        {"description": "读网页", "url": "https://example.com/policy"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    # 内容可能是旧的这件事必须让智能体看见，否则它无从判断要不要重取。
    assert "缓存" in result.output
    assert factory.calls[0]["body"]["livecrawl"] == "fallback"


@pytest.mark.asyncio
async def test_web_fetch_fresh_requests_live_crawl(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "results": [
                        {"url": "https://example.com/x", "title": "", "text": "正文"}
                    ],
                    "statuses": [
                        {
                            "id": "https://example.com/x",
                            "status": "success",
                            "source": "crawled",
                        }
                    ],
                }
            )
        ]
    )
    _patch(monkeypatch, factory)

    await WebFetchProvider(lambda: _CONFIG).call_tool(
        "webfetch:WebFetch",
        {"description": "读网页", "url": "https://example.com/x", "fresh": True},
        context=_context(tmp_path),
    )

    assert factory.calls[0]["body"]["livecrawl"] == "always"


@pytest.mark.asyncio
async def test_web_fetch_matches_result_by_requested_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Exa 跟完重定向后返回的 url 与请求地址不同，不能因此判成抓取失败。"""
    _patch(
        monkeypatch,
        _AsyncClientFactory(
            [
                _FakeResponse(
                    {
                        "results": [
                            {
                                "id": "https://example.com/a",
                                "url": "https://www.example.com/a?from=redirect",
                                "title": "公告",
                                "text": "正文",
                            }
                        ],
                        "statuses": [
                            {
                                "id": "https://example.com/a",
                                "status": "success",
                                "source": "crawled",
                            }
                        ],
                    }
                )
            ]
        ),
    )

    result = await WebFetchProvider(lambda: _CONFIG).call_tool(
        "webfetch:WebFetch",
        {"description": "读网页", "url": "https://example.com/a"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "正文" in result.output


@pytest.mark.asyncio
async def test_bad_proxy_is_not_reported_as_invalid_json(tmp_path: Path) -> None:
    """代理写错是配置问题，不能报成响应读不懂——设置页要靠这句话给管理员指路。"""
    bad = WebAccessConfig(api_key="exa-key", proxy="not a url")
    provider = SearchToolProvider(lambda: bad)

    result = await provider.call_tool(
        "search:WebSearch",
        {"description": "查资料", "query": "test"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    error = json.loads(result.output)["error"]
    assert "代理地址" in error
    assert "JSON" not in error


def _engine(tmp_path: Path) -> Engine:
    return Engine(
        tmp_path / "skills",
        tmp_path / "workspace",
        EngineConfig(model="engine-model"),
        llm_client=_StubLLM(),
        execution_runtime=_FileOnlyRuntime(),
    )


@pytest.mark.usefixtures("offline_model_metadata")
def test_web_tools_absent_until_configured(tmp_path: Path) -> None:
    engine = _engine(tmp_path)

    assert "search" not in engine.tool_registry.provider_names()
    assert "webfetch" not in engine.tool_registry.provider_names()
    assert engine.web_access_enabled is False


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_running_session_picks_up_the_new_key(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """一次会话运行会把 provider 复制进自己的工具表（ToolRegistry.subset）。

    换密钥不能只对新会话生效，否则正在跑的那一轮会一直用旧密钥到结束。
    """
    engine = _engine(tmp_path)
    engine.apply_web_access_config(WebAccessConfig(api_key="old-key"))
    run_registry = engine.tool_registry.subset(include_providers={"search"})

    engine.apply_web_access_config(WebAccessConfig(api_key="new-key"))

    factory = _AsyncClientFactory([_FakeResponse({"results": []})])
    _patch(monkeypatch, factory)
    await run_registry.call_tool(
        "search:WebSearch",
        {"description": "查资料", "query": "test"},
        context=_context(tmp_path),
    )

    assert factory.client_kwargs[0]["headers"]["x-api-key"] == "new-key"


@pytest.mark.usefixtures("offline_model_metadata")
@pytest.mark.asyncio
async def test_running_session_reports_disabled_web_access(
    tmp_path: Path,
) -> None:
    """关掉之后，已经复制出去的工具调用要明确报未配置，而不是继续用旧密钥。"""
    engine = _engine(tmp_path)
    engine.apply_web_access_config(WebAccessConfig(api_key="old-key"))
    run_registry = engine.tool_registry.subset(include_providers={"search"})

    engine.apply_web_access_config(WebAccessConfig())

    result = await run_registry.call_tool(
        "search:WebSearch",
        {"description": "查资料", "query": "test"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert "不可用" in json.loads(result.output)["error"]
    # 工具已经复制进这次运行的工具表里撤不掉，只能靠这句话让它别再调。
    assert "不要重复调用" in json.loads(result.output)["error"]


@pytest.mark.usefixtures("offline_model_metadata")
def test_web_tools_appear_and_disappear_with_config(tmp_path: Path) -> None:
    """配置改完不重启就要生效，清空后工具也要跟着消失。"""
    engine = _engine(tmp_path)

    engine.apply_web_access_config(WebAccessConfig(api_key="exa-key"))
    assert "search" in engine.tool_registry.provider_names()
    assert "webfetch" in engine.tool_registry.provider_names()
    assert engine.web_access_enabled is True

    # 重复应用同一份配置不应该抛 ToolConflictError。
    engine.apply_web_access_config(WebAccessConfig(api_key="exa-key"))
    assert "search" in engine.tool_registry.provider_names()

    engine.apply_web_access_config(WebAccessConfig())
    assert "search" not in engine.tool_registry.provider_names()
    assert "webfetch" not in engine.tool_registry.provider_names()
    assert engine.web_access_enabled is False
