"""One service-authenticated transport to the existing loopback Go server."""
from __future__ import annotations

import asyncio
from typing import Any

from . import service_auth
from .internal_http import internal_async_client, internal_client


class RunnerInternalClient:
    """Python-to-Go history/maintenance client, not runner-to-Python callbacks.

    The Go listener's deployment default is 18021. A caller can supply another
    base URL; no environment variable or runner enable toggle is parsed here.
    """

    def __init__(self, base_url: str = "http://127.0.0.1:18021") -> None:
        self.base_url = base_url.rstrip("/") + "/api/internal/runner/"
        self._client = internal_async_client()

    async def request(
        self, operation: str, payload: dict[str, Any] | None = None, *, timeout: float | None = 30,
    ) -> dict[str, Any]:
        key = await asyncio.to_thread(service_auth._load_or_create_key)
        response = await self._client.post(
            self.base_url + operation, json=payload or {}, timeout=timeout,
            headers={"Authorization": "Bearer " + key.hex()},
        )
        response.raise_for_status()
        return await asyncio.to_thread(response.json)

    def request_sync(
        self, operation: str, payload: dict[str, Any] | None = None, *, timeout: float | None = 30,
    ) -> dict[str, Any]:
        # Fail explicitly if a synchronous legacy caller was left on the hot path.
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            pass
        else:
            raise RuntimeError("Runner synchronous operations must run in asyncio.to_thread")
        key = service_auth._load_or_create_key()
        with internal_client(timeout=timeout) as client:
            response = client.post(self.base_url + operation, json=payload or {},
                                  headers={"Authorization": "Bearer " + key.hex()})
        response.raise_for_status()
        return response.json()

    async def close(self) -> None:
        await self._client.aclose()
