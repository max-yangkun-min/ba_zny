"""License validation routes."""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File

from blade_agent.server.deps import get_current_user_id
from blade_agent.services.license import (
    _default_license_path,
    get_device_uuid,
    check_license,
    is_license_check_enabled,
)

router = APIRouter(prefix="/api/licenses", tags=["licenses"])


@router.get("/device-uuid")
def get_device_uuid_endpoint() -> dict[str, str]:
    """
    Get the device UUID.

    Returns:
        Device UUID string.

    Raises:
        HTTPException: If UUID cannot be read.
    """
    try:
        uuid = get_device_uuid()
        return {"device_uuid": uuid}
    except Exception as e:
        raise HTTPException(500, f"Failed to get device UUID: {str(e)}")


@router.get("/validate")
def validate_license_endpoint() -> dict[str, Any]:
    try:
        result = check_license()
        return result
    except Exception as e:
        return {
            "validate": False,
            "message": str(e),
        }


@router.get("/status")
def license_status() -> dict[str, bool]:
    """
    Check if license validation is enabled.

    Returns:
        Dictionary with 'enabled' key indicating if license checking is active.
    """
    return {"enabled": is_license_check_enabled()}


@router.post("/upload")
async def upload_license(
    file: UploadFile = File(...),
    _user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """上传 license 文件，如果比当前 license 有效期长则替换。"""
    license_path = _default_license_path()
    # 保存上传文件到临时目录
    tmp_dir = Path(tempfile.mkdtemp())
    tmp_license = tmp_dir / "license.lic"
    try:
        content = await file.read()
        tmp_license.write_bytes(content)

        # 验证上传的 license
        new_result = check_license(license_path=str(tmp_license))
        if not new_result.get("validate"):
            raise HTTPException(
                400, f"上传的 license 无效: {new_result.get('message', '验证失败')}"
            )

        new_remaining_hours = new_result.get("remaining_days", 0) * 24 + new_result.get(
            "remaining_hours", 0
        )

        # 获取当前 license 的有效期
        current_remaining_hours = 0
        if license_path.exists():
            try:
                current_result = check_license(license_path=str(license_path))
                if current_result.get("validate"):
                    current_remaining_hours = current_result.get(
                        "remaining_days", 0
                    ) * 24 + current_result.get("remaining_hours", 0)
            except Exception:
                current_remaining_hours = 0

        # 比较有效期（小时级精度）
        new_days = new_result.get("remaining_days", 0)
        current_days = current_remaining_hours // 24
        if new_remaining_hours <= current_remaining_hours:
            raise HTTPException(
                400,
                f"上传的 license 剩余 {new_days} 天，未超过当前 license 剩余 {current_days} 天，无需替换",
            )

        # 替换 workspace 目录下的 license
        license_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(tmp_license, license_path)

        return {
            "success": True,
            "message": f"license 已更新，剩余有效期 {new_days} 天（原 {current_days} 天）",
            "remaining_days": new_days,
        }
    finally:
        # 清理临时文件
        shutil.rmtree(tmp_dir, ignore_errors=True)
