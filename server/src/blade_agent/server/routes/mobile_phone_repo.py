"""手机接入：账号级设备管理与连接器分发。

手机复用 daemon 体系：它是一台 ``os=android`` 的 daemon 设备，与电脑同表
（``daemon_instances``）、共用一把 ``dk_`` daemon key。本模块只负责两项账号级的
事：列出「手机」板块的设备（按 os=android 过滤），以及分发手机连接器 APK。

会话级能力（会话里启用哪台手机、画面推流）不再单开一套手机表/隧道：手机和电脑
一样走 daemon 的会话接口。旧的 remote-adb 隧道（``/api/mobile/hub``）、``pk_``
密钥、``phone_devices`` 表、adb 画面推流已全部移除。
"""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from blade_agent.server.auth_setup import AuthenticatedUser
from blade_agent.server.daemon_store import DaemonInstance, DaemonStore
from blade_agent.server.daemon_registry import DaemonRegistry
from blade_agent.server.deps import (
    get_current_auth,
    get_daemon_registry,
    get_daemon_store,
    get_phone_connector_store,
)
from blade_agent.server.phone_connector_config import PhoneConnectorSettingsStore

router = APIRouter(tags=["phone"])


# ----------------------------------------------------------------- 视图


def _phone_view(instance: DaemonInstance, *, online: bool) -> dict:
    """把一台 os=android 的 daemon instance 渲染成手机板块的条目。

    手机复用 daemon_instances，所以它和电脑一样有 machine_id/os/arch/label；
    唯一的状态是「连着/断开」（online），没有 adb 概念。
    """
    return {
        "id": instance.id,
        "label": instance.label,
        "machine_id": instance.machine_id,
        "os": instance.os,
        "arch": instance.arch,
        "hostname": instance.hostname,
        "daemon_version": instance.daemon_version,
        "created_at": instance.created_at,
        "last_seen_at": instance.last_seen_at,
        "online": online,
    }


def _is_phone(instance: DaemonInstance) -> bool:
    return str(instance.os or "").lower().startswith("android")


class EnableRequest(BaseModel):
    enabled: bool


# ----------------------------------------------------------------- 账号级


@router.get("/api/phone/devices")
async def list_devices(
    auth: AuthenticatedUser = Depends(get_current_auth),
    daemon_store: DaemonStore = Depends(get_daemon_store),
    registry: DaemonRegistry = Depends(get_daemon_registry),
) -> dict:
    """账号级手机列表：os=android 的 daemon instance。

    手机复用 daemon_instances（与电脑同表），这里按 os=android 过滤；在线状态
    就是 daemon 连接状态——只有「连着/断开」一个灯，不再有「沙盒 adb 能不能用」。
    """
    instances = await asyncio.to_thread(daemon_store.list_instances, auth.user_id)
    phones = [inst for inst in instances if _is_phone(inst)]
    online = await registry.online_ids_async([inst.id for inst in phones])
    return {
        "phones": [
            _phone_view(inst, online=online.get(inst.id, False))
            for inst in phones
        ]
    }


@router.get("/api/phone/key")
async def get_phone_key(
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
    daemon_store: DaemonStore = Depends(get_daemon_store),
    connector_store: PhoneConnectorSettingsStore = Depends(get_phone_connector_store),
) -> dict:
    """用户当前的手机接入密钥，就是 daemon key（dk_）。

    手机与电脑共用同一把 daemon key：手机 App 用它连 /ws/daemon，后端按 os=android
    把它归到手机板块。**取的时候绝不轮换**，否则已配好的手机/电脑会集体掉线。
    """
    key = await run_in_threadpool(daemon_store.get_or_create_key, auth.user_id)
    origin = request.headers.get("origin") or str(request.base_url).rstrip("/")
    config = await run_in_threadpool(connector_store.load)
    return {
        "key": key,
        "hub_url": origin.rstrip("/"),
        "connector_url": config.url,
    }


@router.post("/api/phone/key/reset")
async def reset_phone_key(
    auth: AuthenticatedUser = Depends(get_current_auth),
    daemon_store: DaemonStore = Depends(get_daemon_store),
    registry: DaemonRegistry = Depends(get_daemon_registry),
) -> dict:
    """换一把新 daemon key，并断开使用旧密钥的设备。"""
    key = await run_in_threadpool(daemon_store.generate_key, auth.user_id)
    await registry.disconnect_user_daemons(auth.user_id, reason="daemon key rotated")
    return {"key": key}


@router.delete("/api/phone/key")
async def revoke_phone_key(
    auth: AuthenticatedUser = Depends(get_current_auth),
    daemon_store: DaemonStore = Depends(get_daemon_store),
    registry: DaemonRegistry = Depends(get_daemon_registry),
) -> dict:
    """作废 daemon key 并断开使用该密钥的设备，保留设备记录。"""
    await run_in_threadpool(daemon_store.revoke_key, auth.user_id)
    await registry.disconnect_user_daemons(auth.user_id, reason="daemon key revoked")
    return {"ok": True}


@router.delete("/api/phone/devices/{phone_id}")
async def remove_device(
    phone_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    daemon_store: DaemonStore = Depends(get_daemon_store),
    registry: DaemonRegistry = Depends(get_daemon_registry),
) -> dict:
    """移除一台手机（os=android 的 daemon instance）。在线时不能删。"""
    if await registry.is_online_async(phone_id):
        raise HTTPException(409, "手机在线时不能移除，请先断开连接")
    removed = await run_in_threadpool(daemon_store.delete_instance, phone_id, auth.user_id)
    if not removed:
        raise HTTPException(404, "手机不存在")
    return {"ok": True}


# ----------------------------------------------------------------- 连接器分发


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
