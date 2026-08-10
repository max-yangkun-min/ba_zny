"""Exa API client for search and page contents."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import httpx

from .config import WebAccessConfig
from .errors import FailureKind, WebAccessError, from_httpx

logger = logging.getLogger(__name__)

_SEARCH_TIMEOUT = 45.0
# 实时抓取要等 Exa 现场跑一遍，实测常规页面 7 秒上下，留足余量。
_LIVECRAWL_TIMEOUT = 120.0

SOURCE = "Exa"


@dataclass(frozen=True, slots=True)
class SearchHit:
    title: str
    url: str
    text: str = ""
    published_date: str = ""
    author: str = ""


@dataclass(frozen=True, slots=True)
class FetchedPage:
    url: str
    title: str = ""
    text: str = ""
    source: str = ""
    """Exa 报告的来源：cached 表示命中缓存，crawled 表示现场抓取。"""
    error: str = ""

    @property
    def ok(self) -> bool:
        return not self.error


@dataclass(frozen=True, slots=True)
class SearchOutcome:
    hits: list[SearchHit] = field(default_factory=list)
    cost_dollars: float = 0.0


@dataclass(frozen=True, slots=True)
class FetchOutcome:
    pages: list[FetchedPage] = field(default_factory=list)
    cost_dollars: float = 0.0


def _as_str(value: Any) -> str:
    return str(value) if isinstance(value, (str, int, float)) else ""


def _cost_of(payload: dict[str, Any]) -> float:
    cost = payload.get("costDollars")
    if not isinstance(cost, dict):
        return 0.0
    total = cost.get("total")
    return float(total) if isinstance(total, (int, float)) else 0.0


class ExaClient:
    def __init__(self, config: WebAccessConfig) -> None:
        self._config = config.normalized()

    @property
    def config(self) -> WebAccessConfig:
        return self._config

    async def search(
        self,
        query: str,
        *,
        count: int,
        include_domains: list[str] | None = None,
        exclude_domains: list[str] | None = None,
        start_published_date: str = "",
        text_characters: int = 0,
    ) -> SearchOutcome:
        body: dict[str, Any] = {"query": query, "numResults": count}
        if include_domains:
            body["includeDomains"] = include_domains
        if exclude_domains:
            body["excludeDomains"] = exclude_domains
        if start_published_date:
            body["startPublishedDate"] = start_published_date
        if text_characters > 0:
            body["contents"] = {"text": {"maxCharacters": text_characters}}

        payload = await self._post("/search", body, timeout=_SEARCH_TIMEOUT)
        raw_results = payload.get("results")
        if not isinstance(raw_results, list):
            raise WebAccessError(
                FailureKind.INVALID_RESPONSE,
                "搜索响应里没有 results 字段",
                source=SOURCE,
            )

        hits = [
            SearchHit(
                title=_as_str(item.get("title")),
                url=_as_str(item.get("url")),
                text=_as_str(item.get("text")),
                published_date=_as_str(item.get("publishedDate")),
                author=_as_str(item.get("author")),
            )
            for item in raw_results
            if isinstance(item, dict) and _as_str(item.get("url"))
        ]
        return SearchOutcome(hits=hits, cost_dollars=_cost_of(payload))

    async def fetch(
        self,
        urls: list[str],
        *,
        max_characters: int,
        live: bool = False,
    ) -> FetchOutcome:
        body: dict[str, Any] = {
            "urls": urls,
            "text": {"maxCharacters": max_characters},
        }
        # Exa 默认吃缓存。政策法规这类内容发布后不改，缓存足够；
        # 要最新版本时由智能体显式要求，代价是慢一个数量级。
        body["livecrawl"] = "always" if live else "fallback"

        payload = await self._post(
            "/contents",
            body,
            timeout=_LIVECRAWL_TIMEOUT if live else _SEARCH_TIMEOUT,
        )

        # id 是我们请求时给的地址，url 是 Exa 跟完重定向后的地址，两者可能不同。
        # 两个键都记上，否则跟过重定向的页面会被当成抓取失败。
        texts: dict[str, dict[str, Any]] = {}
        for item in payload.get("results") or []:
            if isinstance(item, dict):
                for key in (_as_str(item.get("id")), _as_str(item.get("url"))):
                    if key:
                        texts[key] = item

        statuses: dict[str, dict[str, Any]] = {}
        for item in payload.get("statuses") or []:
            if isinstance(item, dict):
                url = _as_str(item.get("id"))
                if url:
                    statuses[url] = item

        pages: list[FetchedPage] = []
        for url in urls:
            entry = texts.get(url)
            status = statuses.get(url, {})
            state = _as_str(status.get("status"))
            if entry is None or state == "error":
                pages.append(
                    FetchedPage(url=url, error=_status_error_text(status)),
                )
                continue
            pages.append(
                FetchedPage(
                    url=url,
                    title=_as_str(entry.get("title")),
                    text=_as_str(entry.get("text")),
                    source=_as_str(status.get("source")),
                )
            )
        return FetchOutcome(pages=pages, cost_dollars=_cost_of(payload))

    async def _post(
        self, path: str, body: dict[str, Any], *, timeout: float
    ) -> dict[str, Any]:
        url = f"{self._config.base_url}{path}"
        # 代理地址写错时 AsyncClient 在构造阶段就抛 ValueError。这一段单独拿出来，
        # 免得配置问题被后面的 json 解析兜住，报成"响应不是合法 JSON"——
        # 设置页的测试连接就是靠这个说法给管理员指路的，报偏了就没用了。
        try:
            client = httpx.AsyncClient(
                headers={
                    "x-api-key": self._config.api_key,
                    "Content-Type": "application/json",
                },
                timeout=timeout,
                proxy=self._config.proxy or None,
            )
        except (ValueError, TypeError) as exc:
            raise WebAccessError(
                FailureKind.INVALID_REQUEST,
                f"代理地址无法使用：{exc}",
                source=SOURCE,
            ) from exc

        try:
            async with client:
                response = await client.post(url, json=body)
                response.raise_for_status()
                payload = response.json()
        except httpx.HTTPError as exc:
            logger.warning(
                "Exa request failed: path=%s exc_type=%s exc=%r",
                path,
                type(exc).__name__,
                exc,
            )
            raise from_httpx(exc, source=SOURCE) from exc
        except ValueError as exc:
            raise WebAccessError(
                FailureKind.INVALID_RESPONSE,
                "响应不是合法 JSON",
                source=SOURCE,
            ) from exc

        if not isinstance(payload, dict):
            raise WebAccessError(
                FailureKind.INVALID_RESPONSE,
                "响应不是 JSON 对象",
                source=SOURCE,
            )
        return payload


def _status_error_text(status: dict[str, Any]) -> str:
    error = status.get("error")
    if isinstance(error, dict):
        for key in ("message", "detail", "tag"):
            text = _as_str(error.get(key))
            if text:
                return text
    text = _as_str(error)
    return text or "Exa 未能取到这个页面的内容"
