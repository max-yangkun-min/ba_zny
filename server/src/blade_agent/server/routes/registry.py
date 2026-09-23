"""Proxy routes for skill registry resources."""

from __future__ import annotations

from typing import Any
from urllib.parse import quote, urlencode

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from fastapi import File as FormFile

from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_registry_pat_for_user_async
from blade_agent.server.http_metrics import mark_upstream_status

router = APIRouter(tags=["registry"])

_TIMEOUT_SECONDS = 10
_UPLOAD_TIMEOUT_SECONDS = 120


async def _registry_token(auth: AuthenticatedUser) -> str | None:
    return (
        await get_registry_pat_for_user_async(
            auth.user_id,
            bearer_token=auth.token,
        )
        or auth.token
    )


async def _proxy(target: str, *, registry_token: str | None = None) -> Any:
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    upstream_url = f"{registry_url}/api/{target}"
    timeout = httpx.Timeout(_TIMEOUT_SECONDS)

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            headers = (
                {"Authorization": f"Bearer {registry_token}"}
                if registry_token
                else None
            )
            resp = await client.get(upstream_url, headers=headers)
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                mark_upstream_status()
                raise HTTPException(exc.response.status_code, exc.response.text or "Upstream registry error") from exc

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


_KB_SCOPES = {"default", "mine", "installed", "market", "all"}


@router.get("/api-registry/kb")
@router.get("/api/registry/kb")
async def list_knowledge_bases(
    scope: str = "default",
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """当前用户可见的知识库。scope 透传 bh：default=自己的+已安装（@ 联想
    和导航知识库页"我的库"同口径），market=市场上架的库。"""
    if scope not in _KB_SCOPES:
        raise HTTPException(422, "invalid scope")
    return await _proxy(
        f"kb?{urlencode({'scope': scope})}",
        registry_token=await _registry_token(auth),
    )


# 必须注册在 /kb/{kb_id} 之前：两者都是两段路径，先注册的 {kb_id} 会拿 "platforms"
# 去转 int 并直接 422，请求到不了这里。
@router.get("/api-registry/kb/platforms")
@router.get("/api/registry/kb/platforms")
async def list_knowledge_base_platforms(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """建库时可选的外部知识库平台（bh 只返回管理员登记并探测通过的，且已脱敏）。

    没有登记任何平台时返回空数组，前端据此不显示「存放位置」。"""
    return await _proxy("kb/platforms", registry_token=await _registry_token(auth))


@router.get("/api-registry/kb/{kb_id}")
@router.get("/api/registry/kb/{kb_id}")
async def get_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """知识库详情（含 sources/status），导航知识库详情页用。"""
    return await _proxy(f"kb/{kb_id}", registry_token=await _registry_token(auth))


@router.get("/api-registry/kb/{kb_id}/documents")
@router.get("/api/registry/kb/{kb_id}/documents")
async def list_knowledge_base_documents(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy(
        f"kb/{kb_id}/documents", registry_token=await _registry_token(auth)
    )


@router.post("/api-registry/kb/{kb_id}/upload")
@router.post("/api/registry/kb/{kb_id}/upload")
async def upload_knowledge_base_files(
    kb_id: int,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """上传文档进库——multipart 原样流式转发，机制与 hub_kb.upload_documents
    同一套：Content-Length 预检 + 流量上限，超 bh 整批上限在本端就拒，
    不经 FastAPI 解析落盘、不把 200MB 白流过去再被拒。"""
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")
    content_type = request.headers.get("content-type", "")
    if not content_type.startswith("multipart/form-data"):
        raise HTTPException(415, "需要 multipart/form-data")
    length = request.headers.get("content-length")
    if length and length.isdigit() and int(length) > _KB_MAX_UPLOAD_BYTES:
        raise HTTPException(
            413, f"整批超过 {_KB_MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
        )
    headers = {
        "Authorization": f"Bearer {await _registry_token(auth)}",
        "Content-Type": content_type,
    }
    if length:
        headers["Content-Length"] = length
    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(_UPLOAD_TIMEOUT_SECONDS)
        ) as client:
            resp = await client.post(
                f"{registry_url}/api/kb/{kb_id}/upload",
                headers=headers,
                content=_kb_capped(request.stream(), _KB_MAX_UPLOAD_BYTES),
            )
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                mark_upstream_status()
                raise HTTPException(
                    exc.response.status_code,
                    exc.response.text or "Upstream registry error",
                ) from exc
            # 202（已入队）与 200 语义不同，原样保留（同 hub_kb 上传契约）。
            mark_upstream_status()
            return Response(
                content=resp.content,
                status_code=resp.status_code,
                media_type=resp.headers.get("content-type", "application/json"),
            )
    except _KbUploadTooLarge:
        raise HTTPException(
            413, f"整批超过 {_KB_MAX_UPLOAD_BYTES // (1024 * 1024)}MB 上限"
        ) from None
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


@router.post("/api-registry/kb/{kb_id}/documents/{doc_id}/refresh")
@router.post("/api/registry/kb/{kb_id}/documents/{doc_id}/refresh")
async def refresh_knowledge_base_document(
    kb_id: int,
    doc_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """单文档从网盘重新拉取（bh 返回 RefreshOut JSON，上传件会 409）。

    bh 同步下载完源文件才响应，和整库刷新一样要用上传级超时。"""
    return await _proxy_json_write(
        "POST",
        f"kb/{kb_id}/documents/{doc_id}/refresh",
        registry_token=await _registry_token(auth),
        timeout=_UPLOAD_TIMEOUT_SECONDS,
    )


@router.delete("/api-registry/kb/{kb_id}/documents/{doc_id}")
@router.delete("/api/registry/kb/{kb_id}/documents/{doc_id}")
async def delete_knowledge_base_document(
    kb_id: int,
    doc_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    # 外部库删文档同样要等平台侧确认删除，理由同删库。
    await _proxy_write(
        "DELETE",
        f"kb/{kb_id}/documents/{doc_id}",
        registry_token=await _registry_token(auth),
        timeout=_UPLOAD_TIMEOUT_SECONDS,
    )
    return {"ok": True}


@router.post("/api-registry/kb/{kb_id}/install")
@router.post("/api/registry/kb/{kb_id}/install")
async def install_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """安装（收藏）一个市场知识库——透传 bh POST /api/kb/{id}/install。"""
    await _proxy_write(
        "POST",
        f"kb/{kb_id}/install",
        registry_token=await _registry_token(auth),
    )
    return {"ok": True}


@router.delete("/api-registry/kb/{kb_id}/install")
@router.delete("/api/registry/kb/{kb_id}/install")
async def uninstall_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """卸载（取消收藏）市场知识库——透传 bh DELETE /api/kb/{id}/install。"""
    await _proxy_write(
        "DELETE",
        f"kb/{kb_id}/install",
        registry_token=await _registry_token(auth),
    )
    return {"ok": True}


@router.post("/api-registry/kb")
@router.post("/api/registry/kb")
async def create_knowledge_base(
    payload: dict[str, Any] = Body(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """新建知识库——透传 bh POST /api/kb（字段校验交给 bh，409=重名）。

    建到外部平台的库（payload 带 platform_id）bh 会同步在远端建库，WeKnora 单次
    请求就允许 30 秒，默认的 10 秒会让我们先超时——而 bh 那边库已经建好并落了库，
    用户看到"创建失败"，再试一次报重名。这条路按慢转发给足时间。"""
    return await _proxy_json_write(
        "POST",
        "kb",
        registry_token=await _registry_token(auth),
        json_body=payload,
        timeout=_UPLOAD_TIMEOUT_SECONDS if payload.get("platform_id") else _TIMEOUT_SECONDS,
    )


@router.patch("/api-registry/kb/{kb_id}")
@router.patch("/api/registry/kb/{kb_id}")
async def update_knowledge_base(
    kb_id: int,
    payload: dict[str, Any] = Body(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """更新库设置——透传 bh PATCH /api/kb/{id}。

    注意 bh 侧改 chunk_mode/user_dict 会静默把全库文档重新排队索引。"""
    return await _proxy_json_write(
        "PATCH",
        f"kb/{kb_id}",
        registry_token=await _registry_token(auth),
        json_body=payload,
    )


@router.delete("/api-registry/kb/{kb_id}")
@router.delete("/api/registry/kb/{kb_id}")
async def delete_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """删除整个知识库（级联文档与索引）——透传 bh DELETE /api/kb/{id}，204。

    外部库的删除是同步的：bh 要等平台侧真的删掉才返回（WeKnora 会一直轮询到远端
    404，上限 20s）。这里拿不到库的引擎，统一按慢转发给足时间——本机删除本来就快，
    超时只是上限。提前 504 的后果是 bh 那边已经删了、页面还留着这个库。"""
    return await _proxy_json_write(
        "DELETE",
        f"kb/{kb_id}",
        registry_token=await _registry_token(auth),
        timeout=_UPLOAD_TIMEOUT_SECONDS,
    )


@router.post("/api-registry/kb/{kb_id}/publish")
@router.post("/api/registry/kb/{kb_id}/publish")
async def publish_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """申请上架到市场（private→pending，审核在能力中心）——bh 状态不符时 409。"""
    return await _proxy_json_write(
        "POST",
        f"kb/{kb_id}/publish",
        registry_token=await _registry_token(auth),
    )


@router.post("/api-registry/kb/{kb_id}/unpublish")
@router.post("/api/registry/kb/{kb_id}/unpublish")
async def unpublish_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """撤回上架申请或从市场下架（pending|public→private）。"""
    return await _proxy_json_write(
        "POST",
        f"kb/{kb_id}/unpublish",
        registry_token=await _registry_token(auth),
    )


@router.get("/api-registry/kb/bos/files")
@router.get("/api/registry/kb/bos/files")
async def list_kb_netdisk_files(
    path: str = Query(""),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """浏览网盘目录（bh 再代理到 Blade OS；未接 OS 时 bh 返回 503）。"""
    return await _proxy(
        f"kb/bos/files?path={quote(path, safe='')}",
        registry_token=await _registry_token(auth),
    )


@router.post("/api-registry/kb/{kb_id}/documents/from-bos")
@router.post("/api/registry/kb/{kb_id}/documents/from-bos")
async def import_kb_documents_from_netdisk(
    kb_id: int,
    payload: dict[str, Any] = Body(...),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """从网盘导入文档（一次性拷贝，body={paths:[...]}，≤50 项，目录会递归展开）。

    上游 202 + {documents, errors}，errors 按 path 逐条报错，原样透传。
    bh 是同步拷贝完才响应（最多 200 文件/200MB），必须用上传级超时。"""
    return await _proxy_json_write(
        "POST",
        f"kb/{kb_id}/documents/from-bos",
        registry_token=await _registry_token(auth),
        json_body=payload,
        timeout=_UPLOAD_TIMEOUT_SECONDS,
    )


@router.post("/api-registry/kb/{kb_id}/refresh")
@router.post("/api/registry/kb/{kb_id}/refresh")
async def refresh_knowledge_base_from_netdisk(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """从网盘刷新：把库里所有网盘来源的文档按 mtime+size 重拉一遍。

    只影响 source_type=bos 的文档，返回 {queued, unchanged, ...} 计数。
    bh 逐个文档同步重拉后才响应，同 from-bos 用上传级超时。"""
    return await _proxy_json_write(
        "POST",
        f"kb/{kb_id}/refresh",
        registry_token=await _registry_token(auth),
        timeout=_UPLOAD_TIMEOUT_SECONDS,
    )


@router.post("/api-registry/kb/{kb_id}/documents/{doc_id}/reindex")
@router.post("/api/registry/kb/{kb_id}/documents/{doc_id}/reindex")
async def reindex_knowledge_base_document(
    kb_id: int,
    doc_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """用本地已有的文件重建单个文档的索引（202）。

    注意 bh 的 documents/{id}/refresh 已改为"从网盘重拉"，对手动上传的
    文档会 409——上传件的重建索引必须走这条 reindex。

    外部库的重建要先等平台侧删掉旧的那份（否则重传会撞 MD5 去重拿回同一个 id），
    和删除一样按慢转发处理。"""
    return await _proxy_json_write(
        "POST",
        f"kb/{kb_id}/documents/{doc_id}/reindex",
        registry_token=await _registry_token(auth),
        timeout=_UPLOAD_TIMEOUT_SECONDS,
    )


@router.get("/api-registry/skills/orgs")
@router.get("/api/registry/skills/orgs")
async def list_skill_orgs(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    return await _proxy("skills/orgs", registry_token=await _registry_token(auth))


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
                    exc.response.status_code, exc.response.text or "Upstream registry error"
                ) from exc
            try:
                return resp.json()
            except ValueError as exc:
                raise HTTPException(502, "Invalid JSON response from registry") from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


# 与 hub_kb._MAX_UPLOAD_BYTES 同值（bh upload 整批上限）。
_KB_MAX_UPLOAD_BYTES = 200 * 1024 * 1024


class _KbUploadTooLarge(Exception):
    pass


async def _kb_capped(stream, limit: int):
    total = 0
    async for chunk in stream:
        total += len(chunk)
        if total > limit:
            raise _KbUploadTooLarge
        yield chunk


def _upstream_detail(resp: httpx.Response) -> str:
    """bh 的错误体是 {"detail": "人话"}——把人话拆出来，别把整串 JSON 泄给用户。"""
    try:
        detail = resp.json().get("detail")
        if isinstance(detail, str) and detail.strip():
            return detail
    except Exception:
        pass
    return resp.text or "Upstream registry error"


async def _proxy_json_write(
    method: str,
    target: str,
    *,
    registry_token: str | None = None,
    json_body: Any | None = None,
    timeout: float = _TIMEOUT_SECONDS,
):
    """写操作透传，原样保留上游状态码与 JSON 响应体。

    202（已入队）/200（已完成）语义不同（同 hub_kb._passthrough 契约），
    不能统一坍成 200。"""
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout)) as client:
            headers = (
                {"Authorization": f"Bearer {registry_token}"}
                if registry_token
                else None
            )
            resp = await client.request(
                method, f"{registry_url}/api/{target}", headers=headers, json=json_body
            )
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                mark_upstream_status()
                raise HTTPException(
                    exc.response.status_code,
                    _upstream_detail(exc.response),
                ) from exc
            # 与 hub_kb._forward 同约定：204/空体也是成功，不能当解析失败 502。
            mark_upstream_status()
            if resp.status_code == 204 or not resp.content:
                return Response(status_code=resp.status_code)
            return Response(
                content=resp.content,
                status_code=resp.status_code,
                media_type=resp.headers.get("content-type", "application/json"),
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(504, "Skill registry request timed out") from exc
    except httpx.RequestError as exc:
        raise HTTPException(502, "Failed to request skill registry") from exc


async def _proxy_write(
    method: str,
    target: str,
    *,
    registry_token: str | None = None,
    timeout: float = _TIMEOUT_SECONDS,
) -> None:
    """写操作透传（POST/DELETE，上游 204 无响应体）。"""
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(timeout)) as client:
            headers = (
                {"Authorization": f"Bearer {registry_token}"}
                if registry_token
                else None
            )
            resp = await client.request(method, f"{registry_url}/api/{target}", headers=headers)
            try:
                resp.raise_for_status()
            except httpx.HTTPStatusError as exc:
                mark_upstream_status()
                raise HTTPException(
                    exc.response.status_code,
                    _upstream_detail(exc.response),
                ) from exc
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
