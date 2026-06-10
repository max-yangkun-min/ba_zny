"""License gate dependency for FastAPI routes."""

from fastapi import HTTPException

from blade_agent.services.license_client import LicenseCheckFailed, get_license_client


def require_license() -> None:
    try:
        get_license_client().require_valid_license()
    except LicenseCheckFailed as exc:
        raise HTTPException(403, f"证书校验失败: {exc}") from exc
