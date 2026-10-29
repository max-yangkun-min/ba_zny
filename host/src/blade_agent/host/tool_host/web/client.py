"""Shared web API results and asynchronous JSON transport."""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import httpx

from .config import WebAccessConfig
from .errors import FailureKind, WebAccessError, from_httpx

logger = logging.getLogger(__name__)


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


class WebClient:
    source: str

    def __init__(self, config: WebAccessConfig) -> None:
        self._config = config.normalized()

    @property
    def config(self) -> WebAccessConfig:
        return self._config

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._config.api_key}"}

    async def _post(
        self, path: str, body: dict[str, Any], *, timeout: float
    ) -> dict[str, Any]:
        url = f"{self._config.base_url}{path}"
        try:
            client = httpx.AsyncClient(
                headers={
                    **self._headers(),
                    "Content-Type": "application/json",
                },
                timeout=timeout,
                proxy=self._config.proxy or None,
            )
        except (ValueError, TypeError) as exc:
            raise WebAccessError(
                FailureKind.INVALID_REQUEST,
                f"代理地址无法使用：{exc}",
                source=self.source,
            ) from exc

        try:
            async with client:
                response = await client.post(url, json=body)
                response.raise_for_status()
                payload = response.json()
        except httpx.HTTPError as exc:
            logger.warning(
                "%s request failed: path=%s exc_type=%s exc=%r",
                self.source,
                path,
                type(exc).__name__,
                exc,
            )
            raise from_httpx(exc, source=self.source) from exc
        except ValueError as exc:
            raise WebAccessError(
                FailureKind.INVALID_RESPONSE,
                "响应不是合法 JSON",
                source=self.source,
            ) from exc

        if not isinstance(payload, dict):
            raise WebAccessError(
                FailureKind.INVALID_RESPONSE,
                "响应不是 JSON 对象",
                source=self.source,
            )
        return payload
