"""手机客户端的版本查询与安装包下发。

发布流程：把安装包和 release.json 放进 ``data/mobile-releases/``（相对服务进程的
工作目录，容器里即 ``/app/data/mobile-releases``），服务端按目录内容对外提供，
不需要改配置或加环境变量。

``release.json`` 的形态::

    {
      "android": {"version": "1.0.0", "file": "blade-1.0.0.apk", "sha256": "..."},
      "ios": {"min_version": "1.0.0", "testflight_url": "https://testflight.apple.com/join/xxx"}
    }
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

router = APIRouter(tags=["mobile"])

_RELEASE_DIR_NAME = "data/mobile-releases"
_MANIFEST_NAME = "release.json"


def _release_dir() -> Path:
    """发布目录。

    与 ``FRONTEND_CONFIG_DIR`` 同款，按进程工作目录解析：容器里落在持久化的
    ``/app/data/`` 下，宿主机开发时落在仓库根。用源码相对路径会指向镜像内
    不存在的位置，导致部署后接口永远返回 null。
    """
    return Path(_RELEASE_DIR_NAME).resolve()


def _read_manifest() -> dict[str, Any] | None:
    """读发布清单；缺失或格式损坏都返回 None，由调用方降级处理。"""
    try:
        raw = (_release_dir() / _MANIFEST_NAME).read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


@router.get("/api/mobile/release")
def get_mobile_release() -> dict[str, Any]:
    """返回各平台最新版本（无需鉴权）。

    还没发布过任何版本时两个平台都返回 null，前端据此展示"安装包准备中"，
    而不是报错。这条接口与 ``/api/version`` 无关，后者是 SDK 接入方自查用的。
    """
    manifest = _read_manifest()
    if manifest is None:
        return {"android": None, "ios": None}

    raw_android = manifest.get("android")
    android: dict[str, Any] | None = None
    if isinstance(raw_android, dict) and raw_android.get("file"):
        android = {
            "version": raw_android.get("version"),
            # 安装包始终经由本模块下发，清单里只记文件名，避免写死域名
            "url": f"/api/mobile/download/{raw_android['file']}",
            "sha256": raw_android.get("sha256"),
        }

    raw_ios = manifest.get("ios")
    ios = raw_ios if isinstance(raw_ios, dict) else None

    return {"android": android, "ios": ios}


@router.get("/api/mobile/latest.apk")
def download_latest_android() -> FileResponse:
    """永远指向当前最新的安卓安装包（无需鉴权）。

    这是不依赖 App 内任何机制的兜底更新入口：把这个地址存成书签，用手机浏览器
    打开就能下载。App 打不开、白屏、版本太旧连不上时，它仍然可用。
    """
    manifest = _read_manifest()
    raw_android = manifest.get("android") if manifest else None
    if not isinstance(raw_android, dict) or not raw_android.get("file"):
        raise HTTPException(status_code=404, detail="尚未发布安卓安装包")
    return download_mobile_package(str(raw_android["file"]))


@router.get("/api/mobile/download/{filename}")
def download_mobile_package(filename: str) -> FileResponse:
    """下发安装包（无需鉴权）。"""
    release_dir = _release_dir().resolve()
    target = (release_dir / filename).resolve()
    # 防目录穿越：解析后必须仍落在发布目录内
    if release_dir not in target.parents or not target.is_file():
        raise HTTPException(status_code=404, detail="安装包不存在")
    return FileResponse(target, filename=target.name)
