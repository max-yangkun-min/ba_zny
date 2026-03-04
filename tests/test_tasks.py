"""Tests for task dependency tracking."""

from blade_agent.core.executor.tasks import Task, TaskStatus, TaskTracker


def test_parse_simple_plan():
    """Parse a simple flat plan into tasks."""
    plan_md = """\
# Launch product v3.0

- [ ] Market research [[受众分群]]
- [ ] Pricing strategy [[定价方案]]
- [ ] Sales enablement [[销售赋能]]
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

- [ ] Phase 1: Research
  - [ ] Audience analysis [[受众分群]]
  - [ ] Competitor analysis [[竞品分析]]
- [ ] Phase 2: Strategy [[定价方案]]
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


def test_ready_tasks():
    """Ready tasks are those with all dependencies done."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

- [ ] Step A
- [ ] Step B
- [ ] Step C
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

- [ ] Step A
- [ ] Step B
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

- [ ] Step A [[SkillA]]
- [ ] Step B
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

- [ ] Step A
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

- [ ] Step A
- [ ] Step B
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

- [ ] Step A [[SkillA]]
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

- [ ] Step A
- [ ] Step B
- [ ] Step C
""")
    # 3 tasks loaded, next_id should be task-4
    assert tracker.next_id() == "task-4"


def test_replace_tasks_preserves_status():
    """replace_tasks keeps status of existing tasks."""
    tracker = TaskTracker()
    tracker.load_from_plan_markdown("""\
# Test

- [ ] Step A
- [ ] Step B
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
