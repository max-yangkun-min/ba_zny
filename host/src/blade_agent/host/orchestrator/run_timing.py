"""持久化一次运行（用户 chat 轮 / 子智能体）的真实墙钟区间。

运行区间以 detached annotation（`kind == "run_timing"`）写入会话历史，而不是新的
消息或事件种类：`agent:start` / `agent:end` 仍然是输入泳道上的点，区间只此一份
（#2581 A3/I4）。
"""

from __future__ import annotations

from typing import Any, Literal

from blade_agent.host.db import get_host_id

_NODE_ID = get_host_id()

RunScope = Literal["chat", "subagent"]
RunStatus = Literal["completed", "failed", "cancelled", "paused", "incomplete"]


def record_run_timing(
    history_store: Any,
    *,
    run_id: str,
    scope: RunScope,
    loop_name: str,
    started_at: str,
    duration_ms: int,
    status: RunStatus,
    anchor_entry_id: str = "",
    parent_fork_tool_call_id: str = "",
    start_reason: str = "",
) -> None:
    """追加一条 `run_timing` 注解。

    `anchor_entry_id` 是该运行首条持久化条目的 id，统计折叠靠它判断这次运行是否
    仍在当前有效分支上：rewind 掉的分支其 anchor 不在有效条目集合里，因此不需要
    另造一套分支规则（#2581 A3/D）。
    """
    history_store.append_annotation(
        {
            "kind": "run_timing",
            "loop_name": loop_name,
            "data": {
                "run_id": run_id,
                "node_id": _NODE_ID,
                "scope": scope,
                "start_reason": start_reason,
                "anchor_entry_id": anchor_entry_id,
                "parent_fork_tool_call_id": parent_fork_tool_call_id,
                "started_at": started_at,
                "duration_ms": max(0, int(duration_ms)),
                "status": status,
            },
        }
    )
