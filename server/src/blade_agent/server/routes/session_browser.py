"""沙盒浏览器镜像的后端代理（浏览器接入 WP2b）。

把前端「电脑」面板 ↔ 沙盒内 browserd(:9223) 桥起来，全程复用会话鉴权，
CDP 与 browserd 永不暴露给前端。寻址：browserd 的 9223 由 docker 映射到一个宿主端口，
provider 落盘到宿主侧文件（沙盒不可达），此处读取并连 <proxy_host>:<host_port>。

部署拓扑依赖：默认 proxy_host=127.0.0.1，要求本服务能直达宿主 loopback——
生产部署 backend 容器用 network_mode: host，成立。若部署改成 bridge 网络，
127.0.0.1 会指向 backend 自己的容器，所有会话的镜像都会「连接失败」；
此时用环境变量 BLADE_BROWSERD_PROXY_HOST 指到宿主可达地址（如网关 IP）。

请求 browserd 时带上其鉴权 token（X-Browserd-Token，provider 启动 browserd 后
读出落盘宿主侧）：browserd 对非 loopback 来源强制校验 token，阻断同 bridge
网络其他沙盒的直连（见 browserd/auth.go）。

路由：

    GET  /api/sessions/{sid}/browser/health
    POST /api/sessions/{sid}/browser/wake
    GET  /api/sessions/{sid}/browser/tabs
    POST /api/sessions/{sid}/browser/tabs
    POST /api/sessions/{sid}/browser/tabs/{tab_id}/{op}   (op: activate|reload|back|forward|navigate)
    DELETE /api/sessions/{sid}/browser/tabs/{tab_id}
    POST /api/sessions/{sid}/browser/manual-control/{op}  (op: start|stop，见 docs/specs/260815-browser-takeover)
    WS   /api/sessions/{sid}/browser/stream
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
from typing import NamedTuple
from urllib.parse import parse_qsl, quote, urlencode

import httpx
import websockets
from fastapi import APIRouter, Depends, HTTPException, Request, Response, WebSocket

from blade_agent.host.sandbox._docker_browserd import (
    BrowserdDormant,
    BrowserdEndpoint,
    forget_browserd_token,
    resolve_browserd_endpoint,
)
from blade_agent.host.sandbox._docker_client import get_process_docker_client
from blade_agent.host.sessions import is_daemon_backed
from blade_agent.server.internal_http import (
    internal_async_client,
    internal_websocket,
)
from blade_agent.server.auth_setup import authenticate_request
from blade_agent.server.deps import (
    get_current_user_id,
    get_engine,
    get_session_runtime_index,
)
from blade_agent.server.routes._session_ws_proxy import (
    ProbeError,
    pump_bidirectional,
    safe_close_websocket,
)
from blade_agent.server.routes.sessions_helpers import _get_owned_session

logger = logging.getLogger(__name__)

router = APIRouter(tags=["session-browser"])

_TIMEOUT = httpx.Timeout(10.0)
_ALLOWED_TAB_OPS = frozenset({"activate", "reload", "back", "forward", "navigate"})
_ALLOWED_MANUAL_CONTROL_OPS = frozenset({"start", "stop"})


def _session_q(session_id: str) -> str:
    """tab 会话隔离维度：browserd 按 ?session= 过滤列表、登记归属、守卫操作
    （持久沙盒一用户一台 Chrome，多会话共用，标签页按会话分组互不相见）。"""
    return f"session={quote(session_id, safe='')}"


def _strip_session_param(raw_query: str) -> str:
    """丢弃客户端自带 query 里的 session= 与 token=，只保留其余参数（画质/设备档等）。

    session=：browserd 只认它收到的第一个 session= 值——如果原样转发客户端
    query 再拼接服务端算出的可信 session_q，客户端塞的 session= 会排在前面被
    优先采信，等价于绕过 WS 路由自己拼 query 强制的会话隔离（同用户下拿旧
    会话号点开别的会话的镜像流）。

    token=：前端 getAuthedUrl 给这条 WS 地址拼的 ?token=<用户 bearer token>，
    只是给鉴权中间件做服务端鉴权用的，那一步早于这个函数已经消费完。转发时
    如果原样带着它连去 browserd（在项目代码可执行、root 属主的不可信沙盒
    里），沙盒里的代码就能在每次有人打开浏览器镜像面板时截获一份可重放的
    用户凭据，直接绕过了沙盒边界要挡住的东西。
    """
    kept = [(k, v) for k, v in parse_qsl(raw_query) if k not in ("session", "token")]
    return urlencode(kept)


def _is_daemon_session(session_id: str) -> bool:
    """会话是否走 daemon 运行时（无 Docker 沙盒/browserd）。runtime index 未初始化
    （嵌入/测试场景）或查不到时按非 daemon 处理，不阻断。"""
    try:
        binding = get_session_runtime_index().get_including_closed(session_id)
    except Exception:
        return False
    return binding is not None and is_daemon_backed(getattr(binding, "runtime_type", ""))


#: browserd 宿主端口的可达地址。默认 loopback，依赖 backend 跑在 host 网络
#: （见模块 docstring 的部署拓扑说明）；bridge 部署时用该环境变量改指宿主。
_PROXY_HOST = os.environ.get("BLADE_BROWSERD_PROXY_HOST", "127.0.0.1")


def _resolve_endpoint_sync(session_id: str, user_id: str | None) -> BrowserdEndpoint | None:
    """docker client 首次创建会同步跟 daemon 协商 API 版本，连同端点推导一起放到工作线程里。"""
    return resolve_browserd_endpoint(get_process_docker_client(), session_id, user_id)


async def _browserd_base(engine, session_id: str, user_id: str) -> tuple[str, dict[str, str]]:
    """校验会话归属，返回该会话 browserd 的 (基址, 鉴权头)。

    端点直接从正在跑的容器推导（resolve_browserd_endpoint），不读任何宿主文件：
    docker API 是阻塞调用，放到线程里。
    会话权限失败仍走 HTTPException（真正的 4xx）。
    探测类状态（未就绪 / 已休眠）走 ProbeError，避免进 Sentry。
    """
    # daemon 运行时的会话没有 Docker 沙盒/browserd，端口永远不会被创建。
    # 前端只把 200/503 当可用，404 会藏标签；daemon 会话直接 404，避免挂一个永远断的标签。
    # runtime index 未初始化（嵌入/测试场景）时拿不到就按非 daemon 继续，不阻断。
    if _is_daemon_session(session_id):
        raise HTTPException(404, "浏览器镜像不适用于 daemon 运行时会话")
    _get_owned_session(engine, session_id, user_id)
    try:
        endpoint = await asyncio.to_thread(_resolve_endpoint_sync, session_id, user_id or None)
    except BrowserdDormant:
        raise ProbeError(410, "浏览器已休眠") from None
    except Exception as exc:
        raise ProbeError(503, f"无法查询沙盒容器：{exc}") from None
    if endpoint is None:
        raise ProbeError(503, "浏览器镜像尚未就绪（沙盒未创建或 browserd 未启动）")
    headers = {"X-Browserd-Token": endpoint.token} if endpoint.token else {}
    return f"http://{_PROXY_HOST}:{endpoint.host_port}", headers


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
        # /health and /tabs expose live browser state. A cached dormant 410 can
        # otherwise overwrite a successful reconnect without reaching the server.
        headers={"Cache-Control": "no-store"},
    )


#: 自愈 warmup 的等待上限。_docker_browserd.py::_start_browserd_process 在
#: browserd 二进制发生变化、且旧进程正在录屏时，会等旧进程自己退出，最长
#: `seq 1 3000` × `sleep 0.2` = 10 分钟——这条路径可达（force=True 触发的
#: _ensure_browserd 就是它），自愈调用方（REST /health、WS 握手/重连）如果
#: 不设上限，一次 health 探测或已经 accept() 的 WebSocket 就可能被拖住 10
#: 分钟，前端等不到一个能重试的错误（Codex review 指出的真实问题）。这里给
#: 一个远小于 10 分钟、又够正常自愈（实测约 1~2 秒）完成的上限；超时按"没
#: 自愈成功"处理，调用方原有的失败路径直接生效，不新增行为。
_SELF_HEAL_TIMEOUT_SECONDS = 15.0

#: 自愈超时后 shield 保护的后台 warmup 任务的强引用集合。asyncio 对 Task 只
#: 持弱引用（`asyncio.all_tasks()` 内部是 WeakSet）——shield 让 wait_for 超时
#: 不再直接 cancel 这个任务，但如果没有别的地方强引用它，函数返回后本地变量
#: 一失效，这个仍在跑的 Task 就可能被垃圾回收提前中断，跟没 shield 之前没
#: 区别（Codex review 指出的真实问题）；放进这个模块级集合、done 时自己摘除，
#: 保证它能跑完，也顺手在完成时收一次可能被落下的异常，避免
#: "Task exception was never retrieved" 警告。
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


async def _self_heal_browserd(session_id: str, user_id: str) -> _HealOutcome:
    """browserd 拒绝了当前 token（记住的 token 已过期，常见于容器内 browserd 被
    重新拉起/长时间空闲后），触发一次跟"重新连接"按钮相同的强制 warmup，让
    provider 走一遍 ``_ensure_container`` 重新探活，并忘掉记住的 token。

    force=True 跳过 warmup 的 10 分钟 ready-cache——刚拿到 401/403 就是现成的
    证据，说明"最近 warmup 过"这个乐观假设在这次已经不成立。自愈失败（含
    超时）只记警告，调用方按"没自愈成功"处理，不阻断原请求的错误正常返回。
    """
    if not user_id:
        return _HealOutcome(healed=False, timed_out=False)
    try:
        async def _heal() -> None:
            from blade_agent.server.deps import get_sandbox_port_pool

            # browserd 拒绝了记住的 token：先忘掉，warmup 之后代理按需从容器重读。
            forget_browserd_token()

            bindings = await asyncio.to_thread(
                get_sandbox_port_pool().ensure_user_block, user_id
            )
            await get_engine().warmup_user_sandbox(
                user_id, source="browser:self-heal", port_bindings=bindings, force=True
            )

        # warmup_user_sandbox 是 singleflight：同一 user 若已有 warmup 在跑（哪怕
        # 触发方是别的请求），我们这里只是 `await existing` 挂在同一个共享 Task
        # 上。asyncio 里 await 一个 Task 时会把它设成当前协程的 _fut_waiter——
        # wait_for 超时会调用 cancel()，而 Task.cancel() 会连带 cancel 掉它正在
        # 等待的 _fut_waiter，也就是那个共享 Task 本身，等于自愈超时的这一个
        # 请求把其它所有正在等同一次 warmup 的调用方也一起打断（Codex review
        # 指出的真实问题）。先显式 ensure_future 成一个 Task 并强引用进
        # _background_heal_tasks（见该集合的注释），再 shield 它——wait_for 超时
        # 只取消 shield 返回的 outer future，不传导进这个 Task，Task 本身也不会
        # 因为无人强引用而被提前垃圾回收，共享 warmup 不受影响地跑完。
        heal_task: asyncio.Task[None] = asyncio.ensure_future(_heal())
        _background_heal_tasks.add(heal_task)

        def _forget_heal_task(task: asyncio.Task[None]) -> None:
            _background_heal_tasks.discard(task)
            if task.cancelled():
                return
            exc = task.exception()
            if exc is not None:
                logger.warning(
                    "浏览器 token 自愈的后台 warmup 最终失败 session=%s user=%s",
                    session_id, user_id, exc_info=exc,
                )

        heal_task.add_done_callback(_forget_heal_task)
        await asyncio.wait_for(asyncio.shield(heal_task), timeout=_SELF_HEAL_TIMEOUT_SECONDS)
        return _HealOutcome(healed=True, timed_out=False)
    except TimeoutError:
        logger.warning(
            "浏览器 token 自愈超时（>%ss）session=%s user=%s",
            _SELF_HEAL_TIMEOUT_SECONDS, session_id, user_id,
        )
        return _HealOutcome(healed=False, timed_out=True)
    except Exception:
        logger.warning(
            "浏览器 token 自愈失败 session=%s user=%s", session_id, user_id, exc_info=True
        )
        return _HealOutcome(healed=False, timed_out=False)


def _is_token_rejection(resp: Response) -> bool:
    """区分 browserd 的两种 401/403：token 鉴权中间件拒绝（auth.go，纯文本
    "forbidden"）值得自愈重试；应用层业务拒绝（如 tabs.go::guardTab 的"该
    标签页归属其他会话"，固定走 JSON `{"error": {"message": ...}}` 信封）
    不是 token 问题，重试只会原样拿到同一个 403，白白触发一次强制 warmup
    （Codex review 指出：陈旧的跨会话 tab 请求会被误判成 token 失效，造成
    不必要的 Docker 开销和延迟）。

    判据用"body 是不是 browserd 自己的 JSON 错误信封"而不是逐条列举具体
    错误文案——browserd 所有应用层拒绝都经同一个 writeErr helper 走 JSON，
    只有 auth.go 的中间件例外，用的是标准库 http.Error 纯文本；这个协议
    差异比匹配某句具体中文文案更不容易随 browserd 后续改动漂移。
    """
    try:
        # resp.body 在较新的 Starlette 里类型是 bytes | memoryview[int]，
        # json.loads 只接受 str | bytes | bytearray——memoryview 不在这个
        # 联合类型里，pyright 会报类型错误（CI validate-python 抓到的真实
        # 问题）。显式转成 bytes，两种输入类型都能正确处理。
        payload = json.loads(bytes(resp.body))
    except (ValueError, TypeError):
        return True
    return not (isinstance(payload, dict) and "error" in payload)


async def _proxy_browser(
    session_id: str,
    user_id: str,
    method: str,
    path: str,
    request: Request | None = None,
    *,
    heal_dormant: bool = False,
) -> Response:
    try:
        base, headers = await _browserd_base(get_engine(), session_id, user_id)
    except ProbeError as exc:
        if heal_dormant and exc.status_code == 410:
            # 面板打开时 WS（/stream 握手）和 REST（/tabs 首次轮询）几乎同时
            # 发起——WS 那边已经在 ProbeError(410) 时自愈，但 REST 这边响应
            # 通常比 Docker warmup 快得多，会先拿到这条原始 410，前端据此调用
            # markBrowserDormant() 停掉 /tabs 轮询、顺带取消 WS 的重连定时器，
            # 把 WS 那边刚触发、原本会成功的自愈直接掐死——用户看到的还是
            # 只能手动点"重新连接"，WS 侧的自愈等于白做了（Codex review 指出
            # 的真实问题）。只在 heal_dormant=True 的调用方（目前只有 /tabs
            # 首次轮询）上做同款自愈，不下放到 _proxy_browser 的其它调用方：
            # /health 按设计就该是不触发任何副作用的轻量探测（见 browser_health
            # 注释），tab 操作类端点作用于已经打开的标签，不该在这里越权触发
            # 容器级恢复。
            heal = await _self_heal_browserd(session_id, user_id)
            if heal.healed:
                try:
                    base, headers = await _browserd_base(get_engine(), session_id, user_id)
                except ProbeError as retry_exc:
                    return retry_exc.to_response()
            elif heal.timed_out:
                return ProbeError(503, "浏览器 token 自愈进行中，请重试").to_response()
            else:
                return exc.to_response()
        else:
            return exc.to_response()
    resp = await _passthrough(method, f"{base}{path}", request, headers)
    if resp.status_code in (401, 403) and _is_token_rejection(resp):
        heal = await _self_heal_browserd(session_id, user_id)
        if heal.healed:
            try:
                base, headers = await _browserd_base(get_engine(), session_id, user_id)
            except ProbeError as exc:
                return exc.to_response()
            resp = await _passthrough(method, f"{base}{path}", request, headers)
        elif heal.timed_out:
            # 超时不等于修复失败——后台 warmup 仍在跑（见 _HealOutcome），可能
            # 几十秒后就自愈成功。原样把 401/403 透传给前端的话，前端既不会
            # 保留浏览器标签也不会重试（只有 502/503 会），标签直接消失，即使
            # 后台真的自愈成功也不会自动恢复。ProbeError(503) 是本模块对
            # "探测型失败、稍后再试"的标准表达，前端会保留标签并继续轮询。
            return ProbeError(503, "浏览器 token 自愈进行中，请重试").to_response()
    return resp


@router.get("/api/sessions/{session_id}/browser/health")
async def browser_health(
    session_id: str, user_id: str = Depends(get_current_user_id)
) -> Response:
    # 不带 ensure=1：前端用这个探测「要不要显示浏览器标签」，只看 HTTP 状态码
    # （200/404/其它），不看 alive 字段——每次打开会话都会打这一枪，若带
    # ensure=1 会连带把 Chrome 唤醒，等于把"点了浏览器才启动"变成"打开会话就启动"。
    # 真正该唤醒 Chrome 的时机是面板实际打开后：/tabs 轮询、/stream 镜像流
    # 两个 browserd 端点本身就无条件 ensureChrome，天然只在用户点开面板时触发。
    return await _proxy_browser(session_id, user_id, "GET", "/health")


@router.post("/api/sessions/{session_id}/browser/wake")
async def wake_browser(
    session_id: str, user_id: str = Depends(get_current_user_id)
) -> Response:
    """用户点"重新连接"时的显式唤醒。

    休眠之后 browserd 所在的持久容器已被 reaper 停掉。面板打开这一刻，
    WS /stream 握手和 /tabs 首次轮询各自会触发一次自愈（见 _proxy_browser 的
    heal_dormant、_self_heal_browserd），多数情况下用户不用点这个按钮就能
    自动恢复。但这两次自愈都可能超时或失败（比如 Docker 层暂时不可用），
    也可能用户停在已经打开的面板上、既没刷新页面也没跟智能体说话——这些
    场景下都没有其它路径会重新拉起容器，"重新连接"点了也没用，只会一直拿到
    410。这里复用同一套 warmup，给用户的显式点击接上真正会拉起容器的动作。
    """
    engine = get_engine()
    await asyncio.to_thread(_get_owned_session, engine, session_id, user_id)

    # 显式重连与 WS、/tabs 的自动恢复必须走同一条强制自愈路径。旧实现单独调用
    # 普通 warmup，失败后还固定返回 204：容器根本没启动，前端却被告知“成功”，
    # 随后只能再次撞上 410，用户点多少次都看不出失败发生在哪里。
    heal = await _self_heal_browserd(session_id, user_id)
    if heal.timed_out:
        return ProbeError(503, "浏览器正在恢复，请稍后重试").to_response()
    if not heal.healed:
        return ProbeError(503, "浏览器未能恢复，请稍后重试").to_response()

    # warmup 成功只说明 provider 的准备流程返回了，不代表 browserd 一定可达：
    # browserd 是增值能力，注入/启动失败会在 host 层降级为 warning。这里是用户
    # 明确要求恢复浏览器，必须在返回成功前重新解析真实容器端点并探测服务。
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


@router.get("/api/sessions/{session_id}/browser/tabs")
async def list_tabs(session_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    # heal_dormant=True：跟 WS /stream 握手同一套自愈，见 _proxy_browser 的说明。
    return await _proxy_browser(
        session_id, user_id, "GET", f"/tabs?{_session_q(session_id)}", heal_dormant=True
    )


@router.post("/api/sessions/{session_id}/browser/tabs")
async def new_tab(
    session_id: str, request: Request, user_id: str = Depends(get_current_user_id)
) -> Response:
    return await _proxy_browser(
        session_id, user_id, "POST", f"/tabs?{_session_q(session_id)}", request
    )


@router.delete("/api/sessions/{session_id}/browser/tabs/{tab_id}")
async def close_tab(
    session_id: str, tab_id: str, user_id: str = Depends(get_current_user_id)
) -> Response:
    return await _proxy_browser(
        session_id, user_id, "DELETE", f"/tabs/{tab_id}?{_session_q(session_id)}"
    )


@router.post("/api/sessions/{session_id}/browser/tabs/{tab_id}/{op}")
async def tab_op(
    session_id: str,
    tab_id: str,
    op: str,
    request: Request,
    user_id: str = Depends(get_current_user_id),
) -> Response:
    if op not in _ALLOWED_TAB_OPS:
        raise HTTPException(404, "未知标签页操作")
    return await _proxy_browser(
        session_id, user_id, "POST", f"/tabs/{tab_id}/{op}?{_session_q(session_id)}", request
    )


@router.post("/api/sessions/{session_id}/browser/manual-control/{op}")
async def manual_control_op(
    session_id: str, op: str, controller: str = "", user_id: str = Depends(get_current_user_id),
) -> Response:
    """接管开始/结束的显式信号（op: start|stop），见 docs/specs/260815-browser-takeover。

    前端接管悬浮球点击、以及 agent 开始新一轮时的自动退出接管，都经这个端点
    通知 browserd 会话级的"人工驾驶"状态——不再靠 browserd 被动推断输入事件
    时间戳。请求体不需要，browserd 侧的 ManualControlStart/Stop 都不读 body。

    controller 必须原样透传给 browserd：browserd 按 controller 存接管集合而
    不是布尔值/计数（同一会话可能同时开着两个浏览器窗口都点了接管），这里如果
    漏转发，所有请求在 browserd 侧都会退化成同一个匿名 controller，等价于又
    退回布尔值语义——一个窗口退出接管会把另一个窗口也顶掉（Codex review 抓到
    的真实 bug：新加的 controller-set 实现本身没问题，是这层代理漏转发了）。
    """
    if op not in _ALLOWED_MANUAL_CONTROL_OPS:
        raise HTTPException(404, "未知接管操作")
    controller_q = f"&controller={quote(controller, safe='')}" if controller else ""
    return await _proxy_browser(
        session_id, user_id, "POST",
        f"/manual-control/{op}?{_session_q(session_id)}{controller_q}",
    )


def _browserd_ws_url(base: str, session_id: str, raw_query: str) -> str:
    query = _strip_session_param(raw_query)
    return (
        base.replace("http://", "ws://")
        + "/stream?"
        + (query + "&" if query else "")
        + _session_q(session_id)
    )


@router.websocket("/api/sessions/{session_id}/browser/stream")
async def browser_stream(websocket: WebSocket, session_id: str) -> None:
    # WS 鉴权：query token 走与 HTTP 端点同一套解析（WebSocket 与 Request 同为 HTTPConnection）。
    #
    # 访问日志会把本函数任何一处 accept() 之前的 close() 都统一记成
    # "403 Forbidden"（Starlette/uvicorn 的握手拒绝表现），跟真实的 close code/
    # reason 无关——排查时不能只看访问日志的状态码，见 #1894 类似问题的教训。
    engine = get_engine()
    user_id = ""
    try:
        auth = await authenticate_request(websocket, allow_query_token=True)  # type: ignore[arg-type]
        user_id = auth.user_id
        base, headers = await _browserd_base(engine, session_id, user_id)
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return
    except ProbeError as exc:
        # 已休眠 / 未就绪：跟 REST 端点同一套自愈——面板真正打开这一刻就是
        # "该唤醒 Chrome"的时机（见 browser_health 顶部注释），没必要让用户
        # 手动点一次"重新连接"才能补上这次幂等的 warmup。
        heal = await _self_heal_browserd(session_id, user_id)
        if not heal.healed:
            if heal.timed_out:
                # 超时不等于修复失败，后台仍在跑（见 _HealOutcome）。用 1013
                # （Try Again Later）而不是常规失败的 1008——前端 8 次指数退避
                # 重连约 55 秒就会耗尽放弃，但 browserd 二进制变化且旧进程正在
                # 录屏这条自愈可达的路径最长要等 10 分钟，1008 会让前端在真正
                # 修复完成前就判定为连不上（Codex review 指出的真实问题，跟
                # REST 端点已经修过的同一类问题）。
                #
                # 必须先 accept() 再关闭：accept() 之前调用 close() 只是拒绝
                # 掉 HTTP Upgrade 本身（本函数模块 docstring 已经提过，这类
                # 拒绝在访问日志里统一记成"403 Forbidden"），从没真正建立过
                # WebSocket 连接，浏览器收到的是通用的异常关闭 1006，不是我们
                # 指定的 1013——前端 BrowserMirror.tsx 的 event.code===1013
                # 判断永远不会命中，退化回超时当真失败处理的老问题（Codex
                # review 指出这条路径的修复实际没生效）。先 accept() 完成一次
                # 真正的 WS 握手，1013 才能作为合法的 WS Close 帧送达浏览器。
                await websocket.accept()
                await safe_close_websocket(websocket, 1013, "浏览器 token 自愈进行中，请重试")
            else:
                await websocket.close(code=1008, reason=exc.detail)
            return
        try:
            base, headers = await _browserd_base(engine, session_id, user_id)
        except HTTPException as retry_exc:
            await websocket.close(code=1008, reason=str(retry_exc.detail))
            return
        except ProbeError as retry_exc:
            await websocket.close(code=1008, reason=retry_exc.detail)
            return

    raw_query = websocket.url.query or ""
    ws_url = _browserd_ws_url(base, session_id, raw_query)

    await websocket.accept()
    try:
        async with internal_websocket(
            ws_url, max_size=None, open_timeout=10, additional_headers=headers
        ) as upstream:
            await pump_bidirectional(websocket, upstream)
        return
    except (OSError, websockets.WebSocketException) as exc:
        logger.warning(
            "browser stream 连接 browserd 失败 session=%s: %s，尝试自愈重连", session_id, exc
        )

    # 客户端这端已经 accept() 过，不能像 REST 那样简单重试请求——这里在同一个
    # 已建立的客户端连接上，用自愈后刷新的端口/token 重新连一次上游，成功则
    # 无缝接上（前端感知不到发生过重连），失败才真正断开。
    heal = await _self_heal_browserd(session_id, user_id)
    if heal.healed:
        try:
            base, headers = await _browserd_base(engine, session_id, user_id)
            retry_url = _browserd_ws_url(base, session_id, raw_query)
            async with internal_websocket(
                retry_url, max_size=None, open_timeout=10, additional_headers=headers
            ) as upstream:
                await pump_bidirectional(websocket, upstream)
            return
        except (OSError, websockets.WebSocketException, HTTPException, ProbeError) as exc:
            logger.warning(
                "browser stream 自愈后仍连接失败 session=%s: %s", session_id, exc
            )
    elif heal.timed_out:
        # 同上（握手阶段那条分支）：超时不是真失败，用 1013 而不是 1011，
        # 不消耗前端有限的重连退避额度，等真正修复完成再重连。
        await safe_close_websocket(websocket, 1013, "浏览器 token 自愈进行中，请重试")
        return
    await safe_close_websocket(websocket, 1011, "browserd 连接失败")
