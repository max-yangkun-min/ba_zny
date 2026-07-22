"""Blade OS service-auth client for published app icons."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import httpx

logger = logging.getLogger(__name__)

BLADE_APP_ID_PREFIX = "blade-app-"
_UPLOAD_TIMEOUT = 60.0  # 传 zip 比普通 JSON 调用慢，单独放宽超时


@dataclass(frozen=True, slots=True)
class BladeOsResult:
    ok: bool
    reason: str = ""
    state: str = ""
    data: Any | None = None


class BladeOsClient:
    """Small client for the optional Blade OS integration."""

    def __init__(
        self,
        base_url: str | None = None,
        service_token: str | None = None,
        *,
        timeout: float = 5.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._base_url = (base_url if base_url is not None else os.environ.get("BLADE_OS_BASE_URL", "")).strip()
        self._service_token = (
            service_token if service_token is not None else os.environ.get("BLADE_OS_SERVICE_TOKEN", "")
        ).strip()
        self._timeout = timeout
        self._transport = transport

    def is_configured(self) -> bool:
        return bool(self._base_url)

    async def resolve_user_id(self, oauth_sub: str) -> int | None:
        """通过 oauth sub 查询 blade-os 内部 user_id。"""
        if not self.is_configured():
            return None
        result = await self._request("GET", f"/api/v1/internal/resolve-user?sub={oauth_sub}")
        if result.ok and result.data:
            return result.data.get("user_id")
        return None

    def resolve_user_id_sync(self, oauth_sub: str) -> int | None:
        """同步版 resolve_user_id，用于非 async 上下文。"""
        if not self.is_configured():
            return None
        try:
            with httpx.Client(
                base_url=self._base_url,
                timeout=self._timeout,
            ) as client:
                headers = {"Authorization": f"Bearer {self._service_token}"} if self._service_token else {}
                response = client.get(f"/api/v1/internal/resolve-user?sub={oauth_sub}", headers=headers)
            if response.status_code < 400 and response.content:
                data = response.json()
                return data.get("user_id")
        except Exception:
            logger.warning("resolve_user_id_sync failed for sub=%s", oauth_sub, exc_info=True)
        return None

    async def install(
        self,
        *,
        os_app_id: str,
        title: str,
        icon: str,
        external_url: str,
        open_in: str,
        username: str | None = None,
    ) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        payload: dict[str, Any] = {
            "id": os_app_id,
            "title": title,
            "type": "external",
            "externalUrl": external_url,
            "openIn": open_in,
            "icon": {"text": icon},
        }
        if username:
            payload["username"] = username
        return await self._request("POST", "/api/v1/apps/install", json=payload)

    async def delete(self, os_app_id: str, *, username: str | None = None) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        path = f"/api/v1/apps/{os_app_id}"
        if username:
            path += f"?{urlencode({'username': username})}"
        return await self._request("DELETE", path)

    async def list_blade_app_ids(self) -> set[str]:
        if not self.is_configured():
            return set()
        result = await self._request("GET", "/api/v1/apps/registry")
        if not result.ok or result.data is None:
            return set()
        return _extract_blade_app_ids(result.data)

    # ------------------------------------------------------------------
    # 统一服务生命周期(services/managed)——软件工厂 compose 部署迁移用。
    # 这里始终是 server 端持有 service token 主动调用 blade-os，沙盒容器
    # 从不接触 BLADE_OS_SERVICE_TOKEN 本身(见 app_publish.py 的调用方)。
    # ------------------------------------------------------------------

    async def upload_deployment(
        self, *, archive: bytes, name: str, title: str, username: str | None = None,
    ) -> BladeOsResult:
        """把打包好的部署归档(deploy/ + 源码)直传给 blade-os 的 upload 接口。

        ``username``:blade-os 那边靠它把这次部署归到具体某个用户名下(私有桌面
        图标),不填就落成系统级——跟老版 ``blade deploy`` CLI 传 username 是同一
        套约定(见 blade_os_client.install())。
        """
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        data = {"kind": "deployment", "name": name, "title": title}
        if username:
            data["username"] = username
        return await self._request(
            "POST",
            "/api/v1/services/managed/upload",
            files={"file": ("deploy.zip", archive, "application/zip")},
            form_data=data,
            timeout=_UPLOAD_TIMEOUT,
        )

    async def find_deployment(self, name: str) -> BladeOsResult:
        """按 (kind=deployment, name) 查已上线的服务——不在本地存 blade-os 的 id，
        每次现查，blade-os 才是这条记录的唯一事实源。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        result = await self._request("GET", "/api/v1/services/managed", params={"kind": "deployment"})
        if not result.ok:
            return result
        items = result.data if isinstance(result.data, list) else []
        for item in items:
            if isinstance(item, dict) and item.get("name") == name:
                return BladeOsResult(ok=True, state="ok", data=item)
        return BladeOsResult(ok=False, reason="未找到部署记录", state="not_found")

    async def get_deployment_logs(self, deployment_id: str, *, tail: int = 200) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request(
            "GET", f"/api/v1/services/managed/{deployment_id}/logs", params={"tail": tail},
        )

    async def stop_deployment(self, deployment_id: str) -> BladeOsResult:
        return await self._deployment_action(deployment_id, "stop")

    async def start_deployment(self, deployment_id: str) -> BladeOsResult:
        return await self._deployment_action(deployment_id, "start")

    async def retry_deployment(self, deployment_id: str) -> BladeOsResult:
        return await self._deployment_action(deployment_id, "retry")

    async def delete_deployment(self, deployment_id: str) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request("DELETE", f"/api/v1/services/managed/{deployment_id}")

    async def _deployment_action(self, deployment_id: str, action: str) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request("POST", f"/api/v1/services/managed/{deployment_id}/{action}")

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None,
        form_data: dict[str, Any] | None = None,
        params: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> BladeOsResult:
        headers = {"Authorization": f"Bearer {self._service_token}"} if self._service_token else {}
        try:
            async with httpx.AsyncClient(
                base_url=self._base_url,
                timeout=timeout if timeout is not None else self._timeout,
                transport=self._transport,
            ) as client:
                response = await client.request(
                    method, path, headers=headers, json=json, files=files, data=form_data, params=params,
                )
        except httpx.HTTPError as exc:
            logger.warning("Blade OS request failed: method=%s path=%s error=%s", method, path, exc)
            return BladeOsResult(ok=False, reason="不可达", state="unreachable")

        if response.status_code in {401, 403}:
            logger.error(
                "Blade OS service authentication failed: method=%s path=%s status=%s body=%s",
                method,
                path,
                response.status_code,
                response.text[:300],
            )
            return BladeOsResult(ok=False, reason="鉴权失败", state="auth_failed")
        if response.status_code >= 400:
            body_text = response.text[:300]
            logger.warning(
                "Blade OS request returned error: method=%s path=%s status=%s body=%s",
                method,
                path,
                response.status_code,
                body_text,
            )
            if response.status_code == 404:
                reason = f"Blade OS 返回 404（用户或路由不存在）: {body_text}"
                state = "not_found"
            elif response.status_code == 422:
                reason = f"Blade OS 请求参数错误: {body_text}"
                state = "validation_error"
            elif response.status_code >= 500:
                reason = f"Blade OS 服务端错误 ({response.status_code})"
                state = "server_error"
            else:
                reason = f"Blade OS 返回 HTTP {response.status_code}: {body_text}"
                state = "client_error"
            return BladeOsResult(ok=False, reason=reason, state=state)

        data: Any = None
        if response.content:
            try:
                data = response.json()
            except ValueError:
                data = None
        return BladeOsResult(ok=True, reason="", state="ok", data=data)


def _extract_blade_app_ids(data: Any) -> set[str]:
    if isinstance(data, dict):
        if isinstance(data.get("items"), list):
            items = data["items"]
        elif isinstance(data.get("apps"), list):
            items = data["apps"]
        else:
            items = list(data.values())
    elif isinstance(data, list):
        items = data
    else:
        return set()

    ids: set[str] = set()
    for item in items:
        app_id = item.get("id") if isinstance(item, dict) else item
        if isinstance(app_id, str) and app_id.startswith(BLADE_APP_ID_PREFIX):
            ids.add(app_id)
    return ids
