"""In-memory task state management with dependency tracking."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any

import yaml


def _check_no_circular_refs(data: Any, _seen: set[int] | None = None) -> None:
    """Detect circular references produced by YAML anchors/aliases."""
    if _seen is None:
        _seen = set()
    obj_id = id(data)
    if obj_id in _seen:
        raise ValueError("YAML 包含循环引用（anchor/alias），不允许")
    if isinstance(data, dict):
        _seen.add(obj_id)
        for v in data.values():
            _check_no_circular_refs(v, _seen)
        _seen.discard(obj_id)
    elif isinstance(data, list):
        _seen.add(obj_id)
        for item in data:
            _check_no_circular_refs(item, _seen)
        _seen.discard(obj_id)


class TaskStatus(str, Enum):
    PENDING = "pending"
    IN_PROGRESS = "in_progress"
    DONE = "done"
    FAILED = "failed"
    SKIPPED = "skipped"


@dataclass
class Task:
    id: str
    goal: str
    skills: list[str] = field(default_factory=list)
    depends_on: list[str] = field(default_factory=list)
    status: TaskStatus = TaskStatus.PENDING
    result_summary: str = ""
    number: str = ""

    def is_blocked(self, done_ids: set[str]) -> bool:
        return bool(self.depends_on) and not all(
            dep in done_ids for dep in self.depends_on
        )


def _validate_non_empty_string(
    value: Any, field_name: str, errors: list[str], prefix: str = ""
) -> str | None:
    path = f"{prefix}{field_name}"
    if not isinstance(value, str):
        errors.append(f"{path} 必须是非空字符串")
        return None
    stripped = value.strip()
    if not stripped:
        errors.append(f"{path} 不能为空")
        return None
    return stripped


def _validate_step_list(
    steps: Any, errors: list[str], prefix: str, require_non_empty: bool
) -> None:
    if not isinstance(steps, list):
        errors.append(f"{prefix} 必须是列表")
        return
    if require_non_empty and not steps:
        errors.append(f"{prefix} 不能为空")
        return

    for index, step in enumerate(steps, start=1):
        step_prefix = f"{prefix}[{index}]"
        if not isinstance(step, dict):
            errors.append(f"{step_prefix} 必须是对象")
            continue

        _validate_non_empty_string(
            step.get("label"), "label", errors, f"{step_prefix}."
        )

        skill = step.get("skill")
        if skill is not None:
            _validate_non_empty_string(skill, "skill", errors, f"{step_prefix}.")

        children = step.get("children")
        if "children" in step and not isinstance(children, list):
            errors.append(f"{step_prefix}.children 必须是列表")
            continue

        has_children = isinstance(children, list) and len(children) > 0
        if has_children and skill is None:
            errors.append(f"{step_prefix}.skill 为非叶子节点必填")
        if has_children:
            _validate_step_list(children, errors, f"{step_prefix}.children", False)


def _extract_execution_steps(
    data: dict[str, Any], plan_index: int = 0
) -> list[dict[str, Any]] | None:
    """Extract steps from plan data.

    For single-plan format (top-level ``steps``), ``plan_index`` is ignored.
    For multi-plan format (``plans`` list), ``plan_index`` selects which plan's
    steps to use (default 0 = first plan).
    """
    steps = data.get("steps")
    if isinstance(steps, list):
        return steps

    plans = data.get("plans")
    if not isinstance(plans, list):
        return None

    if 0 <= plan_index < len(plans):
        plan = plans[plan_index]
        if isinstance(plan, dict) and isinstance(plan.get("steps"), list):
            return plan["steps"]

    # Fallback: first plan with valid steps
    for plan in plans:
        if isinstance(plan, dict) and isinstance(plan.get("steps"), list):
            return plan["steps"]
    return None


def validate_plan_yaml(data: Any) -> list[str]:
    """Validate parsed plan YAML data and return all error messages."""
    errors: list[str] = []

    if not isinstance(data, dict):
        return ["顶层结构必须是对象"]

    _validate_non_empty_string(data.get("title"), "title", errors)
    _validate_non_empty_string(data.get("objective"), "objective", errors)

    if "steps" in data:
        _validate_step_list(data.get("steps"), errors, "steps", True)
    if "plans" in data:
        plans = data.get("plans")
        if not isinstance(plans, list):
            errors.append("plans 必须是列表")
        elif not plans:
            errors.append("plans 不能为空")
        else:
            for index, plan in enumerate(plans, start=1):
                plan_prefix = f"plans[{index}]"
                if not isinstance(plan, dict):
                    errors.append(f"{plan_prefix} 必须是对象")
                    continue

                _validate_non_empty_string(
                    plan.get("name"), "name", errors, f"{plan_prefix}."
                )
                _validate_non_empty_string(
                    plan.get("description"), "description", errors, f"{plan_prefix}."
                )

                if "steps" not in plan:
                    errors.append(f"{plan_prefix}.steps 为必填字段")
                else:
                    _validate_step_list(
                        plan.get("steps"), errors, f"{plan_prefix}.steps", True
                    )

    if "steps" not in data and "plans" not in data:
        errors.append("steps 或 plans 至少需要一个")

    if "notes" in data:
        notes = data.get("notes")
        if not isinstance(notes, list):
            errors.append("notes 必须是字符串列表")
        else:
            for index, note in enumerate(notes, start=1):
                _validate_non_empty_string(note, "", errors, f"notes[{index}]")

    return errors


class TaskTracker:
    """Manages task state for a single plan execution."""

    def __init__(self) -> None:
        self._tasks: dict[str, Task] = {}
        self._turns_since_check: int = 0
        self._reminder_interval: int = 3
        self._next_id_counter: int = 0

    def next_id(self) -> str:
        """Generate the next system-assigned task ID (auto-increment)."""
        self._next_id_counter += 1
        return f"task-{self._next_id_counter}"

    @property
    def tasks(self) -> list[Task]:
        return list(self._tasks.values())

    def load_from_plan_yaml(self, yaml_str: str, *, plan_index: int = 0) -> list[Task]:
        """Parse plan YAML into structured tasks with derived dependencies.

        *plan_index* selects which plan variant to use when the YAML contains a
        ``plans`` list (default 0 = first plan).
        """
        try:
            data = yaml.safe_load(yaml_str)
        except yaml.YAMLError as exc:
            raise ValueError(f"YAML 语法错误: {exc}") from exc

        _check_no_circular_refs(data)

        errors = validate_plan_yaml(data)
        if errors:
            raise ValueError("；".join(errors))

        assert isinstance(data, dict)
        steps = _extract_execution_steps(data, plan_index)
        if steps is None:
            raise ValueError("未找到可执行的 steps")

        self._tasks.clear()
        task_count = 0

        def walk(
            items: list[dict[str, Any]],
            parent_task_id: str | None = None,
            prefix: str = "",
        ) -> None:
            nonlocal task_count
            previous_sibling_id: str | None = None

            for index, step in enumerate(items, start=1):
                number = f"{prefix}.{index}" if prefix else str(index)
                label = str(step["label"]).strip()
                skill = step.get("skill")
                depends_on: list[str] = []
                if previous_sibling_id:
                    depends_on.append(previous_sibling_id)
                elif parent_task_id:
                    depends_on.append(parent_task_id)

                task_count += 1
                task_id = f"task-{task_count}"
                task = Task(
                    id=task_id,
                    goal=label,
                    skills=[str(skill).strip()] if isinstance(skill, str) else [],
                    depends_on=depends_on,
                    number=number,
                )
                self._tasks[task_id] = task

                children = step.get("children")
                if isinstance(children, list) and children:
                    walk(children, parent_task_id=task_id, prefix=number)

                previous_sibling_id = task_id

        walk(steps)
        self._next_id_counter = max(self._next_id_counter, task_count)
        return self.tasks

    def replace_tasks(self, tasks: list[Task]) -> None:
        """Replace all tasks with the given list (used by sync_plan_task).

        Preserves status of tasks that already exist (matched by ID).
        Assigns new IDs via next_id() for tasks without an ID.
        """
        new_tasks: dict[str, Task] = {}
        for t in tasks:
            if not t.id:
                t.id = self.next_id()
            existing = self._tasks.get(t.id)
            if existing:
                t.status = existing.status
                t.result_summary = existing.result_summary
            new_tasks[t.id] = t
        self._tasks = new_tasks
        self._turns_since_check = 0

    def reset_reminder(self) -> None:
        """Reset the turn reminder counter (e.g. after explicit TaskList)."""
        self._turns_since_check = 0

    def get(self, task_id: str) -> Task | None:
        return self._tasks.get(task_id)

    def create_task(self, goal: str, description: str = "") -> Task:
        """Create a new task with a system-generated ID."""
        tid = self.next_id()
        task = Task(id=tid, goal=goal, result_summary=description)
        self._tasks[tid] = task
        self._turns_since_check = 0
        return task

    def update_status(
        self, task_id: str, status: TaskStatus, result_summary: str = ""
    ) -> str:
        task = self._tasks.get(task_id)
        if not task:
            available = ", ".join(self._tasks.keys()) or "(empty)"
            return f"错误: 任务 '{task_id}' 不存在。可用任务: {available}"
        task.status = status
        if result_summary:
            task.result_summary = result_summary
        self._turns_since_check = 0
        return f"Task '{task_id}' updated to {status.value}"

    def ready_tasks(self) -> list[Task]:
        done_ids = {
            t.id
            for t in self._tasks.values()
            if t.status in (TaskStatus.DONE, TaskStatus.SKIPPED)
        }
        return [
            t
            for t in self._tasks.values()
            if t.status == TaskStatus.PENDING and not t.is_blocked(done_ids)
        ]

    def is_complete(self) -> bool:
        return all(
            t.status in (TaskStatus.DONE, TaskStatus.FAILED, TaskStatus.SKIPPED)
            for t in self._tasks.values()
        )

    def format_status(self) -> str:
        """Format task status as markdown-style todo list."""
        if not self._tasks:
            return ""

        done_ids = {
            t.id
            for t in self._tasks.values()
            if t.status in (TaskStatus.DONE, TaskStatus.SKIPPED)
        }

        status_icons = {
            TaskStatus.PENDING: "[ ]",
            TaskStatus.IN_PROGRESS: "[>]",
            TaskStatus.DONE: "[x]",
            TaskStatus.FAILED: "[!]",
            TaskStatus.SKIPPED: "[-]",
        }

        lines: list[str] = []
        for t in self._tasks.values():
            icon = status_icons[t.status]
            skills_str = f" [[{']], [['.join(t.skills)}]]" if t.skills else ""
            blockers = (
                [d for d in t.depends_on if d not in done_ids] if t.depends_on else []
            )
            block_str = f" (blocked by {', '.join(blockers)})" if blockers else ""
            lines.append(f"- {icon} {t.id}: {t.goal}{skills_str}{block_str}")
        return "\n".join(lines)

    def tick_turn(self) -> str | None:
        """Called each turn. Returns reminder text if interval exceeded, else None."""
        if not self._tasks:
            return None
        self._turns_since_check += 1
        if self._turns_since_check >= self._reminder_interval:
            self._turns_since_check = 0
            pending = [
                t for t in self._tasks.values() if t.status == TaskStatus.PENDING
            ]
            in_progress = [
                t for t in self._tasks.values() if t.status == TaskStatus.IN_PROGRESS
            ]
            done = [t for t in self._tasks.values() if t.status == TaskStatus.DONE]
            total = len(self._tasks)

            lines = [
                "<system-reminder>",
                f"You have not used TaskUpdate or TaskList for {self._reminder_interval} turns. "
                f"Progress: {len(done)}/{total} done, {len(in_progress)} in progress, {len(pending)} pending.",
            ]
            if in_progress:
                lines.append(
                    "In-progress tasks: "
                    + ", ".join(f"{t.id} ({t.goal})" for t in in_progress)
                )
            if not in_progress and pending:
                ready = self.ready_tasks()
                if ready:
                    lines.append(
                        "Ready to start: "
                        + ", ".join(f"{t.id} ({t.goal})" for t in ready)
                    )
            lines.append(
                "Please call TaskUpdate to mark completed tasks as done "
                "and set the next task to in_progress, or call TaskList to review."
            )
            lines.append("</system-reminder>")
            return "\n".join(lines)
        return None

    def to_dict(self) -> list[dict]:
        """Serialize tasks for JSON output."""
        return [
            {
                "id": t.id,
                "goal": t.goal,
                "skills": t.skills,
                "depends_on": t.depends_on,
                "status": t.status.value,
                "result_summary": t.result_summary,
                "number": t.number,
            }
            for t in self._tasks.values()
        ]
