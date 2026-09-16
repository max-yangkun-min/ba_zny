"""Blade OS service-auth client for published app icons."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import httpx

from blade_agent.host.service_endpoints import optional_service_url
from blade_agent.server.internal_http import shared_verify_context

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
        self._base_url = (
            base_url if base_url is not None else optional_service_url("os") or ""
        ).strip()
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
                verify=shared_verify_context(),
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
        self,
        *,
        archive: bytes,
        name: str,
        title: str,
        username: str | None = None,
        icon_name: str | None = None,
        icon_background: str | None = None,
        project_id: str | None = None,
    ) -> BladeOsResult:
        """把打包好的部署归档(deploy/ + 源码)直传给 blade-os 的 upload 接口。

        ``username``:blade-os 那边靠它把这次部署归到具体某个用户名下(私有桌面
        图标),不填就落成系统级——跟老版 ``blade deploy`` CLI 传 username 是同一
        套约定(见 blade_os_client.install())。

        ``icon_name``/``icon_background``:上线这一刻从 blade-os 受控图标库里挑的
        图标(docs/specs/260728-market-auto-icons 的图标选择扩展)——只在服务
        「上线」这一刻可选,之后不能再改这次调用没传就是不指定,blade-os 那边会
        按服务名自动生成一个语义上大致贴切的兜底图标,不是报错也不是留空。不传
        ``icon_variant``:blade-os 那边这个字段缺省就是 0,没必要让调用方操心
        这个装饰细节。

        ``project_id``:软件工厂"项目"标识(不透明字符串,blade-os 不解析)。有了
        这个字段,`list_deployments()` 才能按项目聚合在线状态——项目列表页每张
        卡片上的"在线"小绿点就是靠它。这次上传之前部署的服务没有这个字段,
        要等下次重新上线才会补上,不会向前追溯。
        """
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        data = {"kind": "deployment", "name": name, "title": title}
        if username:
            data["username"] = username
        if icon_name:
            data["icon_name"] = icon_name
        if icon_background:
            data["icon_background"] = icon_background
        if project_id:
            data["project_id"] = project_id
        return await self._request(
            "POST",
            "/api/v1/services/managed/upload",
            files={"file": ("deploy.zip", archive, "application/zip")},
            form_data=data,
            timeout=_UPLOAD_TIMEOUT,
        )

    async def find_deployment(self, name: str) -> BladeOsResult:
        """按 (kind=deployment, name) 精确查已上线的服务——请求带上 name 查询
        参数让服务端过滤，客户端再做一次匹配校验(防御性的:不依赖对面 blade-os
        是否已经升级到支持这个过滤参数，老版本会忽略未知参数、原样返回全量，
        这里照样能筛出正确的一条，不会把无关的第一条当成命中)。不在本地存
        blade-os 的 id，每次现查，blade-os 才是这条记录的唯一事实源。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        result = await self._request(
            "GET", "/api/v1/services/managed", params={"kind": "deployment", "name": name},
        )
        if not result.ok:
            return result
        items = result.data if isinstance(result.data, list) else []
        match = next(
            (item for item in items if isinstance(item, dict) and item.get("name") == name), None,
        )
        if match is None:
            return BladeOsResult(ok=False, reason="未找到部署记录", state="not_found")
        return BladeOsResult(ok=True, state="ok", data=match)

    async def find_deployments_by_project(self, project_id: int) -> BladeOsResult:
        """按 project_id 查该项目下全部 deployment 服务(服务端过滤 + 客户端防御性
        校验，理由同 ``find_deployment``)。可能 0/1/N 行——N 行是历史遗留重复
        部署，取舍交给调用方(见 ``PublishService._pick_canonical_row``)，这里
        原样把匹配到的行透传出去，不在这一层替调用方判断"没有"。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        result = await self._request(
            "GET",
            "/api/v1/services/managed",
            params={"kind": "deployment", "project_id": str(project_id)},
        )
        if not result.ok:
            if result.state == "not_found":
                # 这是列表查询接口,查不到匹配行时服务端返回 200 + 空列表,不会
                # 用 404 表达"这个项目没有部署"——404 只可能是路由/鉴权这类查询
                # 本身没问对(_request() 的通用 404 映射,文案是"用户或路由不
                # 存在"),跟"确认查到了、结果是空"是两个完全不同的信号。原样
                # 透传成 not_found 的话,调用方(deploy_to_blade_os 的先查后建、
                # delete 重试自愈)会把"这次查询本身失败了"误判成"确认没有部署",
                # 继续往下创建/标记删除——复现的正是这次改动要修的生产 bug 本身
                # (Codex review #1729 指出的真问题)。改映射成 server_error,让
                # 调用方按查询失败处理、直接中止,不能静默当成"没有"。
                return BladeOsResult(ok=False, reason=result.reason, state="server_error")
            return result
        items = result.data if isinstance(result.data, list) else []
        matched = [
            item for item in items
            if isinstance(item, dict) and item.get("project_id") == str(project_id)
        ]
        return BladeOsResult(ok=True, state="ok", data=matched)

    async def list_deployments(self, *, owner: str | None = None) -> BladeOsResult:
        """列出 (kind=deployment) 的服务记录——软件工厂首页统计"在线服务数"用。
        ``owner``:传当前用户名按创建者收窄；不传时 service token 身份下 blade-os
        会返回全站记录（见 blade-os services_managed.py list_services 的鉴权分支）。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        params: dict[str, Any] = {"kind": "deployment"}
        if owner:
            params["owner"] = owner
        return await self._request("GET", "/api/v1/services/managed", params=params)

    async def get_deployment_logs(self, deployment_id: str, *, tail: int = 200) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request(
            "GET", f"/api/v1/services/managed/{deployment_id}/logs", params={"tail": tail},
        )

    async def stop_deployment(self, deployment_id: str, *, username: str | None = None) -> BladeOsResult:
        return await self._deployment_action(deployment_id, "stop", username=username)

    async def start_deployment(self, deployment_id: str) -> BladeOsResult:
        return await self._deployment_action(deployment_id, "start")

    async def retry_deployment(self, deployment_id: str) -> BladeOsResult:
        return await self._deployment_action(deployment_id, "retry")

    async def delete_deployment(self, deployment_id: str, *, username: str | None = None) -> BladeOsResult:
        """``username``:软件工厂代表某个真人发起拆除时代理到的目标用户——blade-os
        那边的停用/拆除市场门禁(有其他用户经市场安装时拦截)按这个身份判定权限,
        不传就解析不出身份、按系统级调用放行(docs/specs/260723 v4.1 门禁 +
        service-token 身份代理修复:之前不传时门禁对所有走 agent 的拆除形同虚设,
        不管有没有别人装,跟直接用网页操作是两套标准)。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        params = {"username": username} if username else None
        return await self._request(
            "DELETE", f"/api/v1/services/managed/{deployment_id}", params=params,
        )

    async def change_icon(
        self, deployment_id: str, *, icon_name: str, icon_background: str,
    ) -> BladeOsResult:
        """事后单独换图标(docs/specs/260728-market-auto-icons 的图标选择/上传扩展
        新增能力)——不需要重新部署整个服务。装饰变体固定传 0,跟 upload_deployment
        一样不让调用方操心这个次要细节。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request(
            "PATCH",
            f"/api/v1/services/managed/{deployment_id}/icon",
            json={
                "icon": {
                    "type": "tabler",
                    "name": icon_name,
                    "background": icon_background,
                    "variant": 0,
                }
            },
        )

    async def search_icons(self, *, category: str | None = None) -> BladeOsResult:
        """受控图标目录浏览——部署时挑图标用,取代把整份图标名单硬编码进
        deploy skill 提示词的做法。按 category 返回该分类下全部图标(带
        tags),不传 category 就是全量;不做任何语义打分/关键词匹配,选哪个
        是调用方(部署任务的 LLM)自己的判断。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        params: dict[str, Any] = {}
        if category:
            params["category"] = category
        return await self._request("GET", "/api/v1/internal/icons/search", params=params)

    # ------------------------------------------------------------------
    # 应用市场(market)——软件工厂对话式发布(spec 260723 v4)。跟上面
    # services/managed 那组是两回事:那组管的是"服务本身是否上线/可访问",
    # 这里管的是"已经上线的服务要不要在市场里给其他用户发现/安装"。
    # ------------------------------------------------------------------

    async def get_market_categories(self) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request("GET", "/api/v1/market/categories")

    async def list_market_listings(
        self, *, q: str = "", category: str = "", sort: str = "recent"
    ) -> BladeOsResult:
        """只读浏览市场目录。service token 在 blade-os 侧视同 admin，所以这里
        绝不能透传 all_statuses/status/mine/owner 这几个治理参数——不传时
        上游只返回 published 条目，这正是普通浏览该看到的。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        params: dict[str, Any] = {"sort": sort if sort in {"recent", "installs"} else "recent"}
        if q:
            params["q"] = q[:64]
        if category:
            params["category"] = category[:32]
        return await self._request("GET", "/api/v1/market/listings", params=params)

    async def get_market_listing(self, listing_id: str) -> BladeOsResult:
        """条目详情——市场页签"打开"时取 service_url/public_url 用。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request("GET", f"/api/v1/market/listings/{listing_id}")

    async def publish_to_market(
        self,
        *,
        service_id: str,
        summary: str,
        description: str,
        category: str,
        tags: list[str] | None = None,
        name: str | None = None,
        username: str | None = None,
    ) -> BladeOsResult:
        """把已上线的服务发布成市场条目。``username``:service token 代发时代理到
        的目标用户(跟 ``install()``/``upload_deployment()`` 同一套约定)——市场
        条目必须有真实归属人,不填就落 403,不能发布成"系统"名下的条目。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        payload: dict[str, Any] = {
            "service_id": service_id,
            "summary": summary,
            "description": description,
            "category": category,
            "tags": tags or [],
        }
        if name:
            payload["name"] = name
        if username:
            payload["username"] = username
        return await self._request("POST", "/api/v1/market/listings", json=payload)

    async def list_market_reviews(self, listing_id: str) -> BladeOsResult:
        """拉一个市场条目当前的全部评价——给 AI 评价总结用(应用发了真正的
        新版本时,PublishService 拿这批文本喂给会话自己的 LLM 总结)。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request(
            "GET", f"/api/v1/market/listings/{listing_id}/reviews"
        )

    async def update_review_summary(
        self, listing_id: str, *, ai_review_summary: str,
    ) -> BladeOsResult:
        """回写 AI 评价总结——不是 blade-os 自己拿用户 PAT 调 LLM 网关(那套
        机制从未真正生效过),是 PublishService 用发布会话自己的 LLM 生成后
        推回来的。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        return await self._request(
            "PATCH",
            f"/api/v1/market/listings/{listing_id}/ai-review-summary",
            json={"ai_review_summary": ai_review_summary},
        )

    async def unpublish_from_market(
        self, listing_id: str, *, username: str | None = None, reason: str | None = None,
    ) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        payload: dict[str, Any] = {}
        if username:
            payload["username"] = username
        if reason:
            payload["reason"] = reason
        return await self._request(
            "POST", f"/api/v1/market/listings/{listing_id}/unpublish", json=payload,
        )

    async def upload_market_screenshot(
        self,
        listing_id: str,
        *,
        image: bytes,
        filename: str,
        mime: str,
        username: str | None = None,
    ) -> BladeOsResult:
        """给市场条目传一张截图(docs/specs/260723-hub-app-listing v4)。软件工厂
        这条路径下,截图是沙盒里的 chrome-cli 对着 ``verify_url`` 现拍的,不是
        真人手动挑图上传——跟 publish_to_market 同一套 username 代理约定。"""
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        data: dict[str, Any] = {}
        if username:
            data["username"] = username
        return await self._request(
            "POST",
            f"/api/v1/market/listings/{listing_id}/screenshots",
            files={"file": (filename, image, mime)},
            form_data=data,
        )

    async def _deployment_action(
        self, deployment_id: str, action: str, *, username: str | None = None,
    ) -> BladeOsResult:
        if not self.is_configured():
            return BladeOsResult(ok=False, reason="未配置", state="unconfigured")
        params = {"username": username} if username else None
        return await self._request(
            "POST", f"/api/v1/services/managed/{deployment_id}/{action}", params=params,
        )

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
                verify=shared_verify_context(),
            ) as client:
                response = await client.request(
                    method, path, headers=headers, json=json, files=files, data=form_data, params=params,
                )
        except httpx.HTTPError as exc:
            logger.warning("Blade OS request failed: method=%s path=%s error=%s", method, path, exc)
            return BladeOsResult(ok=False, reason="不可达", state="unreachable")

        if response.status_code in {401, 403}:
            body_text = response.text[:300]
            logger.error(
                "Blade OS service authentication failed: method=%s path=%s status=%s body=%s",
                method,
                path,
                response.status_code,
                body_text,
            )
            # 401/403 不只有"service token 本身无效"这一种情况——像市场发布/下架这类
            # 带业务归属校验的接口,同样用 403 表达"鉴权通过了但这个操作不允许"(比如
            # 不是条目归属人)。这两种情况调用方需要的下一步动作完全不同,不能都塞成
            # 一句不带任何细节的"鉴权失败"——那样出问题时,不管是运维查 service token
            # 配置,还是排查业务权限,都得回头翻服务端日志才能知道具体是哪一种,跟其余
            # 分支(404/422/其它 4xx)一样把响应体原样带上,让调用方(agent/日志)直接
            # 看到服务端给出的具体原因。
            reason = f"鉴权/权限失败（HTTP {response.status_code}）: {body_text}" if body_text.strip() else "鉴权失败"
            return BladeOsResult(ok=False, reason=reason, state="auth_failed")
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
