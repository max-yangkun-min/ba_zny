"""Provisional tool host protocols."""

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum
from typing import Any, Protocol, runtime_checkable

from ..runtime.types import ToolCallContext, ToolResult, ToolSpec


class ApprovalDecision(str, Enum):
    APPROVE = "approve"
    DENY = "deny"
    ASK_USER = "ask_user"


@dataclass(frozen=True, slots=True)
class ApprovalResult:
    decision: ApprovalDecision
    reason: str = ""
    modified_arguments: dict[str, Any] | None = None


@runtime_checkable
class ToolProvider(Protocol):
    @property
    def name(self) -> str: ...

    def list_tools(self) -> list[ToolSpec]: ...

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult: ...


@runtime_checkable
class ToolApproval(Protocol):
    async def check(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        context: ToolCallContext,
    ) -> ApprovalResult: ...
