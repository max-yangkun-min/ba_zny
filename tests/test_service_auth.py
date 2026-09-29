"""Shared runner key creation and request admission."""

from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from blade_agent.server import service_auth


@pytest.mark.asyncio
async def test_service_key_is_atomic_and_reused(tmp_path) -> None:
    service_auth.configure(tmp_path)
    with ThreadPoolExecutor(max_workers=8) as pool:
        keys = list(pool.map(lambda _: service_auth._load_or_create_key(), range(16)))
    assert all(key == keys[0] for key in keys)
    assert len(keys[0]) == 32
    assert (tmp_path / ".runner-service-key").stat().st_mode & 0o077 == 0

    async def check(token: str) -> None:
        await service_auth.require_service_auth(
            SimpleNamespace(headers={"Authorization": f"Bearer {token}"})
        )

    await check(keys[0].hex())
    with pytest.raises(HTTPException) as exc:
        await check("invalid")
    assert exc.value.status_code == 401
