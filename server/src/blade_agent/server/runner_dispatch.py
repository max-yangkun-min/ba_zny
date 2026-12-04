"""Go runner delivery and durable-log observations."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Any, Literal
import uuid

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, SerializerFunctionWrapHandler, model_serializer

from blade_agent.host.runner_port import RunResult, RunState, RunTicket, RunDeliveryError, RunDeliveryRejected, RunRejectedError
from blade_agent.host.sessions import SessionStatus

from .runtime_env_crypto import encrypt_runtime_secrets
from . import service_auth


class ChatInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    message: Any | None = None
    display_message: Any | None = None
    client_request_id: str | None = None
    command_id: str | None = None
    input_source: dict[str, Any] | None = None
    input_kind: Literal["user", "external_event", "system"] | None = None
    received_at: str | None = None
    time_zone: str | None = None
    mode_override: Literal["planning", "executing"] | None = None
    whatif: dict[str, Any] | None = None
    model_override: str | None = None
    thinking_override: bool | None = None
    reasoning_level_override: str | None = None
    branch_tip: str | None = None
    headless: bool = False
    output_schema: dict[str, Any] | None = None
    compaction_ratio: float | None = None
    start_reason: str = "user"
    app_runtime_note: str | None = None
    context_sources: list[dict[str, Any]] = Field(default_factory=list, max_length=20)
    context_attachments: list[dict[str, Any]] = Field(default_factory=list, max_length=20)
    refs: list[dict[str, str]] = Field(default_factory=list, max_length=20)
    plugin_context: dict[str, Any] | None = None
    topic_asset_refs: list[dict[str, str]] = Field(default_factory=list, max_length=20)
    topic_asset_note: dict[str, Any] | None = None
    room_note: str | None = None
    pack_event: dict[str, str] | None = None

    @model_serializer(mode="wrap")
    def _serialize_declared_input(self, serializer: SerializerFunctionWrapHandler) -> dict[str, Any]:
        data = serializer(self)
        for name in (
            "context_sources", "context_attachments", "refs", "plugin_context", "topic_asset_refs", "topic_asset_note",
            "command_id", "input_source", "input_kind", "received_at", "time_zone", "mode_override", "whatif", "pack_event",
        ):
            if name not in self.model_fields_set:
                data.pop(name, None)
        return data


_ADD_PENDING = """
if redis.call('XLEN',KEYS[1]) >= 10000 then return false end
return redis.call('XADD',KEYS[1],'*','payload',ARGV[1])
"""
_ADD_COMMAND = """
if redis.call('XLEN',KEYS[1]) >= 1000 then return false end
return redis.call('XADD',KEYS[1],'*','payload',ARGV[1])
"""


async def prepare_run_delivery(
    engine: Any, transport: Any, *, session_id: str, user_id: str,
    input: ChatInput, runtime_env: dict[str, str] | None = None, run_id: str | None = None,
    registry_token: str | None = None, expected_admission_log_seq: int | None = None,
) -> tuple[RunTicket, str, str]:
    """Build the immutable envelope before registering a business waiter.

    The queue is decided here, while the session is already loaded, so every
    caller delivers to the stream its runtime owns without reading the session
    a second time and disagreeing about which queue to use.
    """
    def prepare() -> tuple[RunTicket, str, str]:
        session = engine.get_session(session_id)
        if session is None or session.user_id != user_id:
            raise HTTPException(404, "找不到会话")
        ticket = RunTicket(session_id, run_id if run_id is not None else uuid.uuid4().hex)
        if not ticket.run_id:
            raise ValueError("run ID is required")
        payload = {"session_id": session_id, "user_id": user_id, "run_id": ticket.run_id,
                   "kind": "start", "input": input.model_dump(exclude_unset=True)}
        if expected_admission_log_seq is not None:
            payload["expected_admission_log_seq"] = expected_admission_log_seq
        payload["runtime_env"] = encrypt_runtime_secrets(
            service_auth._load_or_create_key(), session_id, ticket.run_id,
            runtime_env if runtime_env is not None else {}, registry_token=registry_token,
        )
        if session.status in (SessionStatus.COMPLETED, SessionStatus.FAILED, SessionStatus.INTERRUPTED):
            engine.session_manager.index.touch(session_id)
        stream = pending_runs_stream(getattr(session, "runtime_kind", None))
        return ticket, json.dumps(payload, ensure_ascii=False), stream

    return await asyncio.to_thread(prepare)


# The queue a run belongs to is decided by the session's runtime. A lite
# session needs files but no container, so it is consumed by a different
# process; putting it on the shared stream would let either runner claim work it
# cannot finish, and a claimed run that fails costs far more than a queue nobody
# reads.
PENDING_RUNS_STREAM = "runs:pending"
LITE_PENDING_RUNS_STREAM = "runs:pending:lite"


def pending_runs_stream(runtime_kind: str | None) -> str:
    """Return the run stream for a session's runtime kind."""
    return LITE_PENDING_RUNS_STREAM if runtime_kind == "lite" else PENDING_RUNS_STREAM


async def deliver_run(
    transport: Any, ticket: RunTicket, payload: str, *, stream: str = PENDING_RUNS_STREAM,
) -> RunTicket:
    """A cancelled/lost Redis reply is uncertain, never a rejected delivery."""
    try:
        accepted = await transport.eval(_ADD_PENDING, 1, stream, payload)
    except Exception as error:
        raise RunDeliveryError(ticket, error) from error
    if accepted is None:
        raise RunDeliveryRejected(ticket)
    return ticket


async def submit_run(
    engine: Any, transport: Any, *, session_id: str, user_id: str,
    input: ChatInput, runtime_env: dict[str, str] | None = None, run_id: str | None = None,
    registry_token: str | None = None, expected_admission_log_seq: int | None = None,
) -> RunTicket:
    """Only a successfully queued delivery is accepted; it is not a run_start."""
    ticket, payload, stream = await prepare_run_delivery(
        engine, transport, session_id=session_id, user_id=user_id, input=input,
        runtime_env=runtime_env, run_id=run_id, registry_token=registry_token,
        expected_admission_log_seq=expected_admission_log_seq,
    )
    return await deliver_run(transport, ticket, payload, stream=stream)


STOP_DELIVERY_TIMEOUT = 5.0


async def stop_run(transport: Any, ticket: RunTicket) -> None:
    payload = json.dumps({"id": uuid.uuid4().hex, "kind": "StopRun",
                          "payload": {"run_id": ticket.run_id}})
    async with asyncio.timeout(STOP_DELIVERY_TIMEOUT):
        accepted = await transport.eval(_ADD_COMMAND, 1, f"sess:{{{ticket.session_id}}}:cmd", payload)
    if accepted is None:
        raise RunDeliveryRejected(ticket)


class RunTimeout(TimeoutError):
    def __init__(self, submitted_arguments: dict[str, Any] | None) -> None:
        super().__init__("runner result timed out")
        self.submitted_arguments = submitted_arguments


class _LogTail:
    def __init__(self, path: Path, run_id: str, *, compaction: bool = False) -> None:
        self.path, self.run_id = path, run_id
        self.compaction = compaction
        self.file_identity: tuple[int, int] | None = None
        self._reset()

    def _reset(self) -> None:
        self.offset = 0
        self.compaction_record: dict[str, Any] | None = None
        self.active = False
        self.started: RunState | None = None
        self.tool_names: dict[str, str] = {}
        self.calls: dict[str, dict[str, Any]] = {}
        self.submitted_arguments: dict[str, Any] | None = None

    def observe_submission(self, record: dict[str, Any]) -> None:
        if record.get("kind") == "run_start":
            self.active = record.get("run_id") == self.run_id
            if self.active:
                self.started = RunState("", self.run_id, "running", int(record.get("log_seq") or 0))
            self.tool_names = record.get("run_spec", {}).get("tool_names", {}) if self.active else {}
        if self.active and record.get("kind") in {"compaction", "tool_result_archive"}:
            self.compaction_record = record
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
                stat = os.fstat(stream.fileno())
                identity = (stat.st_dev, stat.st_ino)
                if self.file_identity != identity or stat.st_size < self.offset:
                    self._reset()
                self.file_identity = identity
                stream.seek(self.offset)
                while line := stream.readline():
                    if not line.endswith(b"\n"):
                        break
                    self.offset = stream.tell()
                    try:
                        record = json.loads(line)
                    except (ValueError, UnicodeDecodeError):
                        continue
                    if not isinstance(record, dict):
                        continue
                    self.observe_submission(record)
                    if record.get("kind") == "run_rejected" and record.get("run_id") == self.run_id:
                        raise RunRejectedError(RunTicket("", self.run_id), reason=str(record.get("reason") or "unknown"))
                    if (record.get("kind") == "run_end" and record.get("run_id") == self.run_id
                            and (self.compaction or not record.get("compaction_run"))):
                        return RunResult.from_record(record)
        except FileNotFoundError:
            pass
        return None


async def _observe_tail(tail: _LogTail, *, timeout: float | None = None) -> RunResult:
    async with asyncio.timeout(timeout):
        while True:
            result = await asyncio.to_thread(tail.terminal)
            if result is not None:
                return result
            await asyncio.sleep(0.25)


async def observe_run_end(
    ticket: RunTicket, history_path: Path, *, timeout: float | None = None,
) -> RunResult:
    """Cancel this observation freely: the independently owned run continues."""
    tail = _LogTail(history_path, ticket.run_id)
    try:
        return await _observe_tail(tail, timeout=timeout)
    except RunRejectedError as error:
        raise RunRejectedError(ticket, reason=error.reason) from error
    except TimeoutError as error:
        raise RunTimeout(tail.submitted_arguments) from error


async def observe_run_start(ticket: RunTicket, history_path: Path) -> RunState | RunResult:
    tail = _LogTail(history_path, ticket.run_id)
    while True:
        try:
            result = await asyncio.to_thread(tail.terminal)
        except RunRejectedError as error:
            raise RunRejectedError(ticket, reason=error.reason) from error
        if tail.started is not None:
            return RunState(ticket.session_id, ticket.run_id, "running", tail.started.log_seq)
        if result is not None:
            return result
        await asyncio.sleep(0.25)


async def wait_run_end(
    transport: Any, ticket: RunTicket, history_path: Path, *, timeout: float | None = None,
) -> RunResult:
    """Observe an owned run; its business settlement retains terminal ownership.

    The host facade requests StopRun across the whole submission/observation
    scope. Cancellation does not certify that the runner has stopped.
    """
    return await observe_run_end(ticket, history_path, timeout=timeout)


async def observe_compaction_end(ticket: RunTicket, history_path: Path) -> dict[str, Any]:
    tail = _LogTail(history_path, ticket.run_id, compaction=True)
    try:
        result = await _observe_tail(tail)
    except RunRejectedError as error:
        raise RunRejectedError(ticket, reason=error.reason) from error
    record = tail.compaction_record or {}
    data = dict(record.get("data") or {})
    if result.finish_reason == "compaction_skipped":
        return {"status": "skipped", "message": "无需整理：" + str(data.get("failure_reason") or "当前历史无需整理")}
    if result.status != "completed":
        return {"status": result.status, "message": str(result.error or data.get("failure_reason") or "整理未完成")}
    return {"compaction_id": data.get("compaction_id"), "new_branch_tip": record.get("id"),
            "summary_text": record.get("message", {}).get("content", ""),
            "archived_files": data.get("archived_files", []),
            "tokens_before": data.get("tokens_before"), "tokens_after": data.get("tokens_after")}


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
