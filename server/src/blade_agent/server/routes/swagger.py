"""Offline-capable Swagger UI (local JS/CSS, no CDN)."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.openapi.docs import get_swagger_ui_html

router = APIRouter(tags=["swagger"])


@router.get("/docs", include_in_schema=False)
async def swagger_ui_html() -> object:
    return get_swagger_ui_html(
        openapi_url="/openapi.json",
        title="Agent Server - Swagger UI",
        swagger_js_url="/static/swagger-ui/swagger-ui-bundle.js",
        swagger_css_url="/static/swagger-ui/swagger-ui.css",
    )
