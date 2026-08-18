"""Public, browser-visible Blade service endpoints."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from blade_agent.host.service_endpoints import PublicEndpointsError, load_public_endpoints

router = APIRouter(tags=["endpoints"])


@router.get("/config.json", include_in_schema=False)
def get_public_endpoints() -> JSONResponse:
    try:
        payload = load_public_endpoints()
    except PublicEndpointsError as exc:
        return JSONResponse(
            {"detail": f"公开端点配置无效：{exc}"},
            status_code=500,
            headers={"Cache-Control": "no-store"},
        )
    return JSONResponse(
        payload,
        headers={"Cache-Control": "no-store"},
    )
