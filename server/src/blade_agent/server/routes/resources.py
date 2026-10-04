"""插件 / 工作流 / Hook:会话内列表、工作流子智能体回调、Hub 只读代理。

插件选项直接查询 Hub，不触发下载；工作流沿用本地列表与后台同步。
"""

from __future__ import annotations

from typing import Any
import asyncio
import json
import os
import re
import uuid
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Depends, HTTPException, Header, Request, Response
from pydantic import BaseModel, Field

from blade_agent.host.resources.fetch import PackageError
from blade_agent.host.resources.hub import HubError
from blade_agent.host.resources.mcp_app_context import (
    MCPAppContextConflict,
    MCPAppContextError,
)
from blade_agent.host.resources.mcp_apps import MCPAppCallbackError
from blade_agent.host.resources.plugin_config import (
    PluginConfigChannelError,
    PluginConfigConflict,
    PluginConfigError,
    PluginConfigInvalid,
    PluginConfigUnavailable,
    PluginConfigUnsupported,
)
from blade_agent.host.resources.plugin_display import PluginDisplayError
from blade_agent.host.resources.plugin_mcp_runtime import PluginMCPUnsupportedRuntimeError
from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine, get_registry_pat_for_user_async, get_socketio_server

from .registry import _proxy, _registry_token
from blade_agent.server.http_metrics import mark_upstream_status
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


class PluginConfigSetOperation(BaseModel):
    """One explicit set: JSON Pointer path plus the value to publish there."""

    path: str = Field(min_length=1, max_length=4096)
    value: Any


class PluginConfigUpdateRequest(BaseModel):
    # 保留语义的载体：没出现在 set/remove 里的字段保持原值，未提交的秘密继续
    # 保留。null 是一个合法值，不等于删除。
    expected_revision: str | None = None
    set: list[PluginConfigSetOperation] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)


def _plugin_config_error(exc: PluginConfigError) -> HTTPException:
    """Map configuration failures to REST without echoing user input."""
    if isinstance(exc, PluginConfigConflict):
        return HTTPException(
            409, {"message": exc.message, "revision": exc.revision, "code": exc.code}
        )
    if isinstance(exc, PluginConfigInvalid):
        return HTTPException(
            422, {"message": exc.message, "errors": exc.errors, "code": exc.code}
        )
    if isinstance(exc, PluginConfigUnsupported):
        return HTTPException(422, {"message": exc.message, "code": exc.code})
    if isinstance(exc, PluginConfigUnavailable):
        return HTTPException(404, {"message": exc.message, "code": exc.code})
    if isinstance(exc, PluginConfigChannelError):
        return HTTPException(503, {"message": exc.message, "code": exc.code})
    return HTTPException(400, {"message": exc.message, "code": exc.code})


@router.get("/api/sessions/{session_id}/plugins/{name}/config")
async def get_session_plugin_config(
    session_id: str,
    name: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Read one plugin's configuration contract and user value, secrets removed."""
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        state = await engine.resources.config.read(session_id, name)
    except PluginConfigError as exc:
        raise _plugin_config_error(exc) from exc
    return {"plugin": name, "config": state.as_dict()}


@router.put("/api/sessions/{session_id}/plugins/{name}/config")
async def update_session_plugin_config(
    session_id: str,
    name: str,
    body: PluginConfigUpdateRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """Publish explicit set/remove operations to the user's keychain file.

    Never restarts MCP servers, clears plugin data or refreshes tokens: the
    plugin re-reads the file itself. A rejected update leaves the previous file
    untouched.
    """
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        state = await engine.resources.config.update(
            session_id,
            name,
            expected_revision=body.expected_revision,
            set_values=[operation.model_dump() for operation in body.set],
            remove=body.remove,
        )
    except PluginConfigError as exc:
        raise _plugin_config_error(exc) from exc
    return {"plugin": name, "config": state.as_dict()}


@router.post("/api/sessions/{session_id}/plugins/{name}:prepare-config")
async def prepare_session_plugin_config(
    session_id: str,
    name: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    """为「尚未激活」的插件准备包与配置,供前端在开启前读取配置表单。

    只准备,不激活:不改 selected plugins、不写 plugin status、不连接 MCP。
    """
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    try:
        state = await engine.resources.prepare_plugin_config(
            session_id, name, registry_token_for=lambda: _registry_token(auth)
        )
    except HubError as exc:
        raise HTTPException(503, "插件商店暂不可用，请重试") from exc
    except PluginConfigError as exc:
        raise _plugin_config_error(exc) from exc
    return {"plugin": name, "config": state.as_dict()}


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


class AgentRunRequest(BaseModel):
    # prompt 来自已安装工作流的编译产物(外部内容):必须封顶,否则一个坏包能让
    # 服务端缓冲接近代理体限的请求再灌进子智能体上下文
    prompt: str = Field(..., min_length=1, max_length=256 * 1024)
    description: str = Field("", max_length=2000)
    skill: str | None = Field(None, max_length=128)
    max_turns: int = Field(60, ge=1, le=300)


@router.post("/api/sessions/{session_id}/agents:run")
async def run_workflow_agent(
    session_id: str,
    body: AgentRunRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    x_blade_workflow_run_id: str = Header(..., alias="X-Blade-Workflow-Run-Id"),
):
    """工作流 harness(``blade agent run``)的回调:派一个子智能体并等它完成。"""
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, auth.user_id)
    if x_blade_workflow_run_id.startswith("go-"):
        if not re.fullmatch(r"go-[0-9a-f]{32}", x_blade_workflow_run_id):
            raise HTTPException(422, "工作流运行 ID 无效")
        snapshot = engine.resources.store_for(session_id).root / "workflows" / f".run-{x_blade_workflow_run_id}"
        if not await asyncio.to_thread(snapshot.is_dir):
            raise HTTPException(422, "工作流已结束，无法继续运行子智能体")
        url = os.environ.get("BLADE_RUNNER_REDIS_URL")
        if not url:
            raise HTTPException(503, "工作流子智能体服务暂不可用")
        import redis.asyncio as redis
        command_id = uuid.uuid4().hex
        response_key = f"workflow:agent:{command_id}"
        command = {"id": command_id, "kind": "workflow_agent", "payload": {
            "workflow_run_id": x_blade_workflow_run_id,
            "session_id": session_id, "user_id": auth.user_id,
            "prompt": body.prompt, "description": body.description,
            "skill": body.skill, "max_turns": body.max_turns,
        }}
        client = redis.from_url(url, decode_responses=True)
        try:
            await client.eval(
                "if redis.call('XLEN',KEYS[1]) >= 1000 then "
                "return redis.error_reply('runner queue full') end "
                "return redis.call('XADD',KEYS[1],'*','payload',ARGV[1])",
                1, f"sess:{{{session_id}}}:cmd", json.dumps(command),
            )
            response = await client.blpop(response_key, timeout=3600)
        except redis.RedisError as exc:
            raise HTTPException(503, "工作流子智能体服务暂不可用") from exc
        finally:
            await client.aclose()
        if response is None:
            raise HTTPException(504, "工作流子智能体等待超时")
        result = json.loads(response[1])
        if result.get("is_error"):
            raise HTTPException(422, result.get("output", "工作流步骤失败"))
        return {"output": result.get("output", "")}
    result = await engine.resources.run_workflow_agent(
        x_blade_workflow_run_id,
        session_id=session_id,
        prompt=body.prompt,
        description=body.description,
        skill=body.skill,
        max_turns=body.max_turns,
    )
    if result.is_error:
        raise HTTPException(422, result.output)
    return {"output": result.output}


@router.get("/api/workflows")
async def list_installed_workflows(auth: AuthenticatedUser = Depends(get_current_auth)):
    """首页 / 菜单(无会话):直接问 Hub 已安装的工作流。"""
    data = await _proxy("registry/installed", registry_token=await _registry_token(auth))
    return {"workflows": data.get("workflows") or []}


@router.get("/api/registry/installed")
async def registry_installed(auth: AuthenticatedUser = Depends(get_current_auth)):
    return await _proxy("registry/installed", registry_token=await _registry_token(auth))


@router.get("/api/registry/installed/skills")
async def registry_installed_skills(auth: AuthenticatedUser = Depends(get_current_auth)):
    return await _proxy("registry/installed/skills", registry_token=await _registry_token(auth))


class WorkflowPublishRequest(BaseModel):
    name: str = Field(..., pattern=r"^[a-z0-9][a-z0-9_-]{0,63}$")
    description: str = ""
    flow: dict[str, Any]


@router.post("/api/workflows:publish")
async def publish_workflow(body: WorkflowPublishRequest, auth: AuthenticatedUser = Depends(get_current_auth)):
    """develop-workflow 技能的发布代理:flow.json → Hub 个人空间(同名覆盖 = 迭代)。"""
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")
    token = await get_registry_pat_for_user_async(auth.user_id, bearer_token=auth.token) or auth.token
    import json

    files = {
        "workflow.json": json.dumps(
            {"name": body.name, "version": "0.1.0", "description": body.description, "kind": "dsl"},
            ensure_ascii=False, indent=2,
        ) + "\n",
        "flow.json": json.dumps(body.flow, ensure_ascii=False, indent=2) + "\n",
    }
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30)) as client:
            resp = await client.post(
                f"{registry_url}/api/workflows/create",
                params={"name": body.name},
                headers={"Authorization": f"Bearer {token}"},
                json={"files": files, "overwrite": True},
            )
    except httpx.RequestError as exc:
        raise HTTPException(502, f"Hub 不可达: {exc}") from exc
    if resp.status_code != 200:
        mark_upstream_status()
        detail = resp.text
        try:
            detail = resp.json().get("detail", detail)
        except ValueError:
            pass
        raise HTTPException(resp.status_code, f"发布失败: {detail}")
    item = resp.json()
    # 对话里造出来的工作流默认就要能跑:发布后顺手打开安装开关,ba 下轮同步即物化。
    # 安装失败不算发布失败,但必须如实上报——否则技能告诉用户"已就绪"而 / 菜单永远不出现。
    installed = False
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(10)) as client:
            install_resp = await client.post(
                f"{registry_url}/api/workflows/{quote(body.name)}/install",
                headers={"Authorization": f"Bearer {token}"},
            )
        installed = install_resp.status_code == 200
    except httpx.RequestError:
        pass
    out: dict[str, Any] = {
        "name": item.get("name"),
        "installed": installed,
        "url": f"{registry_url}/workflows/{quote(body.name)}",
    }
    if not installed:
        out["message"] = "发布成功但自动安装失败,请到 Hub 手动安装后再运行"
    return out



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
