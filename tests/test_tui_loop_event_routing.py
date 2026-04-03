from __future__ import annotations

import asyncio
import sys

import pytest

from blade_agent.core.config import LLMProfile
from blade_agent.core.executor.agent_loop import agent_loop
from blade_agent.core.executor.background import BackgroundManager
from blade_agent.core.executor.compaction import CompactionSettings, compact
from blade_agent.core.executor.tools import make_bash_tools
from blade_agent.core.sandbox import LocalSandboxProvider, Sandbox


class _EventRecorder:
    def __init__(self) -> None:
        self.events = []

    def on_event(self, event) -> None:
        self.events.append(event)


@pytest.mark.asyncio
async def test_bg_started_event_includes_loop_name(tmp_path) -> None:
    recorder = _EventRecorder()
    bg_manager = BackgroundManager()
    sandbox = Sandbox(LocalSandboxProvider(tmp_path))
    _, tool_impls = make_bash_tools(
        bg_manager,
        sandbox=sandbox,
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


@pytest.mark.asyncio
async def test_agent_loop_waits_for_late_background_completion(monkeypatch) -> None:
    recorder = _EventRecorder()
    bg_manager = BackgroundManager()
    await bg_manager.run(
        f'"{sys.executable}" -c "import time; time.sleep(0.2); print(\'done\')"'
    )

    calls = 0

    async def fake_chat_completion(*args, **kwargs) -> dict[str, object]:
        nonlocal calls
        calls += 1
        return {"role": "assistant", "content": f"第{calls}轮", "tool_calls": []}

    monkeypatch.setattr(
        "blade_agent.core.executor.agent_loop.chat_completion",
        fake_chat_completion,
    )

    output, history, *_ = await agent_loop(
        LLMProfile(model="test-model"),
        "system prompt",
        [{"role": "user", "content": "等待后台任务"}],
        [],
        max_turns=1,
        event_handler=recorder,
        session_id="session-1",
        loop_name="worker-5",
        bg_manager=bg_manager,
    )

    assert output == "第2轮"
    assert calls == 2
    assert any(
        msg.get("role") == "user" and "以下后台任务已完成" in msg.get("content", "")
        for msg in history
    )
    completed_events = [
        event for event in recorder.events if event.type == "bg:tasks_completed"
    ]
    assert len(completed_events) == 1
    assert completed_events[0].payload["loop_name"] == "worker-5"


@pytest.mark.asyncio
async def test_agent_loop_wakes_on_completed_task_while_another_still_runs(
    monkeypatch,
) -> None:
    recorder = _EventRecorder()
    bg_manager = BackgroundManager()
    monkeypatch.setattr(
        "blade_agent.core.executor.agent_loop._BG_TASK_COMPLETION_WAIT_SECONDS",
        0.2,
    )
    long_tid = await bg_manager.run(
        f'"{sys.executable}" -c "import time; time.sleep(1); print(\'long\')"'
    )
    await bg_manager.run(
        f'"{sys.executable}" -c "import time; time.sleep(0.05); print(\'short\')"'
    )

    calls = 0

    async def fake_chat_completion(*args, **kwargs) -> dict[str, object]:
        nonlocal calls
        calls += 1
        return {"role": "assistant", "content": f"第{calls}轮", "tool_calls": []}

    monkeypatch.setattr(
        "blade_agent.core.executor.agent_loop.chat_completion",
        fake_chat_completion,
    )

    output, history, *_ = await agent_loop(
        LLMProfile(model="test-model"),
        "system prompt",
        [{"role": "user", "content": "等待后台任务"}],
        [],
        max_turns=1,
        event_handler=recorder,
        session_id="session-1",
        loop_name="worker-6",
        bg_manager=bg_manager,
    )

    await bg_manager.stop(long_tid)

    assert output == "第2轮"
    assert calls == 2
    assert any(
        msg.get("role") == "user" and "以下后台任务已完成" in msg.get("content", "")
        for msg in history
    )
    completed_events = [
        event for event in recorder.events if event.type == "bg:tasks_completed"
    ]
    assert len(completed_events) == 1
    assert completed_events[0].payload["loop_name"] == "worker-6"
