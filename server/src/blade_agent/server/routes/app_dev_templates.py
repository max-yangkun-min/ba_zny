"""App Dev template routes backed by Blade Hub.

模板在 BH 侧是单段 slug（无 org 段，模板都在专用 org 下，内部映射到
``template--<slug>`` repo，见 blade_hub/software_factory/router.py 的文档字符串）。

这个形状来回翻过两次，这次是最终结论，别再改：#1716 先按两段 ``<owner>/<slug>``
实现（提前对齐一个还在 review 的 BH 分支 feat/software-factory-template-user-space，
PR #228），当时线上 BH 还是单段，结果所有模板的详情/下载/素材请求全部 404；#1829
改回单段修复；后来又有一次误判 PR #228 已经落地、改回两段，导致同样的 404 再次
复现（agent.bladeai.com.cn 复现过）。PR #228 已经关闭，不会合入——BH 不会支持
按用户体系返回真实 owner，两段式路由永远不会是正确形状，不要再改。

可见性由 BH 按调用者身份判定（预置精选 + 自己的 + 所在组织的 + 分享给我的），
所以这里的每次转发都要带上当前用户的凭证——不带就是匿名，BH 只会回预置那一批。
"""

from __future__ import annotations

import asyncio
from typing import cast

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from blade_agent.server.api_key_middleware import resolve_api_key_user
from blade_agent.server.auth import AuthenticatedUser, User

from ..deps import (
    get_api_key_store,
    get_current_auth,
    get_current_auth_with_query_token,
    get_registry_pat_for_user_async,
    get_user_db,
)
from ._app_dev_templates import (
    BUNDLED_STARTER_TEMPLATE_SLUG,
    SoftwareFactoryTemplateDetail,
    SoftwareFactoryTemplateListResponse,
    bundled_starter_template_zip,
    download_hub_template,
    fetch_hub_template_media,
    get_hub_template,
    list_hub_templates,
)

router = APIRouter(prefix="/api/app-dev/templates", tags=["app-dev"])


async def _hub_headers(
    user_id: str, bearer_token: str | None = None
) -> dict[str, str] | None:
    """BA→BH 的用户凭证：优先 blade-oauth 签发的 PAT，回退当前请求的 bearer。

    与 build_registry_auth_headers 同义，只是走异步版本，别阻塞事件循环。
    列表、详情、下载、素材四条代理路径必须都走这一个函数——媒体那条曾经只查 PAT、
    没有 bearer 回退，结果 PAT 还没配发的用户看得到卡片却加载不出封面。

    两者都拿不到就返回 None——调用方照常发请求，BH 按匿名处理（只回预置模板）。
    """
    token = (
        await get_registry_pat_for_user_async(user_id, bearer_token=bearer_token)
        or bearer_token
    )
    return {"Authorization": f"Bearer {token}"} if token else None


async def _hub_headers_for(auth_user: AuthenticatedUser) -> dict[str, str] | None:
    return await _hub_headers(auth_user.user_id, auth_user.token)


@router.get("", response_model=SoftwareFactoryTemplateListResponse)
async def list_app_dev_templates(
    offset: int = 0,
    limit: int = 100,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    safe_offset = max(offset, 0)
    safe_limit = min(max(limit, 1), 100)
    headers = await _hub_headers_for(auth_user)
    return await asyncio.to_thread(list_hub_templates, safe_offset, safe_limit, headers)


@router.get("/{slug}", response_model=SoftwareFactoryTemplateDetail)
async def get_app_dev_template(
    slug: str,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    headers = await _hub_headers_for(auth_user)
    return await asyncio.to_thread(get_hub_template, slug, headers)


@router.get("/{slug}/media/{media_path:path}")
async def get_app_dev_template_media(
    slug: str,
    media_path: str,
    request: Request,
):
    # 素材由 <img>/<video> 直接引用，凭证只能走 query token：可能是 sk-blade-* API
    # key，也可能是普通 JWT。两条路都要换出一份能让 BH 认人的 header。
    token = (request.query_params.get("token") or "").strip()
    if token.startswith("sk-blade-"):
        resolved = await resolve_api_key_user(
            token,
            store=get_api_key_store(),
            user_db=get_user_db(),
        )
        if resolved is None:
            raise HTTPException(401, "Unauthorized")
        # resolve_api_key_user 的返回类型标成 object，与 extension_auth 一致地 cast 回 User
        user = cast(User, resolved[0])
        # API key 不是 BH 认得的 bearer，只能换成该用户的 PAT；换不到就只能匿名，
        # 私有模板的素材会 404（BH 不接受 sk-blade-* 作身份）。
        auth_headers = await _hub_headers(str(user.id))
    else:
        auth_headers = await _hub_headers_for(
            await get_current_auth_with_query_token(request)
        )
    content, status_code, media_type, headers = await asyncio.to_thread(
        fetch_hub_template_media,
        slug,
        media_path,
        request.headers.get("range"),
        auth_headers,
    )
    return Response(
        content=content,
        status_code=status_code,
        media_type=media_type,
        headers=headers,
    )


@router.get("/{slug}/download")
async def download_app_dev_template(
    slug: str,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    # 软件工厂默认起步骨架随代码打包在本地，不转发 Blade Hub——它是每个新项目都会
    # 走的核心路径，不能因为 Hub 不在线/拉不到（离线部署下永远拉不到）就跟着不可用。
    if slug == BUNDLED_STARTER_TEMPLATE_SLUG:
        zip_content = await asyncio.to_thread(bundled_starter_template_zip)
    else:
        headers = await _hub_headers_for(auth_user)
        zip_content = await asyncio.to_thread(download_hub_template, slug, headers)
    safe_slug = slug.replace('"', "").replace("\r", "").replace("\n", "")
    return Response(
        content=zip_content,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{safe_slug}.zip"'},
    )
