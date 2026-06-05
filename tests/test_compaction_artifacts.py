from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.execution import LocalExecutionRuntime
from blade_agent.host.sessions import ContextBuilder, SessionManager
from blade_agent.host.sessions.compaction import CompactionConfig, Compactor
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer
from blade_agent.host.tool_host import FileToolProvider

_ARCHIVED_TOOL_OUTPUT = "x" * 12_000


class _StaticSummaryLLM:
    default_model = "static-summary"

    async def complete(self, messages, *, config=None, **kwargs):  # type: ignore[no-untyped-def]
        del messages, config, kwargs
        return {
            "content": (
                "## 用户目标\n"
                "- 继续执行\n\n"
                "## 约束与偏好\n"
                "- (无)\n\n"
                "## 进展\n"
                "### 已完成\n"
                "- [x] 压缩历史\n\n"
                "### 进行中\n"
                "- [ ] 继续下一步\n\n"
                "### 受阻\n"
                "- (无)\n\n"
                "## 关键决策\n"
                "- **保留摘要**：减少上下文\n\n"
                "## 下一步\n"
                "1. 继续执行\n\n"
                "## 关键上下文\n"
                "- 需要回读归档文件"
            )
        }


def _context(session_id: str, cwd: Path) -> ToolCallContext:
    return ToolCallContext(
        session_id=session_id,
        loop_name="root",
        cwd=str(cwd),
        event_handler=None,
    )


def _append_message(
    store: Any,
    role: str,
    content: str | None,
    *,
    tool_call_id: str | None = None,
    tool_calls: list[dict[str, Any]] | None = None,
) -> str:
    message: dict[str, Any] = {"role": role, "content": content}
    if tool_call_id is not None:
        message["tool_call_id"] = tool_call_id
    if tool_calls is not None:
        message["tool_calls"] = tool_calls
    return store.append({"kind": "message", "message": message})


def _seed_long_history(store: Any) -> None:
    _append_message(store, "user", "A" * 18_000)
    _append_message(store, "assistant", "B" * 18_000)
    _append_message(
        store,
        "assistant",
        None,
        tool_calls=[
            {
                "id": "call-1",
                "type": "function",
                "function": {"name": "RunSkillTool", "arguments": "{}"},
            }
        ],
    )
    _append_message(store, "tool", _ARCHIVED_TOOL_OUTPUT, tool_call_id="call-1")
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "已有 _usage",
                "_usage": {"prompt_tokens": 52_000},
            },
        }
    )
    _append_message(store, "user", "C" * 18_000)
    _append_message(store, "assistant", "D" * 18_000)


@pytest.mark.asyncio
async def test_compaction_artifacts_are_written_under_agent_dir_and_readable(tmp_path: Path) -> None:
    sessions_root = tmp_path / "sessions"
    manager = SessionManager(sessions_root)
    session_id = "session-artifacts"
    manager.create_session(session_id, "compaction artifacts")

    store = manager.history_store(session_id)
    _seed_long_history(store)
    compactor = Compactor(
        history_store=store,
        context_builder=ContextBuilder(store),
        archiver=Archiver(
            manager.session_dir(session_id),
            artifacts_root=manager.artifacts_dir(session_id),
        ),
        summarizer=Summarizer(_StaticSummaryLLM()),
        config=CompactionConfig(ratio=0.75, context_window=80_000),
        event_handler=None,
    )

    result = await compactor.run(
        session_id=session_id,
        branch_tip=store.active_branch,
        cancel_event=asyncio.Event(),
        trigger="manual",
    )

    compaction_entry = store.entries(branch_tip=result.new_branch_tip)[-1]
    archived_files = compaction_entry["data"]["archived_files"]

    assert compaction_entry["data"]["archive_dir"] == f".agent/artifacts/{result.compaction_id}"
    assert archived_files == [
        {
            "tool_name": "RunSkillTool",
            "filename": "call-1.json",
            "relative_path": f".agent/artifacts/{result.compaction_id}/call-1.json",
                "size_bytes": len(json.dumps(_ARCHIVED_TOOL_OUTPUT, ensure_ascii=False).encode("utf-8")),
        }
    ]

    user_workspace = manager.user_workspace(session_id)
    archived_path = user_workspace / archived_files[0]["relative_path"]
    assert archived_path.is_file()

    file_provider = FileToolProvider(LocalExecutionRuntime(user_workspace))
    read_result = await file_provider.call_tool(
        "Read",
        {
            "file_path": (
                f"/root/智能助手工作空间/{session_id}/{archived_files[0]['relative_path']}"
            )
        },
        context=_context(session_id, user_workspace),
    )

    assert read_result.is_error is False
    assert '"tool_call_id": "call-1"' in read_result.output
    assert '"tool_name": "RunSkillTool"' in read_result.output
