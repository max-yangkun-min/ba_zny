"""User-scoped Gateway media calls. No provider keys, retries or polling."""

from __future__ import annotations

import asyncio
from typing import Any
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.server import deps
from blade_agent.server.internal_http import shared_verify_context

router = APIRouter(prefix="/api/media", tags=["media"])


class ImageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    size: str | None = None
    watermark: bool | None = None


class VideoRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    duration: int | None = Field(default=None, ge=1)
    ratio: str | None = None
    resolution: str | None = None
    watermark: bool | None = None


def _gateway(user: str):
    settings = deps.get_runtime_model_config_store().load_settings(
        deps.get_startup_model_config()
    )
    provider = settings.get_provider()
    if (
        provider is None
        or not provider.enabled
        or provider.auth_mode != "current_user"
        or not provider.service_config.base_url
    ):
        raise HTTPException(503, "平台生成服务尚未配置，请联系管理员")
    token = deps.get_user_model_pat(user)
    if not token:
        raise HTTPException(409, "当前账号没有可用访问令牌，请先在设置页面生成访问令牌")
    return provider.service_config.base_url.rstrip("/"), token


async def _call(user: str, method: str, path: str, body: dict | None = None) -> dict[str, Any] | JSONResponse:
    base, token = await asyncio.to_thread(_gateway, user)
    try:
        async with httpx.AsyncClient(timeout=180, follow_redirects=False, verify=shared_verify_context()) as client:
            response = await client.request(
                method,
                base + path,
                headers={"Authorization": f"Bearer {token}"},
                json=body,
            )
    except httpx.HTTPError as exc:
        raise HTTPException(
            503,
            "生成服务连接中断，生成可能已经受理；请勿自动重新提交。已有视频任务请使用原任务编号查询",
        ) from exc
    if response.status_code >= 400:
        guidance = {
            401: "生成服务身份验证失败，请重新登录或检查访问令牌",
            403: "当前账号未开通此生成能力，请联系管理员",
            404: "模型或任务不可用，请检查模型目录或原任务编号",
            402: "生成额度不足，请联系管理员",
            429: "生成请求过于频繁，请稍后重试；不要自动重复生成",
        }.get(
            response.status_code,
            "生成服务暂时不可用或尚未配置，请稍后重试；不要自动重复生成",
        )
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        recovery: dict[str, Any] = {"detail": guidance + "；请勿重新提交生成，请用原编号查询。"}
        for key, tool, argument in (
            ("request_id", "platform:media/image_query", "request_id"),
            ("id", "platform:media/video_query", "task_id"),
        ):
            identifier = payload.get(key) if isinstance(payload, dict) else None
            if (
                "generations" in path
                and isinstance(identifier, str)
                and 0 < len(identifier) <= 512
            ):
                recovery[key] = identifier
                recovery["recovery"] = {
                    "tool": tool,
                    "arguments": {argument: identifier},
                }
        status = response.status_code if response.status_code < 600 else 502
        if "recovery" in recovery:
            return JSONResponse(status_code=status, content=recovery)
        raise HTTPException(status, guidance)
    try:
        payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError("invalid media response")
        return payload
    except ValueError as exc:
        raise HTTPException(502, "生成服务返回无效结果；请勿自动重新提交") from exc


@router.get("/models", response_model=dict)
async def models(user: str = Depends(deps.get_current_user_id)) -> dict | JSONResponse:
    payload = await _call(user, "GET", "/models")
    if isinstance(payload, JSONResponse):
        return payload
    return {
        "data": [
            item
            for item in payload.get("data", [])
            if isinstance(item, dict) and item.get("kind") in {"image", "video"}
        ]
    }


@router.post("/images", response_model=dict)
async def image(
    body: ImageRequest, user: str = Depends(deps.get_current_user_id)
) -> dict | JSONResponse:
    return await _call(
        user,
        "POST",
        "/images/generations",
        {**body.model_dump(exclude_none=True), "response_format": "url"},
    )


@router.post("/videos", response_model=dict)
async def video(
    body: VideoRequest, user: str = Depends(deps.get_current_user_id)
) -> dict | JSONResponse:
    return await _call(
        user, "POST", "/videos/generations", body.model_dump(exclude_none=True)
    )


@router.get("/videos/{task_id}", response_model=dict)
async def video_status(
    task_id: str, user: str = Depends(deps.get_current_user_id)
) -> dict | JSONResponse:
    return await _call(user, "GET", "/videos/generations/" + quote(task_id, safe=""))


@router.get("/images/{request_id}", response_model=dict)
async def image_status(
    request_id: str, user: str = Depends(deps.get_current_user_id)
) -> dict | JSONResponse:
    return await _call(user, "GET", "/images/generations/" + quote(request_id, safe=""))
