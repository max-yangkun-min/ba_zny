"""Exa API client for search and page contents."""

from __future__ import annotations

from typing import Any

from .client import (
    FetchedPage,
    FetchOutcome,
    SearchHit,
    SearchOutcome,
    WebClient,
    _as_str,
)
from .errors import FailureKind, WebAccessError

_SEARCH_TIMEOUT = 45.0
_LIVECRAWL_TIMEOUT = 120.0

SOURCE = "Exa"


def _cost_of(payload: dict[str, Any]) -> float:
    cost = payload.get("costDollars")
    if not isinstance(cost, dict):
        return 0.0
    total = cost.get("total")
    return float(total) if isinstance(total, (int, float)) else 0.0


class ExaClient(WebClient):
    source = SOURCE

    def _headers(self) -> dict[str, str]:
        return {"x-api-key": self._config.api_key}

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
        body["livecrawl"] = "always" if live else "fallback"

        payload = await self._post(
            "/contents",
            body,
            timeout=_LIVECRAWL_TIMEOUT if live else _SEARCH_TIMEOUT,
        )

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


def _status_error_text(status: dict[str, Any]) -> str:
    error = status.get("error")
    if isinstance(error, dict):
        for key in ("message", "detail", "tag"):
            text = _as_str(error.get(key))
            if text:
                return text
    text = _as_str(error)
    return text or "Exa 未能取到这个页面的内容"
