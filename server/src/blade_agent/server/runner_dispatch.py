"""StartRun delivery and process-local results, deliberately not wired to chat.

The existing entry points keep using Python until the atomic P9 switch.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import json
from pathlib import Path
from typing import Any
import uuid

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SerializerFunctionWrapHandler, model_serializer

from .runtime_env_crypto import encrypt_runtime_env
from . import service_auth


class ChatInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    message: Any | None = None
    display_message: Any | None = None
    client_request_id: str | None = None
    model_override: str | None = None
    thinking_override: bool | None = None
    reasoning_level_override: str | None = None
    branch_tip: str | None = None
    headless: bool = False
    output_schema: dict[str, Any] | None = None
    compaction_ratio: float | None = None
    start_reason: str = "user"
    app_runtime_note: str | None = None
    kb_note: dict[str, Any] | None = None
    topic_asset_refs: list[dict[str, str]] = Field(default_factory=list, max_length=20)
    topic_asset_note: dict[str, Any] | None = None
    room_note: str | None = None

    @model_serializer(mode="wrap")
    def _serialize_declared_topic_assets(self, serializer: SerializerFunctionWrapHandler) -> dict[str, Any]:
        # Match Go's optional raw-message fields: absent stays absent, while
        # explicitly supplied empty selections and null notes survive.
        data = serializer(self)
        for name in ("topic_asset_refs", "topic_asset_note"):
            if name not in self.model_fields_set:
                data.pop(name, None)
        return data


_ADD_PENDING = """
if redis.call('XLEN',KEYS[1]) >= 10000 then return redis.error_reply('runner queue full') end
return redis.call('XADD',KEYS[1],'*','payload',ARGV[1])
"""
_ADD_COMMAND = """
if redis.call('XLEN',KEYS[1]) >= 1000 then return redis.error_reply('runner queue full') end
return redis.call('XADD',KEYS[1],'*','payload',ARGV[1])
"""


@dataclass(frozen=True)
class RunTicket:
    session_id: str
    run_id: str


async def submit_run(
    engine: Any, transport: Any, *, session_id: str, user_id: str,
    input: ChatInput, runtime_env: dict[str, str] | None = None, run_id: str | None = None,
) -> RunTicket:
    """Only a successfully queued delivery is accepted; it is not a run_start."""
    def prepare() -> tuple[RunTicket, str]:
        session = engine.get_session(session_id)
        if session is None or session.user_id != user_id:
            raise HTTPException(404, "找不到会话")
        index = getattr(engine, "_session_runtime_index", None)
        binding = index.get(session_id) if index is not None else None
        if getattr(binding, "runtime_type", None) == "native":
            raise HTTPException(409, "此会话由原生智能体运行")
        ticket = RunTicket(session_id, run_id if run_id is not None else uuid.uuid4().hex)
        if not ticket.run_id:
            raise ValueError("run ID is required")
        payload = {"session_id": session_id, "user_id": user_id, "run_id": ticket.run_id,
                   "kind": "start", "input": input.model_dump(exclude_unset=True)}
        payload["runtime_env"] = encrypt_runtime_env(
            service_auth._load_or_create_key(), session_id, ticket.run_id,
            runtime_env if runtime_env is not None else {},
        )
        return ticket, json.dumps(payload, ensure_ascii=False)

    ticket, payload = await asyncio.to_thread(prepare)
    await transport.eval(_ADD_PENDING, 1, "runs:pending", payload)
    return ticket


async def stop_run(transport: Any, ticket: RunTicket) -> None:
    # StopRun must never cancel a later run of the same session.
    payload = json.dumps({"id": uuid.uuid4().hex, "kind": "StopRun",
                          "payload": {"run_id": ticket.run_id}})
    await transport.eval(_ADD_COMMAND, 1, f"sess:{{{ticket.session_id}}}:cmd", payload)


class RunResult(BaseModel):
    """Terminal fields read from the log; never invent a successful default."""
    model_config = ConfigDict(extra="ignore")
    status: str
    finish_reason: str
    structured_result: dict[str, Any] | None = None
    error: str | None = None
    output: str = ""
    duration_ms: int | None = None
    mode: str | None = None
    model: str | None = None
    turns_used: int | None = None
    pause_tool: dict[str, Any] | None = None

    @classmethod
    def from_record(cls, record: dict[str, Any]) -> RunResult:
        values = dict(record)
        if values.get("status") == "waiting_for_input":
            values["status"] = "paused"
        values["pause_tool"] = values.get("pause_tool", values.get("pause_tool_data"))
        return cls.model_validate(values)

    def board_error(self) -> str | None:
        structured = self.structured_result or {}
        error = str(structured.get("err_msg") or "").strip()
        if self.status == "completed" and self.finish_reason == "terminal_tool" and not error:
            return None
        return error or "智能体未提交有效结果"

    def scheduler_error(self) -> str | None:
        from .scheduler import _chat_result_error
        return None if self.status == "completed" else _chat_result_error(self)


class RunTimeout(TimeoutError):
    def __init__(self, submitted_arguments: dict[str, Any] | None) -> None:
        super().__init__("runner result timed out")
        self.submitted_arguments = submitted_arguments


class _LogTail:
    def __init__(self, path: Path, run_id: str) -> None:
        self.path, self.run_id, self.offset = path, run_id, 0
        self.active = False
        self.tool_names: dict[str, str] = {}
        self.calls: dict[str, dict[str, Any]] = {}
        self.submitted_arguments: dict[str, Any] | None = None

    def observe_submission(self, record: dict[str, Any]) -> None:
        if record.get("kind") == "run_start":
            self.active = record.get("run_id") == self.run_id
            self.tool_names = record.get("run_spec", {}).get("tool_names", {}) if self.active else {}
        if not self.active or record.get("kind") != "message" or record.get("loop_name", "root") != "root":
            return
        message = record.get("message", {})
        if message.get("role") == "assistant":
            for call in message.get("tool_calls") or ():
                function = call.get("function", {})
                if self.tool_names.get(function.get("name")) != "headless:submit_result":
                    continue
                try:
                    arguments = json.loads(function.get("arguments", ""))
                except ValueError:
                    continue
                if isinstance(arguments, dict):
                    self.calls[call["id"]] = arguments
        elif message.get("role") == "tool" and not message.get("_error"):
            arguments = self.calls.get(message.get("tool_call_id"))
            try:
                content = json.loads(message.get("content", ""))
            except (TypeError, ValueError):
                return
            if arguments is not None and isinstance(content, dict) and content.get("status") == "submitted":
                self.submitted_arguments = arguments

    def terminal(self) -> RunResult | None:
        try:
            with self.path.open("rb") as stream:
                stream.seek(self.offset)
                while line := stream.readline():
                    if not line.endswith(b"\n"):
                        break  # Retry a partially flushed record from its start.
                    self.offset = stream.tell()
                    try:
                        record = json.loads(line)
                    except (ValueError, UnicodeDecodeError):
                        continue
                    if not isinstance(record, dict):
                        continue
                    self.observe_submission(record)
                    if (record.get("kind") == "run_end" and record.get("run_id") == self.run_id
                            and not record.get("compaction_run")):
                        return RunResult.from_record(record)
        except FileNotFoundError:
            pass
        return None


async def wait_run_end(
    transport: Any, ticket: RunTicket, history_path: Path, *, timeout: float | None = None,
) -> RunResult:
    """Process-local settlement only; durable log survives missed Redis events.

    On timeout/cancellation send a targeted stop; no startup recovery is added.
    """
    tail = _LogTail(history_path, ticket.run_id)
    try:
        async with asyncio.timeout(timeout):
            while True:
                result = await asyncio.to_thread(tail.terminal)
                if result is not None:
                    return result
                await asyncio.sleep(0.25)
    except (TimeoutError, asyncio.CancelledError) as error:
        try:
            await asyncio.shield(stop_run(transport, ticket))
        except Exception as stop_error:
            error.add_note(f"StopRun failed: {type(stop_error).__name__}")
        if isinstance(error, TimeoutError):
            raise RunTimeout(tail.submitted_arguments) from error
        raise


async def operations_result_path(
    result: RunResult | None, descriptor: dict[str, Any], started_at: float,
    submitted_arguments: dict[str, Any] | None = None,
) -> Path:
    """Keep validated submission (including timeout after submit), then the current-file fallback.

    submitted_arguments comes from a successful submit_result tool_result in this run,
    never from another run or unvalidated model arguments.
    """
    from . import headless_validators

    def resolve() -> Path:
        arguments = submitted_arguments
        if result and result.finish_reason == "terminal_tool" and result.structured_result is not None:
            arguments = result.structured_result
        if arguments is not None and not str(arguments.get("err_msg") or "").strip():
            error, path = headless_validators.validate_with_path(arguments, descriptor)
            if error is None and path is not None:
                return path
        output = Path(descriptor["params"]["output_dir"])
        candidate = output / "分析结果.yaml"
        try:
            resolved = candidate.resolve(strict=True)
            resolved.relative_to(output.resolve())
            if not candidate.is_symlink() and resolved.is_file() and resolved.stat().st_mtime > started_at:
                return resolved
        except (OSError, ValueError):
            pass
        raise RuntimeError("分析智能体未提交分析结果 YAML")

    return await asyncio.to_thread(resolve)
