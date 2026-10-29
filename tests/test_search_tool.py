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
        "blade_agent.host.tool_host.web.client.httpx.AsyncClient", factory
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
@pytest.mark.parametrize("provider", ["exa", "deepseek"])
async def test_running_session_picks_up_the_new_key(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, provider
) -> None:
    """一次会话运行会把 provider 复制进自己的工具表（ToolRegistry.subset）。

    换密钥不能只对新会话生效，否则正在跑的那一轮会一直用旧密钥到结束。
    """
    engine = _engine(tmp_path)
    engine.apply_web_access_config(WebAccessConfig(api_key="old-key"))
    run_registry = engine.tool_registry.subset(include_providers={"search"})

    engine.apply_web_access_config(
        WebAccessConfig(api_key="new-key", provider=provider)
    )

    factory = _AsyncClientFactory([_FakeResponse({"results": []})])
    _patch(monkeypatch, factory)
    await run_registry.call_tool(
        "search:WebSearch",
        {"description": "查资料", "query": "test"},
        context=_context(tmp_path),
    )

    headers = factory.client_kwargs[0]["headers"]
    if provider == "deepseek":
        assert headers["Authorization"] == "Bearer new-key"
        assert factory.calls[0]["url"] == "https://api.deepseek.com/v1/tools/search"
    else:
        assert headers["x-api-key"] == "new-key"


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
    assert "不要重复调用" in json.loads(result.output)["error"]


@pytest.mark.usefixtures("offline_model_metadata")
def test_web_tools_appear_and_disappear_with_config(tmp_path: Path) -> None:
    """配置改完不重启就要生效，清空后工具也要跟着消失。"""
    engine = _engine(tmp_path)

    engine.apply_web_access_config(WebAccessConfig(api_key="exa-key"))
    assert "search" in engine.tool_registry.provider_names()
    assert "webfetch" in engine.tool_registry.provider_names()
    assert engine.web_access_enabled is True

    engine.apply_web_access_config(WebAccessConfig(api_key="exa-key"))
    assert "search" in engine.tool_registry.provider_names()

    engine.apply_web_access_config(WebAccessConfig())
    assert "search" not in engine.tool_registry.provider_names()
    assert "webfetch" not in engine.tool_registry.provider_names()
    assert engine.web_access_enabled is False


@pytest.mark.asyncio
async def test_deepseek_search_maps_filters_and_summary(monkeypatch, tmp_path):
    config = WebAccessConfig(api_key="ds-key", provider="deepseek")
    factory = _AsyncClientFactory(
        [
            _FakeResponse(
                {
                    "results": [
                        {
                            "title": "政策",
                            "url": "https://example.com/a",
                            "summary": "摘要",
                            "snippet": "短摘要",
                            "date": "2026-01-02T00:00:00Z",
                        }
                    ]
                }
            )
        ]
    )
    _patch(monkeypatch, factory)
    result = await SearchToolProvider(lambda: config).call_tool(
        "search:WebSearch",
        {
            "query": "政策",
            "count": 3,
            "domains": ["a.cn", "b.cn"],
            "published_after": "2026-01-01",
        },
        context=_context(tmp_path),
    )
    assert not result.is_error
    assert factory.calls == [
        {
            "url": "https://api.deepseek.com/v1/tools/search",
            "body": {
                "query": "政策 site:a.cn OR site:b.cn after:2026-01-01",
                "count": 3,
            },
        }
    ]
    assert factory.client_kwargs[0]["headers"] == {
        "Authorization": "Bearer ds-key",
        "Content-Type": "application/json",
    }
    assert json.loads(result.output)[0] == {
        "title": "政策",
        "url": "https://example.com/a",
        "text": "摘要",
        "published_date": "2026-01-02T00:00:00Z",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query,domains",
    [("税" * 129, []), ("税" * 120, ["example.com"]), ("税", ["a.cn OR x"])],
    ids=["query-too-long", "filters-too-long", "invalid-domain"],
)
async def test_deepseek_rejects_invalid_query_before_request(
    monkeypatch, tmp_path, query, domains
):
    factory = _AsyncClientFactory([])
    _patch(monkeypatch, factory)
    result = await SearchToolProvider(
        lambda: WebAccessConfig(api_key="ds-key", provider="deepseek")
    ).call_tool(
        "WebSearch", {"query": query, "domains": domains}, context=_context(tmp_path)
    )
    assert result.is_error
    assert not factory.calls


@pytest.mark.asyncio
@pytest.mark.parametrize("fresh", [False, True])
async def test_deepseek_fetch_and_refresh_limit(monkeypatch, tmp_path, fresh):
    factory = _AsyncClientFactory(
        [_FakeResponse({"title": "公告", "content": "正" * 21000})]
    )
    _patch(monkeypatch, factory)
    result = await WebFetchProvider(
        lambda: WebAccessConfig(api_key="ds-key", provider="deepseek")
    ).call_tool(
        "WebFetch",
        {"url": "https://example.com", "fresh": fresh},
        context=_context(tmp_path),
    )
    if fresh:
        assert result.is_error
        assert "不支持强制刷新" in result.output
        assert not factory.calls
    else:
        assert not result.is_error
        assert "正" * 20000 in result.output
        assert "正" * 20001 not in result.output
        assert factory.calls == [
            {
                "url": "https://api.deepseek.com/v1/tools/fetch",
                "body": {"url": "https://example.com"},
            }
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response,error",
    [
        (_FakeResponse({}, status_code=401), "auth"),
        (_FakeResponse({}), "invalid_response"),
    ],
)
async def test_deepseek_search_reports_failure(monkeypatch, tmp_path, response, error):
    _patch(monkeypatch, _AsyncClientFactory([response]))
    result = await SearchToolProvider(
        lambda: WebAccessConfig(api_key="ds-key", provider="deepseek")
    ).call_tool("WebSearch", {"query": "test"}, context=_context(tmp_path))
    assert result.is_error
    assert error in result.output


def test_web_access_provider_switch_clears_credentials_and_reloads():
    from blade_agent.server.routes.admin_web_access import WebAccessInput, _merge
    from blade_agent.server.web_access_config import WebAccessSettingsStore

    class Preferences:
        def get_preference(self, *_args):
            return self.value

        def set_preference(self, _user, _key, value):
            self.value = value

    current = WebAccessConfig(api_key="exa-secret", base_url="https://exa-proxy.test")
    switched = _merge(current, WebAccessInput(provider="deepseek"))
    assert switched.api_key == ""
    assert switched.base_url == "https://api.deepseek.com"
    configured = _merge(
        current, WebAccessInput(provider="deepseek", api_key="ds-secret")
    )
    store = WebAccessSettingsStore(Preferences())
    store.save(configured)
    assert store.load() == configured
    assert (
        _merge(configured, WebAccessInput(proxy="http://localhost:7890")).api_key
        == "ds-secret"
    )


@pytest.mark.asyncio
async def test_admin_connection_test_uses_selected_provider(monkeypatch):
    from blade_agent.server.routes.admin_web_access import (
        WebAccessInput,
        test_web_access,
    )

    class Store:
        def load(self):
            return WebAccessConfig(api_key="exa-secret").normalized()

    factory = _AsyncClientFactory([_FakeResponse({"results": []})])
    _patch(monkeypatch, factory)
    result = await test_web_access(
        WebAccessInput(provider="deepseek", api_key="ds-secret"),
        auth=None,
        store=Store(),
    )
    assert result.ok
    assert factory.calls[0]["url"] == "https://api.deepseek.com/v1/tools/search"
    assert factory.client_kwargs[0]["headers"]["Authorization"] == "Bearer ds-secret"
