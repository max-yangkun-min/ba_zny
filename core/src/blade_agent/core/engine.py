"""Engine: the single entry point for agent orchestration."""

from __future__ import annotations

import asyncio
import os
import sqlite3
import time
from pathlib import Path

import yaml

from .config import EngineConfig
from .events import EventHandler, emit
from .executor.agent_loop import agent_loop
from .hooks import HookContext, HookRunner
from .executor.background import BackgroundManager
from .executor.fork import make_fork_impl
from .executor.tasks import TaskTracker, validate_plan_yaml
from .entries import (
    PlanningEnterEntry,
    PlanningExitEntry,
    PlanningSummaryEntry,
    _now,
)
from .executor.tools import (
    EXECUTOR_SYSTEM_PROMPT,
    PLANNING_MODE_CONSTRAINT,
    make_bash_tools,
    make_builtin_tools,
    make_planning_tools,
    make_skill_search_tools,
    make_skill_tool_tools,
    make_sync_plan_tool,
    make_task_tools,
)
from .mcp_registry import McpRegistry
from .models import SessionInfo, SessionStatus
from .session import ConversationLog, SessionIndex
from .skill_registry import SkillRegistry


def _resolve_builtin_skills_dir() -> Path | None:
    """Locate the builtin_skills directory shipped with core."""
    candidate = Path(__file__).resolve().parent.parent.parent.parent / "builtin_skills"
    return candidate if candidate.is_dir() else None


def _copy_builtin_skills(session_dir: Path) -> None:
    """Copy builtin skills into session's .agent/skills/ directory."""
    import shutil

    builtin_dir = _resolve_builtin_skills_dir()
    if not builtin_dir:
        return
    target_dir = session_dir / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)
    for entry in builtin_dir.iterdir():
        if entry.is_dir() and not entry.name.startswith("."):
            dest = target_dir / entry.name
            if not dest.exists():
                shutil.copytree(entry, dest)


def _short_id() -> str:
    import string
    from datetime import datetime, timezone

    chars = string.ascii_lowercase + string.digits  # a-z0-9, 36 chars
    now = datetime.now(timezone.utc)
    rand = "".join(chars[b % len(chars)] for b in os.urandom(4))
    return f"{now.strftime('%m%d-%H%M')}-{rand}"


def _build_plan_summary(plan_yaml: str) -> str:
    if not plan_yaml.strip():
        return "（规划阶段无产出）"

    try:
        data = yaml.safe_load(plan_yaml)
    except yaml.YAMLError as exc:
        return f"计划文件存在 YAML 语法错误：{exc}"

    errors = validate_plan_yaml(data)
    if errors:
        return "计划文件校验失败：\n- " + "\n- ".join(errors)

    assert isinstance(data, dict)
    tracker = TaskTracker()
    tasks = tracker.load_from_plan_yaml(plan_yaml)

    lines = [
        "## 计划摘要",
        f"标题: {str(data['title']).strip()}",
        f"目标: {str(data['objective']).strip()}",
        "步骤概览:",
    ]
    for task in tasks:
        skills = f" [[{']], [['.join(task.skills)}]]" if task.skills else ""
        lines.append(f"- {task.number}. {task.goal}{skills}")
    return "\n".join(lines)


class Engine:
    """Core engine orchestrating agent sessions.

    Usage:
        engine = Engine(skills_path, workspace_path)
        session_id = engine.create_session()
        response = await engine.chat(session_id, "some message")
    """

    def __init__(
        self,
        skills_path: Path,
        workspace_path: Path,
        config: EngineConfig,
        event_handler: EventHandler | None = None,
    ) -> None:
        self._skills_path = Path(skills_path)
        self._workspace = Path(workspace_path)
        self._config = config
        self._event_handler = event_handler

        self._registry = SkillRegistry(self._skills_path)
        self._mcp_registry = McpRegistry(
            [self._skills_path, self._skills_path.parent / "tools"]
        )
        self._index = SessionIndex(self._workspace)
        self._profile = self._config.create_profile()

        # Hook system: load from user + project + local settings
        self._hook_runner = HookRunner(
            [
                Path.home() / ".agent" / "settings.json",
                Path(".agent/settings.json"),
                Path(".agent/settings.local.json"),
            ]
        )

        # The currently running agent loop task (for cancellation)
        self._running_task: asyncio.Task | None = None

        # Per-session state (created on first chat)
        self._task_trackers: dict[str, TaskTracker] = {}
        self._bg_managers: dict[str, BackgroundManager] = {}
        self._interact_counters: dict[str, int] = {}  # session-wide interaction counter
        self._turn_counters: dict[str, int] = {}  # session-wide agent loop turn counter
        self._session_modes: dict[str, str] = {}  # "planning" | "executing"

    @property
    def model(self) -> str:
        return self._profile.model

    def _get_task_tracker(self, session_id: str) -> TaskTracker:
        if session_id not in self._task_trackers:
            self._task_trackers[session_id] = TaskTracker()
        return self._task_trackers[session_id]

    def _get_bg_manager(self, session_id: str) -> BackgroundManager:
        if session_id not in self._bg_managers:
            self._bg_managers[session_id] = BackgroundManager()
        return self._bg_managers[session_id]

    # ---- public accessors (used by server layer) ----

    @property
    def db_connection(self) -> sqlite3.Connection:
        """Expose the shared SQLite connection for co-located tables (e.g. users)."""
        return self._index._conn

    def set_event_handler(self, handler: EventHandler | None) -> None:
        """Set the event handler for streaming events."""
        self._event_handler = handler

    def get_tasks(self, session_id: str) -> list[dict]:
        """Get current tasks for a session as a list of dicts."""
        tracker = self._task_trackers.get(session_id)
        if not tracker:
            return []
        return tracker.to_dict()

    def get_messages(self, session_id: str) -> list[dict]:
        """Get conversation history for a session (includes sub-loop messages for UI)."""
        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        if not conv_log.load():
            return []
        return conv_log.build_ui_context(include_sub_loops=True)

    def list_background_tasks(self, session_id: str) -> list[dict]:
        manager = self._bg_managers.get(session_id)
        if not manager:
            return []
        return manager.list_tasks()

    def get_background_task_output(
        self, session_id: str, task_id: str, tail: int = 100
    ) -> dict | None:
        manager = self._bg_managers.get(session_id)
        if not manager:
            return None
        status = manager.get_status(task_id)
        if not status:
            return None
        return {**status, "output": manager.get_output(task_id, tail=tail) or ""}

    async def stop_background_task(self, session_id: str, task_id: str) -> dict | None:
        manager = self._bg_managers.get(session_id)
        if not manager:
            return None
        message = await manager.stop(task_id)
        status = manager.get_status(task_id)
        return {"message": message, "task": status}

    def list_skills(self) -> list[dict]:
        return [
            {
                "name": skill.name,
                "dir_name": skill.dir_name,
                "description": skill.description,
                "path": skill.md_path,
                "references": self._registry.referenced_skills(skill.name),
                "local": skill.local,
            }
            for skill in self._registry.all_unique()
        ]

    def get_skill(self, name: str) -> dict | None:
        try:
            meta = self._registry.get(name)
        except KeyError:
            return None
        return {
            "name": meta.name,
            "dir_name": meta.dir_name,
            "description": meta.description,
            "path": meta.md_path,
            "content": self._registry.get_content(meta.name),
            "references": self._registry.referenced_skills(meta.name),
            "local": meta.local,
        }

    # ---- planning mode ----

    def get_mode(self, session_id: str) -> str:
        """Get the current mode for a session: 'planning' or 'executing'.

        First checks in-memory cache, then falls back to inferring from
        conversation log entries (survives process restart).
        """
        if session_id in self._session_modes:
            return self._session_modes[session_id]
        # Infer from log (handles restart scenario)
        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        if conv_log.load():
            mode = conv_log.infer_mode()
            self._session_modes[session_id] = mode
            return mode
        return "executing"

    def enter_planning_mode(self, session_id: str) -> None:
        """Switch a session to planning mode."""
        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        conv_log.load()

        # Append planning enter marker
        entry = PlanningEnterEntry(id="", parent_id=None, timestamp=_now())
        conv_log.append_entry(entry)

        self._session_modes[session_id] = "planning"
        emit(self._event_handler, "planning:enter", session_id)

    async def exit_planning_mode(self, session_id: str, *, plan_index: int = 0) -> dict:
        """Exit planning mode: sync tasks from PLAN.yaml, compress planning phase."""
        session_dir = self._workspace / session_id
        sandbox = session_dir

        # 1. Read PLAN.yaml and sync tasks
        task_tracker = self._get_task_tracker(session_id)
        plan_file = sandbox / "PLAN.yaml"
        plan_yaml = plan_file.read_text(encoding="utf-8") if plan_file.exists() else ""

        # Rewrite PLAN.yaml to single-plan format if it uses the plans list
        if plan_yaml.strip():
            try:
                plan_data = yaml.safe_load(plan_yaml)
                if isinstance(plan_data, dict) and isinstance(
                    plan_data.get("plans"), list
                ):
                    plans = plan_data["plans"]
                    if plans:
                        idx = plan_index if 0 <= plan_index < len(plans) else 0
                        selected = plans[idx]
                        if (
                            isinstance(selected, dict)
                            and isinstance(selected.get("steps"), list)
                            and selected["steps"]
                        ):
                            final_data = {
                                "title": plan_data.get("title", ""),
                                "objective": plan_data.get("objective", ""),
                                "steps": selected["steps"],
                            }
                            if plan_data.get("notes"):
                                final_data["notes"] = plan_data["notes"]
                            errors = validate_plan_yaml(final_data)
                            if not errors:
                                plan_yaml = yaml.dump(
                                    final_data,
                                    allow_unicode=True,
                                    default_flow_style=False,
                                )
                                plan_file.write_text(plan_yaml, encoding="utf-8")
            except (yaml.YAMLError, TypeError, AttributeError):
                pass  # Will be caught by validate_plan_yaml below

        task_count = 0
        sync_error: str | None = None
        if plan_yaml.strip():
            if task_tracker.tasks:
                # Merge with existing tasks via LLM matching
                sync_def, sync_impl = make_sync_plan_tool(
                    task_tracker,
                    self._profile,
                    sandbox,
                    event_handler=self._event_handler,
                    session_id=session_id,
                )
                result = await sync_impl({}, [])
                if isinstance(result, str) and "错误" in result:
                    sync_error = result
            else:
                # Direct creation
                try:
                    task_tracker.load_from_plan_yaml(plan_yaml, plan_index=plan_index)
                    emit(
                        self._event_handler,
                        "task:synced",
                        session_id,
                        tasks=task_tracker.to_dict(),
                    )
                except ValueError as exc:
                    sync_error = f"错误: PLAN.yaml 解析失败: {exc}"
            task_count = len(task_tracker.tasks)

        # 2. Build planning summary from PLAN.yaml
        summary = _build_plan_summary(plan_yaml)

        # 3. Append planning exit + summary to conversation log
        conv_log = ConversationLog(session_dir)
        conv_log.load()

        exit_entry = PlanningExitEntry(
            id="",
            parent_id=None,
            timestamp=_now(),
            data={"task_count": task_count},
        )
        conv_log.append_entry(exit_entry)

        summary_entry = PlanningSummaryEntry(
            id="",
            parent_id=None,
            timestamp=_now(),
            message={
                "role": "user",
                "content": f"<planning-summary>\n{summary}\n</planning-summary>",
            },
        )
        conv_log.append_entry(summary_entry)

        # 4. Switch mode
        self._session_modes[session_id] = "executing"
        emit(self._event_handler, "planning:exit", session_id, task_count=task_count)

        result = {"task_count": task_count, "summary_length": len(summary)}
        if sync_error:
            result["sync_error"] = sync_error
        return result

    # ---- public API ----

    def stop(self) -> None:
        """Cancel the running agent loop task."""
        if self._running_task and not self._running_task.done():
            self._running_task.cancel()

    def create_session(self, intent: str = "", user_id: str | None = None) -> str:
        """Create a new session and return its ID."""
        session_id = _short_id()
        session_dir = self._workspace / session_id
        session_dir.mkdir(parents=True, exist_ok=True)

        _copy_builtin_skills(session_dir)

        self._index.create(session_id, intent, user_id=user_id)

        conv_log = ConversationLog(session_dir)
        conv_log.create(session_id, self.model, intent)

        return session_id

    @staticmethod
    def _message_preview(message: object) -> str:
        if isinstance(message, str):
            return message
        if isinstance(message, list):
            parts: list[str] = []
            for item in message:
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "text":
                    text = item.get("text")
                    if isinstance(text, str):
                        parts.append(text)
                elif item.get("type") == "image_url":
                    parts.append("[image]")
            return " ".join(parts).strip()
        return str(message)

    async def chat(self, session_id: str, message: object) -> str:
        """Send a message to an existing session and get a response."""
        session_info = self._index.get(session_id)
        if not session_info:
            raise ValueError(f"Session '{session_id}' not found")

        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        conv_log.load()

        # Rebuild history from log
        history = conv_log.build_context()
        message_preview = self._message_preview(message)

        # Set intent from first user message
        if not history and not session_info.intent:
            self._index.update_intent(session_id, message_preview[:80])

        # Append user message
        user_msg = {"role": "user", "content": message}
        conv_log.append_message(user_msg)
        history.append(user_msg)

        # Helicone tracing: session-wide interaction counter
        n = self._interact_counters.get(session_id, 0)
        self._interact_counters[session_id] = n + 1
        msg_label = message_preview[:30].replace("/", "-")
        trace_name = session_id  # stable name so Helicone groups all interactions
        trace_prefix = f"/interact-{n}:{msg_label}"

        # Update status
        self._index.update_status(session_id, SessionStatus.RUNNING)
        emit(self._event_handler, "chat:start", session_id, message=message_preview)

        # Per-session state
        task_tracker = self._get_task_tracker(session_id)
        bg_manager = self._get_bg_manager(session_id)

        # ChatStart hook: may reject the message before entering the agent loop
        if self._hook_runner.has_hooks:
            chat_ctx = HookContext(
                history=history,
                session_id=session_id,
                cwd=str(session_dir),
                task_tracker=task_tracker,
                _event_handler=self._event_handler,
            )
            chat_result = await self._hook_runner.check_chat_start(chat_ctx, message)
            if chat_result.decision == "deny":
                self._index.update_status(session_id, SessionStatus.COMPLETED)
                return chat_result.reason

        interrupted = False
        t0 = time.monotonic()
        try:
            sandbox = session_dir
            mode = self.get_mode(session_id)

            if mode == "planning":
                # Planning mode: restricted tool set + base system prompt
                all_tool_defs, all_builtins = make_planning_tools(
                    self._registry,
                    self._skills_path,
                    sandbox,
                    event_handler=self._event_handler,
                    session_id=session_id,
                )
                # Inject planning constraint before user message (not persisted)
                if history and history[-1]["role"] == "user":
                    last_msg = history[-1]
                    content = last_msg["content"]
                    constraint = f"<system-reminder>\n{PLANNING_MODE_CONSTRAINT}\n</system-reminder>"
                    if isinstance(content, str):
                        last_msg["content"] = f"{constraint}\n\n{content}"
                    elif isinstance(content, list):
                        last_msg["content"] = [
                            {"type": "text", "text": constraint}
                        ] + content
                # Use base system prompt (same as execution mode, without matched skills)
                system_prompt = EXECUTOR_SYSTEM_PROMPT
            else:
                # Execution mode: full tool set
                builtin_defs, builtin_impls = make_builtin_tools(
                    self._skills_path,
                    sandbox,
                    event_handler=self._event_handler,
                    session_id=session_id,
                )
                fork_def, fork_impl = make_fork_impl(
                    self._profile,
                    self._registry,
                    self._mcp_registry,
                    self._skills_path,
                    sandbox,
                    event_handler=self._event_handler,
                    session_id=session_id,
                    session_path=trace_prefix,
                    session_name=trace_name,
                    conversation_log=conv_log,
                    task_tracker=task_tracker,
                    bg_manager=bg_manager,
                    max_turns=self._config.max_turns,
                )
                task_defs, task_impls = make_task_tools(
                    task_tracker,
                    event_handler=self._event_handler,
                    session_id=session_id,
                    loop_name="root",
                )
                bash_defs, bash_impls = make_bash_tools(
                    bg_manager,
                    event_handler=self._event_handler,
                    session_id=session_id,
                    cwd=str(session_dir),
                    loop_name="root",
                )
                skill_defs, skill_impls = make_skill_search_tools(self._registry)
                skill_tool_defs, skill_tool_impls = make_skill_tool_tools(
                    self._registry,
                    self._skills_path,
                    sandbox,
                )

                all_tool_defs = (
                    [fork_def]
                    + task_defs
                    + bash_defs
                    + skill_defs
                    + skill_tool_defs
                    + builtin_defs
                )
                all_builtins = {
                    **builtin_impls,
                    "Agent": fork_impl,
                    **task_impls,
                    **bash_impls,
                    **skill_impls,
                    **skill_tool_impls,
                }

                system_prompt = EXECUTOR_SYSTEM_PROMPT

            turn_offset = self._turn_counters.get(session_id, 0)
            self._running_task = asyncio.current_task()
            output, _, turns_used, pause_tool = await agent_loop(
                self._profile,
                system_prompt,
                history,
                all_tool_defs,
                max_turns=self._config.max_turns,
                builtin_tools=all_builtins,
                event_handler=self._event_handler,
                session_id=session_id,
                session_path=trace_prefix,
                session_name=trace_name,
                loop_name="root",
                conversation_log=conv_log,
                task_tracker=task_tracker,
                bg_manager=bg_manager,
                hook_runner=self._hook_runner if self._hook_runner.has_hooks else None,
                turn_offset=turn_offset,
                cwd=str(session_dir),
            )
            self._turn_counters[session_id] = turn_offset + turns_used

            duration_ms = int((time.monotonic() - t0) * 1000)
            if pause_tool:
                self._index.update_status(session_id, SessionStatus.WAITING_FOR_INPUT)
                emit(
                    self._event_handler,
                    "chat:end",
                    session_id,
                    status="waiting_for_input",
                    pause_tool=pause_tool,
                    duration_ms=duration_ms,
                )
            else:
                self._index.update_status(session_id, SessionStatus.COMPLETED)
                emit(
                    self._event_handler,
                    "chat:end",
                    session_id,
                    status="completed",
                    duration_ms=duration_ms,
                )

            return output

        except asyncio.CancelledError:
            interrupted = True
            # Backfill tool results for any pending tool_calls so next
            # chat() round can proceed without LLM API errors.
            for tc_id, _tc in conv_log.get_pending_tool_calls():
                conv_log.append_message(
                    {
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": '{"error": "Cancelled by user"}',
                    }
                )

            duration_ms = int((time.monotonic() - t0) * 1000)
            self._index.update_status(session_id, SessionStatus.INTERRUPTED)
            emit(
                self._event_handler,
                "chat:end",
                session_id,
                status="interrupted",
                duration_ms=duration_ms,
            )
            return "[interrupted by user]"

        except Exception as e:
            self._index.update_status(session_id, SessionStatus.FAILED)
            emit(
                self._event_handler,
                "system:error",
                session_id,
                message=str(e),
                recoverable=False,
            )
            raise
        finally:
            self._running_task = None
            await self._mcp_registry.stop_all()
            # Background tasks survive user interrupt (ESC),
            # but get cleaned up on normal/error completion.
            if not interrupted and bg_manager.has_running():
                await bg_manager.stop_all()

    def list_checkpoints(self, session_id: str) -> list[dict]:
        """List all user message checkpoints for a session."""
        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        if not conv_log.load():
            return []
        return conv_log.list_user_checkpoints()

    async def rewind(self, session_id: str, checkpoint_id: str) -> dict:
        """Rewind a session to just before the given user message checkpoint.

        Returns checkpoint info {id, content}.
        Resets task tracker, bg tracking, and turn counter.
        """
        session_info = self._index.get(session_id)
        if not session_info:
            raise ValueError(f"Session '{session_id}' not found")

        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        conv_log.load()

        checkpoint = conv_log.rewind_to(checkpoint_id)

        # Reset in-memory state for this session
        if session_id in self._task_trackers:
            self._task_trackers[session_id] = TaskTracker()
        if session_id in self._bg_managers:
            self._bg_managers[session_id].reset_tracking()
        self._turn_counters.pop(session_id, None)
        self._interact_counters.pop(session_id, None)
        self._session_modes.pop(session_id, None)

        self._index.update_status(session_id, SessionStatus.INTERRUPTED)
        emit(
            self._event_handler,
            "session:rewind",
            session_id,
            checkpoint_id=checkpoint_id,
        )

        return checkpoint

    def list_resumable_sessions(self) -> list[SessionInfo]:
        """List sessions that can be resumed (interrupted or running)."""
        return self._index.list_resumable()

    def list_sessions(self, user_id: str | None = None) -> list[SessionInfo]:
        return self._index.list_all(user_id=user_id)

    def get_session(self, session_id: str) -> SessionInfo | None:
        return self._index.get(session_id)

    def get_session_sandbox(self, session_id: str) -> Path:
        """Return the sandbox directory for a session."""
        return self._workspace / session_id

    async def delete_session(self, session_id: str) -> bool:
        """Delete persisted data and in-memory state for a session."""
        session = self._index.get(session_id)
        if not session:
            return False

        bg_manager = self._bg_managers.get(session_id)
        if bg_manager and bg_manager.has_running():
            await bg_manager.stop_all()

        self._task_trackers.pop(session_id, None)
        self._bg_managers.pop(session_id, None)
        self._turn_counters.pop(session_id, None)
        self._interact_counters.pop(session_id, None)
        self._session_modes.pop(session_id, None)

        conv_log = ConversationLog(self._workspace / session_id)
        conv_log.delete_files()
        return self._index.delete(session_id)
