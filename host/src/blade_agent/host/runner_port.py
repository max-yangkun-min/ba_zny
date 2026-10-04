"""Transport-free boundary between the host facade and the Go runner."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol

from pydantic import BaseModel, ConfigDict

UNSET = object()


@dataclass(frozen=True)
class RunTicket:
    session_id: str
    run_id: str


class RunRejectedError(RuntimeError):
    """The runner durably declined admission; no run was started."""
    status_code = 409

    def __init__(self, ticket: RunTicket, *, reason: str = "busy") -> None:
        self.reason = reason
        self.status_code = 409 if reason == "busy" else 500
        super().__init__("会话正在执行其他操作，请稍后重试" if reason == "busy" else "运行未能开始，请稍后重试")
        self.ticket = ticket


class RunBusyError(RuntimeError):
    """Precheck found the session busy; no durable rejection receipt exists."""
    status_code = 409

    def __init__(self, ticket: RunTicket) -> None:
        super().__init__("会话正在执行其他操作，请稍后重试")
        self.ticket = ticket


def is_busy_rejection(exc: BaseException) -> bool:
    return isinstance(exc, RunBusyError) or (isinstance(exc, RunRejectedError) and exc.reason == "busy")


class RunAcceptedError(RuntimeError):
    """Failure after an independently owned run may have been accepted."""
    def __init__(self, ticket: RunTicket, cause: BaseException) -> None:
        super().__init__("暂时无法确认运行进度，请稍后查看会话")
        self.ticket = ticket
        self.__cause__ = cause


class RunDeliveryError(RunAcceptedError):
    """The delivery reply was lost; do not roll back prepared business context."""


class RunDeliveryRejected(RuntimeError):
    """Redis explicitly declined the delivery without writing the request."""
    status_code = 503

    def __init__(self, ticket: RunTicket) -> None:
        super().__init__("运行队列暂时已满，请稍后重试")
        self.ticket = ticket


class RunObservationError(RunAcceptedError):
    """The run is accepted but this process can no longer observe it."""


@dataclass(frozen=True)
class RunnerRequest:
    session_id: str
    user_id: str
    input: dict[str, Any]
    runtime_env: dict[str, str] = field(default_factory=dict, repr=False)
    registry_bearer: str | None = field(default=None, repr=False)
    run_id: str | None = None


@dataclass(frozen=True)
class RunState:
    session_id: str
    run_id: str = ""
    status: str = "created"
    log_seq: int = 0
    maintenance_run_id: str = ""
    busy: bool = False
    admission_log_seq: int = 0
    pending_child_question: dict[str, Any] | None = None

    @property
    def running(self) -> bool:
        return self.status == "running" and bool(self.run_id)

    @property
    def ticket(self) -> RunTicket | None:
        return RunTicket(self.session_id, self.run_id) if self.run_id else None


class RunResult(BaseModel):
    """Fields from the terminal record, without invented successful defaults."""
    model_config = ConfigDict(extra="ignore")
    status: str
    finish_reason: str
    structured_result: dict[str, Any] | None = None
    error: str | None = None
    output: str = ""
    workspace_cwd: str | None = None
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
        error = str((self.structured_result or {}).get("err_msg") or "").strip()
        if self.status == "completed" and self.finish_reason == "terminal_tool" and not error:
            return None
        return error or "智能体未提交有效结果"

    def scheduler_error(self) -> str | None:
        if self.status == "completed":
            return None
        if self.status == "paused":
            if isinstance(self.pause_tool, dict) and self.pause_tool.get("name"):
                return f"paused: tool approval required for {self.pause_tool['name']}"
            return f"paused: {self.finish_reason}" if self.finish_reason else "paused: tool approval required"
        parts = [f"chat ended with status {self.status!r}"]
        if self.finish_reason:
            parts.append(f"finish_reason={self.finish_reason!r}")
        if self.output.strip():
            parts.append(f"output={self.output.strip()[:200]!r}")
        return "; ".join(parts)


class RunnerPort(Protocol):
    async def observe_compaction(self, ticket: RunTicket) -> dict[str, Any]: ...
    async def maintain_session(self, session_id: str, operation: str, payload: dict[str, Any]) -> dict[str, Any]: ...
    async def submit(self, request: RunnerRequest, *, owner: str | None = None) -> RunTicket: ...
    async def answer(self, request: RunnerRequest, answer: dict[str, Any], *, owner: str | None = None) -> RunTicket: ...
    async def wait_end(self, ticket: RunTicket, *, timeout: float | None = None) -> RunResult: ...
    async def observe_start(self, ticket: RunTicket) -> RunState | RunResult: ...
    async def observe_end(self, ticket: RunTicket, *, timeout: float | None = None) -> RunResult: ...
    async def state(self, session_id: str) -> RunState: ...
    async def stop(self, ticket: RunTicket) -> None: ...
    async def append_input(self, ticket: RunTicket, message: Any, *, command_id: str | None = None, topic_asset_refs: Any = UNSET) -> None: ...
