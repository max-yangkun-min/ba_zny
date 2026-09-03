"""会话级知识库代理：`blade kb` CLI → 这里 → Blade Hub `/api/kb`。

沙盒里的 CLI 只有 ba 的地址和 ba 签的用户 PAT，没有 Hub 地址和 Hub 票；这里照
`hub/skills:*` 的路子，用会话主人的 registry token 代它调 Hub，Hub 的状态码和 detail
原样透传。只做转发，不落盘、不解析业务字段——契约由 Hub 一家说了算（bh
docs/knowledge-base-design.md §3）。
"""

from __future__ import annotations

import logging
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field

from blade_agent.host import Engine
from blade_agent.host.llm.config import get_ssl_verify
from blade_agent.host.skills.registry_url import (
    normalized_registry_url,
    registry_enabled,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine

from .skills import _get_owned_session_for_skills, _registry_token_async

logger = logging.getLogger(__name__)

hub_kb_router = APIRouter(prefix="/api/sessions", tags=["kb"])

_TIMEOUT = 60.0
# 和 bh upload 的整批上限一致；超了在这里就拒，不白白把 200MB 流过去再被拒。
_MAX_UPLOAD_BYTES = 200 * 1024 * 1024


def _client_factory() -> httpx.AsyncClient:
    """测试里 monkeypatch 成 MockTransport。"""
    return httpx.AsyncClient(verify=get_ssl_verify(), timeout=httpx.Timeout(_TIMEOUT))


class KbCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=2000)


class KbSearchIn(BaseModel):
    q: str = Field(min_length=1, max_length=2000)
    top_k: int = Field(default=8, ge=1, le=80)
    kb_ids: list[int] | None = None


def _hub_base() -> str:
    base = normalized_registry_url()
    if not registry_enabled(base):
        raise HTTPException(503, "当前环境没有接入 Blade Hub，知识库不可用")
    return base


async def _auth_token(
    engine: Engine, session_id: str, auth: AuthenticatedUser
) -> dict[str, str]:
    _get_owned_session_for_skills(engine, session_id, auth.user_id)
    token = await _registry_token_async(auth)
    if not token:
        raise HTTPException(401, "缺少访问 Blade Hub 的用户凭证")
    return {"Authorization": f"Bearer {token}"}


def _passthrough(resp: httpx.Response) -> Any:
    if resp.status_code >= 400:
        detail: Any = resp.text[:500]
        try:
            body = resp.json()
            if isinstance(body, dict) and "detail" in body:
                detail = body["detail"]
        except ValueError:
            pass
        raise HTTPException(resp.status_code, detail)
    if resp.status_code == 204 or not resp.content:
        return Response(status_code=204)
    return resp.json()


async def _forward(
    method: str,
    path: str,
    headers: dict[str, str],
    *,
    json: Any = None,
    params: dict[str, Any] | None = None,
    content: Any = None,
) -> Any:
    url = f"{_hub_base()}/api/kb{path}"
    try:
        async with _client_factory() as client:
            resp = await client.request(
                method, url, headers=headers, json=json, params=params, content=content
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Blade Hub 响应超时") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"连接 Blade Hub 失败：{exc}") from exc
    return _passthrough(resp)


@hub_kb_router.get("/{session_id}/hub/kb")
async def list_kbs(
    session_id: str,
    scope: str = Query(default="default"),
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward("GET", "", headers, params={"scope": scope})


@hub_kb_router.post("/{session_id}/hub/kb", status_code=201)
async def create_kb(
    session_id: str,
    body: KbCreateIn,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward("POST", "", headers, json=body.model_dump())


@hub_kb_router.post("/{session_id}/hub/kb:search")
async def search_kbs(
    session_id: str,
    body: KbSearchIn,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward(
        "POST", "/search", headers, json=body.model_dump(exclude_none=True)
    )


@hub_kb_router.get("/{session_id}/hub/kb/{kb_id}/documents")
async def list_documents(
    session_id: str,
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward("GET", f"/{kb_id}/documents", headers)


@hub_kb_router.post("/{session_id}/hub/kb/{kb_id}/upload", status_code=202)
async def upload_documents(
    session_id: str,
    kb_id: int,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    """multipart 原样流式转发：不读进内存、不落盘，边界和文件名都是 CLI 拼好的。"""
    headers = await _auth_token(engine, session_id, auth)
    content_type = request.headers.get("content-type", "")
    if not content_type.startswith("multipart/form-data"):
        raise HTTPException(415, "需要 multipart/form-data")
    length = request.headers.get("content-length")
    if length and length.isdigit() and int(length) > _MAX_UPLOAD_BYTES:
        raise HTTPException(
            413, f"整批超过 {_MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
        )
    headers = {**headers, "Content-Type": content_type}
    if length:
        headers["Content-Length"] = length
    return await _forward("POST", f"/{kb_id}/upload", headers, content=request.stream())


@hub_kb_router.delete("/{session_id}/hub/kb/{kb_id}", status_code=204)
async def delete_kb(
    session_id: str,
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward("DELETE", f"/{kb_id}", headers)


@hub_kb_router.delete(
    "/{session_id}/hub/kb/{kb_id}/documents/{doc_id}", status_code=204
)
async def delete_document(
    session_id: str,
    kb_id: int,
    doc_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward("DELETE", f"/{kb_id}/documents/{doc_id}", headers)


def _simple_post(suffix_fmt: str, status_code: int):
    async def handler(
        session_id: str,
        kb_id: int,
        auth: AuthenticatedUser = Depends(get_current_auth),
        engine: Engine = Depends(get_engine),
    ):
        headers = await _auth_token(engine, session_id, auth)
        return await _forward("POST", suffix_fmt.format(kb_id=kb_id), headers)

    return handler


# refresh：bh PR 7 的「从网盘刷新」；publish / install：市场（bh PR 6）。都是无 body 的 POST。
hub_kb_router.add_api_route(
    "/{session_id}/hub/kb/{kb_id}/refresh",
    _simple_post("/{kb_id}/refresh", 202),
    methods=["POST"],
)
hub_kb_router.add_api_route(
    "/{session_id}/hub/kb/{kb_id}/publish",
    _simple_post("/{kb_id}/publish", 204),
    methods=["POST"],
)
hub_kb_router.add_api_route(
    "/{session_id}/hub/kb/{kb_id}/install",
    _simple_post("/{kb_id}/install", 204),
    methods=["POST"],
)


@hub_kb_router.post("/{session_id}/hub/kb/{kb_id}/documents/{doc_id}/refresh")
async def refresh_document(
    session_id: str,
    kb_id: int,
    doc_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine: Engine = Depends(get_engine),
):
    headers = await _auth_token(engine, session_id, auth)
    return await _forward("POST", f"/{kb_id}/documents/{doc_id}/refresh", headers)
