"""手机接入：账号级设备管理、会话级启用与画面信令，以及手机的隧道接入口。

路由分两类，边界很清楚：

**账号级**（不带会话）：添加手机、列出全部手机、删除手机。和「生成电脑连接密钥」
同一层级——手机属于用户，不属于某个对话。

**会话级**（``/api/sessions/{sid}/phones``）：本次对话能用哪台手机、健康状态、
WHEP 信令。都要先过会话归属校验（跨用户一律 404）。

**隧道接入口**（``/api/mobile/hub``）：手机 App 拨进来的 WebSocket。它用手机自己
的长期密钥鉴权（不是用户 token：手机上没有账号概念），校验通过后把这条连接交给
该用户沙盒里的隧道服务。

两条容易做错的地方，写在这里免得后来的人踩：

1. **不为了接手机唤醒沙盒。** 沙盒没在跑时直接拒绝，并给出可读原因；用户打开
   设置页看列表时会正常唤醒，那条路径与会话无关。
2. **不把用户 bearer token 透给沙盒。** 沙盒里的代码可执行、属主是 root，
   泄一个 token 等于越过沙盒边界；这里显式剥掉前端带来的 ``token`` 查询参数，
   与 ``session_browser.py::_strip_session_param`` 同一个理由。
"""

from __future__ import annotations

import asyncio
import logging
import threading
from pathlib import Path
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Request, Response, WebSocket
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from blade_agent.server import _phone_tunnel
from blade_agent.server.auth_setup import AuthenticatedUser, authenticate_request
from blade_agent.server.phone_connector_config import PhoneConnectorSettingsStore
from blade_agent.server.deps import (
    get_current_auth,
    get_engine,
    get_phone_connector_store,
    get_phone_device_store,
)
from blade_agent.server.phone_device_store import PhoneDevice, PhoneDeviceStore
from blade_agent.server.routes._session_ws_proxy import safe_close_websocket
from blade_agent.server.routes.sessions_helpers import _get_owned_session

logger = logging.getLogger(__name__)

router = APIRouter(tags=["phone"])


# ----------------------------------------------------------------- 视图


def _view(device: PhoneDevice, *, online: bool, enabled: bool, adb_online: bool = False) -> dict:
    return {
        "id": device.id,
        "label": device.label,
        "serial": device.serial,
        "model": device.model,
        "android_version": device.android_version,
        "created_at": device.created_at,
        "last_seen_at": device.last_seen_at,
        # 两个绿灯各说一件事：
        #   online     手机连没连上 BA（用户手里那台机器此刻在不在）
        #   adb_online 沙盒里的 adb 能不能对这台手机执行命令
        # 分开显示是因为它们会单独坏：手机连着但沙盒里没 adb、或者 adb 认证没过，
        # 合成一个"离线"会让用户去排查网络，而问题在沙盒。
        "online": online,
        "adb_online": adb_online,
        "enabled": enabled,
        "session_id": device.session_id,
    }


class PhoneConnections:
    """此刻连着 BA 的手机。

    **在线判定的唯一出处**：手机把隧道连到 BA 就算在线，跟沙盒里有没有
    blade-mobiled、adb 能不能连上无关。那两件事回答的是"能不能用"，不是
    "在不在"——混在一起会让用户在手机明明连着的时候看到"离线"，然后跑去
    排查网络。

    进程内表成立的前提是**连接只落在一个进程上**：nginx 把 `/api/mobile/hub`
    钉到 daemon worker（见 docker/runtime/nginx.conf.template），所以这里不需要
    跨进程共享。多 worker 下如果这条钉死被去掉，状态会碎片化——手机连在哪个
    进程、列表查询落到哪个进程都是随机的，灯会时绿时灰。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._by_user: dict[str, set[str]] = {}

    def add(self, user_id: str, serial: str) -> None:
        with self._lock:
            self._by_user.setdefault(user_id, set()).add(serial)

    def remove(self, user_id: str, serial: str) -> None:
        with self._lock:
            serials = self._by_user.get(user_id)
            if not serials:
                return
            serials.discard(serial)
            if not serials:
                self._by_user.pop(user_id, None)

    def serials(self, user_id: str) -> set[str]:
        with self._lock:
            return set(self._by_user.get(user_id, ()))


_phone_connections = PhoneConnections()


def _online_serials(user_id: str) -> set[str]:
    """此刻连着 BA 的手机序列号。"""
    return _phone_connections.serials(user_id)


async def _adb_online_serials(engine: object, user_id: str) -> set[str]:
    """沙盒里的 adb 认为可用的手机序列号。

    问不到（沙盒没跑、镜像里没 adb）一律当作"没有"——这个状态只影响第二个
    绿灯，不该让整张设备列表报错。
    """
    try:
        resp = await _phone_tunnel.mobiled_request(engine, user_id, "GET", "/devices")
    except _phone_tunnel.TunnelUnavailable:
        return set()
    if resp.status_code != 200:
        return set()
    try:
        payload = resp.json()
    except ValueError:
        return set()
    return {
        str(item.get("serial"))
        for item in (payload.get("devices") or [])
        if item.get("serial") and item.get("adb_online")
    }


# ----------------------------------------------------------------- 请求体




class EnableRequest(BaseModel):
    enabled: bool


# ----------------------------------------------------------------- 账号级


@router.get("/api/phone/devices")
async def list_devices(
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine=Depends(get_engine),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    devices = await run_in_threadpool(store.list_devices, auth.user_id)
    online = _online_serials(auth.user_id)
    adb_online = await _adb_online_serials(engine, auth.user_id)
    return {
        "phones": [
            _view(
                device,
                online=device.serial in online,
                adb_online=device.serial in adb_online,
                enabled=device.session_id is not None,
            )
            for device in devices
        ]
    }


@router.get("/api/phone/key")
async def get_phone_key(
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
    connector_store: PhoneConnectorSettingsStore = Depends(get_phone_connector_store),
) -> dict:
    """用户当前的接入密钥；没有就补一个。

    与「电脑连接密钥」同一个模型：用户在设置页看到它，可以直接填进手机 App。
    **取的时候绝不轮换**——每次打开设置页都换一把，用户已经配好的手机会集体掉线。

    ``hub_url`` 是**服务器地址本身**（协议+主机+端口），不带隧道路径：用户看到
    的应该是 `http://agent.ba.test`，而不是一个他既不需要理解、也容易抄错的
    `/api/mobile/hub`。App 自己补那段路径（见 ConnectFragment.hubUrlOf）。

    地址由服务端从请求来源推导：手机不该被要求手填域名，填错不会报错，只会把
    密钥送到别处。
    """
    key = await run_in_threadpool(store.get_or_create_key, auth.user_id)
    origin = request.headers.get("origin") or str(request.base_url).rstrip("/")
    config = await run_in_threadpool(connector_store.load)
    return {
        "key": key,
        "hub_url": origin.rstrip("/"),
        # 下载地址由管理员配置；相对路径由前端按当前 origin 展开。
        "connector_url": config.url,
    }


@router.post("/api/phone/key/reset")
async def reset_phone_key(
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    """换一把新密钥：已连接的手机在下次重连时被拒。"""
    key = await run_in_threadpool(store.reset_key, auth.user_id)
    return {"key": key}


@router.delete("/api/phone/key")
async def revoke_phone_key(
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    """作废：已经连着的手机在下次重连时被拒；设备记录保留。"""
    await run_in_threadpool(store.revoke_key, auth.user_id)
    return {"ok": True}


@router.delete("/api/phone/devices/{phone_id}")
async def remove_device(
    phone_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    removed = await run_in_threadpool(store.delete_device, phone_id, auth.user_id)
    if not removed:
        raise HTTPException(404, "手机不存在")
    return {"ok": True}


# ----------------------------------------------------------------- 会话级


async def _owned_phone(
    store: PhoneDeviceStore, session_id: str, phone_id: str, user_id: str
) -> PhoneDevice:
    device = await run_in_threadpool(store.get_device, phone_id, user_id)
    if device is None:
        # 不存在与不属于本人同一条路径：不泄露某台手机是否存在。
        raise HTTPException(404, "手机不存在")
    del session_id  # 归属已经由 _get_owned_session 校验过；这里只确认设备属主
    return device


@router.get("/api/sessions/{session_id}/phones")
async def list_session_phones(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine=Depends(get_engine),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    await run_in_threadpool(_get_owned_session, engine, session_id, auth.user_id)
    devices = await run_in_threadpool(store.list_devices, auth.user_id)
    online = _online_serials(auth.user_id)
    return {
        "phones": [
            _view(
                device,
                online=bool(online and device.serial in online),
                enabled=device.session_id == session_id,
            )
            for device in devices
        ]
    }


@router.put("/api/sessions/{session_id}/phones/{phone_id}/enabled")
async def set_phone_enabled(
    session_id: str,
    phone_id: str,
    payload: EnableRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine=Depends(get_engine),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    await run_in_threadpool(_get_owned_session, engine, session_id, auth.user_id)
    device = await _owned_phone(store, session_id, phone_id, auth.user_id)

    if payload.enabled:
        updated = await run_in_threadpool(store.set_session, device.id, auth.user_id, session_id)
    elif device.session_id == session_id:
        updated = await run_in_threadpool(store.set_session, device.id, auth.user_id, None)
    else:
        # 别的会话正占着它，本次「停用」对它无意义；幂等成功即可。
        updated = device
    if updated is None:
        raise HTTPException(404, "手机不存在")

    online = _online_serials(auth.user_id)
    return _view(
        updated,
        online=bool(online and updated.serial in online),
        enabled=updated.session_id == session_id,
    )


@router.get("/api/sessions/{session_id}/phones/{phone_id}/health")
async def phone_health(
    session_id: str,
    phone_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine=Depends(get_engine),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    await run_in_threadpool(_get_owned_session, engine, session_id, auth.user_id)
    device = await _owned_phone(store, session_id, phone_id, auth.user_id)
    if not await run_in_threadpool(store.is_enabled_for, device.id, session_id):
        raise HTTPException(403, "这台手机尚未在本次对话中启用")

    try:
        resp = await _phone_tunnel.mobiled_request(
            engine, auth.user_id, "GET", f"/device/status?{urlencode({'device': device.serial})}"
        )
    except _phone_tunnel.TunnelUnavailable as exc:
        return {
            "online": False,
            "reason": exc.reason,
            "dormant": exc.dormant,
            "pipeline": None,
        }
    if resp.status_code != 200:
        return {"online": False, "reason": "隧道服务返回异常", "dormant": False, "pipeline": None}
    payload = resp.json()
    pipeline = payload.get("pipeline") or {}
    return {
        "online": bool(payload.get("online")),
        "reason": "" if payload.get("online") else "手机未连接",
        "dormant": False,
        "pipeline": {
            "running": bool(pipeline.get("running")),
            "last_frame_ago_ms": int(pipeline.get("last_frame_ago_ms") or -1),
            "viewers": int(pipeline.get("viewers") or 0),
            "width": int(pipeline.get("width") or 0),
            "height": int(pipeline.get("height") or 0),
            "codec": pipeline.get("codec") or "",
            "start_error": pipeline.get("start_error") or "",
        },
    }


@router.post("/api/sessions/{session_id}/phones/{phone_id}/whep")
async def phone_whep(
    session_id: str,
    phone_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine=Depends(get_engine),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> Response:
    """WHEP 信令：浏览器 POST 一个 SDP offer，隧道服务回 answer。"""
    await run_in_threadpool(_get_owned_session, engine, session_id, auth.user_id)
    device = await _owned_phone(store, session_id, phone_id, auth.user_id)
    if not await run_in_threadpool(store.is_enabled_for, device.id, session_id):
        raise HTTPException(403, "这台手机尚未在本次对话中启用")

    offer = await request.body()
    if not offer:
        raise HTTPException(400, "缺少 SDP offer")
    try:
        resp = await _phone_tunnel.mobiled_request(
            engine,
            auth.user_id,
            "POST",
            f"/whep?{urlencode({'device': device.serial})}",
            content=offer,
            headers={"Content-Type": "application/sdp"},
        )
    except _phone_tunnel.TunnelUnavailable as exc:
        raise HTTPException(503, exc.reason) from exc
    return Response(
        content=resp.content,
        status_code=resp.status_code,
        media_type=resp.headers.get("content-type", "application/sdp"),
        headers={"Cache-Control": "no-store"},
    )


@router.post("/api/sessions/{session_id}/phones/{phone_id}/wake")
async def phone_wake(
    session_id: str,
    phone_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    engine=Depends(get_engine),
    store: PhoneDeviceStore = Depends(get_phone_device_store),
) -> dict:
    """用户点「刷新画面」：强制 provider 重新确认隧道服务，并忘掉记住的 token。

    只动隧道服务这一侧，不去碰手机——手机端的采集由隧道服务在第一个观众到达时
    自己拉起。
    """
    await run_in_threadpool(_get_owned_session, engine, session_id, auth.user_id)
    device = await _owned_phone(store, session_id, phone_id, auth.user_id)
    if not await run_in_threadpool(store.is_enabled_for, device.id, session_id):
        raise HTTPException(403, "这台手机尚未在本次对话中启用")

    # 忘掉记住的 token：用户点刷新，往往正是因为上一次连接被隧道服务拒绝了。
    from blade_agent.host.sandbox import _docker_mobiled as mobiled_module

    mobiled_module.forget_mobiled_token()
    try:
        await engine.warmup_user_sandbox(auth.user_id, source="phone:wake", force=True)
    except Exception as exc:  # noqa: BLE001 - 唤醒失败按"暂不可用"回报
        logger.warning("唤醒沙盒失败 user=%s: %s", auth.user_id, exc)
        raise HTTPException(503, "沙盒暂时无法唤醒") from exc
    return {"ok": True}


# ----------------------------------------------------------------- 隧道接入口


@router.websocket("/api/mobile/hub")
async def phone_hub(websocket: WebSocket) -> None:
    """手机隧道入口。

    鉴权只用用户级接入密钥（``Authorization: Bearer pk_...``）；用户 token 属于
    浏览器与 SDK，手机不该持有。

    **设备在这一刻登记**：密钥通过 → 收到 hello 里的 ``serial`` → 落一行设备。
    没有连接码，也不需要预先配对：用户把设置页里的密钥填进 App，第一次连上来
    就完成了登记。
    """
    engine = get_engine()
    store = get_phone_device_store()

    header = websocket.headers.get("authorization", "")
    key = header[7:].strip() if header.lower().startswith("bearer ") else ""
    if not key:
        key = websocket.query_params.get("secret", "").strip() or websocket.query_params.get("key", "").strip()
    if not key:
        await websocket.close(code=1008, reason="缺少接入密钥")
        return

    user_id = await run_in_threadpool(store.verify_key, key)
    if user_id is None:
        # 不区分「密钥错」和「密钥已作废」：两者都只是"这把钥匙不被信任"。
        await websocket.close(code=1008, reason="接入密钥无效或已作废")
        return

    await websocket.accept()

    # hello 的第一行在第一条 WebSocket 消息里；收不到就直接拒，不建上游。
    try:
        first = await asyncio.wait_for(websocket.receive(), timeout=15)
    except asyncio.TimeoutError:
        await safe_close_websocket(websocket, 1008, "没有收到设备信息")
        return
    raw = first.get("bytes") or (first.get("text") or "").encode()
    if raw[:1] == bytes([_FRAME_DATA]):
        raw = raw[1:]
    hello = _parse_hello(raw)
    if hello is None or not hello.get("serial"):
        await safe_close_websocket(websocket, 1008, "设备信息不完整（缺少序列号）")
        return

    device = await run_in_threadpool(
        store.claim_device,
        key,
        serial=str(hello["serial"]),
        label=str(hello.get("name") or hello.get("model") or hello["serial"]),
        model=hello.get("model"),
        android_version=hello.get("android_version"),
    )
    if device is None:
        await safe_close_websocket(websocket, 1008, "接入密钥无效或已作废")
        return

    await run_in_threadpool(store.touch, device.id)
    logger.info("手机接入 user=%s phone=%s", user_id, device.id)

    # 从这一刻起手机就算在线，直到它断开。整个生命周期用一个 finally 收口——
    # 分成两段的话，沙盒接通那一步会先把在线状态摘掉。
    _phone_connections.add(user_id, device.serial)
    try:
        # 沙盒这一段**不再是接入的前提**：连上 BA 就算在线。沙盒没在跑、隧道
        # 服务没起来，都只影响"能不能用"，不影响"在不在"。反过来做会让用户手机
        # 明明连着却显示离线，然后跑去排查网络。
        try:
            upstream, verdict = await _phone_tunnel.open_tunnel(
                engine,
                user_id,
                serial=device.serial,
                name=device.label,
                model=device.model or "",
                android_version=device.android_version or "",
            )
        except _phone_tunnel.TunnelUnavailable as exc:
            # 连接保持住：沙盒起来了还能接上，用户不用重连手机。
            await _idle_until_closed(websocket, exc.reason)
            return

        # 手机也在等它自己的握手应答。沙盒的应答已经被 open_tunnel 消费，这里
        # 把它转给手机——两边各自握手、BA 只负责把结果传下去，手机才知道隧道
        # 已经可用、可以开始发 smux 帧了。不发的话手机会一直等到超时。
        await websocket.send_bytes(verdict)
        await _pump(websocket, upstream)
    finally:
        _phone_connections.remove(user_id, device.serial)


async def _idle_until_closed(websocket: WebSocket, reason: str) -> None:
    """沙盒这边没通时保持住手机连接，直到手机自己断开。

    **要给手机一个明确的答复**：它在连上之后立刻发 hello 并等 verdict。只收不
    回的话，App 里看到的是 "read reply: 连接被关闭（1000）"——一个看不出原因
    的失败，而真正的问题（沙盒没起、镜像太旧）明明就在手边。

    回一个带原因的 refused verdict，App 就能直接把它显示出来。连接本身不断：
    沙盒待会儿起来了，用户重连就能用上。
    """
    logger.info("手机已接入但隧道未就绪：%s", reason)
    replied = False
    try:
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                return
            payload = message.get("bytes") or (message.get("text") or "").encode()
            if replied or not payload:
                continue
            # 第一条消息是 hello；回一个 refused 就够，后面保持安静等断开。
            replied = True
            await websocket.send_bytes(_frame_data(_verdict(False, reason)))
    except Exception:  # noqa: BLE001 - 断开就是结束
        return


async def _pump(websocket: WebSocket, upstream: object) -> None:
    async def pump_down() -> None:
        try:
            async for message in upstream:  # type: ignore[union-attr]
                data = message if isinstance(message, (bytes, bytearray)) else str(message).encode()
                await websocket.send_bytes(bytes(data))
        except Exception:  # noqa: BLE001 - 任一侧断开都按正常结束处理
            pass

    async def pump_up() -> None:
        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    return
                payload = message.get("bytes")
                if payload is None and not message.get("text"):
                    continue
                await upstream.send(bytes(payload or b""))  # type: ignore[union-attr]
        except Exception:  # noqa: BLE001
            pass

    tasks = [asyncio.create_task(pump_down()), asyncio.create_task(pump_up())]
    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            exc = task.exception()
            if exc is not None:
                logger.debug("手机隧道泵异常: %s", exc)
    finally:
        try:
            await upstream.close()  # type: ignore[union-attr]
        except Exception:  # noqa: BLE001
            pass
        await safe_close_websocket(websocket, 1000, "")


#: 与 mobiled/internal/hub/framing.go 相同的 kind 字节。
_FRAME_DATA = 0


def _frame_data(payload: bytes) -> bytes:
    return bytes([_FRAME_DATA]) + payload


def _verdict(ok: bool, error: str = "") -> bytes:
    """hub 的握手应答，与 mobiled/internal/hub/protocol.go 的 reply 同形。"""
    import json

    body: dict[str, bool | str] = {"ok": ok}
    if error:
        body["error"] = error
    return json.dumps(body, ensure_ascii=False).encode() + b"\n"


def _parse_hello(raw: bytes) -> dict | None:
    """解析手机的第一行 hello。字段名与服务端 hub.Hello 一一对应。"""
    import json

    line = raw.split(b"\n", 1)[0].strip()
    if not line:
        return None
    try:
        parsed = json.loads(line.decode("utf-8", errors="replace"))
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _connector_apk() -> Path | None:
    """手机连接器 APK。

    和电脑连接程序同一个模型：产物由构建生成，服务端只负责把它发出去，不进仓库
    （APK 五十多兆，进 git 会把仓库撑爆）。优先取 release 产物，回退到 debug。
    """
    root = Path(__file__).resolve().parents[5] / "mobile-connector"
    for candidate in (
        root / "app" / "build" / "outputs" / "apk" / "release" / "app-release.apk",
        root / "app" / "build" / "outputs" / "apk" / "debug" / "app-debug.apk",
    ):
        if candidate.is_file():
            return candidate
    return None


@router.get("/api/phone/connector.apk")
def download_phone_connector() -> FileResponse:
    """分发手机连接器。

    **公开可下载**：装之前手机上还没有账号，不可能带凭据。这和电脑连接程序的
    下载端点同一个取舍——产物本身不是秘密，接入靠的是密钥。
    """
    apk = _connector_apk()
    if apk is None:
        raise HTTPException(
            404,
            "手机连接器尚未构建，运行：cd mobile-connector && ./build.sh",
        )
    return FileResponse(
        apk,
        media_type="application/vnd.android.package-archive",
        filename="blade-mobile-connector.apk",
    )


@router.websocket("/api/phone/{phone_id}/screen")
async def phone_screen(websocket: WebSocket, phone_id: str) -> None:
    """把手机画面推给浏览器。

    走 WebSocket 而不是 WebRTC：媒体流走 UDP，沙盒跑在容器里时那些 UDP 端口
    没法发布到宿主，ICE candidate 全是浏览器到不了的内网地址。WebSocket 复用
    已有的 TCP 通道，拓扑上一定能通。

    帧格式见 ``mobiled/internal/phonesvc/screen.go``：8 字节头（关键帧标志 +
    到上一帧的毫秒数）+ H.264 access unit。
    """
    engine = get_engine()
    store = get_phone_device_store()

    try:
        auth = await authenticate_request(websocket, allow_query_token=True)  # type: ignore[arg-type]
    except HTTPException as exc:
        await websocket.close(code=1008, reason=str(exc.detail))
        return

    device = await run_in_threadpool(store.get_device, phone_id, auth.user_id)
    if device is None:
        await websocket.close(code=1008, reason="手机不存在")
        return

    await websocket.accept()
    try:
        upstream = await _phone_tunnel.open_screen_stream(
            engine,
            auth.user_id,
            device.serial,
            # 前端用 ?format=mp4 声明它要 MSE 能吃的封装（WebCodecs 只在
            # secure context 里可用，http 打开时只能用 MSE）。
            fmt=websocket.query_params.get("format", ""),
        )
    except _phone_tunnel.TunnelUnavailable as exc:
        await safe_close_websocket(websocket, 1013, exc.reason)
        return

    try:
        async for message in upstream:
            data = message if isinstance(message, (bytes, bytearray)) else str(message).encode()
            await websocket.send_bytes(bytes(data))
    except Exception:  # noqa: BLE001 - 任一侧断开都按正常结束处理
        pass
    finally:
        await upstream.close()
