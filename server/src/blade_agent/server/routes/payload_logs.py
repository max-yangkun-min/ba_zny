"""REST API for LLM payload debug logs."""

from __future__ import annotations

import json
import re
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, Field

from blade_agent.host.sessions import PayloadLogStore

from ..deps import get_current_user_id, get_engine, get_payload_log_store

router = APIRouter(tags=["payload-logs"], include_in_schema=False)


class AnnotationCreate(BaseModel):
    message_index: int | None = None
    anchor_text: str = Field(min_length=1)
    anchor_offset: int | None = Field(default=None, ge=0)
    anchor_length: int | None = Field(default=None, ge=1)
    comment: str = Field(min_length=1)


class AnnotationUpdate(BaseModel):
    comment: str = Field(min_length=1)


def _check_session_owner(session_id: str, user_id: str) -> None:
    owner = get_engine()._resolve_session_user_id(session_id)
    if owner is None:
        raise HTTPException(status_code=404, detail="Session not found")
    if owner != user_id:
        raise HTTPException(status_code=404, detail="Session not found")


def _check_payload_owner(store: PayloadLogStore, payload_id: str, user_id: str) -> str:
    for item in _payload_sessions(store, payload_id):
        _check_session_owner(item, user_id)
        return item
    raise HTTPException(status_code=404, detail="Payload not found")


def _payload_sessions(store: PayloadLogStore, payload_id: str) -> list[str]:
    with store._connect() as conn:  # noqa: SLF001
        rows = conn.execute(
            "SELECT session_id FROM llm_payloads WHERE id=?",
            (payload_id,),
        ).fetchall()
    return [str(row[0]) for row in rows]


def _format_annotation_line(index: int, annotation: dict[str, Any]) -> str:
    anchor_text = _truncate_anchor_text(str(annotation.get("anchor_text") or ""))
    comment = annotation.get("comment") or ""
    return f"> 📝 **[标注 #{index}]** 针对原文「{anchor_text}」：{comment}"


def _truncate_anchor_text(value: str) -> str:
    if len(value) <= 200:
        return value
    return f"{value[:100]}...{value[-50:]}"


def _fence_for(text: str) -> str:
    longest = 0
    for match in re.finditer(r"`+", text):
        longest = max(longest, len(match.group(0)))
    return "`" * max(3, longest + 1)


@router.get("/api/sessions/{session_id}/payloads")
def list_payloads(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> list[dict[str, Any]]:
    _check_session_owner(session_id, user_id)
    return store.list_payloads(session_id)


@router.get("/api/sessions/{session_id}/annotations")
def list_session_annotations(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> list[dict[str, Any]]:
    _check_session_owner(session_id, user_id)
    return store.list_session_annotations(session_id)


@router.get("/api/sessions/{session_id}/payloads/export")
def export_payloads(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> Response:
    _check_session_owner(session_id, user_id)
    session = get_engine()._session_manager.index.get(session_id)
    payloads = [
        store.get_payload(session_id, item["id"])
        for item in store.list_payloads(session_id)
    ]
    payloads = [item for item in payloads if item is not None]
    annotation_count = sum(len(item["annotations"]) for item in payloads)
    lines = [
        f"# Session {session_id} - LLM Payload 调试日志",
        "",
        f"- **创建时间**: {session.created_at.isoformat() if session else ''}",
        f"- **会话标题**: {session.intent if session else ''}",
        f"- **Payload 总数**: {len(payloads)}",
        f"- **标注总数**: {annotation_count}",
        "",
        "---",
        "",
    ]
    for payload in payloads:
        request = payload["request_body"]
        messages = request.get("messages") or []
        tools = request.get("tools") or []
        response = payload.get("response_summary") or {}
        lines.extend([
            f"## Payload #{payload['seq']} - {payload['model']}",
            "",
            f"- **时间**: {payload['started_at']}",
            f"- **耗时**: {payload.get('duration_ms') or ''}ms",
            f"- **finish_reason**: {response.get('finish_reason') or ''}",
            f"- **messages**: {len(messages)} 条 / **tools**: {len(tools)} 个",
            "",
        ])
        for index, message in enumerate(messages):
            role = message.get("role", "message")
            name = f" [{message.get('name')}]" if message.get("name") else ""
            text = _message_text(message)
            fence = _fence_for(text)
            lines.extend([f"### {role}{name}", "", fence, text, fence, ""])
        if tools:
            tools_text = json.dumps(tools, ensure_ascii=False, indent=2)
            tools_fence = _fence_for(tools_text)
            lines.extend([
                "<details>",
                f"<summary>Tools schema ({len(tools)})</summary>",
                "",
                f"{tools_fence}json",
                tools_text,
                tools_fence,
                "",
                "</details>",
                "",
            ])
        if payload["annotations"]:
            lines.extend(["### 标注", ""])
            for index, annotation in enumerate(payload["annotations"], start=1):
                lines.append(_format_annotation_line(index, annotation))
                lines.append("")
            lines.append("")
        lines.extend(["---", ""])
    return Response(
        "\n".join(lines),
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="session-{session_id}-payloads.md"'
        },
    )


@router.get("/api/sessions/{session_id}/payloads/{payload_id}")
def get_payload(
    session_id: str,
    payload_id: str,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> dict[str, Any]:
    _check_session_owner(session_id, user_id)
    payload = store.get_payload(session_id, payload_id)
    if payload is None:
        raise HTTPException(status_code=404, detail="Payload not found")
    return payload


@router.get("/api/payloads/{payload_id}/annotations")
def list_annotations(
    payload_id: str,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> list[dict[str, Any]]:
    _check_payload_owner(store, payload_id, user_id)
    return [store._annotation_to_dict(item) for item in store.list_annotations(payload_id)]  # noqa: SLF001


@router.post("/api/payloads/{payload_id}/annotations")
def create_annotation(
    payload_id: str,
    body: AnnotationCreate,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> dict[str, Any]:
    _check_payload_owner(store, payload_id, user_id)
    annotation = store.create_annotation(payload_id, **body.model_dump())
    if annotation is None:
        raise HTTPException(status_code=404, detail="Payload not found")
    return store._annotation_to_dict(annotation)  # noqa: SLF001


@router.patch("/api/payloads/{payload_id}/annotations/{annotation_id}")
def update_annotation(
    payload_id: str,
    annotation_id: str,
    body: AnnotationUpdate,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> dict[str, Any]:
    _check_payload_owner(store, payload_id, user_id)
    annotation = store.update_annotation(payload_id, annotation_id, body.comment)
    if annotation is None:
        raise HTTPException(status_code=404, detail="Annotation not found")
    return store._annotation_to_dict(annotation)  # noqa: SLF001


@router.delete("/api/payloads/{payload_id}/annotations/{annotation_id}")
def delete_annotation(
    payload_id: str,
    annotation_id: str,
    user_id: str = Depends(get_current_user_id),
    store: PayloadLogStore = Depends(get_payload_log_store),
) -> dict[str, bool]:
    _check_payload_owner(store, payload_id, user_id)
    if not store.delete_annotation(payload_id, annotation_id):
        raise HTTPException(status_code=404, detail="Annotation not found")
    return {"ok": True}


def _message_text(message: dict[str, Any]) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    return json.dumps(content, ensure_ascii=False, indent=2)
