"""Async public client for Blade Agent."""

from __future__ import annotations

import json
import mimetypes
import os
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote

from ._rest import RestClient
from ._socket import EventSubscription, SocketClient
from .events import Event
from .headless import HeadlessRunner
from .models import (
    Checkpoints,
    DirEntry,
    Session,
    SessionHistory,
    SessionPage,
    SessionSkillUploadResult,
    UploadResult,
)
from .payloads import ChatSendPayload, CreateSessionPayload, SessionSkillUploadPayload


class BladeAgentClient:
    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        timeout: float = 60.0,
    ) -> None:
        resolved_token = token or os.environ.get("BLADE_AGENT_TOKEN")
        if not resolved_token:
            raise ValueError("token is required: pass token= or set BLADE_AGENT_TOKEN")
        self._base_url = base_url.rstrip("/")
        self._token = resolved_token
        self._timeout = timeout
        self._rest = RestClient(self._base_url, token=self._token, timeout=timeout)
        self._socket = SocketClient(self._base_url, token=self._token)
        self.headless = HeadlessRunner(self)

    async def __aenter__(self) -> BladeAgentClient:
        await self._rest.open()
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.close()

    async def close(self) -> None:
        await self._socket.close()
        await self._rest.close()

    async def health(self) -> dict[str, Any]:
        payload = await self._rest.get_json("/api/health")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected health response: {type(payload).__name__}")
        return payload

    async def list_sessions(
        self,
        *,
        limit: int = 100,
        offset: int = 0,
        template_id_prefix: str | None = None,
        q: str | None = None,
    ) -> list[Session]:
        return (
            await self.list_sessions_page(
                limit=limit,
                offset=offset,
                template_id_prefix=template_id_prefix,
                q=q,
            )
        ).items

    async def list_sessions_page(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        template_id_prefix: str | None = None,
        q: str | None = None,
    ) -> SessionPage:
        params: dict[str, Any] = {"limit": limit, "offset": offset}
        if template_id_prefix:
            params["template_id_prefix"] = template_id_prefix
        if q:
            params["q"] = q.strip()
        payload = await self._rest.get_json("/api/sessions", params=params)
        if isinstance(payload, list):
            payload = {"items": payload, "total": len(payload), "limit": limit, "offset": offset}
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected /api/sessions response: {type(payload).__name__}")
        return SessionPage.from_payload(payload)

    async def get_session(self, session_id: str) -> Session:
        payload = await self._rest.get_json(f"/api/sessions/{session_id}")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected session response: {type(payload).__name__}")
        return Session.from_payload(payload)

    async def get_history(self, session_id: str) -> SessionHistory:
        payload = await self._rest.get_json(f"/api/sessions/{session_id}/history")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected history response: {type(payload).__name__}")
        return SessionHistory.from_payload(payload)

    async def create_session(
        self,
        intent: str = "",
        **payload: CreateSessionPayload,
    ) -> Session:
        body: dict[str, Any] = {"intent": intent, **payload}
        response = await self._rest.post_json("/api/sessions", json=body)
        if not isinstance(response, dict):
            raise TypeError(f"unexpected create session response: {type(response).__name__}")
        session_id = response.get("session_id") or response.get("id")
        if not isinstance(session_id, str) or not session_id:
            return Session.from_payload(response)
        try:
            return await self.get_session(session_id)
        except Exception:
            fallback = dict(response)
            fallback.setdefault("id", session_id)
            fallback.setdefault("intent", intent)
            return Session.from_payload(fallback)

    async def delete_session(self, session_id: str) -> dict[str, Any]:
        payload = await self._rest.delete_json(f"/api/sessions/{session_id}")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected delete session response: {type(payload).__name__}")
        return payload

    async def set_session_env(self, session_id: str, env: dict[str, str]) -> Session:
        payload = await self._rest.put_json(f"/api/sessions/{session_id}/env", json={"env": env})
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected set session env response: {type(payload).__name__}")
        return Session.from_payload(payload)

    async def list_dir(self, session_id: str, dir_path: str = ".") -> list[DirEntry]:
        payload = await self._rest.get_json(
            f"/api/sessions/{session_id}/ls/{_encode_ls_path(dir_path)}"
        )
        if not isinstance(payload, list):
            raise TypeError(f"unexpected list dir response: {type(payload).__name__}")
        return [DirEntry.from_payload(item) for item in payload if isinstance(item, dict)]

    async def upload_file(
        self,
        session_id: str,
        file_path: str | os.PathLike[str],
        *,
        dir_path: str = ".",
        remote_path: str | None = None,
    ) -> UploadResult:
        source = Path(file_path)
        content_type = mimetypes.guess_type(source.name)[0] or "application/octet-stream"
        data = {"paths": json.dumps([remote_path])} if remote_path is not None else {}
        with source.open("rb") as fp:
            payload = await self._rest.post_multipart(
                f"/api/sessions/{session_id}/upload/{_encode_ls_path(dir_path)}",
                data=data,
                files=[("files", (source.name, fp, content_type))],
            )
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected upload response: {type(payload).__name__}")
        return UploadResult.from_payload(payload)

    async def download_file(self, session_id: str, file_path: str) -> bytes:
        """Download a file from the session workspace, returning raw bytes.

        GET /api/sessions/{session_id}/files/{file_path}
        """
        return await self._rest.get_bytes(
            f"/api/sessions/{session_id}/files/{quote(file_path, safe='')}"
        )

    async def upload_session_skill(
        self,
        session_id: str,
        *,
        name: str,
        files: list[dict[str, str]],
    ) -> SessionSkillUploadResult:
        body: SessionSkillUploadPayload = {"name": name, "files": files}
        payload = await self._rest.post_json(
            f"/api/sessions/{session_id}/skills:upload",
            json=body,
        )
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected skill upload response: {type(payload).__name__}")
        return SessionSkillUploadResult.from_payload(payload)

    async def get_checkpoints(self, session_id: str) -> Checkpoints:
        payload = await self._rest.get_json(f"/api/sessions/{session_id}/checkpoints")
        if not isinstance(payload, dict | list):
            raise TypeError(f"unexpected checkpoints response: {type(payload).__name__}")
        return Checkpoints.from_payload(payload)

    def chat(
        self,
        session_id: str,
        message: str | list[dict[str, Any]],
        **opts: Any,
    ) -> AsyncIterator[Event]:
        payload: dict[str, Any] = {"session_id": session_id, "message": message}
        payload.update(opts)
        return self._socket.chat(session_id, cast(ChatSendPayload, payload))

    def subscribe(self, session_id: str) -> EventSubscription:
        return self._socket.subscribe(session_id)

    async def stop(self, session_id: str) -> dict[str, Any]:
        return await self._socket.stop(session_id)


def _encode_ls_path(dir_path: str) -> str:
    """Encode path for GET /api/sessions/{id}/ls/{dir_path}."""
    normalized = (dir_path or ".").strip()
    if normalized == ".":
        return "%2E"
    return quote(normalized, safe="")
