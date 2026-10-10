"""插件 / 工作流 / Hook:会话内列表、工作流子智能体回调、Hub 只读代理。

插件选项直接查询 Hub，不触发下载；工作流沿用本地列表与后台同步。
"""

from __future__ import annotations

from typing import Any
import asyncio
import json

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from blade_agent.host.resources.fetch import PackageError
from blade_agent.host.resources.hub import HubError
from blade_agent.host.resources.mcp_app_context import (
    MCPAppContextConflict,
    MCPAppContextError,
)
from blade_agent.host.resources.mcp_apps import MCPAppCallbackError

from blade_agent.host.resources.plugin_display import PluginDisplayError
from blade_agent.host.resources.plugin_errors import PluginMCPUnsupportedRuntimeError
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine, get_socketio_server

from .registry import _proxy, _registry_token
from .sessions_helpers import _get_owned_session

router = APIRouter(tags=["resources"])


class MCPAppCallRequest(BaseModel):
    request_id: str = Field(min_length=1, max_length=512)
    name: str = Field(min_length=1, max_length=256)
    arguments: dict[str, Any] = Field(default_factory=dict)


@router.get("/api/sessions/{session_id}/mcp-apps/{source_id}")
async def get_mcp_app(session_id: str, source_id: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        return await asyncio.to_thread(engine.mcp_app_tool_calls.restore, session_id, source_id)
    except MCPAppCallbackError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.post("/api/sessions/{session_id}/mcp-apps/{source_id}/calls")
async def call_mcp_app(
    session_id: str, source_id: str, body: MCPAppCallRequest, request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    if len(json.dumps(body.arguments).encode()) > 64 * 1024:
        raise HTTPException(413, "应用请求内容过大")
    operation = asyncio.create_task(engine.mcp_app_tool_calls.call_tool(
            session_id, source_id=source_id, request_id=body.request_id,
            tool_name=body.name, arguments=body.arguments,
    ))

    async def wait_disconnect():
        # The body has been parsed. Await the ASGI disconnect directly: polling
        # is_disconnected can cancel middleware's receive before it reads it.
        while True:
            if (await request.receive())["type"] == "http.disconnect":
                return

    disconnected = asyncio.create_task(wait_disconnect())
    try:
        completed, _ = await asyncio.wait({operation, disconnected}, return_when=asyncio.FIRST_COMPLETED)
        if operation not in completed:
            raise HTTPException(499, "应用请求已取消")
        result = await operation
    except MCPAppCallbackError as exc:
        raise HTTPException(409, str(exc)) from exc
    except PluginMCPUnsupportedRuntimeError as exc:
        raise HTTPException(422, exc.code) from exc
    finally:
        for task in (operation, disconnected):
            if not task.done():
                task.cancel()
        await asyncio.gather(operation, disconnected, return_exceptions=True)
    if not result.replayed:
        await get_socketio_server().emit(
            "mcp-app:changed", {"session_id": session_id, "source_id": source_id}, room=session_id,
        )
    return {"response": result.response, "replayed": result.replayed}


@router.get("/api/sessions/{session_id}/workflows")
async def list_session_workflows(session_id: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    resources = engine.resources
    resources.sync.ensure(session_id)  # 后台去抖,立即返回本地
    workflows = await asyncio.to_thread(resources.list_workflows, session_id)
    return {"workflows": workflows, "sync_version": resources.sync.version(session_id)}


@router.get("/api/sessions/{session_id}/plugins")
async def list_session_plugins(session_id: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    resources = engine.resources
    try:
        plugins = await resources.list_plugins(session_id, registry_token_for=lambda: _registry_token(auth))
    except HubError as exc:
        raise HTTPException(503, "插件列表暂不可用，请重试") from exc
    return {
        "plugins": plugins,
        "sync_version": resources.sync.version(session_id),
        "sync_pending": False,
    }


@router.get("/api/plugins/catalog")
async def list_plugin_catalog(auth: AuthenticatedUser = Depends(get_current_auth)):
    """账号级插件目录:首页连接器面板没有 session_id 也要显示名称与图标。

    目录只依赖用户身份:惰性复用/补齐账号级包缓存,不激活插件、不启动沙盒、
    不读用户配置。单个插件的展示元数据读不出来只会降级它自己。
    """
    engine = get_engine()
    try:
        plugins = await engine.resources.plugin_catalog.list_for_user(
            auth.user_id, token=await _registry_token(auth)
        )
    except HubError as exc:
        raise HTTPException(503, "插件商店暂不可用，请重试") from exc
    return {"plugins": [plugin.as_dict() for plugin in plugins]}


@router.get("/api/plugins/{name}/icon")
async def get_plugin_icon(name: str, auth: AuthenticatedUser = Depends(get_current_auth)):
    """Serve one plugin's package-local icon for the whole account.

    Images are delivered as bytes so the SDK can fetch them with its own bearer
    credentials; nothing here assumes an ``<img>`` request carries a token, and
    nothing is ever loaded from the public network.
    """
    engine = get_engine()
    try:
        icon = await asyncio.to_thread(
            engine.resources.plugin_catalog.icon_for_user, auth.user_id, name
        )
    except (PluginDisplayError, PackageError) as exc:
        raise HTTPException(404, "插件没有可用的图标") from exc
    return Response(
        content=icon.content,
        media_type=icon.content_type,
        headers={"Cache-Control": "private, no-cache"},
    )


class PluginActivationRequest(BaseModel):
    active: bool


@router.post("/api/sessions/{session_id}/plugins/{name}:activation")
async def set_session_plugin_activation(
    session_id: str,
    name: str,
    body: PluginActivationRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        plugin = await engine.resources.set_plugin_active(
            session_id, name, body.active, registry_token_for=lambda: _registry_token(auth)
        )
    except HubError as exc:
        raise HTTPException(503, "插件商店暂不可用，请重试") from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {"plugin": plugin, "sync_version": engine.resources.sync.version(session_id)}


@router.get("/api/internal/plugin-config/package", include_in_schema=False)
async def plugin_config_package(
    name: str, auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Installed package acquisition only; Go owns all config operations."""
    try:
        package = await get_engine().resources.plugin_catalog.package_for_user(
            auth.user_id, name, token=await _registry_token(auth)
        )
    except (HubError, PackageError) as exc:
        raise HTTPException(503, "插件商店暂不可用，请重试") from exc
    return {"package": str(package)}


@router.get("/api/sessions/{session_id}/plugins/{name}/icon")
async def get_session_plugin_icon(
    session_id: str,
    name: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Serve a prepared plugin's package-local icon through authenticated access.

    Images are delivered as bytes so the SDK can fetch them with its own bearer
    credentials and hand out an object URL; nothing here assumes an ``<img>``
    request carries a token, and nothing is ever loaded from the public network.
    """
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        icon = await asyncio.to_thread(engine.resources.plugin_icon, session_id, name)
    except (PluginDisplayError, PackageError) as exc:
        raise HTTPException(404, "插件没有可用的图标") from exc
    return Response(
        content=icon.content,
        media_type=icon.content_type,
        # The URL is stable across package updates; the SDK caches by digest.
        headers={"Cache-Control": "private, no-cache"},
    )


@router.get("/api/workflows")
async def list_installed_workflows(auth: AuthenticatedUser = Depends(get_current_auth)):
    """首页 / 菜单(无会话)。工作流已并入 skill,同会话路由一样按空列表兼容,随后拆除。"""
    del auth
    return {"workflows": []}


@router.get("/api/registry/installed")
async def registry_installed(auth: AuthenticatedUser = Depends(get_current_auth)):
    return await _proxy("registry/installed", registry_token=await _registry_token(auth))


@router.get("/api/registry/installed/skills")
async def registry_installed_skills(auth: AuthenticatedUser = Depends(get_current_auth)):
    return await _proxy("registry/installed/skills", registry_token=await _registry_token(auth))


@router.post("/api/workflows:publish")
async def publish_workflow(auth: AuthenticatedUser = Depends(get_current_auth)):
    """独立工作流已并入技能(flows/*.yaml)。路由随后拆除;先如实拒绝,免得发布出 workflow:run 跑不了的东西。"""
    del auth
    raise HTTPException(410, "独立工作流已并入技能:在技能目录里写 flows/main.yaml(见内置技能 develop-skill)")


class MCPAppContextUpdateRequest(BaseModel):
    request_id: str = Field(min_length=1, max_length=512)
    expected_revision: str | None = None
    content: str = Field(min_length=1)


@router.get("/api/sessions/{session_id}/mcp-apps/{source_id}/context")
async def get_mcp_app_context(
    session_id: str,
    source_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        record = await asyncio.to_thread(engine.mcp_app_context.get, session_id, source_id)
    except MCPAppContextError as exc:
        raise HTTPException(404, str(exc)) from exc
    if record is None:
        raise HTTPException(404, "该卡片还没有保存的上下文")
    return {
        "revision": record.revision,
        "content": record.content,
        "plugin": record.plugin,
        "server_alias": record.server_alias,
    }


@router.post("/api/sessions/{session_id}/mcp-apps/{source_id}/context")
async def update_mcp_app_context(
    session_id: str,
    source_id: str,
    body: MCPAppContextUpdateRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Persist one App's model context. Never appends chat or starts a run."""
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        record = engine.mcp_app_context.update(
            session_id,
            source_id=source_id,
            request_id=body.request_id,
            expected_revision=body.expected_revision,
            content=body.content,
        )
    except MCPAppContextConflict as exc:
        raise HTTPException(409, str(exc)) from exc
    except MCPAppContextError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "accepted", "revision": record.revision}
