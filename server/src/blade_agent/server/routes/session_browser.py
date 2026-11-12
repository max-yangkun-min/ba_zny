"""Retained browser wake and resource recovery; normal data routes belong to Go."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from typing import NamedTuple

import httpx
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse

from blade_agent.host.sandbox.browser_state import BrowserdDormant
from blade_agent.host.sandbox._bss_mirror import mirror_target
from blade_agent.server.internal_http import internal_async_client
from blade_agent.server.deps import get_current_user_id, get_engine
from blade_agent.server.routes._session_ws_proxy import ProbeError
from blade_agent.server.routes.sessions_helpers import _get_owned_session

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-browser"])

_TIMEOUT = httpx.Timeout(10.0)


async def _browserd_base(engine, session_id: str, user_id: str) -> tuple[str, dict[str, str]]:
    """校验会话归属，返回该会话 browserd 的 (基址, 鉴权头)。

    端点状态由 BSS provider 查询，代理地址来自 BSS 的镜像 API。
    会话权限失败仍走 HTTPException（真正的 4xx）。
    探测类状态（未就绪 / 已休眠）走 ProbeError，避免进 Sentry。
    """
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)
    try:
        provider = await asyncio.to_thread(
            engine._build_sandbox_service_provider, user_id, session_id=session_id
        )
        try:
            endpoint = await provider.resolve_browserd_endpoint()
        finally:
            await provider.disconnect()
    except BrowserdDormant:
        raise ProbeError(410, "浏览器已休眠") from None
    except Exception as exc:
        raise ProbeError(503, f"无法查询沙盒容器：{exc}") from None
    if endpoint is None:
        raise ProbeError(503, "浏览器镜像尚未就绪（沙盒未创建或 browserd 未启动）")
    base, headers = mirror_target("browser", provider._sandbox_user_id, binding=provider.runner_route)
    from blade_agent.server.deps import get_customization_source
    values = await asyncio.to_thread(get_customization_source().values)
    headers["X-Blade-Browser-Home"] = "reset"
    home = values.get("browser_home")
    if isinstance(home, dict):
        encoded = base64.b64encode(json.dumps(home, ensure_ascii=False).encode()).decode()
        if len(encoded) <= 16384:
            headers["X-Blade-Browser-Home"] = encoded
    return base, headers


async def _passthrough(
    method: str, url: str, request: Request | None, headers: dict[str, str]
) -> Response:
    body = await request.body() if request is not None else None
    try:
        async with internal_async_client(timeout=_TIMEOUT) as client:
            resp = await client.request(method, url, content=body, headers=headers)
    except httpx.HTTPError as exc:
        return ProbeError(502, f"browserd 不可达: {exc}").to_response()
    media = resp.headers.get("content-type", "application/json")
    return Response(
        content=resp.content,
        status_code=resp.status_code,
        media_type=media,
        headers={"Cache-Control": "no-store"},
    )


_SELF_HEAL_TIMEOUT_SECONDS = 15.0

_background_heal_tasks: set[asyncio.Task[None]] = set()


class _HealOutcome(NamedTuple):
    """自愈结果不是单纯的成功/失败二元——超时只代表"没能在等待窗口内确认完成"，
    不代表修复本身失败了；shield 保护的后台 warmup 仍在跑，之后有真的自愈成功
    的可能。调用方需要区分这两种"没拿到 healed=True"的原因，才能对超时这一种
    给前端一个"稍后再试"而不是"彻底失败"的信号（Codex review 指出的真实问题：
    browserd 二进制变化且旧进程正在录屏时最长可等 10 分钟，超过 15 秒自愈超时
    窗口很容易发生；REST /health 探测把超时和真失败一样当成 401/403 透传给
    前端，前端对 401/403 既不保留标签也不重试，只有 502/503 才会——用户看到的
    是浏览器标签直接消失，即使几十秒后自愈其实成功了也不会自动恢复）。
    """

    healed: bool
    timed_out: bool


async def _browser_capability(engine, user_id: str) -> dict[str, object]:
    from blade_agent.host.sandbox.browser_capability import read_browser_capability
    subject = await asyncio.to_thread(engine._sandbox_subject_for_user, user_id)
    return await read_browser_capability(subject)


def _disabled_browser_response(source: str) -> JSONResponse:
    return JSONResponse(status_code=403, content={"detail": "BROWSER_DISABLED: 浏览器已禁用，请联系管理员开启；不要重试或自行启动", "code": "BROWSER_DISABLED", "source": source, "retryable": False}, headers={"Cache-Control": "no-store"})


async def _self_heal_browserd(session_id: str, user_id: str) -> _HealOutcome:
    """显式重新准备用户沙盒；组件探活与恢复由所属 BSS 完成。

    BA 不读取组件令牌、不注入或重启 browserd。force 仅跳过平台 warmup
    缓存；超时允许已有准备工作收尾，避免重复执行用户操作。
    """
    from blade_agent.server.capabilities import get_user_capabilities
    capability = await get_user_capabilities(user_id)
    if capability["status"] != "known" or "browser.use" not in capability["capabilities"]:
        return _HealOutcome(healed=False, timed_out=False)
    if not user_id:
        return _HealOutcome(healed=False, timed_out=False)
    try:
        if not (await _browser_capability(get_engine(), user_id))["enabled"]:
            return _HealOutcome(healed=False, timed_out=False)

        async def _heal() -> None:
            from blade_agent.server.deps import get_sandbox_port_pool

            bindings = await asyncio.to_thread(
                get_sandbox_port_pool().ensure_user_block, user_id
            )
            await get_engine().warmup_user_sandbox(
                user_id, source="browser:self-heal", port_bindings=bindings, force=True
            )

        heal_task: asyncio.Task[None] = asyncio.ensure_future(_heal())
        _background_heal_tasks.add(heal_task)

        def _forget_heal_task(task: asyncio.Task[None]) -> None:
            _background_heal_tasks.discard(task)
            if task.cancelled():
                return
            exc = task.exception()
            if exc is not None:
                logger.warning(
                    "浏览器准备的后台 warmup 最终失败 session=%s user=%s",
                    session_id, user_id, exc_info=exc,
                )

        heal_task.add_done_callback(_forget_heal_task)
        await asyncio.wait_for(asyncio.shield(heal_task), timeout=_SELF_HEAL_TIMEOUT_SECONDS)
        return _HealOutcome(healed=True, timed_out=False)
    except TimeoutError:
        logger.warning(
            "浏览器准备超时（>%ss）session=%s user=%s",
            _SELF_HEAL_TIMEOUT_SECONDS, session_id, user_id,
        )
        return _HealOutcome(healed=False, timed_out=True)
    except Exception:
        logger.warning(
            "浏览器准备失败 session=%s user=%s", session_id, user_id, exc_info=True
        )
        return _HealOutcome(healed=False, timed_out=False)


@router.post("/api/sessions/{session_id}/browser/wake")
async def wake_browser(
    session_id: str, user_id: str = Depends(get_current_user_id)
) -> Response:
    """用户点"重新连接"时的显式唤醒。

    休眠之后 browserd 所在的持久容器已被 reaper 停掉。面板打开这一刻，
    WS /stream 握手和 /tabs 首次轮询各自会触发一次自愈（见 Go 的
    session_browser.go、session_browser_ws.go 与内部 _self_heal_browserd），多数情况下不用点此按钮就能
    自动恢复。但这两次自愈都可能超时或失败（比如 Docker 层暂时不可用），
    也可能用户停在已经打开的面板上、既没刷新页面也没跟智能体说话——这些
    场景下都没有其它路径会重新拉起容器，"重新连接"点了也没用，只会一直拿到
    410。这里复用同一套 warmup，给用户的显式点击接上真正会拉起容器的动作。
    """
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)

    try:
        policy = await _browser_capability(engine, user_id)
    except Exception:
        return ProbeError(503, "浏览器能力信息暂不可用").to_response()
    if not policy["enabled"]:
        return _disabled_browser_response(str(policy["source"]))

    from blade_agent.server.capabilities import get_user_capabilities
    capability = await get_user_capabilities(user_id)
    if capability["status"] != "known":
        return ProbeError(503, "平台浏览器资格暂时无法确认，请稍后重试；无需重建沙盒").to_response()
    if "browser.use" not in capability["capabilities"]:
        return ProbeError(403, "当前账号未开通平台浏览器，请联系管理员开通").to_response()
    heal = await _self_heal_browserd(session_id, user_id)
    if heal.timed_out:
        return ProbeError(503, "浏览器正在恢复，请稍后重试").to_response()
    if not heal.healed:
        return ProbeError(503, "浏览器未能恢复，请稍后重试").to_response()

    try:
        base, headers = await _browserd_base(engine, session_id, user_id)
    except ProbeError as exc:
        logger.warning(
            "浏览器 warmup 完成后仍不可用 session=%s user=%s: %s",
            session_id,
            user_id,
            exc.detail,
        )
        return ProbeError(503, "浏览器恢复后仍未就绪，请稍后重试").to_response()

    health = await _passthrough("GET", f"{base}/health", None, headers)
    if health.status_code != 200:
        logger.warning(
            "浏览器 warmup 完成后健康检查失败 session=%s user=%s status=%s",
            session_id,
            user_id,
            health.status_code,
        )
        return ProbeError(503, "浏览器服务尚未就绪，请稍后重试").to_response()
    return Response(status_code=204)
