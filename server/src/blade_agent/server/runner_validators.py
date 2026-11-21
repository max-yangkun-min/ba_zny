"""Authoritative validator descriptions for runner-only queries."""
from __future__ import annotations

import asyncio
from typing import Any

from . import headless_validators


def load(engine: Any, session_id: str) -> dict[str, Any] | None:
    return headless_validators.load(engine.session_manager, session_id)


async def validate(engine: Any, session_id: str, user_id: str, arguments: dict[str, Any]) -> str | None:
    descriptor = await asyncio.to_thread(load, engine, session_id)
    if descriptor is None:
        return None
    return await asyncio.to_thread(headless_validators.validate, arguments, descriptor)
