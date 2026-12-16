"""Built-in Hub knowledge library. Hub remains the sole data and indexing owner."""

import asyncio
import json
import secrets
from pathlib import PurePosixPath
from typing import Annotated, Literal
from pydantic import ValidationError
from typing import Any
from urllib.parse import quote, urlencode

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field

from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_registry_pat_for_user_async
from blade_agent.server.http_metrics import mark_upstream_status
from blade_agent.server.catalog_reads import read_catalog
from blade_agent.server import service_auth
from blade_agent.server.routes.registry import _proxy, _registry_token, _TIMEOUT_SECONDS, _UPLOAD_TIMEOUT_SECONDS

router = APIRouter(tags=["knowledge-library"])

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



_KB_SCOPES = {"default", "mine", "installed", "market", "all"}


@router.get("/api/registry/kb")
async def list_knowledge_bases(
    scope: str = "default",
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """当前用户可见的知识库。scope 透传 bh：default=自己的+已安装（@ 联想
    和导航知识库页"我的库"同口径），market=市场上架的库。"""
    if scope not in _KB_SCOPES:
        raise HTTPException(422, "invalid scope")
    token = await _registry_token(auth)

    async def load(remaining: float):
        result = await _proxy(
            f"kb?{urlencode({'scope': scope})}", registry_token=token, timeout_seconds=remaining,
        )
        items = result.get("items") if isinstance(result, dict) else result
        if not isinstance(items, list) or not all(isinstance(row, dict) for row in items):
            raise ValueError("Invalid Hub knowledge list")
        return _mark_document_access(result, await _hub_actor_id(auth))

    return await read_catalog("kb", auth.user_id, token, (scope,), load)


# 必须注册在 /kb/{kb_id} 之前：两者都是两段路径，先注册的 {kb_id} 会拿 "platforms"
# 去转 int 并直接 422，请求到不了这里。
@router.get("/api/registry/kb/platforms")
async def list_knowledge_base_platforms(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """建库时可选的外部知识库平台（bh 只返回管理员登记并探测通过的，且已脱敏）。

    没有登记任何平台时返回空数组，前端据此不显示「存放位置」。"""
    return await _proxy("kb/platforms", registry_token=await _registry_token(auth))


@router.get("/api/registry/kb/{kb_id}")
async def get_knowledge_base(
    kb_id: int,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """知识库详情（含 sources/status），导航知识库详情页用。"""
    return await _proxy(f"kb/{kb_id}", registry_token=await _registry_token(auth))


def _owner_matches(owner: Any, actor_id: str | None) -> bool:
    """和 bh ``can_edit`` 同一条：无主放行，有主必须是 Hub 当前用户。

    ``owner_user_id`` 和 Hub ``GET /api/auth/me`` 的 ``id`` 都是 Hub 内部用户 id。
    BA ``/api/auth/me`` 的 ``id`` 是 Casdoor sub，不能拿来比。认不出 Hub 用户时，
    有主库不放行，避免把文档开给所有人。
    """
    if owner is None:
        return True
    return actor_id is not None and str(owner) == actor_id


async def _hub_actor_id(auth: AuthenticatedUser) -> str | None:
    """当前请求在 Hub 里的用户 id，也就是 ``can_edit`` 用来和 ``owner_user_id`` 比较的那个。"""
    try:
        me = await _proxy("auth/me", registry_token=await _registry_token(auth))
    except HTTPException:
        return None
    if not isinstance(me, dict):
        return None
    actor = me.get("id")
    if actor is None or str(actor).strip() == "":
        return None
    return str(actor)


def _mark_document_access(rows: Any, actor_id: str | None) -> Any:
    items = rows if isinstance(rows, list) else None
    if items is None and isinstance(rows, dict) and isinstance(rows.get("items"), list):
        items = rows["items"]
    if items is None:
        return rows
    for row in items:
        if isinstance(row, dict):
            row["can_open_documents"] = _owner_matches(row.get("owner_user_id"), actor_id)
    return rows


async def _require_document_creator(kb_id: int, auth: AuthenticatedUser) -> None:
    """文档目录和正文只给创建者。

    比对库上的 owner_user_id 和 Hub 当前用户 id，和 bh ``can_edit`` 同一条：
    无主库放行，有主必须是本人。不看平台管理员。库对当前用户不可见时，
    详情接口自己返回 404，这里不再改可见范围。
    """
    kb = await get_knowledge_base(kb_id, auth)
    owner = kb.get("owner_user_id") if isinstance(kb, dict) else None
    if not _owner_matches(owner, await _hub_actor_id(auth)):
        raise HTTPException(403, "只有创建者可以查看该知识库的文档")


@router.get("/api/registry/kb/{kb_id}/documents")
async def list_knowledge_base_documents(
    kb_id: int,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=1000)] = 200,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    await _require_document_creator(kb_id, auth)
    return await _proxy(
        f"kb/{kb_id}/documents?offset={offset}&limit={limit}", registry_token=await _registry_token(auth)
    )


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


class SearchArguments(BaseModel):
    q: str = Field(min_length=1, max_length=2000)
    kb_ids: list[int] | None = None
    top_k: int = Field(default=8, ge=1, le=80)

class MentionArguments(BaseModel):
    query: str = Field(default="", max_length=2000)
    cursor: str = ""

class SelectedArguments(BaseModel):
    ids: list[Annotated[str, Field(pattern=r"^[1-9][0-9]*$")]] = Field(min_length=1, max_length=20)

class UploadArguments(BaseModel):
    kb_id: int = Field(gt=0)

class DocumentsArguments(BaseModel):
    kb_id: int = Field(gt=0)
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=200, ge=1, le=1000)

class LibraryArguments(BaseModel):
    action: Literal["list", "create", "update", "delete", "install", "uninstall", "publish", "unpublish"]
    kb_id: int | None = Field(default=None, gt=0)
    settings: dict[str, Any] = Field(default_factory=dict)
    scope: Literal["default", "mine", "installed", "market", "all"] = "default"

class DocumentArguments(BaseModel):
    action: Literal["read", "delete", "reindex", "refresh", "import_from_netdisk", "refresh_library"]
    kb_id: int = Field(gt=0)
    doc_id: int | None = Field(default=None, gt=0)
    paths: list[str] = Field(default_factory=list, max_length=50)
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=200, ge=1, le=1000)

TOOL_ARGUMENTS = {
    "import_documents": (UploadArguments, "导入会话选定的文件，支持 PDF/OCR。用 files.read 授权文件；处理进度通过 list_documents 查看。"),
    "libraries": (LibraryArguments, "查看、创建、设置、删除、收藏和上架知识库；删除前确认用户意图。"),
    "documents": (DocumentArguments, "分页阅读文档原文，删除、重建索引、刷新和从网盘导入；删除前确认用户意图。"),
    "search": (SearchArguments, "检索知识库正文。按原文语言改写关键词；中文问题检索英文资料时使用英文主题词。结果不足不能据此推断 OCR 失败。"),
    "mention_search": (MentionArguments, "查找当前账号可引用的知识库。"),
    "read_selected": (SelectedArguments, "读取已选择知识库的名称、说明和检索范围。"),
    "list_documents": (DocumentsArguments, "分页列出知识库文档及索引状态。默认每页 200 份；返回数量等于 limit 时，用 offset + limit 继续读取，不能据第一页数量推断库容量。"),
}

class PluginRPC(BaseModel):
    session_id: str
    user_id: str
    registry_token: str | None = None
    method: str
    params: dict[str, Any] = Field(default_factory=dict)

@router.post("/internal/runner/knowledge-library", dependencies=[Depends(service_auth.require_service_auth)])
async def plugin_rpc(body: PluginRPC):
    if body.method == "tools/list":
        return {"tools": [{"name": name, "description": description, "inputSchema": model.model_json_schema()}
                          for name, (model, description) in TOOL_ARGUMENTS.items()]}
    name = body.params.get("name")
    if body.method != "tools/call" or name not in TOOL_ARGUMENTS:
        raise HTTPException(422, "知识库操作不存在")
    model, _ = TOOL_ARGUMENTS[name]
    try:
        args = model.model_validate(body.params.get("arguments", {}))
    except ValidationError:
        raise HTTPException(422, "知识库参数无效") from None
    token = await get_registry_pat_for_user_async(body.user_id, bearer_token=body.registry_token)
    if not token:
        raise HTTPException(401, "请重新登录后使用知识库")
    auth = AuthenticatedUser(user_id=body.user_id, username=body.user_id, avatar_url=None, token=token)
    if name == "import_documents":
        grants = body.params.get("meta", {}).get("cn.com.bladeai.agent/files", {}).get("read", [])
        if not grants:
            raise HTTPException(422, "请选择要导入的会话文件")
        boundary = secrets.token_hex(24)
        async with httpx.AsyncClient(timeout=_UPLOAD_TIMEOUT_SECONDS, follow_redirects=False, trust_env=False) as client:
            async def multipart():
                for grant in grants:
                    filename = PurePosixPath(grant["path"]).name.replace('"', "_").replace("\r", "_").replace("\n", "_")
                    yield (f'--{boundary}\r\nContent-Disposition: form-data; name="files"; filename="{filename}"\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
                    async with client.stream("GET", grant["url"], headers={"Authorization": "Bearer " + grant["token"]}) as source:
                        source.raise_for_status()
                        async for chunk in source.aiter_bytes():
                            yield chunk
                    yield b"\r\n"
                yield f"--{boundary}--\r\n".encode()
            try:
                base = normalized_registry_url()
                if not registry_enabled(base):
                    raise HTTPException(503, "当前环境未接入知识库服务")
                response = await client.post(f"{base}/api/kb/{args.kb_id}/upload",
                    headers={"Authorization": "Bearer " + token, "Content-Type": "multipart/form-data; boundary=" + boundary},
                    content=_kb_capped(multipart(), _KB_MAX_UPLOAD_BYTES))
                response.raise_for_status()
            except _KbUploadTooLarge:
                raise HTTPException(413, "整批超过 200MB 上限") from None
            except httpx.HTTPStatusError as exc:
                raise HTTPException(exc.response.status_code, _upstream_detail(exc.response)) from None
            except httpx.HTTPError:
                raise HTTPException(502, "导入请求未完成，请检查文档列表后再决定是否重试") from None
        return {"content": [{"type": "text", "text": response.text}]}
    if name == "libraries":
        if args.action == "list":
            result = await list_knowledge_bases(scope=args.scope, auth=auth)
        elif args.action == "create":
            response = await create_knowledge_base(payload=args.settings, auth=auth)
            result = json.loads(response.body)
        else:
            if args.kb_id is None:
                raise HTTPException(422, "请选择知识库")
            operation = {"update": update_knowledge_base, "delete": delete_knowledge_base,
                         "install": install_knowledge_base, "uninstall": uninstall_knowledge_base,
                         "publish": publish_knowledge_base, "unpublish": unpublish_knowledge_base}[args.action]
            result = await operation(kb_id=args.kb_id, auth=auth, **({"payload": args.settings} if args.action == "update" else {}))
            if isinstance(result, Response):
                result = json.loads(result.body) if result.body else {"ok": True}
        return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}
    if name == "documents":
        if args.action == "import_from_netdisk":
            response = await import_kb_documents_from_netdisk(kb_id=args.kb_id, payload={"paths": args.paths}, auth=auth)
        elif args.action == "refresh_library":
            response = await refresh_knowledge_base_from_netdisk(kb_id=args.kb_id, auth=auth)
        else:
            if args.doc_id is None:
                raise HTTPException(422, "请选择文档")
            if args.action == "read":
                await _require_document_creator(args.kb_id, auth)
                result = await _proxy(f"kb/{args.kb_id}/documents/{args.doc_id}/chunks?offset={args.offset}&limit={args.limit}", registry_token=token)
                return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}
            response = await {"delete": delete_knowledge_base_document, "reindex": reindex_knowledge_base_document,
                              "refresh": refresh_knowledge_base_document}[args.action](kb_id=args.kb_id, doc_id=args.doc_id, auth=auth)
        result = json.loads(response.body) if isinstance(response, Response) and response.body else response
        if isinstance(result, Response):
            result = {"ok": True}
        return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}
    if name == "search":
        response = await _proxy_json_write("POST", "kb/search", registry_token=token, json_body=args.model_dump())
        result = json.loads(response.body)
        evidence = [{"id": str(hit["chunk_id"]), "title": hit["title"], "text": hit["text"]}
                    for hit in result.get("hits", [])[:20]]
        return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}],
                "_meta": {"cn.com.bladeai.agent/evidence": evidence}}
    if name == "mention_search":
        items = await list_knowledge_bases(auth=auth)
        result = {"items": [{"id": str(kb["id"]), "label": kb["name"], "description": (kb.get("description") or "")}
                            for kb in items if args.query.casefold() in (kb["name"] + " " + (kb.get("description") or "")).casefold()]}
    elif name == "read_selected":
        libraries = await asyncio.gather(*(get_knowledge_base(kb_id=int(identifier), auth=auth) for identifier in args.ids))
        result = {"text": "\n".join(f"知识库 {kb['name']}（ID {kb['id']}）：{kb.get('description') or ''}" for kb in libraries)
                  + "\n请用本插件 search，kb_ids 指定以上库 ID；按原文语言检索，答案引用返回的原文。"}
    else:
        result = await list_knowledge_base_documents(kb_id=args.kb_id, offset=args.offset, limit=args.limit, auth=auth)
    return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}


if __name__ == "__main__":
    # Keep tool discovery local to Go; Python is needed only for actual Hub work.
    from pathlib import Path
    tools = {"tools": [{"name": name, "description": description, "inputSchema": model.model_json_schema()}
                       for name, (model, description) in TOOL_ARGUMENTS.items()]}
    Path(__file__).with_name("tools.json").write_text(json.dumps(tools, ensure_ascii=False, indent=2) + "\n")
