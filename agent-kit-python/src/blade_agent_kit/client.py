"""Async public client for Blade Agent."""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, cast
from urllib.parse import quote

from ._rest import RestClient
from ._socket import EventSubscription, SocketClient
from .errors import BladeChatError
from .events import ChatEnd, Event, SystemError
from .headless import HeadlessRunner, _schema_to_json_schema
from .models import (
    Checkpoints,
    DirEntry,
    ModelCatalog,
    Session,
    SessionHistory,
    SessionPage,
    SessionSkillUploadResult,
    UploadResult,
)
from .payloads import (
    ChatSendPayload,
    CreateSessionPayload,
    UpdateSessionConfigurationPayload,
    SessionSkillFilePayload,
    SessionSkillUploadPayload,
)
from .types import (
    ExistingSolutionRef,
    PreparedSolution,
    PreparedSolutionAsset,
    RunOptions,
    RunResult,
    RunTrace,
    SessionProfile,
)

_BUILTIN_SOLUTION_IDS = frozenset(
    {
        "app-dev",
        "general_chat",
        "night_build",
        "skill_editor",
        "smart_bid",
        "solution_generate",
    }
)


class BladeAgentClient:
    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        timeout: float = 60.0,
        reconnect_grace_seconds: float | None = None,
    ) -> None:
        resolved_token = token or os.environ.get("BLADE_AGENT_TOKEN")
        if not resolved_token:
            raise ValueError("token is required: pass token= or set BLADE_AGENT_TOKEN")
        self._base_url = base_url.rstrip("/")
        self._token = resolved_token
        self._timeout = timeout
        self._rest = RestClient(self._base_url, token=self._token, timeout=timeout)
        self._socket = SocketClient(
            self._base_url,
            token=self._token,
            reconnect_grace_seconds=reconnect_grace_seconds,
        )
        self._reconnect_grace_seconds = self._socket._reconnect_grace_seconds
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

    async def list_models(self) -> ModelCatalog:
        """当前用户可选的模型，外加平台默认模型服务地址（``base_url``）。"""
        payload = await self._rest.get_json("/api/config/models")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected models response: {type(payload).__name__}")
        return ModelCatalog.from_payload(payload)

    async def list_sessions(
        self,
        *,
        limit: int = 100,
        offset: int = 0,
        solution_id: str | None = None,
        q: str | None = None,
        chat_group_id: str | None = None,
    ) -> list[Session]:
        return (
            await self.list_sessions_page(
                limit=limit,
                offset=offset,
                solution_id=solution_id,

                q=q,
                chat_group_id=chat_group_id,
            )
        ).items

    async def list_sessions_page(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        solution_id: str | None = None,
        q: str | None = None,
        chat_group_id: str | None = None,
    ) -> SessionPage:
        params: dict[str, Any] = {"limit": limit, "offset": offset}
        if solution_id:
            params["solution_id"] = solution_id
        if q:
            params["q"] = q.strip()
        if chat_group_id is not None:
            params["chat_group_id"] = chat_group_id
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

    async def get_session_configuration(self, session_id: str) -> dict[str, Any]:
        payload = await self._rest.get_json(f"/api/sessions/{session_id}/configuration")
        if not isinstance(payload, dict):
            raise TypeError("unexpected session configuration response")
        return payload

    async def update_session_configuration(
        self, session_id: str, payload: UpdateSessionConfigurationPayload,
    ) -> dict[str, Any]:
        result = await self._rest.patch_json(f"/api/sessions/{session_id}/configuration", json=dict(payload))
        if not isinstance(result, dict):
            raise TypeError("unexpected session configuration response")
        return result

    async def get_history(self, session_id: str) -> SessionHistory:
        payload = await self._rest.get_json(f"/api/sessions/{session_id}/history")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected history response: {type(payload).__name__}")
        return SessionHistory.from_payload(payload)

    async def prepare_solution(self, dir_path: str | Path) -> PreparedSolution:
        source = Path(dir_path)
        if not source.is_dir():
            raise NotADirectoryError(str(source))
        files = [
            {
                "path": path.relative_to(source).as_posix(),
                "content": path.read_text(encoding="utf-8"),
            }
            for path in sorted(item for item in source.rglob("*") if item.is_file())
        ]
        payload = await self._rest.post_json(
            "/api/session-assets/solutions",
            json={"files": files},
        )
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected prepare solution response: {type(payload).__name__}")
        return _prepared_solution_from_payload(payload)

    async def ensure_solution(self, registry_id: str) -> dict[str, Any]:
        payload = await self._rest.post_json(
            "/api/solutions/ensure-from-registry",
            json={"registry_id": registry_id},
        )
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected ensure solution response: {type(payload).__name__}")
        return payload

    def for_anonymous_session(self, session_id: str) -> "BladeAgentClient":
        """Link-scoped client. Creating anonymous sessions still requires account auth."""
        from uuid import UUID

        parsed = UUID(session_id)
        if parsed.version != 4 or str(parsed) != session_id:
            raise ValueError("anonymous session id must be a UUID v4")
        return type(self)(
            self._base_url, token=f"ba-anonymous-{session_id}", timeout=self._timeout,
            reconnect_grace_seconds=self._reconnect_grace_seconds,
        )

    async def create_session(
        self,
        intent: str = "",
        **payload: CreateSessionPayload,
    ) -> Session:
        body: dict[str, Any] = {"intent": intent, **payload}
        solution_id = body.get("solution_id")
        if isinstance(solution_id, str):
            solution_ref = _external_solution_ref(solution_id)
            if solution_ref is not None:
                body.pop("solution_id")
                body["solution_ref"] = solution_ref
        response = await self._rest.post_json("/api/sessions", json=body)
        if not isinstance(response, dict):
            raise TypeError(f"unexpected create session response: {type(response).__name__}")
        session_id = response.get("session_id") or response.get("id")
        if not isinstance(session_id, str) or not session_id:
            return Session.from_payload(response)
        try:
            if body.get("anonymous"):
                async with self.for_anonymous_session(session_id) as anonymous:
                    return await anonymous.get_session(session_id)
            return await self.get_session(session_id)
        except Exception:
            fallback = dict(response)
            fallback.setdefault("id", session_id)
            fallback.setdefault("intent", intent)
            return Session.from_payload(fallback)

    async def create_session_with_profile(
        self,
        intent: str,
        profile: SessionProfile,
    ) -> Session:
        payload: dict[str, Any] = {}
        solution = profile.solution
        if isinstance(solution, ExistingSolutionRef):
            payload["solution_id"] = solution.solution_id
            if solution.biz_role_id is not None:
                payload["biz_role_id"] = solution.biz_role_id
        elif isinstance(solution, PreparedSolutionAsset):
            payload["session_solution_asset_id"] = solution.asset_id
            if solution.biz_role_id is not None:
                payload["biz_role_id"] = solution.biz_role_id
        elif solution is not None:
            raise TypeError(
                "profile.solution must be ExistingSolutionRef, PreparedSolutionAsset, or None"
            )
        if profile.model is not None:
            payload["model"] = profile.model
        if profile.compaction_ratio is not None:
            payload["compaction_ratio"] = profile.compaction_ratio
        if profile.enable_thinking is not None:
            payload["enable_thinking"] = profile.enable_thinking
        if profile.memory_enabled is not None:
            payload["memory_enabled"] = profile.memory_enabled
        if profile.disable_tools is not None:
            payload["disable_tools"] = profile.disable_tools
        session = await self.create_session(intent, **cast(CreateSessionPayload, payload))
        if profile.env:
            return await self.set_session_env(session.id, profile.env)
        return session

    async def list_anonymous_sessions(self) -> list[dict[str, Any]]:
        return await self._rest.get_json("/api/anonymous-sessions")

    async def delete_anonymous_session(self, session_id: str) -> dict[str, Any]:
        return await self._rest.delete_json(f"/api/anonymous-sessions/{session_id}")

    async def delete_session(
        self, session_id: str, *, delete_workspace: bool = False
    ) -> dict[str, Any]:
        query = "?delete_workspace=true" if delete_workspace else ""
        payload = await self._rest.delete_json(f"/api/sessions/{session_id}{query}")
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected delete session response: {type(payload).__name__}")
        return payload

    async def list_chat_groups(self) -> list[dict[str, Any]]:
        return await self._rest.get_json("/api/chat-groups")

    async def create_chat_group(
        self, name: str, *, instructions: str = ""
    ) -> dict[str, Any]:
        return await self._rest.post_json(
            "/api/chat-groups", json={"name": name, "instructions": instructions}
        )

    async def update_chat_group(
        self, group_id: str, *, name: str | None = None, instructions: str | None = None
    ) -> dict[str, Any]:
        body = {
            key: value
            for key, value in {"name": name, "instructions": instructions}.items()
            if value is not None
        }
        return await self._rest.patch_json(f"/api/chat-groups/{group_id}", json=body)

    async def delete_chat_group(
        self, group_id: str, *, delete_workspace: bool = False
    ) -> dict[str, Any]:
        query = "?delete_workspace=true" if delete_workspace else ""
        return await self._rest.delete_json(f"/api/chat-groups/{group_id}{query}")

    async def list_topic_members(self, group_id: str) -> list[dict[str, Any]]:
        return await self._rest.get_json(f"/api/chat-groups/{group_id}/members")

    async def add_topic_members(
        self, group_id: str, user_ids: list[str], *, role: str = "editor"
    ) -> list[dict[str, Any]]:
        return await self._rest.post_json(
            f"/api/chat-groups/{group_id}/members", json={"user_ids": user_ids, "role": role}
        )

    async def update_topic_member(self, group_id: str, user_id: str, *, role: str) -> dict[str, Any]:
        return await self._rest.patch_json(f"/api/chat-groups/{group_id}/members/{quote(user_id, safe='')}", json={"role": role})

    async def remove_topic_member(self, group_id: str, user_id: str) -> dict[str, Any]:
        """Remove a collaborator, or leave by supplying your own user ID."""
        return await self._rest.delete_json(f"/api/chat-groups/{group_id}/members/{quote(user_id, safe='')}")

    async def list_topic_tasks(self, group_id: str) -> list[dict[str, Any]]:
        """Task session_id is present only for the session's owner."""
        return await self._rest.get_json(f"/api/chat-groups/{group_id}/tasks")

    async def create_topic_task(
        self, group_id: str, title: str, *, owner_user_id: str,
        description: str = "", due_date: str | None = None, start_agent: bool = False,
    ) -> dict[str, Any]:
        return await self._rest.post_json(f"/api/chat-groups/{group_id}/tasks", json={
            "title": title, "description": description, "owner_user_id": owner_user_id,
            "due_date": due_date, "start_agent": start_agent,
        })

    async def update_topic_task(self, group_id: str, task_id: str, **changes: Any) -> dict[str, Any]:
        """Update supplied fields; due_date=None explicitly clears the date."""
        return await self._rest.patch_json(f"/api/chat-groups/{group_id}/tasks/{task_id}", json=changes)

    async def delete_topic_task(self, group_id: str, task_id: str) -> dict[str, Any]:
        return await self._rest.delete_json(f"/api/chat-groups/{group_id}/tasks/{task_id}")

    async def move_session_to_group(self, session_id: str, group_id: str | None) -> Session:
        """Switch the idle sandbox session's directory without moving files."""
        payload = await self._rest.patch_json(
            f"/api/sessions/{session_id}", json={"chat_group_id": group_id}
        )
        return Session.from_payload(payload)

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

    async def attach_app_cli(
        self,
        session_id: str,
        *,
        command: str,
        runtime: str,
        source: str | os.PathLike[str],
    ) -> dict[str, Any]:
        """Install the application's own CLI under its declared business command."""
        if runtime not in {"python", "executable"}:
            raise ValueError("runtime must be 'python' or 'executable'")
        source_path = Path(source)
        content_type = (
            "text/x-python" if runtime == "python" else "application/octet-stream"
        )
        with source_path.open("rb") as fp:
            payload = await self._rest.post_multipart(
                f"/api/sessions/{session_id}/app-cli",
                data={"command": command, "runtime": runtime},
                files=[("file", (source_path.name, fp, content_type))],
            )
        if not isinstance(payload, dict):
            raise TypeError(f"unexpected app CLI response: {type(payload).__name__}")
        return payload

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
        files: list[SessionSkillFilePayload],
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
        *,
        app_context: dict[str, Any] | None = None,
        context_attachments: list[dict[str, Any]] | None = None,
        topic_asset_refs: list[dict[str, str]] | None = None,
        **opts: Any,
    ) -> AsyncIterator[Event]:
        payload: dict[str, Any] = {"session_id": session_id, "message": message}
        if app_context is not None:
            payload["app_context"] = app_context
        if context_attachments is not None:
            payload["context_attachments"] = context_attachments
        if topic_asset_refs is not None:
            payload["topic_asset_refs"] = topic_asset_refs
        payload.update(opts)
        return self._socket.chat(session_id, cast(ChatSendPayload, payload))

    async def run(
        self,
        session_id: str,
        message: str,
        options: RunOptions | None = None,
    ) -> RunResult:
        opts = options or RunOptions()
        output_schema = _schema_to_json_schema(opts.output_schema)
        payload: dict[str, Any] = {
            "session_id": session_id,
            "message": message,
            "headless": opts.headless,
        }
        if output_schema is not None:
            payload["output_schema"] = output_schema
        if opts.runtime_env is not None:
            payload["runtime_env"] = opts.runtime_env
        if opts.compaction_ratio is not None:
            payload["compaction_ratio"] = opts.compaction_ratio
        if opts.model is not None:
            payload["model"] = opts.model
        if opts.context_attachments is not None:
            payload["context_attachments"] = opts.context_attachments
        if opts.topic_asset_refs is not None:
            payload["topic_asset_refs"] = opts.topic_asset_refs
        if opts.app_context is not None:
            payload["app_context"] = opts.app_context
        if opts.input_kind is not None:
            payload["input_kind"] = opts.input_kind
        if opts.received_at is not None:
            payload["received_at"] = opts.received_at
        if opts.time_zone is not None:
            payload["time_zone"] = opts.time_zone
        try:
            return await asyncio.wait_for(
                self._collect_run_result(session_id, cast(ChatSendPayload, payload)),
                timeout=opts.timeout_secs,
            )
        except TimeoutError as exc:
            raise TimeoutError(f"run timed out after {opts.timeout_secs:g}s") from exc

    async def collect_trace(self, run: RunResult) -> RunTrace:
        history = await self.get_history(run.session_id)
        return RunTrace(
            events=run.events,
            history=history.nodes,
            result=run.result,
            config_snapshot=_config_snapshot_from_run(run),
        )

    async def _collect_run_result(
        self,
        session_id: str,
        payload: ChatSendPayload,
    ) -> RunResult:
        events: list[dict[str, Any]] = []
        chat_end: ChatEnd | None = None
        system_error: SystemError | None = None
        stream = self._socket.chat(session_id, payload)
        try:
            async for event in stream:
                events.append(_event_to_payload(event))
                if isinstance(event, ChatEnd):
                    chat_end = event
                    break
                if isinstance(event, SystemError):
                    system_error = event
                    break
        finally:
            close = getattr(stream, "close", None)
            if callable(close):
                await close(send_stop=chat_end is None)
        terminal = chat_end.raw if chat_end is not None else (system_error.raw if system_error else {})
        if system_error is not None and chat_end is None:
            raise BladeChatError(system_error.message)
        if chat_end is not None and chat_end.status == "failed":
            err_msg = None
            if isinstance(chat_end.result, dict):
                err_msg = chat_end.result.get("err_msg")
            raise BladeChatError(err_msg or "run failed")
        return RunResult(
            session_id=session_id,
            chat_run_id=_optional_str(terminal, "chat_run_id"),
            result=chat_end.result if chat_end is not None else None,
            events=events,
        )

    def subscribe(self, session_id: str) -> EventSubscription:
        return self._socket.subscribe(session_id)

    async def stop(self, session_id: str, *, chat_run_id: str | None = None) -> dict[str, Any]:
        return await self._socket.stop(session_id, chat_run_id=chat_run_id)


def _encode_ls_path(dir_path: str) -> str:
    """Encode path for GET /api/sessions/{id}/ls/{dir_path}."""
    normalized = (dir_path or ".").strip()
    if normalized == ".":
        return "%2E"
    return quote(normalized, safe="")


def _external_solution_ref(solution_id: str) -> dict[str, str] | None:
    normalized = "general_chat" if solution_id == "default" else solution_id.strip()
    if normalized in _BUILTIN_SOLUTION_IDS:
        return {"source": "builtin", "name": normalized}
    parts = normalized.split("/")
    if len(parts) == 2 and all(parts):
        return {"source": "hub", "org": parts[0], "name": parts[1]}
    return None


def _prepared_solution_from_payload(data: dict[str, Any]) -> PreparedSolution:
    raw_roles = data.get("roles", [])
    return PreparedSolution(
        asset_id=_str_field(data, "asset_id"),
        solution_id=_str_field(data, "solution_id"),
        roles=[role for role in raw_roles if isinstance(role, str)]
        if isinstance(raw_roles, list)
        else [],
        expires_at=_str_field(data, "expires_at"),
    )


def _event_to_payload(event: Event) -> dict[str, Any]:
    payload = dict(event.raw)
    payload.setdefault("kind", event.kind)
    return payload


def _config_snapshot_from_run(run: RunResult) -> dict[str, Any]:
    snapshot: dict[str, Any] = {
        "session_id": run.session_id,
        "chat_run_id": run.chat_run_id,
    }
    for event in reversed(run.events):
        raw_snapshot = event.get("config_snapshot")
        if isinstance(raw_snapshot, dict):
            snapshot.update(raw_snapshot)
            break
        if event.get("kind") == "chat:end":
            for key in ("status", "finish_reason", "duration_ms"):
                if key in event:
                    snapshot[key] = event[key]
            break
    return snapshot


def _str_field(data: dict[str, Any], key: str, default: str = "") -> str:
    value = data.get(key, default)
    return value if isinstance(value, str) else default


def _optional_str(data: dict[str, Any], key: str) -> str | None:
    value = data.get(key)
    return value if isinstance(value, str) else None
