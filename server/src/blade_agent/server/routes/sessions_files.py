"""Session routes: import and preview endpoints for sessions."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from blade_agent.host.solutions import (
    CorruptedSessionError,
    SolutionRefError,
    solution_ref_from_dict,
    solution_ref_manifest_id,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.bridge import broadcast_session_created
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_engine,
    get_registry_pat_for_user,
    get_socketio_server,
)
from blade_agent.server.routes._session_import_export import (
    import_session_archive,
    preview_session_import,
)
from blade_agent.server.routes._session_daemon_files import daemon_session_files
from blade_agent.server.routes._session_office_preview import (
    can_convert_to_pdf,
    convert_to_pdf_in_sandbox,
    get_cached_pdf,
)
from blade_agent.server.routes._session_sqlite import (
    SqliteReadError,
    list_tables,
    read_table,
)
from blade_agent.server.routes._session_file_helpers import _resolve_sandbox_path
from blade_agent.server.routes.sessions_helpers import (
    _require_session_sandbox,
    _require_session_sandbox_async,
)

router = APIRouter(prefix="/api/sessions", tags=["sessions"])


@router.post("/preview-import")
def preview_import(
    file: UploadFile = File(...),
    user_id: str = Depends(get_current_user_id),
):
    """解析 zip 中的对话历史、技能、场景，返回摘要信息供用户预览后再确认导入。"""
    return preview_session_import(file)


def _parse_import_solution_ref(raw_ref: str) -> str:
    try:
        value = json.loads(raw_ref)
        if not isinstance(value, dict):
            raise SolutionRefError("Solution ref 必须是对象")
        solution_ref = solution_ref_from_dict(value)
    except (json.JSONDecodeError, SolutionRefError) as exc:
        raise HTTPException(
            422,
            "solution_ref 无效；Hub 方案请传 "
            '{"source":"hub","org":"组织","name":"名称"}，'
            "内置方案请传 "
            '{"source":"builtin","name":"名称"}',
        ) from exc
    return solution_ref_manifest_id(solution_ref)


@router.post("/import")
def import_session(
    background_tasks: BackgroundTasks,
    file: UploadFile = File(...),
    name: str = Form(""),
    solution_id: str | None = Form(None),
    solution_ref: str | None = Form(None),
    solution_snapshot_session_id: str | None = Form(None),
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """从导出的 zip 创建新 session。"""
    user_id = auth.user_id
    selected_sources = sum(
        bool(value) for value in (solution_id, solution_ref, solution_snapshot_session_id)
    )
    if selected_sources > 1:
        raise HTTPException(422, "导入时只能指定一个正式 Solution 或会话快照")
    engine = get_engine()
    requested_solution_id = solution_id
    if solution_ref:
        requested_solution_id = _parse_import_solution_ref(solution_ref)
    solution_snapshot = None
    solution_snapshot_biz_role_id = None
    if solution_snapshot_session_id:
        source_session = engine.get_session(solution_snapshot_session_id)
        if source_session is None or source_session.user_id != user_id:
            raise HTTPException(404, "用于复制方案的会话不存在")
        try:
            solution_snapshot = engine.get_session_solution_snapshot(
                solution_snapshot_session_id
            )
        except CorruptedSessionError as exc:
            raise HTTPException(409, str(exc)) from exc
        if solution_snapshot is None:
            raise HTTPException(422, "来源会话没有可复制的 Solution")
        solution_snapshot_biz_role_id = source_session.biz_role_id
    result = import_session_archive(
        engine,
        file,
        name,
        user_id,
        solution_id=requested_solution_id,
        solution_snapshot=solution_snapshot,
        solution_snapshot_biz_role_id=solution_snapshot_biz_role_id,
        # Hub 方案（坐标总是 org/name）按请求者判可见；内置方案不取凭证
        registry_token=(
            get_registry_pat_for_user(user_id, bearer_token=auth.token) or auth.token
            if requested_solution_id and "/" in requested_solution_id
            else None
        ),
    )
    background_tasks.add_task(
        broadcast_session_created,
        get_socketio_server(),
        user_id,
        result["session_id"],
    )
    return result


@router.get("/{session_id}/preview-pdf/{file_path:path}")
async def preview_as_pdf(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """将 Office 文件（Visio 等）在沙盒内用 soffice 转为 PDF，供前端 PdfPreview 渲染。

    转换结果按源文件 mtime+size 缓存，避免重复转换。
    需要沙盒镜像内安装 LibreOffice。
    """
    # daemon_session_files 会查 session_runtime 和 sessions 两张表，同步 SQLAlchemy。
    # preview_sqlite 靠"定义成同步 def、由 FastAPI 放进线程池"躲开了这一下，本函数
    # 是 async，必须自己进线程池（#2785）。
    if await asyncio.to_thread(daemon_session_files, session_id, user_id) is not None:
        raise HTTPException(409, "桌面工作区暂不支持在线转换 Office 预览")
    ctx = await _require_session_sandbox_async(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, user_home=ctx.user_home)
    # 路径判定、workspace resolve 和缓存查找是一串 stat/readlink，合成一次线程往返。
    workspace, cached = await asyncio.to_thread(
        _resolve_pdf_cache_hit, resolved, ctx.sandbox
    )
    if cached is not None:
        return FileResponse(cached, media_type="application/pdf", headers={"Cache-Control": "no-cache"})

    # 委托沙盒容器内的 soffice 转换
    engine = get_engine()
    runtime = engine._execution_runtime  # noqa: SLF001
    session_runtime = getattr(runtime, "runtime_for_session", None)
    if session_runtime is None:
        raise HTTPException(501, "当前部署不支持沙盒文件转换")
    local_runtime = session_runtime(session_id)
    pdf_path = await convert_to_pdf_in_sandbox(resolved, workspace, local_runtime.sandbox)
    return FileResponse(pdf_path, media_type="application/pdf", headers={"Cache-Control": "no-cache"})


def _resolve_pdf_cache_hit(resolved: Path, sandbox: Path) -> tuple[Path, Path | None]:
    """校验源文件并查一次转换缓存，全部 stat 留在线程池里。

    返回 ``(workspace, 命中的 PDF 或 None)``。校验失败直接抛 ``HTTPException``，
    由 ``asyncio.to_thread`` 原样传回调用方。
    """
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    if not can_convert_to_pdf(resolved):
        raise HTTPException(422, "此文件格式不支持转换预览")
    workspace = sandbox.resolve()
    return workspace, get_cached_pdf(resolved, workspace)


@router.get("/{session_id}/sqlite/{file_path:path}")
def preview_sqlite(
    session_id: str,
    file_path: str,
    table: str | None = None,
    offset: int = 0,
    limit: int = 50,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """只读读取工作区里的 SQLite 文件：不带 table 只返回表清单，带 table 再取一页数据。

    快速搭建默认用 PocketBase，业务数据都在 `pb_data/data.db` 里；不给文件预览开这条路，
    用户想确认数据有没有写进去就只能让智能体跑命令行。

    定义成同步函数：sqlite3 的读取是阻塞调用，FastAPI 会把它放进线程池，不会占住
    事件循环。工作区数据库属于不可信输入，一次昂贵查询不能拖垮整个服务。
    """
    if daemon_session_files(session_id, user_id) is not None:
        raise HTTPException(409, "桌面工作区暂不支持数据库预览")
    ctx = _require_session_sandbox(session_id, user_id)
    resolved = _resolve_sandbox_path(ctx.sandbox, file_path, user_home=ctx.user_home)
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    try:
        tables = list_tables(resolved)
        payload: dict = {"tables": tables}
        if table:
            payload.update(read_table(resolved, table, offset=offset, limit=limit))
    except SqliteReadError as exc:
        raise HTTPException(422, str(exc)) from exc
    return JSONResponse(payload, headers={"Cache-Control": "no-cache"})
