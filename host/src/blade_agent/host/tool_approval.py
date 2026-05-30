"""Reusable tool approval strategies for host-managed runs."""

from __future__ import annotations

from typing import Any

from blade_agent.core.protocols.tool_host import ApprovalDecision, ApprovalResult
from blade_agent.core.runtime.types import ToolCallContext


class AutoApproveToolApproval:
    """Tool approval strategy for trusted unattended runs."""

    async def check(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        context: ToolCallContext,
    ) -> ApprovalResult:
        del tool_name, arguments, context
        return ApprovalResult(decision=ApprovalDecision.APPROVE)
