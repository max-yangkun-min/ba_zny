"""App Dev template routes backed by Blade Hub.

模板的路由键是 BH 列表返回的 ``id``（当前形如 ``<owner>/<slug>``）。**这里和前端都把它
当不透明字符串原样转发，不推导、不重组、不猜段数**——形状的唯一真值是 BH 的
``blade_hub/software_factory/router.py``，要确认就直接查线上：

    curl -s $BLADE_HUB_URL/api/software-factory?limit=1 | python3 -m json.tool
    # 看 items[0].id 是什么，BA 原样拼进 /{id}/media 等路径即可

历史教训（#1716 → #1829 → #1952 → #1993 四次来回翻，每次都是有人按"自己环境里的
BH"单方面改形状、两边 CI 又互相 mock 拦不住）：不要在这里写"BH 是几段"的结论——写了
就会过期；BA 侧唯一的知识应该是"id 从列表来、原样用"。

可见性由 BH 按调用者身份判定（预置精选 + 自己的 + 所在组织的 + 分享给我的），
所以这里的每次转发都要带上当前用户的凭证——不带就是匿名，BH 只会回预置那一批。
"""

from __future__ import annotations

import asyncio
from typing import cast

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from blade_agent.server.api_key_middleware import resolve_api_key_user
from blade_agent.server.auth import AuthenticatedUser, User
from blade_agent.server.http_admission import require_http_user_capacity

from ..deps import (
    get_api_key_store,
    get_current_auth,
    get_current_auth_with_query_token,
    get_registry_pat_for_user_async,
    get_user_db,
)
from ._app_dev_templates import (
    BUNDLED_STARTER_TEMPLATE_OWNER,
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


# 起步骨架的单段下载路由：project-management SKILL.md 写死了这个 URL，且它是本地
# 打包资产、不走 Hub。字面路由，必须声明在 /{owner}/{slug} 动态路由之前。
@router.get(f"/{BUNDLED_STARTER_TEMPLATE_SLUG}/download")
async def download_bundled_starter_template(
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    del auth_user
    zip_content = await asyncio.to_thread(bundled_starter_template_zip)
    return Response(
        content=zip_content,
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{BUNDLED_STARTER_TEMPLATE_SLUG}.zip"'
            )
        },
    )


@router.get("/{owner}/{slug}", response_model=SoftwareFactoryTemplateDetail)
async def get_app_dev_template(
    owner: str,
    slug: str,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    headers = await _hub_headers_for(auth_user)
    return await asyncio.to_thread(get_hub_template, f"{owner}/{slug}", headers)


@router.get("/{owner}/{slug}/media/{media_path:path}")
async def get_app_dev_template_media(
    owner: str,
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
        require_http_user_capacity(request, user.id)
        # API key 不是 BH 认得的 bearer，只能换成该用户的 PAT；换不到就只能匿名，
        # 私有模板的素材会 404（BH 不接受 sk-blade-* 作身份）。
        auth_headers = await _hub_headers(str(user.id))
    else:
        auth_headers = await _hub_headers_for(
            await get_current_auth_with_query_token(request)
        )
    content, status_code, media_type, headers = await asyncio.to_thread(
        fetch_hub_template_media,
        f"{owner}/{slug}",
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


@router.get("/{owner}/{slug}/download")
async def download_app_dev_template(
    owner: str,
    slug: str,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
):
    # 起步骨架随代码打包在本地，不转发 Blade Hub——它是每个新项目都会走的核心路径，
    # 不能因为 Hub 不在线/拉不到（尤其离线部署）就跟着不可用。Hub 列表里同 id 的
    # 卡片走到这里时也用本地包。
    if (
        owner == BUNDLED_STARTER_TEMPLATE_OWNER
        and slug == BUNDLED_STARTER_TEMPLATE_SLUG
    ):
        zip_content = await asyncio.to_thread(bundled_starter_template_zip)
    else:
        headers = await _hub_headers_for(auth_user)
        zip_content = await asyncio.to_thread(
            download_hub_template, f"{owner}/{slug}", headers
        )
    safe_slug = slug.replace('"', "").replace("\r", "").replace("\n", "")
    return Response(
        content=zip_content,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{safe_slug}.zip"'},
    )
