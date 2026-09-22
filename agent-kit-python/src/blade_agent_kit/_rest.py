"""Internal async REST transport."""

from __future__ import annotations

from typing import Any

import httpx


class RestClient:
    def __init__(self, base_url: str, *, token: str, timeout: float) -> None:
        self._base_url = base_url
        self._token = token
        self._timeout = timeout
        self._client: httpx.AsyncClient | None = None

    async def open(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                base_url=self._base_url,
                timeout=self._timeout,
                headers={
                    "Accept": "application/json",
                    "X-Blade-Client": "agent-kit-python",
                    "Authorization": f"Bearer {self._token}",
                },
            )
        return self._client

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def get_json(self, path: str, *, params: dict[str, Any] | None = None) -> Any:
        response = await (await self.open()).get(path, params=params)
        response.raise_for_status()
        return response.json()

    async def get_bytes(self, path: str, *, params: dict[str, Any] | None = None) -> bytes:
        # Override Accept: the client default is application/json, but file
        # downloads return raw bytes (text or binary).
        response = await (await self.open()).get(
            path, params=params, headers={"Accept": "*/*"}
        )
        response.raise_for_status()
        return response.content

    async def post_json(self, path: str, *, json: dict[str, Any]) -> Any:
        response = await (await self.open()).post(path, json=json)
        response.raise_for_status()
        return response.json()

    async def post_multipart(self, path: str, *, data: dict[str, Any], files: Any) -> Any:
        response = await (await self.open()).post(path, data=data, files=files)
        response.raise_for_status()
        return response.json()

    async def put_json(self, path: str, *, json: dict[str, Any]) -> Any:
        response = await (await self.open()).put(path, json=json)
        response.raise_for_status()
        return response.json()

    async def patch_json(self, path: str, *, json: dict[str, Any]) -> Any:
        response = await (await self.open()).patch(path, json=json)
        response.raise_for_status()
        return response.json()

    async def delete_json(self, path: str) -> Any:
        response = await (await self.open()).delete(path)
        response.raise_for_status()
        return response.json()
