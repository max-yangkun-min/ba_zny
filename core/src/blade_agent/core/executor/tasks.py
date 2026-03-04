"""In-memory task state management with dependency tracking.

Tasks are parsed from the plan markdown and tracked throughout execution.
Status reminders are injected into tool results to keep the model on track.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum


def _extract_skill_name_from_path(skill_path: str) -> str:
    """Extract skill dir_name from a path like 'skills/IT环境开通/SKILL.md'.

    Returns the directory component (e.g. 'IT环境开通'), or the path as-is if
    it doesn't match the expected pattern.
    """
    # Handle paths like "skills/IT环境开通/SKILL.md" or "remote_skills_cache/slug/SKILL.md"
    parts = skill_path.replace("\\", "/").split("/")
    # Find the parent directory of the .md file
    if len(parts) >= 2:
        return parts[-2]
    return skill_path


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

    def is_blocked(self, done_ids: set[str]) -> bool:
        return bool(self.depends_on) and not all(dep in done_ids for dep in self.depends_on)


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

    def load_from_plan_markdown(self, plan_md: str) -> list[Task]:
        """Parse plan markdown into structured tasks with dependencies.

        Supports two formats:

        New format (from ReAct planner):
        - [ ] [步骤描述] (skills/IT环境开通/SKILL.md)
        - [ ] [确认员工信息] (无)

        Old format (legacy):
        - [ ] Step description [[SkillName]]
        - [ ] Group step
          - [ ] Substep [[SkillName]]
          - [ ] Another substep
        """
        self._tasks.clear()
        lines = plan_md.strip().split("\n")

        # Regex for new format: "- [ ] [description] (path_or_无)"
        new_fmt_re = re.compile(r'^(\s*)- \[ \] \[(.+?)\]\s*\((.+?)\)\s*$')
        # Regex for old format: "- [ ] description [[SkillName]]"
        old_fmt_re = re.compile(r'^(\s*)- \[ \] (.+)$')

        task_count = 0
        # Stack: (indent_level, task_id) for building dependencies
        parent_stack: list[tuple[int, str]] = []
        prev_at_level: dict[int, str] = {}  # last task_id at each indent level

        for line in lines:
            indent_str = ""
            content = ""
            skills: list[str] = []
            goal = ""

            # Try new format first
            m_new = new_fmt_re.match(line)
            if m_new:
                indent_str = m_new.group(1)
                goal = m_new.group(2).strip()
                skill_path = m_new.group(3).strip()
                if skill_path != "无":
                    # Extract skill dir_name from path like "skills/IT环境开通/SKILL.md"
                    skill_name = _extract_skill_name_from_path(skill_path)
                    if skill_name:
                        skills = [skill_name]
            else:
                # Try old format
                m_old = old_fmt_re.match(line)
                if not m_old:
                    continue
                indent_str = m_old.group(1)
                content = m_old.group(2).strip()
                skills = re.findall(r'\[\[([^\]]+)\]\]', content)
                goal = re.sub(r'\s*\[\[[^\]]+\]\]\s*', ' ', content).strip()

            indent = len(indent_str)

            task_count += 1
            tid = f"task-{task_count}"

            # Determine dependencies: depends on previous sibling at same level
            depends_on: list[str] = []

            # Find parent (closest item with smaller indent)
            while parent_stack and parent_stack[-1][0] >= indent:
                parent_stack.pop()

            if parent_stack:
                parent_tid = parent_stack[-1][1]
                # First child depends on parent (sequential within group)
                if indent not in prev_at_level or prev_at_level[indent] == parent_tid:
                    depends_on.append(parent_tid)
                else:
                    # Subsequent siblings depend on previous sibling
                    depends_on.append(prev_at_level[indent])
            else:
                # Top-level: depends on previous top-level task
                if 0 in prev_at_level:
                    depends_on.append(prev_at_level[0])

            task = Task(
                id=tid,
                goal=goal,
                skills=skills,
                depends_on=depends_on,
            )
            self._tasks[tid] = task
            prev_at_level[indent] = tid
            parent_stack.append((indent, tid))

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
            # Preserve status/result_summary from existing task if present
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

    def update_status(self, task_id: str, status: TaskStatus, result_summary: str = "") -> str:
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
        done_ids = {t.id for t in self._tasks.values() if t.status in (TaskStatus.DONE, TaskStatus.SKIPPED)}
        return [
            t for t in self._tasks.values()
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

        done_ids = {t.id for t in self._tasks.values()
                    if t.status in (TaskStatus.DONE, TaskStatus.SKIPPED)}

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
            # Show unresolved blockers for pending tasks
            blockers = [d for d in t.depends_on if d not in done_ids] if t.depends_on else []
            block_str = f" (blocked by {', '.join(blockers)})" if blockers else ""
            lines.append(f"- {icon} {t.id}: {t.goal}{skills_str}{block_str}")
        return "\n".join(lines)

    def tick_turn(self) -> str | None:
        """Called each turn. Returns reminder text if interval exceeded, else None.

        Mimics Claude Code's nag reminder: after N turns without calling
        TaskUpdate or TaskList, inject a <system-reminder> nudging the
        model to check and update task progress.
        """
        if not self._tasks:
            return None
        self._turns_since_check += 1
        if self._turns_since_check >= self._reminder_interval:
            self._turns_since_check = 0
            pending = [t for t in self._tasks.values() if t.status == TaskStatus.PENDING]
            in_progress = [t for t in self._tasks.values() if t.status == TaskStatus.IN_PROGRESS]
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
            }
            for t in self._tasks.values()
        ]
