from __future__ import annotations

import asyncio

import pytest

from blade_agent.core.config import LLMProfile
from blade_agent.core.executor.agent_loop import agent_loop
from blade_agent.core.executor.background import BackgroundManager
from blade_agent.core.executor.compaction import CompactionSettings, compact
from blade_agent.core.executor.tasks import TaskTracker
from blade_agent.core.executor.tools import make_bash_tools, make_task_tools


class _EventRecorder:
    def __init__(self) -> None:
        self.events = []

    def on_event(self, event) -> None:
        self.events.append(event)


@pytest.mark.asyncio
async def test_task_update_event_includes_loop_name() -> None:
    tracker = TaskTracker()
    task = tracker.create_task("实现颜色映射")
    recorder = _EventRecorder()
    _, tool_impls = make_task_tools(
        tracker,
        event_handler=recorder,
        session_id="session-1",
        loop_name="worker-1",
    )

    await tool_impls["TaskUpdate"](
        {"task_id": task.id, "status": "done", "result_summary": "完成"},
        [],
    )

    assert recorder.events[-1].type == "task:updated"
    assert recorder.events[-1].payload["loop_name"] == "worker-1"


@pytest.mark.asyncio
async def test_bg_started_event_includes_loop_name(tmp_path) -> None:
    recorder = _EventRecorder()
    bg_manager = BackgroundManager()
    _, tool_impls = make_bash_tools(
        bg_manager,
        event_handler=recorder,
        session_id="session-1",
        cwd=str(tmp_path),
        loop_name="worker-2",
    )

    await tool_impls["Bash"](
        {
            "command": "echo hello",
            "description": "启动后台任务",
            "run_in_background": True,
        },
        [],
    )
    await asyncio.sleep(0.2)

    assert recorder.events[-1].type == "bg:started"
    assert recorder.events[-1].payload["loop_name"] == "worker-2"


@pytest.mark.asyncio
async def test_compaction_events_include_loop_name(monkeypatch) -> None:
    recorder = _EventRecorder()

    async def fake_generate_summary(*args, **kwargs) -> str:
        return "summary"

    monkeypatch.setattr(
        "blade_agent.core.executor.compaction.generate_summary",
        fake_generate_summary,
    )

    result = await compact(
        LLMProfile(model="test-model"),
        [
            {"role": "system", "content": "system prompt"},
            {"role": "user", "content": "a" * 400},
            {"role": "assistant", "content": "b" * 400},
        ],
        CompactionSettings(context_window=100, reserve_tokens=0, keep_recent_tokens=10),
        event_handler=recorder,
        session_id="session-1",
        loop_name="worker-3",
    )

    assert result is not None
    assert [event.type for event in recorder.events] == [
        "system:compaction:start",
        "system:compaction:end",
    ]
    assert all(event.payload["loop_name"] == "worker-3" for event in recorder.events)


@pytest.mark.asyncio
async def test_bg_tasks_completed_event_includes_loop_name(monkeypatch) -> None:
    recorder = _EventRecorder()
    bg_manager = BackgroundManager()
    await bg_manager.run("echo done")
    await asyncio.sleep(0.2)

    async def fake_chat_completion(*args, **kwargs) -> dict[str, object]:
        return {"role": "assistant", "content": "完成", "tool_calls": []}

    monkeypatch.setattr(
        "blade_agent.core.executor.agent_loop.chat_completion",
        fake_chat_completion,
    )

    await agent_loop(
        LLMProfile(model="test-model"),
        "system prompt",
        [{"role": "user", "content": "检查后台结果"}],
        [],
        max_turns=2,
        event_handler=recorder,
        session_id="session-1",
        loop_name="worker-4",
        bg_manager=bg_manager,
    )

    completed_events = [
        event for event in recorder.events if event.type == "bg:tasks_completed"
    ]
    assert len(completed_events) == 1
    assert completed_events[0].payload["loop_name"] == "worker-4"
