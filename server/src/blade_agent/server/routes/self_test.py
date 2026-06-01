"""Deep self-test route."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from ..deps import get_engine

router = APIRouter(tags=["self-test"])


@router.get("/test")
async def get_self_test() -> dict[str, Any]:
    try:
        return await get_engine().run_self_test()
    except Exception as exc:
        return {
            "service": "blade-agent",
            "status": "unhealthy",
            "steps": [],
            "error": f"{type(exc).__name__}: {exc}",
        }
