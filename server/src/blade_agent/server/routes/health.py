"""Health check routes."""

from __future__ import annotations

from fastapi import APIRouter

router = APIRouter(tags=["health"])


@router.get("/api/health")
def get_health() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/healthz")
def get_healthz() -> dict[str, str]:
    return {"status": "ok"}
