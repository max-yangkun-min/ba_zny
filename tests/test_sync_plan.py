"""Tests for sync_plan_task tool."""

import json
from unittest.mock import AsyncMock, patch

import pytest

from blade_agent.core.config import LLMProfile
from blade_agent.core.executor.tasks import TaskStatus, TaskTracker
from blade_agent.core.executor.tools import make_sync_plan_tool

_MOCK_PROFILE = LLMProfile(model="test-model")

EXISTING_PLAN = """\
title: Existing plan
objective: Maintain onboarding tasks
steps:
  - label: 开通账号
    skill: 账号开通
    children:
      - label: 创建统一认证账号
  - label: 配置环境
    skill: IT环境
    children:
      - label: 配置开发工具
"""


@pytest.fixture
def tracker():
    t = TaskTracker()
    t.load_from_plan_yaml(EXISTING_PLAN)
    t.update_status("task-1", TaskStatus.DONE, result_summary="账号已开通")
    return t


@pytest.fixture
def sandbox(tmp_path):
    return tmp_path


def _mock_tool_call(match_result: dict) -> AsyncMock:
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
    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    result = await impl({}, [])
    assert "未找到计划文件" in result


@pytest.mark.asyncio
async def test_sync_plan_merge(tracker, sandbox):
    plan = """\
title: Updated plan
objective: Add software installation
steps:
  - label: 开通账号
    skill: 账号开通
    children:
      - label: 创建统一认证账号
  - label: 配置环境
    skill: IT环境
    children:
      - label: 配置开发工具
  - label: 安装软件
"""
    (sandbox / "PLAN.yaml").write_text(plan)

    match_result = {
        "plan_matches": [
            {"step_index": 0, "matched_task_id": "task-1"},
            {"step_index": 1, "matched_task_id": "task-2"},
            {"step_index": 2, "matched_task_id": "task-3"},
            {"step_index": 3, "matched_task_id": "task-4"},
            {"step_index": 4, "matched_task_id": ""},
        ],
        "kept_task_ids": [],
    }

    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    with patch(
        "blade_agent.core.executor.tools.chat_completion", _mock_tool_call(match_result)
    ):
        result = await impl({}, [])

    assert "5 个任务" in result
    tasks = tracker.tasks
    assert len(tasks) == 5

    assert tasks[0].id == "task-1"
    assert tasks[0].status == TaskStatus.DONE
    assert tasks[0].depends_on == []

    assert tasks[1].id == "task-2"
    assert tasks[1].depends_on == ["task-1"]

    assert tasks[2].id == "task-3"
    assert tasks[2].status == TaskStatus.PENDING
    assert tasks[2].depends_on == ["task-1"]

    assert tasks[3].id == "task-4"
    assert tasks[3].depends_on == ["task-3"]

    assert tasks[4].id == "task-5"
    assert tasks[4].goal == "安装软件"
    assert tasks[4].depends_on == ["task-3"]


@pytest.mark.asyncio
async def test_sync_plan_rejects_invalid_plan_yaml(tracker, sandbox):
    (sandbox / "PLAN.yaml").write_text(
        """\
title: Invalid
objective: Broken
steps:
  - label: Parent
    children:
      - label: Child
"""
    )

    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    result = await impl({}, [])

    assert "PLAN.yaml 解析失败" in result
    assert "skill" in result


@pytest.mark.asyncio
async def test_sync_plan_no_tool_call(tracker, sandbox):
    (sandbox / "PLAN.yaml").write_text(
        """\
title: Test plan
objective: No tool call
steps:
  - label: 测试步骤
"""
    )

    mock = AsyncMock(return_value={"role": "assistant", "content": "some text"})
    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    with patch("blade_agent.core.executor.tools.chat_completion", mock):
        result = await impl({}, [])

    assert "未返回匹配结果" in result


@pytest.mark.asyncio
async def test_sync_plan_dependencies_from_structure(tracker, sandbox):
    plan = """\
title: Sequential plan
objective: Verify dependencies
steps:
  - label: A
  - label: B
  - label: C
"""
    (sandbox / "PLAN.yaml").write_text(plan)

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
    assert tasks[0].depends_on == []
    assert tasks[1].depends_on == [tasks[0].id]
    assert tasks[2].depends_on == [tasks[1].id]


@pytest.mark.asyncio
async def test_sync_plan_keeps_unmatched_existing(tracker, sandbox):
    plan = """\
title: Partial refresh
objective: Keep old tasks
steps:
  - label: 全新步骤
"""
    (sandbox / "PLAN.yaml").write_text(plan)

    match_result = {
        "plan_matches": [
            {"step_index": 0, "matched_task_id": ""},
        ],
        "kept_task_ids": ["task-1", "task-3"],
    }

    _, impl = make_sync_plan_tool(tracker, _MOCK_PROFILE, sandbox)
    with patch(
        "blade_agent.core.executor.tools.chat_completion", _mock_tool_call(match_result)
    ):
        result = await impl({}, [])

    assert "3 个任务" in result
    tasks = tracker.tasks
    task_ids = {t.id for t in tasks}
    assert "task-1" in task_ids
    assert "task-3" in task_ids
    t1 = next(t for t in tasks if t.id == "task-1")
    assert t1.status == TaskStatus.DONE
