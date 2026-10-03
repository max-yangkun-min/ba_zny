"""Accept completed runner observations into the existing private payload store."""
from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from blade_agent.host.llm_usage import cached_tokens
from blade_agent.host.sessions.payload_log_store import PayloadRecord, PayloadResponseSummary


class AttemptSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")
    finish_reason: str | None = None
    usage: dict[str, Any] | None = None
    content_len: int = Field(default=0, ge=0)


class CompletedAttempt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-f0-9]{32}$")
    session_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    chat_run_id: str
    loop_name: str = Field(min_length=1)
    parent_loop_name: str | None = None
    source: str
    call_role: str
    model: str
    request_body: dict[str, Any]
    request_url: str
    started_at: str
    finished_at: str
    duration_ms: int = Field(ge=0)
    stream_duration_ms: int | None = Field(default=None, ge=0)
    response: AttemptSummary | None = None
    error: str | None = None
    decision_trace: dict[str, Any] | None = None


async def enqueue_attempt(raw: bytes, engine: Any) -> dict[str, bool]:
    def prepare():
        try:
            attempt = CompletedAttempt.model_validate(json.loads(raw))
        except (ValueError, ValidationError) as exc:
            raise HTTPException(422, "Invalid payload observation") from exc
        session = engine.get_session(attempt.session_id)
        if session is None or session.user_id != attempt.user_id:
            raise HTTPException(404, "Session not found")
        response = attempt.response
        summary = PayloadResponseSummary(
            finish_reason=response.finish_reason, usage=response.usage,
            content_len=response.content_len, cached_tokens=cached_tokens(response.usage),
        ) if response else None
        record = PayloadRecord(
            id=attempt.id, session_id=attempt.session_id, chat_run_id=attempt.chat_run_id or None,
            loop_name=attempt.loop_name, model=attempt.model, source=attempt.source,
            request_body=attempt.request_body, request_url=attempt.request_url,
            started_at=attempt.started_at, finished_at=attempt.finished_at,
            stream_duration_ms=attempt.stream_duration_ms, decision_trace=attempt.decision_trace,
        )
        return record, summary, attempt.duration_ms, attempt.error

    # JSON may contain the complete model context. Parsing and authorization
    # queries stay off the event loop; the store owns its existing DB/FS worker.
    prepared = await asyncio.to_thread(prepare)
    await engine._payload_log_store.enqueue_completed(*prepared)
    return {"accepted": True}
