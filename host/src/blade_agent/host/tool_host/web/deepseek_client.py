"""DeepSeek Search / Fetch API adapter.

Contract: https://api-docs.deepseek.com/guides/search/
"""

from __future__ import annotations

import re

from .client import (
    FetchedPage,
    FetchOutcome,
    SearchHit,
    SearchOutcome,
    WebClient,
    _as_str,
)
from .errors import FailureKind, WebAccessError


class DeepSeekClient(WebClient):
    source = "DeepSeek"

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
        for domain in [*(include_domains or []), *(exclude_domains or [])]:
            if not re.fullmatch(r"[\w.-]+", domain):
                raise WebAccessError(
                    FailureKind.INVALID_REQUEST,
                    "domains 请填写网站域名，例如 chinatax.gov.cn",
                    source=self.source,
                )
        if include_domains:
            query += " " + " OR ".join(f"site:{domain}" for domain in include_domains)
        if exclude_domains:
            query += " " + " ".join(f"-site:{domain}" for domain in exclude_domains)
        if start_published_date:
            query += f" after:{start_published_date[:10]}"
        if not query.strip() or len(query) > 128:
            raise WebAccessError(
                FailureKind.INVALID_REQUEST,
                "DeepSeek 搜索内容（含网站和日期条件）需在 1–128 个字符内，请缩短查询",
                source=self.source,
            )
        payload = await self._post(
            "/v1/tools/search", {"query": query, "count": count}, timeout=45.0
        )
        results = payload.get("results")
        if not isinstance(results, list):
            raise WebAccessError(
                FailureKind.INVALID_RESPONSE,
                "搜索响应里没有 results 字段",
                source=self.source,
            )
        return SearchOutcome(
            hits=[
                SearchHit(
                    title=_as_str(item.get("title")),
                    url=_as_str(item.get("url")),
                    text=_as_str(item.get("summary") or item.get("snippet"))[
                        :text_characters
                    ]
                    if text_characters > 0
                    else "",
                    published_date=_as_str(item.get("date")),
                )
                for item in results
                if isinstance(item, dict) and _as_str(item.get("url"))
            ]
        )

    async def fetch(
        self, urls: list[str], *, max_characters: int, live: bool = False
    ) -> FetchOutcome:
        if live:
            raise WebAccessError(
                FailureKind.INVALID_REQUEST,
                "DeepSeek 不支持强制刷新网页，请将 fresh 设为 false；无法保证内容是最新版本",
                source=self.source,
            )
        pages = []
        for url in urls:
            payload = await self._post("/v1/tools/fetch", {"url": url}, timeout=45.0)
            if not isinstance(payload.get("content"), str):
                raise WebAccessError(
                    FailureKind.INVALID_RESPONSE,
                    "网页响应里没有 content 字段",
                    source=self.source,
                )
            pages.append(
                FetchedPage(
                    url=url,
                    title=_as_str(payload.get("title")),
                    text=payload["content"][:max_characters],
                )
            )
        return FetchOutcome(pages=pages)
