"""Headless one-shot execution helper."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING, Any

from .events import ChatEnd, SystemError
from .errors import BladeChatAcceptanceUnconfirmed, BladeChatError

if TYPE_CHECKING:
    from .client import BladeAgentClient

SYSTEM_ERROR_CHAT_END_GRACE_SECS = 1.0


class HeadlessError(RuntimeError):
    """Raised when a headless run fails or does not return a valid result."""

    def __init__(self, message: str, *, detail: Any | None = None) -> None:
        super().__init__(message)
        self.detail = detail


class HeadlessRunner:
    def __init__(self, client: BladeAgentClient) -> None:
        self._client = client

    async def run(
        self,
        prompt: str,
        *,
        schema: dict[str, Any] | Any | None = None,
        model: str | None = None,
        timeout_secs: float = 300.0,
    ) -> dict[str, Any] | str:
        output_schema = _schema_to_json_schema(schema)
        session = await self._client.create_session(intent=prompt, model=model)
        session_id = session.id

        try:
            event = await asyncio.wait_for(
                self._wait_for_chat_end(
                    session_id,
                    prompt,
                    output_schema=output_schema,
                    model=model,
                ),
                timeout=timeout_secs,
            )
        except TimeoutError as exc:
            raise HeadlessError(
                f"headless run timed out after {timeout_secs:g}s",
                detail={"session_id": session_id},
            ) from exc

        if event.status != "completed":
            raise HeadlessError(
                _error_message_from_result(event.result) or f"headless run {event.status or 'failed'}",
                detail=event.raw,
            )
        return _normalize_result(event.result, has_schema=output_schema is not None)

    async def _wait_for_chat_end(
        self,
        session_id: str,
        prompt: str,
        *,
        output_schema: dict[str, Any] | None,
        model: str | None,
    ) -> ChatEnd:
        chat_end: ChatEnd | None = None
        pending_system_error: SystemError | None = None
        events = self._client.chat(
            session_id,
            prompt,
            headless=True,
            output_schema=output_schema,
            model=model,
        ).__aiter__()
        while True:
            try:
                if pending_system_error is None:
                    event = await anext(events)
                else:
                    event = await asyncio.wait_for(
                        anext(events),
                        timeout=SYSTEM_ERROR_CHAT_END_GRACE_SECS,
                    )
            except StopAsyncIteration:
                break
            except BladeChatAcceptanceUnconfirmed as exc:
                raise HeadlessError(
                    str(exc), detail={"session_id": session_id, "code": "acceptance_unconfirmed"},
                ) from exc
            except BladeChatError as exc:
                raise HeadlessError(
                    pending_system_error.message if pending_system_error else str(exc),
                    detail=pending_system_error.raw if pending_system_error else {"session_id": session_id},
                ) from exc
            except TimeoutError as exc:
                raise HeadlessError(
                    pending_system_error.message if pending_system_error else "headless run failed",
                    detail=pending_system_error.raw if pending_system_error else {"session_id": session_id},
                ) from exc
            if isinstance(event, SystemError):
                if event.session_id != session_id:
                    continue
                pending_system_error = event
                continue
            if isinstance(event, ChatEnd):
                chat_end = event
        if chat_end is not None:
            return chat_end
        if pending_system_error is not None:
            raise HeadlessError(pending_system_error.message, detail=pending_system_error.raw)
        raise HeadlessError("headless run ended without chat:end", detail={"session_id": session_id})


def _schema_to_json_schema(schema: dict[str, Any] | Any | None) -> dict[str, Any] | None:
    if schema is None:
        return None
    if isinstance(schema, dict):
        return schema
    model_json_schema = getattr(schema, "model_json_schema", None)
    if callable(model_json_schema):
        payload = model_json_schema()
        if isinstance(payload, dict):
            return payload
    raise TypeError("schema must be a dict or expose model_json_schema()")


def _normalize_result(result: Any, *, has_schema: bool) -> dict[str, Any] | str:
    if not isinstance(result, dict):
        raise HeadlessError("headless run finished without a result", detail=result)
    err_msg = result.get("err_msg")
    if isinstance(err_msg, str) and err_msg:
        raise HeadlessError(err_msg, detail=result)
    if has_schema:
        return {key: value for key, value in result.items() if key != "err_msg"}
    text = result.get("result")
    return text if isinstance(text, str) else str(text or "")


def _error_message_from_result(result: Any) -> str | None:
    if isinstance(result, dict) and isinstance(result.get("err_msg"), str) and result["err_msg"]:
        return result["err_msg"]
    return None
