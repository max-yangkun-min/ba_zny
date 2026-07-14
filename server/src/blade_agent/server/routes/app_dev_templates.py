"""App Dev template routes backed by Blade Hub."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from blade_agent.server.api_key_middleware import resolve_api_key_user

from ..deps import (
    get_api_key_store,
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_user_db,
)
from ._app_dev_templates import (
    SoftwareFactoryTemplateDetail,
    SoftwareFactoryTemplateListResponse,
    download_hub_template,
    fetch_hub_template_media,
    get_hub_template,
    list_hub_templates,
)

router = APIRouter(prefix="/api/app-dev/templates", tags=["app-dev"])


@router.get("", response_model=SoftwareFactoryTemplateListResponse)
async def list_app_dev_templates(
    offset: int = 0,
    limit: int = 100,
    user_id: str = Depends(get_current_user_id),
):
    del user_id
    safe_offset = max(offset, 0)
    safe_limit = min(max(limit, 1), 100)
    return await asyncio.to_thread(list_hub_templates, safe_offset, safe_limit)


@router.get("/{slug}", response_model=SoftwareFactoryTemplateDetail)
async def get_app_dev_template(
    slug: str,
    user_id: str = Depends(get_current_user_id),
):
    del user_id
    return await asyncio.to_thread(get_hub_template, slug)


@router.get("/{slug}/media/{media_path:path}")
async def get_app_dev_template_media(
    slug: str,
    media_path: str,
    request: Request,
):
    token = (request.query_params.get("token") or "").strip()
    if token.startswith("sk-blade-"):
        resolved = await resolve_api_key_user(
            token,
            store=get_api_key_store(),
            user_db=get_user_db(),
        )
        if resolved is None:
            raise HTTPException(401, "Unauthorized")
    else:
        await get_current_user_id_with_query_token(request)
    content, status_code, media_type, headers = await asyncio.to_thread(
        fetch_hub_template_media,
        slug,
        media_path,
        request.headers.get("range"),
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
    user_id: str = Depends(get_current_user_id),
):
    del user_id
    zip_content = await asyncio.to_thread(download_hub_template, slug)
    safe_slug = slug.replace('"', "").replace("\r", "").replace("\n", "")
    return Response(
        content=zip_content,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{safe_slug}.zip"'},
    )
