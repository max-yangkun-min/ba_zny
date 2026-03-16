"""In-memory task state management with dependency tracking.

Tasks are parsed from the plan markdown and tracked throughout execution.
Status reminders are injected into tool results to keep the model on track.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum

_NUMBERED_LINE_RE = re.compile(r"^(\d+(?:\.\d+)*)\.?\s+(.+)$")
_HEADING_PREFIX_RE = re.compile(r"^#{1,6}\s+")
_FENCED_BLOCK_RE = re.compile(r"```(?:markdown)?\s*\n([\s\S]*?)```", re.IGNORECASE)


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

    @staticmethod
    def _first_numbered_segment(text: str) -> list[str]:
        """Return only the first contiguous block of numbered lines.

        Skips non-numbered lines (headings, bullet points, blank lines,
        horizontal rules) so that numbered items split across sections
        are still collected.  Stops only when a numbering *reset* is
        detected (a new ``1.`` after higher top-level numbers), which
        signals a separate list such as a validation checklist.
        """
        lines: list[str] = []
        started = False
        max_top_level = 0
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            # Try matching directly, then retry after stripping heading prefix
            # so that "### 1.1 text [[skill]]" is treated as "1.1 text [[skill]]".
            # Only accept multi-level prefixes (containing ".") from headings to
            # avoid false positives like "## 1. 目标概述" or "## 2026.03 发布".
            m = _NUMBERED_LINE_RE.match(line)
            if not m and line.startswith("#"):
                stripped = _HEADING_PREFIX_RE.sub("", line).rstrip(" #")
                m = _NUMBERED_LINE_RE.match(stripped)
                if m and "." in m.group(1):
                    line = stripped
                else:
                    m = None
            if m:
                number_prefix = m.group(1)
                top_level = int(number_prefix.split(".")[0])
                # Detect numbering reset: a new top-level "1." (no dots in
                # prefix) appearing after higher top-level numbers signals a
                # separate list.  Sub-items like "1.1.1" are never a reset.
                if (
                    started
                    and "." not in number_prefix
                    and top_level == 1
                    and max_top_level > 1
                ):
                    break
                max_top_level = max(max_top_level, top_level)
                lines.append(line)
                started = True
                continue
            # Skip non-numbered lines (headings, bullets, prose, rules)
            # and keep scanning for more numbered items.
        return lines

    def _extract_plan_lines(self, plan_md: str) -> list[str]:
        """Extract the numbered plan block from PLAN.md content."""
        for match in _FENCED_BLOCK_RE.finditer(plan_md):
            block_lines = self._first_numbered_segment(match.group(1))
            if block_lines:
                return block_lines

        return self._first_numbered_segment(plan_md)

    def load_from_plan_markdown(self, plan_md: str) -> list[Task]:
        """Parse plan markdown into structured tasks with dependencies.

        Format: numbered list with hierarchical IDs and optional skill references.

        Example:
            1. IT环境开通 [[IT环境开通]]
            1.1. 账号开通 [[账号开通]]
            1.1.1. 收集员工信息
            1.1.2. 创建统一认证账号
            1.2. 开发环境配置 [[开发环境配置]]
            2. 验证环境

        Rules:
        - [[SkillName]] wraps skill references
        - Items without skill references are leaf nodes (no children)
        - Leaf nodes represent specific tool calls or actions
        """
        self._tasks.clear()
        lines = self._extract_plan_lines(plan_md)

        task_count = 0
        # Map number_prefix -> task_id (e.g. "1.1" -> "task-2")
        prefix_to_tid: dict[str, str] = {}
        # Track the most recent child under each parent prefix
        prev_child_at_parent: dict[str | None, str] = {}

        for line in lines:
            m = _NUMBERED_LINE_RE.match(line)
            if not m:
                continue

            number_prefix = m.group(1)  # e.g. "1.1.2"
            content = m.group(2).strip()

            # Extract skill references [[SkillName]]
            skills = re.findall(r"\[\[([^\]]+)\]\]", content)
            goal = re.sub(r"\s*\[\[[^\]]+\]\]\s*", " ", content).strip()

            task_count += 1
            tid = f"task-{task_count}"
            prefix_to_tid[number_prefix] = tid

            # Determine dependencies.
            # Walk up the ancestor chain to find the nearest known parent,
            # so orphan items (e.g. "1.1.1" without a "1.1") still attach
            # to the closest existing ancestor (e.g. "1").
            depends_on: list[str] = []
            parent_prefix: str | None = (
                number_prefix.rsplit(".", 1)[0] if "." in number_prefix else None
            )
            effective_parent: str | None = parent_prefix
            while effective_parent and effective_parent not in prefix_to_tid:
                effective_parent = (
                    effective_parent.rsplit(".", 1)[0]
                    if "." in effective_parent
                    else None
                )
            prev_sibling_tid = prev_child_at_parent.get(parent_prefix)
            if prev_sibling_tid:
                depends_on.append(prev_sibling_tid)
            elif effective_parent:
                ancestor_tid = prefix_to_tid.get(effective_parent)
                if ancestor_tid:
                    depends_on.append(ancestor_tid)

            task = Task(
                id=tid,
                goal=goal,
                skills=skills,
                depends_on=depends_on,
                number=number_prefix,
            )
            self._tasks[tid] = task
            prev_child_at_parent[parent_prefix] = tid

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
            # Show unresolved blockers for pending tasks
            blockers = (
                [d for d in t.depends_on if d not in done_ids] if t.depends_on else []
            )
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
