"""Tests for YAML-based task dependency tracking."""

import pytest

from blade_agent.core.executor.tasks import (
    Task,
    TaskStatus,
    TaskTracker,
    validate_plan_yaml,
)

PLAN_YAML = """\
title: Launch product v3.0
objective: Complete research and rollout planning
steps:
  - label: Market research
    skill: 受众分群
    children:
      - label: Interview target users
      - label: Summarize research findings
  - label: Sales enablement
    skill: 销售赋能
    children:
      - label: Prepare battlecards
notes:
  - Keep pricing aligned with enterprise segment
"""


def test_validate_plan_yaml_accepts_valid_tree():
    data = {
        "title": "Valid plan",
        "objective": "Ship feature",
        "steps": [
            {
                "label": "Phase 1",
                "skill": "SkillA",
                "children": [{"label": "Leaf step"}],
            }
        ],
        "notes": ["Note 1"],
    }

    assert validate_plan_yaml(data) == []


def test_validate_plan_yaml_allows_empty_children_for_leaf():
    data = {
        "title": "Leaf plan",
        "objective": "Run one leaf step",
        "steps": [{"label": "Leaf step", "children": []}],
    }

    assert validate_plan_yaml(data) == []


def test_validate_plan_yaml_accepts_dual_plan_format():
    data = {
        "title": "Dual plan",
        "objective": "Compare alternatives",
        "plans": [
            {
                "name": "方案 A",
                "description": "技能驱动",
                "steps": [{"label": "Step A"}],
            },
            {
                "name": "方案 B",
                "description": "自主规划",
                "steps": [{"label": "Step B"}],
            },
        ],
    }

    assert validate_plan_yaml(data) == []


@pytest.mark.parametrize(
    ("data", "expected"),
    [
        ({}, "title"),
        (
            {"title": "Plan", "objective": "Goal", "steps": []},
            "steps 不能为空",
        ),
        (
            {
                "title": "Plan",
                "objective": "Goal",
                "steps": [{"label": "Phase", "children": [{"label": "Leaf"}]}],
            },
            ".skill 为非叶子节点必填",
        ),
        (
            {
                "title": "Plan",
                "objective": "Goal",
                "steps": [{"label": "Phase", "skill": "   "}],
            },
            "skill 不能为空",
        ),
        (
            {"title": "Plan", "objective": "Goal", "steps": [True]},
            "必须是对象",
        ),
        (
            {
                "title": "Plan",
                "objective": "Goal",
                "steps": [{"label": "Leaf"}],
                "notes": "bad",
            },
            "notes 必须是字符串列表",
        ),
    ],
)
def test_validate_plan_yaml_rejects_invalid_shapes(data, expected):
    errors = validate_plan_yaml(data)
    assert any(expected in error for error in errors)


def test_load_from_plan_yaml_parses_nested_dependencies():
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_yaml(PLAN_YAML)

    assert len(tasks) == 5

    assert tasks[0].id == "task-1"
    assert tasks[0].goal == "Market research"
    assert tasks[0].skills == ["受众分群"]
    assert tasks[0].depends_on == []
    assert tasks[0].number == "1"

    assert tasks[1].goal == "Interview target users"
    assert tasks[1].depends_on == ["task-1"]
    assert tasks[1].number == "1.1"

    assert tasks[2].goal == "Summarize research findings"
    assert tasks[2].depends_on == ["task-2"]
    assert tasks[2].number == "1.2"

    assert tasks[3].goal == "Sales enablement"
    assert tasks[3].depends_on == ["task-1"]
    assert tasks[3].number == "2"

    assert tasks[4].goal == "Prepare battlecards"
    assert tasks[4].depends_on == ["task-4"]
    assert tasks[4].number == "2.1"


def test_load_from_plan_yaml_supports_dual_plan_format():
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_yaml(
        """\
title: Dual plan
objective: Compare alternatives
plans:
  - name: 方案 A
    description: 技能驱动
    steps:
      - label: Step A1
      - label: Step A2
  - name: 方案 B
    description: 自主规划
    steps:
      - label: Step B1
"""
    )

    assert [task.goal for task in tasks] == ["Step A1", "Step A2"]
    assert tasks[1].depends_on == ["task-1"]


def test_load_from_plan_yaml_raises_on_yaml_syntax_error():
    tracker = TaskTracker()

    with pytest.raises(ValueError, match="YAML 语法错误"):
        tracker.load_from_plan_yaml("title: bad: yaml")


def test_load_from_plan_yaml_raises_on_schema_error():
    tracker = TaskTracker()

    with pytest.raises(ValueError, match="steps 不能为空"):
        tracker.load_from_plan_yaml(
            """\
title: Empty plan
objective: Missing work
steps: []
"""
        )


def test_ready_tasks():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Ready tasks
objective: Verify dependencies
steps:
  - label: Step A
  - label: Step B
  - label: Step C
"""
    )

    ready = tracker.ready_tasks()
    assert [task.id for task in ready] == ["task-1"]

    tracker.update_status("task-1", TaskStatus.DONE)
    ready = tracker.ready_tasks()
    assert [task.id for task in ready] == ["task-2"]


def test_is_complete():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Completion
objective: Complete all work
steps:
  - label: Step A
  - label: Step B
"""
    )

    assert not tracker.is_complete()
    tracker.update_status("task-1", TaskStatus.DONE)
    assert not tracker.is_complete()
    tracker.update_status("task-2", TaskStatus.SKIPPED)
    assert tracker.is_complete()


def test_format_status():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Formatting
objective: Render status
steps:
  - label: Step A
    skill: SkillA
    children:
      - label: Step B
"""
    )
    tracker.update_status("task-1", TaskStatus.IN_PROGRESS)

    status = tracker.format_status()
    assert "- [>] task-1" in status
    assert "- [ ] task-2" in status
    assert "[[SkillA]]" in status
    assert "(blocked by task-1)" in status


def test_reminder_interval():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Reminder
objective: Test nag
steps:
  - label: Step A
"""
    )

    assert tracker.tick_turn() is None
    assert tracker.tick_turn() is None
    reminder = tracker.tick_turn()
    assert reminder is not None
    assert "<system-reminder>" in reminder
    assert "TaskUpdate" in reminder
    assert "0/1 done" in reminder
    assert tracker.tick_turn() is None


def test_reminder_resets_on_update():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Reminder reset
objective: Reset nag counter
steps:
  - label: Step A
  - label: Step B
"""
    )

    tracker.tick_turn()
    tracker.tick_turn()
    tracker.update_status("task-1", TaskStatus.IN_PROGRESS)
    assert tracker.tick_turn() is None
    assert tracker.tick_turn() is None
    reminder = tracker.tick_turn()
    assert reminder is not None
    assert "task-1" in reminder


def test_to_dict():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: To dict
objective: Serialize tasks
steps:
  - label: Step A
    skill: SkillA
"""
    )

    data = tracker.to_dict()
    assert data == [
        {
            "id": "task-1",
            "goal": "Step A",
            "skills": ["SkillA"],
            "depends_on": [],
            "status": "pending",
            "result_summary": "",
            "number": "1",
        }
    ]


def test_next_id_auto_increment():
    tracker = TaskTracker()
    assert tracker.next_id() == "task-1"
    assert tracker.next_id() == "task-2"


def test_next_id_after_load():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Next id
objective: Verify next id
steps:
  - label: Step A
  - label: Step B
  - label: Step C
"""
    )

    assert tracker.next_id() == "task-4"


def test_replace_tasks_preserves_status():
    tracker = TaskTracker()
    tracker.load_from_plan_yaml(
        """\
title: Replace tasks
objective: Verify status preservation
steps:
  - label: Step A
  - label: Step B
"""
    )
    tracker.update_status("task-1", TaskStatus.DONE, result_summary="completed A")

    new_tasks = [
        Task(id="task-1", goal="Step A updated", skills=[]),
        Task(id="", goal="Step C (new)", skills=["skill-c"]),
    ]
    tracker.replace_tasks(new_tasks)

    tasks = tracker.tasks
    assert len(tasks) == 2
    assert tasks[0].id == "task-1"
    assert tasks[0].goal == "Step A updated"
    assert tasks[0].status == TaskStatus.DONE
    assert tasks[0].result_summary == "completed A"
    assert tasks[1].id == "task-3"
    assert tasks[1].goal == "Step C (new)"
    assert tasks[1].status == TaskStatus.PENDING


def test_format_plan_parse_feedback_success():
    from blade_agent.core.executor.tools import _format_plan_parse_feedback

    feedback = _format_plan_parse_feedback(PLAN_YAML)
    assert "共识别 5 个任务步骤" in feedback
    assert "task-1: Market research [[受众分群]]" in feedback
    assert "task-5: Prepare battlecards" in feedback


def test_format_plan_parse_feedback_invalid():
    from blade_agent.core.executor.tools import _format_plan_parse_feedback

    feedback = _format_plan_parse_feedback(
        """\
title: Invalid
objective: Broken
steps: []
"""
    )
    assert "⚠" in feedback
    assert "PLAN.yaml 校验失败" in feedback
