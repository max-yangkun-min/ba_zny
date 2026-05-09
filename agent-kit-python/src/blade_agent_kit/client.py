"""Minimal REST client for Blade Agent (v1: no Socket.IO)."""

from __future__ import annotations

from typing import Any

import httpx


class BladeAgentClient:
    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        timeout: float = 60.0,
    ) -> None:
        self._base = base_url.rstrip("/")
        self._token = token
        self._timeout = timeout

    def _headers(self) -> dict[str, str]:
        h: dict[str, str] = {"Accept": "application/json"}
        if self._token:
            h["Authorization"] = f"Bearer {self._token}"
        return h

    def _client(self) -> httpx.Client:
        return httpx.Client(
            base_url=self._base,
            timeout=self._timeout,
            headers=self._headers(),
        )

    def health(self) -> dict[str, Any]:
        with self._client() as c:
            r = c.get("/api/health")
            r.raise_for_status()
            return r.json()

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._client() as c:
            r = c.get("/api/sessions")
            r.raise_for_status()
            return r.json()

    def get_session(self, session_id: str) -> dict[str, Any]:
        with self._client() as c:
            r = c.get(f"/api/sessions/{session_id}")
            r.raise_for_status()
            return r.json()

    def get_history(self, session_id: str) -> dict[str, Any]:
        with self._client() as c:
            r = c.get(f"/api/sessions/{session_id}/history")
            r.raise_for_status()
            return r.json()
