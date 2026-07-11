"""Strongly typed Socket.IO event models."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

EventKind = str


def _raw(data: dict[str, Any]) -> dict[str, Any]:
    return dict(data)


def _str(data: dict[str, Any], key: str, default: str = "") -> str:
    value = data.get(key, default)
    return value if isinstance(value, str) else default


@dataclass(frozen=True, kw_only=True)
class TurnStart:
    session_id: str
    turn_id: str
    raw: dict[str, Any]
    kind: Literal["turn:start"] = "turn:start"

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> TurnStart:
        return cls(session_id=_str(data, "session_id"), turn_id=_str(data, "turn_id"), raw=_raw(data))


@dataclass(frozen=True, kw_only=True)
class TurnPatch:
    session_id: str
    turn_id: str
    sequence: int
    patch_type: str
    data: dict[str, Any]
    raw: dict[str, Any]
    kind: Literal["turn:patch"] = "turn:patch"

    @classmethod
    def from_payload(cls, payload: dict[str, Any]) -> TurnPatch:
        patch_data = payload.get("data", {})
        sequence = payload.get("sequence", 0)
        return cls(
            session_id=_str(payload, "session_id"),
            turn_id=_str(payload, "turn_id"),
            sequence=sequence if isinstance(sequence, int) else 0,
            patch_type=_str(payload, "patch_type"),
            data=dict(patch_data) if isinstance(patch_data, dict) else {},
            raw=_raw(payload),
        )


@dataclass(frozen=True, kw_only=True)
class TurnEnd:
    session_id: str
    turn_id: str
    raw: dict[str, Any]
    kind: Literal["turn:end"] = "turn:end"

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> TurnEnd:
        return cls(session_id=_str(data, "session_id"), turn_id=_str(data, "turn_id"), raw=_raw(data))


@dataclass(frozen=True, kw_only=True)
class ChatEnd:
    session_id: str
    status: str
    result: Any | None
    finish_reason: str | None
    raw: dict[str, Any]
    kind: Literal["chat:end"] = "chat:end"

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> ChatEnd:
        finish_reason = data.get("finish_reason")
        return cls(
            session_id=_str(data, "session_id"),
            status=_str(data, "status"),
            result=data.get("result"),
            finish_reason=finish_reason if isinstance(finish_reason, str) else None,
            raw=_raw(data),
        )


@dataclass(frozen=True, kw_only=True)
class SystemError:
    message: str
    session_id: str | None
    raw: dict[str, Any]
    kind: Literal["system:error"] = "system:error"

    @classmethod
    def from_payload(cls, data: dict[str, Any]) -> SystemError:
        session_id = data.get("session_id")
        return cls(
            message=_str(data, "message"),
            session_id=session_id if isinstance(session_id, str) else None,
            raw=_raw(data),
        )


@dataclass(frozen=True, kw_only=True)
class RawEvent:
    """An event carried by the server's batched ``turn:events`` channel."""

    session_id: str
    kind: str
    payload: dict[str, Any]
    raw: dict[str, Any]

    @classmethod
    def from_wire(cls, session_id: str, data: dict[str, Any]) -> RawEvent | None:
        kind = data.get("type")
        payload = data.get("payload")
        if not isinstance(kind, str) or not isinstance(payload, dict):
            return None
        return cls(
            session_id=session_id,
            kind=kind,
            payload=dict(payload),
            raw=_raw(data),
        )


Event = TurnStart | TurnPatch | TurnEnd | ChatEnd | SystemError | RawEvent
