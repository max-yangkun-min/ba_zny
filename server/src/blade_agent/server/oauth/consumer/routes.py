"""Deprecated OAuth consumer routes retained as an empty router."""

from __future__ import annotations

from fastapi import APIRouter

router = APIRouter(prefix="/api/auth/oauth", tags=["oauth"])
