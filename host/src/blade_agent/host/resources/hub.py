"""Blade Hub 注册表客户端:只有两个读接口,同步 httpx 一律 to_thread。

Hub 永远不在用户等待路径上(设计 §3.2)——调用方只能是 AccountSync 后台任务。
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

import httpx

from blade_agent.host.llm.config import get_ssl_verify
from blade_agent.host.skills.registry_url import normalized_registry_url

from .limits import LIMITS

KINDS = ("plugins", "workflows", "hooks")


class HubError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class InstalledItem:
    kind: str
    name: str
    digest: str
    extras: dict[str, Any]


class HubClient:
    def __init__(self, token: str, *, base_url: str | None = None, timeout: float = 20.0) -> None:
        self._base = normalized_registry_url(base_url)
        self._token = token
        self._timeout = timeout
        if not self._base:
            raise HubError("Hub 未配置")

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self._token}"}

    def _installed_sync(self) -> list[InstalledItem]:
        try:
            with httpx.Client(timeout=self._timeout, verify=get_ssl_verify()) as client:
                resp = client.get(f"{self._base}/api/registry/installed", headers=self._headers())
        except httpx.HTTPError as exc:
            # 断连/超时/传输中断都归一成 HubError,落进对账的"记失败退避"路径,
            # 不能让裸传输异常杀死同步任务或漏进用户等待的工具调用
            raise HubError(f"GET /api/registry/installed 传输失败: {exc}") from exc
        if resp.status_code != 200:
            raise HubError(f"GET /api/registry/installed → {resp.status_code}")
        try:
            data = resp.json()
        except ValueError as exc:
            raise HubError("installed 响应不是合法 JSON") from exc
        # 响应形状也是外部输入:顶层非对象/条目非对象/extras 非对象都要归成 HubError,
        # 否则 AttributeError/TypeError 不在对账的捕获集里,后台任务直接死掉,
        # 强制同步还会把异常抛进用户正在等的工具调用。
        if not isinstance(data, dict):
            raise HubError("installed 响应顶层不是对象")
        items: list[InstalledItem] = []
        for kind in KINDS:
            rows = data.get(kind) or []
            if not isinstance(rows, list):
                raise HubError(f"installed 响应 {kind} 不是列表")
            for raw in rows:
                if not isinstance(raw, dict):
                    raise HubError(f"installed 响应 {kind} 含非对象条目")
                name = str(raw.get("name") or "")
                if not name:
                    continue
                extras = raw.get("extras") or {}
                if not isinstance(extras, dict):
                    raise HubError(f"installed 响应 {kind}/{name} 的 extras 不是对象")
                items.append(InstalledItem(kind, name, str(raw.get("digest") or ""), dict(extras)))
        return items

    async def installed(self) -> list[InstalledItem]:
        return await asyncio.to_thread(self._installed_sync)

    def _download_sync(self, kind: str, name: str) -> bytes:
        url = f"{self._base}/api/{kind}/{name}/download"
        buf = bytearray()
        try:
            with httpx.Client(timeout=self._timeout, verify=get_ssl_verify()) as client:
                with client.stream("GET", url, headers=self._headers()) as resp:
                    if resp.status_code != 200:
                        raise HubError(f"GET {url} → {resp.status_code}")
                    for chunk in resp.iter_bytes():
                        buf.extend(chunk)
                        if len(buf) > LIMITS.download_zip_bytes:
                            raise HubError(f"{kind}/{name} 包超过 {LIMITS.download_zip_bytes // 1024 // 1024} MB")
        except httpx.HTTPError as exc:
            raise HubError(f"GET {url} 传输失败: {exc}") from exc
        return bytes(buf)

    async def download(self, kind: str, name: str) -> bytes:
        return await asyncio.to_thread(self._download_sync, kind, name)
