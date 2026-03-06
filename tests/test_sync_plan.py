"""Tests for sync_plan_task tool."""

import json
from unittest.mock import AsyncMock, patch

import pytest

from blade_agent.core.config import LLMProfile
from blade_agent.core.executor.tasks import TaskStatus, TaskTracker
from blade_agent.core.executor.tools import make_sync_plan_tool

_MOCK_PROFILE = LLMProfile(model="test-model")


@pytest.fixture
def tracker():
    t = TaskTracker()
    t.load_from_plan_markdown("""\
# Existing plan

- [ ] [开通账号] (skills/账号开通/SKILL.md)
- [ ] [配置环境] (skills/IT环境/SKILL.md)
""")
    t.update_status("task-1", TaskStatus.DONE, result_summary="账号已开通")
    return t


@pytest.fixture
def sandbox(tmp_path):
    return tmp_path


def _mock_tool_call(match_result: dict) -> AsyncMock:
    """Create a mock chat_completion that returns a function call response."""
    resp = {
        "role": "assistant",
        "content": "",
        "tool_calls": [
            {
                "id": "call_mock",
                "type": "function",
                "function": {
                    "name": "submit_match_result",
                    "arguments": json.dumps(match_result, ensure_ascii=False),
                },
            }
        ],
    }
    return AsyncMock(return_value=resp)


@pytest.mark.asyncio
async def test_sync_plan_no_file(tracker, sandbox):
    """Returns error when PLAN.md doesn't exist."""
    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    result = await impl({}, [])
    assert "未找到计划文件" in result


@pytest.mark.asyncio
async def test_sync_plan_merge(tracker, sandbox):
    """Merges plan with existing tasks, preserving done status and dependencies."""
    plan = """\
- [ ] [开通账号] (skills/账号开通/SKILL.md)
- [ ] [配置环境] (skills/IT环境/SKILL.md)
- [ ] [安装软件] (无)
"""
    (sandbox / "PLAN.md").write_text(plan)

    # LLM matches step 0 -> task-1, step 1 -> task-2, step 2 -> new
    match_result = {
        "plan_matches": [
            {"step_index": 0, "matched_task_id": "task-1"},
            {"step_index": 1, "matched_task_id": "task-2"},
            {"step_index": 2, "matched_task_id": ""},
        ],
        "kept_task_ids": [],
    }

    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)

    with patch(
        "blade_agent.core.executor.tools.chat_completion", _mock_tool_call(match_result)
    ):
        result = await impl({}, [])

    assert "3 个任务" in result
    tasks = tracker.tasks
    assert len(tasks) == 3

    # task-1 preserves done status
    assert tasks[0].id == "task-1"
    assert tasks[0].status == TaskStatus.DONE
    assert tasks[0].depends_on == []

    # task-2 depends on task-1 (from plan structure)
    assert tasks[1].id == "task-2"
    assert tasks[1].status == TaskStatus.PENDING
    assert tasks[1].depends_on == ["task-1"]

    # New task gets system ID, depends on task-2 (from plan structure)
    assert tasks[2].id == "task-3"
    assert tasks[2].goal == "安装软件"
    assert tasks[2].depends_on == ["task-2"]


@pytest.mark.asyncio
async def test_sync_plan_no_tool_call(tracker, sandbox):
    """Returns error when LLM doesn't call the tool."""
    (sandbox / "PLAN.md").write_text("- [ ] [测试步骤] (无)")

    mock = AsyncMock(return_value={"role": "assistant", "content": "some text"})
    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    with patch("blade_agent.core.executor.tools.chat_completion", mock):
        result = await impl({}, [])

    assert "未返回匹配结果" in result


@pytest.mark.asyncio
async def test_sync_plan_dependencies_from_structure(tracker, sandbox):
    """Dependencies come from plan structure, not LLM."""
    plan = """\
- [ ] [A] (无)
- [ ] [B] (无)
- [ ] [C] (无)
"""
    (sandbox / "PLAN.md").write_text(plan)

    # LLM says all are new
    match_result = {
        "plan_matches": [
            {"step_index": 0, "matched_task_id": ""},
            {"step_index": 1, "matched_task_id": ""},
            {"step_index": 2, "matched_task_id": ""},
        ],
        "kept_task_ids": [],
    }

    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    with patch(
        "blade_agent.core.executor.tools.chat_completion", _mock_tool_call(match_result)
    ):
        await impl({}, [])

    tasks = tracker.tasks
    assert len(tasks) == 3
    # Sequential dependencies from plan structure
    assert tasks[0].depends_on == []
    assert tasks[1].depends_on == [tasks[0].id]
    assert tasks[2].depends_on == [tasks[1].id]


@pytest.mark.asyncio
async def test_sync_plan_keeps_unmatched_existing(tracker, sandbox):
    """Existing tasks not in plan are kept if LLM says so."""
    plan = """\
- [ ] [全新步骤] (无)
"""
    (sandbox / "PLAN.md").write_text(plan)

    # LLM: new step, keep task-1 (done) and task-2
    match_result = {
        "plan_matches": [
            {"step_index": 0, "matched_task_id": ""},
        ],
        "kept_task_ids": ["task-1", "task-2"],
    }

    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    with patch(
        "blade_agent.core.executor.tools.chat_completion", _mock_tool_call(match_result)
    ):
        result = await impl({}, [])

    assert "3 个任务" in result
    tasks = tracker.tasks
    task_ids = {t.id for t in tasks}
    assert "task-1" in task_ids  # kept
    assert "task-2" in task_ids  # kept
    # task-1 preserves done status
    t1 = next(t for t in tasks if t.id == "task-1")
    assert t1.status == TaskStatus.DONE
