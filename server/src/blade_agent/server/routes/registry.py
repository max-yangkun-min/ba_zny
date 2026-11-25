"""Proxy routes for skill registry resources."""

from __future__ import annotations

from typing import Annotated, Any
from urllib.parse import quote, urlencode

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile
from fastapi import File as FormFile
from pydantic import BaseModel, ConfigDict, StringConstraints

from blade_agent.host.llm.errors import extract_http_error, safe_error_summary
from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_registry_pat_for_user_async
from blade_agent.server.http_metrics import mark_upstream_status

router = APIRouter(tags=["registry"])

_TIMEOUT_SECONDS = 10
_UPLOAD_TIMEOUT_SECONDS = 120
_A2A_TIMEOUT_SECONDS = 28


async def _registry_token(auth: AuthenticatedUser) -> str | None:
    return (
        await get_registry_pat_for_user_async(
            auth.user_id,
            bearer_token=auth.token,
        )
        or auth.token
    )


def _upstream_error_detail(response: httpx.Response) -> str:
    _, message = extract_http_error(response.text)
    summary = safe_error_summary(message)
    prefix = f"Blade Hub 返回错误（HTTP {response.status_code}）"
    return f"{prefix}：{summary}" if summary else prefix


async def _proxy(
    target: str, *, registry_token: str | None = None, body: dict[str, Any] | None = None,
    timeout_seconds: int = _TIMEOUT_SECONDS,
) -> Any:
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    upstream_url = f"{registry_url}/api/{target}"
    timeout = httpx.Timeout(timeout_seconds)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            headers = (
                {"Authorization": f"Bearer {registry_token}"}
                if registry_token
                else None
            )
            if body is None:
                resp = await client.get(upstream_url, headers=headers)
            else:
                resp = await client.post(upstream_url, headers=headers, json=body)
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                mark_upstream_status()
                raise HTTPException(exc.response.status_code, _upstream_error_detail(exc.response)) from exc

            data: Any
            try:
                data = resp.json()
            except ValueError as exc:
                raise HTTPException(502, "Invalid JSON response from registry") from exc
            return data
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


@router.get("/api-registry/resources")
@router.get("/api/registry/resources")
async def list_resources(
    type: str | None = Query(None),
    subtype: str | None = Query(None),
    owner: str | None = Query(
        None,
        description="可选过滤；目前只接受 'me'，返回调用者自己拥有的 resource。",
    ),
    reveal: bool = Query(
        False,
        description="返回 secret 明文（仅 caller 是 owner 时生效）；CLI / 前端要 secret 才透传。",
    ),
    limit: int = Query(200),
    offset: int = Query(0),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    params: dict[str, str] = {}
    if type:
        params["type"] = type
    if subtype:
        params["subtype"] = subtype
    if owner:
        params["owner"] = owner
    if reveal:
        params["reveal"] = "true"
    params["limit"] = str(limit)
    params["offset"] = str(offset)
    return await _proxy(
        f"resources?{urlencode(params)}",
        registry_token=await _registry_token(auth),
    )


@router.get("/api-registry/resources/{resource_id}")
@router.get("/api/registry/resources/{resource_id}")
async def get_resource(
    resource_id: str,
    reveal: bool = Query(
        False,
        description="返回 secret 明文（仅 caller 是 owner 时生效）。",
    ),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    # FastAPI 已经 decode 了 path param——resource_id 此时是明文，含 `?` /
    # `/` / `#` 等保留字符直接 string-interpolate 会破坏 upstream URL
    # 结构。re-encode 一次再拼。reveal 用 urlencode 也能保证 query 正确。
    target = f"resources/{quote(resource_id, safe='')}"
    if reveal:
        target += f"?{urlencode({'reveal': 'true'})}"
    return await _proxy(
        target,
        registry_token=await _registry_token(auth),
    )


@router.get("/api-registry/skills/orgs")
@router.get("/api/registry/skills/orgs")
async def list_skill_orgs(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy("skills/orgs", registry_token=await _registry_token(auth))


class A2AMessageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=8000)]


@router.post("/api/registry/resources/{resource_id}/a2a/message")
async def send_a2a_message(
    resource_id: int,
    request: A2AMessageRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy(
        f"resources/{resource_id}/a2a/message",
        registry_token=await _registry_token(auth),
        body=request.model_dump(),
        timeout_seconds=_A2A_TIMEOUT_SECONDS,
    )


@router.post("/api-registry/solutions/{org}/{solution_name}")
@router.post("/api/registry/solutions/{org}/{solution_name}")
async def upload_solution(
    org: str,
    solution_name: str,
    file: UploadFile = FormFile(...),
    overwrite: bool = Query(False),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """把 CLI 打好的 solution zip 透传到 registry 的上传接口。

    校验由 registry 权威负责（解包后跑 validate_solution_files，失败 400 整批返回中文
    问题清单），本端只带上用户 registry token 转发，并把响应/错误原样回传。
    """
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    headers = {"Authorization": f"Bearer {await _registry_token(auth)}"}
    upstream = f"{registry_url}/api/solutions/{quote(org, safe='')}/{quote(solution_name, safe='')}"
    # 直接把 UploadFile 底层的 SpooledTemporaryFile 交给 httpx 流式转发，避免把整个
    # 归档读进内存（大包 / 高并发下会撑爆内存）；spooled 文件超过阈值会自动落盘。
    await file.seek(0)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(_UPLOAD_TIMEOUT_SECONDS)) as client:
            resp = await client.post(
                upstream,
                headers=headers,
                params={"overwrite": str(overwrite).lower()},
                files={"file": (file.filename or "solution.zip", file.file, "application/zip")},
            )
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                mark_upstream_status()
                raise HTTPException(
                    exc.response.status_code, _upstream_error_detail(exc.response)
                ) from exc
            try:
                return resp.json()
            except ValueError as exc:
                raise HTTPException(502, "Invalid JSON response from registry") from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


@router.get("/api-registry/templates")
@router.get("/api/registry/templates")
async def list_templates(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy("templates", registry_token=await _registry_token(auth))


@router.get("/api-registry/templates/{type_key}/{subtype}")
@router.get("/api/registry/templates/{type_key}/{subtype}")
async def get_template(
    type_key: str,
    subtype: str,
    driver: str | None = Query(None),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    target = f"templates/{type_key}/{subtype}"
    if driver:
        target += f"?driver={driver}"
    return await _proxy(target, registry_token=await _registry_token(auth))
