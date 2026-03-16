"""Tests for task dependency tracking."""

from blade_agent.core.executor.tasks import Task, TaskStatus, TaskTracker


def test_parse_simple_plan():
    """Parse a simple flat plan into tasks."""
    plan_md = """\
# Launch product v3.0

1. Market research [[受众分群]]
2. Pricing strategy [[定价方案]]
3. Sales enablement [[销售赋能]]
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 3
    assert tasks[0].id == "task-1"
    assert tasks[0].goal == "Market research"
    assert tasks[0].skills == ["受众分群"]
    assert tasks[0].depends_on == []

    assert tasks[1].id == "task-2"
    assert tasks[1].depends_on == ["task-1"]

    assert tasks[2].id == "task-3"
    assert tasks[2].depends_on == ["task-2"]


def test_parse_nested_plan():
    """Parse a nested plan with groups."""
    plan_md = """\
# Complex launch

1. Phase 1: Research
1.1. Audience analysis [[受众分群]]
1.2. Competitor analysis [[竞品分析]]
2. Phase 2: Strategy [[定价方案]]
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 4
    # Phase 1 has no deps
    assert tasks[0].depends_on == []
    # Audience depends on Phase 1
    assert tasks[1].depends_on == ["task-1"]
    # Competitor depends on Audience (sequential siblings)
    assert tasks[2].depends_on == ["task-2"]
    # Phase 2 depends on Phase 1 (top-level sequential)
    assert tasks[3].depends_on == ["task-1"]


def test_parse_nested_plan_resets_siblings_per_parent():
    """First child under a new parent depends on that parent, not the prior branch."""
    plan_md = """\
# Cross-branch dependencies

1. Phase 1
1.1. Step A
2. Phase 2
2.1. Step B
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 4
    assert tasks[1].depends_on == ["task-1"]
    assert tasks[2].depends_on == ["task-1"]
    assert tasks[3].depends_on == ["task-3"]


def test_parse_plan_ignores_following_numbered_sections():
    """Only the first numbered plan block is parsed into tasks."""
    plan_md = """\
# Plan

## 执行清单

1. 开通账号 [[账号开通]]
2. 配置环境 [[IT环境]]

## 验证方案

1. 验证账号登录
2. 验证代码仓库权限
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 2
    assert [task.goal for task in tasks] == ["开通账号", "配置环境"]


def test_parse_plan_fenced_block_with_two_numbered_sections():
    """Inside a fenced code block, only the first numbered segment is parsed."""
    plan_md = """\
```markdown
1. 开通账号 [[账号开通]]
2. 配置环境 [[IT环境]]

## 验证方案

1. 验证账号登录
2. 验证代码仓库权限
```
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 2
    assert [task.goal for task in tasks] == ["开通账号", "配置环境"]


def test_ready_tasks():
    """Ready tasks are those with all dependencies done."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A
2. Step B
3. Step C
""")
    ready = tracker.ready_tasks()
    assert len(ready) == 1
    assert ready[0].id == "task-1"

    tracker.update_status("task-1", TaskStatus.DONE)
    ready = tracker.ready_tasks()
    assert len(ready) == 1
    assert ready[0].id == "task-2"


def test_is_complete():
    """Plan is complete when all tasks are done/failed/skipped."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A
2. Step B
""")
    assert not tracker.is_complete()

    tracker.update_status("task-1", TaskStatus.DONE)
    assert not tracker.is_complete()

    tracker.update_status("task-2", TaskStatus.SKIPPED)
    assert tracker.is_complete()


def test_format_status():
    """Status format contains task IDs and status icons."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A [[SkillA]]
2. Step B
""")
    tracker.update_status("task-1", TaskStatus.IN_PROGRESS)

    status = tracker.format_status()
    assert "- [>] task-1" in status
    assert "- [ ] task-2" in status
    assert "[[SkillA]]" in status
    # task-2 is blocked by task-1 (which is in_progress, not done)
    assert "(blocked by task-1)" in status


def test_reminder_interval():
    """Reminder is returned after N turns without check."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A
""")
    # First 2 turns: no reminder
    assert tracker.tick_turn() is None
    assert tracker.tick_turn() is None
    # 3rd turn: reminder (Claude Code style nag)
    reminder = tracker.tick_turn()
    assert reminder is not None
    assert "<system-reminder>" in reminder
    assert "TaskUpdate" in reminder
    assert "0/1 done" in reminder
    # Counter resets
    assert tracker.tick_turn() is None


def test_reminder_resets_on_update():
    """Calling TaskUpdate resets the reminder counter."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A
2. Step B
""")
    tracker.tick_turn()
    tracker.tick_turn()
    # Update task resets counter
    tracker.update_status("task-1", TaskStatus.IN_PROGRESS)
    # Should need another 3 turns before next reminder
    assert tracker.tick_turn() is None
    assert tracker.tick_turn() is None
    reminder = tracker.tick_turn()
    assert reminder is not None
    assert "in progress" in reminder.lower()
    assert "task-1" in reminder


def test_to_dict():
    """Tasks can be serialized to dict."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A [[SkillA]]
""")
    data = tracker.to_dict()
    assert len(data) == 1
    assert data[0]["id"] == "task-1"
    assert data[0]["skills"] == ["SkillA"]
    assert data[0]["status"] == "pending"


def test_next_id_auto_increment():
    """System-generated IDs auto-increment."""
    tracker = TaskTracker()
    assert tracker.next_id() == "task-1"
    assert tracker.next_id() == "task-2"


def test_next_id_after_load():
    """next_id continues from where load_from_plan_markdown left off."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A
2. Step B
3. Step C
""")
    # 3 tasks loaded, next_id should be task-4
    assert tracker.next_id() == "task-4"


def test_replace_tasks_preserves_status():
    """replace_tasks keeps status of existing tasks."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

1. Step A
2. Step B
""")
    tracker.update_status("task-1", TaskStatus.DONE, result_summary="completed A")

    # Replace with new list that includes task-1
    new_tasks = [
        Task(id="task-1", goal="Step A updated", skills=[]),
        Task(id="", goal="Step C (new)", skills=["skill-c"]),
    ]
    tracker.replace_tasks(new_tasks)

    tasks = tracker.tasks
    assert len(tasks) == 2
    # task-1 preserves done status
    assert tasks[0].id == "task-1"
    assert tasks[0].goal == "Step A updated"
    assert tasks[0].status == TaskStatus.DONE
    assert tasks[0].result_summary == "completed A"
    # New task gets system ID
    assert tasks[1].id == "task-3"  # task-1,2 used by load, next is 3
    assert tasks[1].goal == "Step C (new)"
    assert tasks[1].status == TaskStatus.PENDING


# ---------------------------------------------------------------------------
# Robust parsing: format variant tests
# ---------------------------------------------------------------------------


def test_parse_numbering_without_trailing_dot():
    """Numbered items without a trailing dot are accepted (e.g. '1.1.1 text')."""
    plan_md = """\
1 Phase 1
1.1 Step A [[SkillA]]
1.1.1 Sub-step 1
1.1.2 Sub-step 2
2 Phase 2 [[SkillB]]
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 5
    assert tasks[0].goal == "Phase 1"
    assert tasks[1].goal == "Step A"
    assert tasks[1].skills == ["SkillA"]
    assert tasks[2].goal == "Sub-step 1"
    assert tasks[2].depends_on == ["task-2"]  # first child depends on parent
    assert tasks[3].goal == "Sub-step 2"
    assert tasks[3].depends_on == ["task-3"]  # sibling dependency
    assert tasks[4].goal == "Phase 2"
    assert tasks[4].skills == ["SkillB"]


def test_parse_mixed_trailing_dot():
    """Mix of items with and without trailing dots."""
    plan_md = """\
1. Phase 1
1.1 Step A
1.2. Step B
2 Phase 2
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 4
    assert [t.goal for t in tasks] == ["Phase 1", "Step A", "Step B", "Phase 2"]


def test_parse_leading_whitespace():
    """Lines with leading whitespace are still parsed."""
    plan_md = """\
  1. Phase 1
    1.1. Step A
      1.1.1. Sub-step
  2. Phase 2
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 4
    assert [t.goal for t in tasks] == ["Phase 1", "Step A", "Sub-step", "Phase 2"]


def test_parse_numbered_items_across_headings():
    """Numbered items separated by Markdown headings are collected into one list."""
    plan_md = """\
## 第一阶段

1. 态势获取 [[战场态势获取]]
1.1. 地形分析 [[地形分析]]

## 第二阶段

2. 方案拟制 [[方案拟制]]
2.1. 兵力编组
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 4
    assert tasks[0].goal == "态势获取"
    assert tasks[0].skills == ["战场态势获取"]
    assert tasks[2].goal == "方案拟制"
    assert tasks[2].skills == ["方案拟制"]
    assert tasks[3].goal == "兵力编组"
    assert tasks[3].depends_on == ["task-3"]


def test_parse_numbered_items_across_horizontal_rules():
    """Horizontal rules between numbered items don't truncate the list."""
    plan_md = """\
1. Step A

---

2. Step B

---

3. Step C
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 3
    assert [t.goal for t in tasks] == ["Step A", "Step B", "Step C"]


def test_parse_stops_at_numbering_reset_not_headings():
    """Numbering reset (new '1.' after higher numbers) still stops, headings don't."""
    plan_md = """\
## 执行计划

1. First task
2. Second task

## 验证清单

1. Check A
2. Check B
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 2
    assert [t.goal for t in tasks] == ["First task", "Second task"]


def test_parse_with_bullet_points_and_descriptions():
    """Bullet points and description paragraphs between items are skipped."""
    plan_md = """\
1. Phase 1 [[Skill1]]

**执行内容**:
- 获取战场信息
- 分析地形数据

1.1. Sub-step A

Some description paragraph.

1.2. Sub-step B
2. Phase 2
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 4
    assert [t.goal for t in tasks] == ["Phase 1", "Sub-step A", "Sub-step B", "Phase 2"]


def test_parse_tmp_md_full_document():
    """Integration test: parse the full military planning document (tmp.md style)."""
    # Simulates the structure from the user's tmp.md document
    plan_md = """\
# 攻占岛屿作战筹划计划

## 项目概览

**流程架构**: 五个顺序步骤
1. 第一步：领会上级作战意图（态势获取与分析）
2. 第二步：制定作战方案（方案拟制）
3. 第三步：下定决心（推演评估与决心）
4. 第四步：计划拟制（计划制定）
5. 第五步：临机调整（执行监控）

---

## 第一步：领会上级作战意图

### 1.1 战场态势全面获取 [[战场态势获取]]

**执行内容**:
1.1.1 调用战场全局概览获取 [[战场全局概览获取]]
1.1.2 调用部队位置信息获取 [[部队位置信息获取]]

### 1.2 作战地形专项分析 [[地形分析]]

1.2.1 查询地形基础数据
1.2.2 识别关键地形要素

## 第二步：制定作战方案

### 2.1 作战方案框架设计

2.1.1 定义阶段目标
2.1.2 选择作战样式
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    goals = [t.goal for t in tasks]
    # All numbered items from both the overview AND the detailed sections
    assert "第一步：领会上级作战意图（态势获取与分析）" in goals
    assert "第二步：制定作战方案（方案拟制）" in goals
    assert "调用战场全局概览获取" in goals
    assert "调用部队位置信息获取" in goals
    assert "查询地形基础数据" in goals
    assert "定义阶段目标" in goals

    # 5 overview + 3 heading-numbered (1.1, 1.2, 2.1) + 6 sub-items = 14
    # ### 1.1 / ### 1.2 / ### 2.1 headings are now parsed as numbered items
    assert len(tasks) == 14

    # Skill extraction works on items and heading-numbered items
    skill_tasks = [t for t in tasks if t.skills]
    skill_names = {s for t in skill_tasks for s in t.skills}
    assert "战场全局概览获取" in skill_names
    assert "部队位置信息获取" in skill_names
    # Skills from heading-numbered items (### 1.1 text [[skill]])
    assert "战场态势获取" in skill_names
    assert "地形分析" in skill_names


def test_parse_heading_numbered_items():
    """Heading lines like '### 1.1 text [[skill]]' are parsed as numbered items."""
    plan_md = """\
## 第一阶段

### 1.1 战场态势获取 [[战场态势获取]]
1.1.1 收集地理信息
1.1.2 获取气象数据

### 1.2 任务分析 [[任务分析]]
1.2.1 解析作战意图

## 第二阶段

### 2.1 方案拟制
2.1.1 定义阶段目标
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    goals = [t.goal for t in tasks]
    # Heading-numbered items are parsed
    assert "战场态势获取" in goals
    assert "任务分析" in goals
    assert "方案拟制" in goals

    # Total: 3 heading-numbered + 4 sub-items = 7
    assert len(tasks) == 7

    # 1.1.1 should depend on parent 1.1 (now parsed from heading)
    task_1_1_1 = next(t for t in tasks if t.goal == "收集地理信息")
    task_1_1 = next(t for t in tasks if t.goal == "战场态势获取")
    assert task_1_1_1.depends_on == [task_1_1.id]

    # Skills from headings are extracted
    assert task_1_1.skills == ["战场态势获取"]
    task_1_2 = next(t for t in tasks if t.goal == "任务分析")
    assert task_1_2.skills == ["任务分析"]


def test_parse_heading_single_level_not_matched():
    """Top-level heading numbers like '## 1. 目标' are NOT parsed as task items."""
    plan_md = """\
## 1. 目标概述
## 2. 执行步骤

2.1 实施任务 [[任务执行]]
2.1.1 收集数据
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    goals = [t.goal for t in tasks]
    # Headings with single-level numbers must NOT become tasks
    assert "目标概述" not in goals
    assert "执行步骤" not in goals
    # Multi-level heading "2.1" IS parsed
    assert "实施任务" in goals
    assert len(tasks) == 2


def test_parse_heading_atx_closing_stripped():
    """ATX closing markers like '### 1.1 text ###' are stripped from goal."""
    plan_md = """\
### 1.1 战场态势获取 [[战场态势获取]] ###
1.1.1 收集信息
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    task_1_1 = next(t for t in tasks if t.skills == ["战场态势获取"])
    assert "###" not in task_1_1.goal
    assert task_1_1.goal == "战场态势获取"


def test_parse_orphan_nested_items_depend_on_nearest_ancestor():
    """Orphan nested items (missing direct parent) depend on the nearest existing ancestor."""
    plan_md = """\
1. Phase 1
2. Phase 2

## Details

1.1.1 Sub-step A
1.1.2 Sub-step B
2.1.1 Sub-step C
"""
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_markdown(plan_md)

    assert len(tasks) == 5
    # 1.1.1 has no parent "1.1", should depend on ancestor "1" (task-1)
    assert tasks[2].goal == "Sub-step A"
    assert tasks[2].depends_on == ["task-1"]
    # 1.1.2 is sibling of 1.1.1 under same parent prefix "1.1"
    assert tasks[3].goal == "Sub-step B"
    assert tasks[3].depends_on == ["task-3"]
    # 2.1.1 has no parent "2.1", should depend on ancestor "2" (task-2)
    assert tasks[4].goal == "Sub-step C"
    assert tasks[4].depends_on == ["task-2"]


def test_format_plan_parse_feedback_success():
    """_format_plan_parse_feedback returns task summary on valid plan."""
    from blade_agent.core.executor.tools import _format_plan_parse_feedback

    plan = """\
1. Step A [[SkillA]]
1.1. Sub-step
2. Step B
"""
    feedback = _format_plan_parse_feedback(plan)
    assert "共识别 3 个任务步骤" in feedback
    assert "task-1: Step A [[SkillA]]" in feedback
    assert "task-2: Sub-step" in feedback


def test_format_plan_parse_feedback_empty():
    """_format_plan_parse_feedback returns warning when no tasks found."""
    from blade_agent.core.executor.tools import _format_plan_parse_feedback

    feedback = _format_plan_parse_feedback("This is not a plan.")
    assert "⚠" in feedback
    assert "未能从 PLAN.md 中解析出任何任务步骤" in feedback
