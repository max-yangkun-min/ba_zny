"""Engine: the single entry point for agent orchestration."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import sqlite3
import time
from html import escape
from pathlib import Path
from typing import Any

import yaml

from .config import EngineConfig
from .events import EventHandler, emit
from .executor.agent_loop import agent_loop
from .hooks import HookContext, HookRunner
from .executor.background import BackgroundManager
from .executor.fork import make_fork_impl
from .executor.plan_progress import PlanProgressTracker
from .llm import check_llm_startup
from .executor.tasks import (
    _extract_execution_steps,
    format_step_list,
    validate_plan_yaml,
)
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
    make_interactive_bash_tools,
    make_planning_tools,
    make_skill_search_tools,
    make_skill_tool_tools,
)
from .mcp_registry import McpRegistry
from .models import SessionInfo, SessionStatus
from .sandbox import LocalSandboxProvider, Sandbox, SandboxProviderFactory
from .sandbox import InteractiveSession
from .session import ConversationLog, SessionIndex
from .skill_registry import (
    SkillRegistry,
    _extract_skill_meta_from_content,
    disk_to_canonical,
)
from .llm import chat_completion
from .memory import (
    _MULTI_SKILL,
    detect_skill_from_messages,
    extract_memories,
    format_for_injection,
    should_extract,
)

logger = logging.getLogger(__name__)

_AUTO_SKILL_SEARCH_RESULT_LIMIT = 5
_AUTO_SKILL_SEARCH_MIN_LENGTH = 18
_AUTO_SKILL_SEARCH_SKIP_SHORT_LENGTH = 8
_AUTO_SKILL_SEARCH_KEYWORDS = (
    "如何",
    "怎么",
    "为什么",
    "帮我",
    "请帮",
    "修复",
    "排查",
    "实现",
    "设计",
    "分析",
    "搜索",
    "查找",
    "技能",
    "skill",
    "报错",
    "错误",
    "问题",
    "安装",
    "配置",
    "代码",
    "review",
    "评审",
    "重构",
    "优化",
)
_AUTO_SKILL_SEARCH_SKIP_RE = re.compile(
    r"^\s*(?:"
    r"你好|您好|嗨|哈喽|在吗|"
    r"hi|hello|hey|"
    r"好的|好|ok|okay|收到|明白|嗯|哦|行|可以|"
    r"继续|继续吧|接着|继续一下|"
    r"谢谢|多谢|thanks?|thx"
    r")[\s!！?？~。,.，、]*$",
    re.IGNORECASE,
)
_SESSION_TITLE_SYSTEM_PROMPT = (
    "你是一个会话标题生成器。"
    "请根据第一次用户输入和第一次助手输出，生成一个简短的中文标题。"
    "标题的生成要更多的考虑用户输入的内容和意图，而不是助手输出的细节。"
    "只输出标题本身，不要解释，不要换行，不要引号，不要前缀。"
    "标题尽量控制在 25 个中文字符以内。"
)
_REMOTE_SKILLS_SEARCHED_MARKER = "<!-- blade:remote-skills-searched -->"


def _resolve_builtin_skills_dir() -> Path | None:
    """Locate the builtin_skills directory shipped with core."""
    candidate = Path(__file__).resolve().parent.parent.parent.parent / "builtin_skills"
    return candidate if candidate.is_dir() else None


def _sync_builtin_skills(session_dir: Path) -> None:
    """Sync builtin skills into session's .agent/skills/ directory."""
    import shutil

    builtin_dir = _resolve_builtin_skills_dir()
    if not builtin_dir:
        return
    target_dir = session_dir / ".agent" / "skills"
    target_dir.mkdir(parents=True, exist_ok=True)
    for entry in builtin_dir.iterdir():
        if entry.is_dir() and not entry.name.startswith("."):
            dest = target_dir / entry.name
            if dest.exists():
                shutil.rmtree(dest)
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
    steps = _extract_execution_steps(data)

    lines = [
        "## 计划摘要",
        f"标题: {str(data['title']).strip()}",
        f"目标: {str(data['objective']).strip()}",
        "步骤概览:",
    ]
    if steps:
        lines.extend(format_step_list(steps, prefix="- "))
    return "\n".join(lines)


def _extract_message_text(message: object) -> str:
    if isinstance(message, str):
        return message.strip()
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if not isinstance(item, dict):
                continue
            if item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return str(message).strip()


def _fallback_session_title(first_user_input: str) -> str | None:
    title = re.sub(r"\s+", " ", first_user_input).strip()
    title = title[:80].strip()
    return title or None


async def _maybe_generate_session_title(
    profile,
    first_user_input: str,
    first_assistant_output: str,
    *,
    session_id: str,
    session_path: str,
    session_name: str,
) -> str | None:
    fallback_title = _fallback_session_title(first_user_input)
    prompt = (
        "第一次用户输入：\n"
        f"{first_user_input.strip() or '(空)'}\n\n"
        "第一次助手输出：\n"
        f"{first_assistant_output.strip() or '(空)'}\n\n"
        "请生成标题。"
    )

    try:
        response = await chat_completion(
            profile,
            [
                {"role": "system", "content": _SESSION_TITLE_SYSTEM_PROMPT},
                {"role": "user", "content": prompt},
            ],
            session_id=session_id,
            session_path=f"{session_path}/title",
            session_name=f"{session_name}-title",
        )
    except Exception:
        return fallback_title

    title = _extract_message_text(response.get("content", "")).strip()
    if not title:
        return fallback_title
    title = title.splitlines()[0].strip()
    title = re.sub(r"^\s*(?:标题|title)\s*[:：-]\s*", "", title, flags=re.IGNORECASE)
    title = title.strip("\"'`“”‘’「」『』[]()（）【】<>《》")
    title = re.sub(r"\s+", " ", title).strip().rstrip("。．.!！？?：:;,，；")
    title = title[:16].strip()
    return title or fallback_title


def _should_auto_search_skills(message: object) -> bool:
    text = _extract_message_text(message)
    if not text:
        return False

    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized or normalized.startswith("/"):
        return False
    if _AUTO_SKILL_SEARCH_SKIP_RE.fullmatch(normalized):
        return False
    if len(normalized) < _AUTO_SKILL_SEARCH_SKIP_SHORT_LENGTH:
        return False

    lowered = normalized.lower()
    if any(keyword in lowered for keyword in _AUTO_SKILL_SEARCH_KEYWORDS):
        return True
    if ("?" in normalized or "？" in normalized) and len(normalized) >= 6:
        return True
    return len(normalized) >= _AUTO_SKILL_SEARCH_MIN_LENGTH


def _append_message_reminder(message: object, reminder: str) -> object:
    if isinstance(message, str):
        return f"{message.rstrip()}\n\n{reminder}"
    if isinstance(message, list):
        return [*message, {"type": "text", "text": f"\n\n{reminder}"}]
    return message


def _has_marker_in_log(conversation_log: ConversationLog, marker: str) -> bool:
    has_remote_marker = _scan_markers_in_log(conversation_log, [marker])
    if marker == _REMOTE_SKILLS_SEARCHED_MARKER:
        return has_remote_marker
    for entry in conversation_log.entries:
        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        resolved_message = conversation_log.resolve_message_content(message)
        content = _extract_message_text(resolved_message.get("content", ""))
        if marker in content:
            return True
    return False


def _scan_markers_in_log(
    conversation_log: ConversationLog, markers: list[str]
) -> bool:
    scan_remote = _REMOTE_SKILLS_SEARCHED_MARKER in markers
    found_remote = False

    for entry in conversation_log.entries:
        message = entry.get("message")
        if not isinstance(message, dict):
            continue
        resolved_message = conversation_log.resolve_message_content(message)
        content = _extract_message_text(resolved_message.get("content", ""))

        if scan_remote and not found_remote and _REMOTE_SKILLS_SEARCHED_MARKER in content:
            found_remote = True

        if not scan_remote or found_remote:
            break

    return found_remote


def _build_skills_reminder(remote_skills: list[dict]) -> str | None:
    if not remote_skills:
        return None

    lines = [
        "<system-reminder>",
        "<skills>",
    ]

    if remote_skills:
        lines.append(_REMOTE_SKILLS_SEARCHED_MARKER)
        for skill in remote_skills:
            name = escape(str(skill.get("name", "")).strip(), quote=True)
            description = escape(str(skill.get("description", "")).strip(), quote=False)
            lines.append(
                f'  <skill name="{name}" source="remote">{description}</skill>'
            )

    lines.append("</skills>")

    if remote_skills:
        lines.extend(
            [
                "<instructions>",
            ]
        )
        lines.extend(
            [
                "- remote 技能需要先调用 GetSkillContent 下载到本地后再使用",
                "- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户",
                "- 如果结果不相关，可忽略此提醒",
                "</instructions>",
            ]
        )

    lines.append("</system-reminder>")
    return "\n".join(lines)


def _parse_session_skill_name(skill_dir: Path) -> str:
    skill_doc = skill_dir / "SKILL.md"
    if not skill_doc.is_file():
        skill_doc = skill_dir / "COMMAND.md"
    if not skill_doc.is_file():
        return skill_dir.name

    try:
        content = skill_doc.read_text(encoding="utf-8")
    except OSError:
        return skill_dir.name

    if not content.startswith("---\n"):
        return skill_dir.name

    _, _, rest = content.partition("---\n")
    frontmatter, _, _ = rest.partition("\n---\n")
    if not frontmatter:
        return skill_dir.name

    try:
        data = yaml.safe_load(frontmatter)
    except yaml.YAMLError:
        return skill_dir.name
    if isinstance(data, dict):
        name = str(data.get("name", "")).strip()
        if name:
            return name
    return skill_dir.name


def _parse_session_skill_meta(skill_dir: Path) -> tuple[str, str]:
    skill_doc = skill_dir / "SKILL.md"
    if not skill_doc.is_file():
        skill_doc = skill_dir / "COMMAND.md"
    if not skill_doc.is_file():
        return skill_dir.name, ""

    try:
        content = skill_doc.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return skill_dir.name, ""

    try:
        name, description = _extract_skill_meta_from_content(content, skill_dir.name)
    except Exception:
        return skill_dir.name, ""
    return str(name).strip(), str(description).strip()


def _get_session_local_skills(session_dir: Path) -> list[dict[str, str]]:
    skills_dir = session_dir / ".agent" / "skills"
    if not skills_dir.is_dir():
        return []

    results: list[dict[str, str]] = []
    seen_skill_ids: set[str] = set()
    for child in sorted(skills_dir.iterdir(), key=lambda p: p.name):
        if not child.is_dir() or child.name.startswith("."):
            continue
        if not ((child / "SKILL.md").is_file() or (child / "COMMAND.md").is_file()):
            continue

        title, description = _parse_session_skill_meta(child)
        skill_id = disk_to_canonical(child.name)
        if skill_id in seen_skill_ids:
            continue
        seen_skill_ids.add(skill_id)
        results.append(
            {
                "skill_id": skill_id,
                "title": title,
                "description": description,
                "path": f".agent/skills/{child.name}/",
            }
        )
    return results


def _build_local_skills_prompt(session_dir: Path) -> str:
    local_skills = _get_session_local_skills(session_dir)
    if not local_skills:
        return ""

    lines = [
        "<available_skills>",
        "Use GetSkillContent(skill_id) to load a skill's full content when the task matches its description.",
    ]
    for skill in local_skills:
        skill_id = escape(str(skill.get("skill_id", "")).strip(), quote=True)
        path = escape(str(skill.get("path", "")).strip(), quote=True)
        description = escape(str(skill.get("description", "")).strip(), quote=False)
        lines.append(f'  <skill id="{skill_id}" path="{path}">{description}</skill>')
    lines.append("</available_skills>")
    return "\n".join(lines)


_LEGACY_LOCAL_SKILLS_REMINDER_RE = re.compile(
    r"\n*<system-reminder>\n(?:(?!</system-reminder>).)*?"
    r"<!-- blade:local-skills-injected -->"
    r"(?:(?!</system-reminder>).)*?</system-reminder>\n*",
    re.DOTALL,
)


def _strip_legacy_local_skills_reminder(content: object) -> object:
    if isinstance(content, str):
        return _LEGACY_LOCAL_SKILLS_REMINDER_RE.sub("\n", content).strip()
    if isinstance(content, list):
        cleaned: list[dict] = []
        for item in content:
            if not isinstance(item, dict):
                cleaned.append(item)
                continue
            if item.get("type") != "text":
                cleaned.append(item)
                continue
            text = item.get("text")
            if not isinstance(text, str):
                cleaned.append(item)
                continue
            stripped = _LEGACY_LOCAL_SKILLS_REMINDER_RE.sub("\n", text).strip()
            if stripped:
                cleaned.append({**item, "text": stripped})
        return cleaned
    return content


def _clean_legacy_local_skills_from_history(history: list[dict]) -> list[dict]:
    for item in history:
        if item.get("role") != "user":
            continue
        item["content"] = _strip_legacy_local_skills_reminder(item.get("content", ""))
    return history


def _session_skill_cache_key(skills_dir: Path) -> tuple[tuple[str, int, int], ...]:
    entries: list[tuple[str, int, int]] = []
    for child in sorted(skills_dir.iterdir(), key=lambda item: item.name):
        if not child.is_dir() or child.name.startswith("."):
            continue
        skill_doc = child / "SKILL.md"
        if not skill_doc.is_file():
            skill_doc = child / "COMMAND.md"
        if skill_doc.is_file():
            stat = skill_doc.stat()
            entries.append((child.name, stat.st_mtime_ns, stat.st_size))
        else:
            entries.append((child.name, 0, 0))
    return tuple(entries)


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
        exclude_child_tools: set[str] | None = None,
        sandbox_provider_factory: SandboxProviderFactory | None = None,
    ) -> None:
        self._skills_path = Path(skills_path)
        self._workspace = Path(workspace_path)
        self._config = config
        self._event_handler = event_handler
        self._exclude_child_tools = exclude_child_tools
        if sandbox_provider_factory is not None:
            self._sandbox_provider_factory = sandbox_provider_factory
        elif self._config.sandbox_enabled:
            from .sandbox import DockerSandboxProvider

            def _docker_factory(root: Path) -> DockerSandboxProvider:
                return DockerSandboxProvider(
                    root=root,
                    image_prefix=self._config.sandbox_image_prefix,
                    event_handler=self._event_handler,
                    session_id=root.name,
                    skills_root=self._skills_path,
                )

            self._sandbox_provider_factory = _docker_factory
        else:
            self._sandbox_provider_factory = lambda root: LocalSandboxProvider(root=root)
        self._sandboxes: dict[str, Sandbox] = {}
        self._sandbox_creation_locks: dict[str, asyncio.Lock] = {}

        self._registry = SkillRegistry(self._skills_path)
        self._mcp_registry = McpRegistry(
            [self._skills_path, self._skills_path.parent / "tools"]
        )
        self._index = SessionIndex(self._workspace)
        from .memory import MemoryStore
        self._memory_store = MemoryStore(self._index._conn, self._index._lock)
        self._pending_memory_extractions: dict[str, dict] = {}
        self._profile = self._config.create_profile()
        check_llm_startup(self._profile)
        self._session_skill_name_cache: dict[
            str, tuple[tuple[tuple[str, int, int], ...], list[str]]
        ] = {}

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
        self._bg_managers: dict[str, BackgroundManager] = {}
        self._interact_counters: dict[str, int] = {}  # session-wide interaction counter
        self._turn_counters: dict[str, int] = {}  # session-wide agent loop turn counter
        self._session_modes: dict[str, str] = {}  # "planning" | "executing"
        self._pending_session_titles: dict[str, dict[str, str]] = {}
        self._interactive_sessions: dict[str, InteractiveSession] = {}

        # Sub-agent question routing: agent_id -> (session_id, Future)
        self._pending_agent_questions: dict[str, tuple[str, asyncio.Future[str]]] = {}
        self._agent_ask_locks: dict[str, asyncio.Lock] = {}  # per-session

    @property
    def model(self) -> str:
        return self._profile.model

    def _get_bg_manager(self, session_id: str) -> BackgroundManager:
        if session_id not in self._bg_managers:
            self._bg_managers[session_id] = BackgroundManager()
        return self._bg_managers[session_id]

    async def _get_or_create_sandbox(self, session_id: str) -> Sandbox:
        sandbox = self._sandboxes.get(session_id)
        if sandbox is not None:
            return sandbox

        lock = self._sandbox_creation_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            sandbox = self._sandboxes.get(session_id)
            if sandbox is None:
                session_dir = self._workspace / session_id
                provider = self._sandbox_provider_factory(session_dir)
                sandbox = Sandbox(
                    provider,
                    event_handler=self._event_handler,
                    session_id=session_id,
                )
                await sandbox.start()
                self._sandboxes[session_id] = sandbox
        return self._sandboxes[session_id]

    # ---- public accessors (used by server layer) ----

    @property
    def db_connection(self) -> sqlite3.Connection:
        """Expose the shared SQLite connection for co-located tables (e.g. users)."""
        return self._index._conn

    def set_event_handler(self, handler: EventHandler | None) -> None:
        """Set the event handler for streaming events.

        仅更新 engine 默认 handler。已创建的 sandbox 保持各自的 handler，
        避免跨 session 事件串房。新 sandbox 在 _get_or_create_sandbox 中绑定
        创建时的 event_handler。
        """
        self._event_handler = handler

    async def reap_sandbox_orphans(self) -> None:
        """Reap orphaned Docker sandbox containers when sandbox mode is enabled."""
        if not self._config.sandbox_enabled:
            return
        from .sandbox import DockerSandboxProvider

        await DockerSandboxProvider.reap_orphans()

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

    def get_skill_stats(self, session_id: str | None = None) -> dict:
        """Return skill status info for a session.

        - loaded_skill_count: parsed skill count under ``<session>/.agent/skills``.
        - remote_skill_count: remote registry count reported by ``/health``.
        """
        loaded_skill_names: list[str] = []
        if session_id:
            skills_dir = self.get_session_sandbox(session_id) / ".agent" / "skills"
            if skills_dir.exists() and skills_dir.is_dir():
                cache_key = _session_skill_cache_key(skills_dir)
                cached = self._session_skill_name_cache.get(session_id)
                if cached and cached[0] == cache_key:
                    loaded_skill_names = cached[1]
                else:
                    loaded_skill_names = [
                        _parse_session_skill_name(child)
                        for child in sorted(
                            skills_dir.iterdir(), key=lambda item: item.name
                        )
                        if child.is_dir() and not child.name.startswith(".")
                    ]
                    loaded_skill_names.sort()
                    self._session_skill_name_cache[session_id] = (
                        cache_key,
                        loaded_skill_names,
                    )
        loaded_skill_count = len(loaded_skill_names)

        remote_connected, remote_skill_count = self._registry.check_remote()

        return {
            "loaded_skill_count": loaded_skill_count,
            "loaded_skill_names": loaded_skill_names,
            "remote_connected": remote_connected,
            "remote_skill_count": remote_skill_count,
        }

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

    def search_skills(self, query: str, top_k: int = 10) -> list[dict]:
        """Search skills by query using semantic search."""
        results = self._registry.search(query, top_k=top_k)
        return [
            {
                "name": skill.name,
                "dir_name": skill.dir_name,
                "description": skill.description,
                "local": skill.local,
            }
            for skill in results
        ]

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

    async def exit_planning_mode(self, session_id: str) -> dict:
        """Exit planning mode: compress planning phase into summary."""
        session_dir = self._workspace / session_id

        # 1. Read PLAN.yaml
        sandbox = await self._get_or_create_sandbox(session_id)
        try:
            plan_yaml = (await sandbox.read("PLAN.yaml")).content
        except FileNotFoundError:
            plan_yaml = ""

        # 2. Build planning summary from PLAN.yaml
        summary = _build_plan_summary(plan_yaml)

        # 3. Append planning exit + summary to conversation log
        conv_log = ConversationLog(session_dir)
        conv_log.load()

        exit_entry = PlanningExitEntry(
            id="",
            parent_id=None,
            timestamp=_now(),
            data={},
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
        emit(self._event_handler, "planning:exit", session_id)

        return {"summary_length": len(summary)}

    # ---- public API ----

    def stop(self) -> None:
        """Cancel the running agent loop task."""
        if self._running_task and not self._running_task.done():
            self._running_task.cancel()

    def _cancel_pending_questions(self, session_id: str) -> None:
        """Cancel all pending sub-agent question futures for a session."""
        to_remove = [
            aid
            for aid, (sid, _) in self._pending_agent_questions.items()
            if sid == session_id
        ]
        for aid in to_remove:
            _, future = self._pending_agent_questions.pop(aid)
            if not future.done():
                future.cancel()

    def answer_agent_question(
        self, session_id: str, agent_id: str, response: str
    ) -> None:
        """Route user response to a pending sub-agent question."""
        entry = self._pending_agent_questions.pop(agent_id, None)
        if not entry:
            return
        owner_session, future = entry
        if owner_session != session_id:
            # Reject cross-session answer attempts
            self._pending_agent_questions[agent_id] = entry
            return
        if not future.done():
            future.set_result(response)

    def create_session(self, intent: str = "", user_id: str | None = None) -> str:
        """Create a new session and return its ID."""
        session_id = _short_id()
        session_dir = self._workspace / session_id
        session_dir.mkdir(parents=True, exist_ok=True)

        _sync_builtin_skills(session_dir)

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

        _sync_builtin_skills(session_dir)

        # Rebuild history from log
        history = _clean_legacy_local_skills_from_history(conv_log.build_context())
        message_preview = self._message_preview(message)
        should_generate_title = not history and not session_info.intent

        transformed_message = message
        remote_searched = _scan_markers_in_log(conv_log, [_REMOTE_SKILLS_SEARCHED_MARKER])
        local_skills_prompt = _build_local_skills_prompt(session_dir)

        remote_skills: list[dict[str, str]] = []
        if not remote_searched and _should_auto_search_skills(message):
            query = _extract_message_text(message)
            try:
                # Request extra results: local matches are prepended by
                # search() and then sliced to top_k, so we ask for more
                # to ensure remote hits survive the filter below.
                search_results = self._registry.search(
                    query, top_k=_AUTO_SKILL_SEARCH_RESULT_LIMIT * 3
                )
            except Exception:
                search_results = []
            remote_skills = [
                {"name": skill.name, "description": skill.description[:120]}
                for skill in search_results
                if not skill.local
            ][:_AUTO_SKILL_SEARCH_RESULT_LIMIT]

        reminder = _build_skills_reminder(remote_skills)
        if reminder:
            transformed_message = _append_message_reminder(message, reminder)

        interaction_start = len(conv_log.entries)

        # Append user message
        user_msg = {"role": "user", "content": transformed_message}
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
        bg_manager = self._get_bg_manager(session_id)

        # ChatStart hook: may reject the message before entering the agent loop
        if self._hook_runner.has_hooks:
            chat_ctx = HookContext(
                history=history,
                session_id=session_id,
                cwd=str(session_dir),
                _event_handler=self._event_handler,
            )
            chat_result = await self._hook_runner.check_chat_start(chat_ctx, _extract_message_text(message))
            if chat_result.decision == "deny":
                self._index.update_status(session_id, SessionStatus.COMPLETED)
                emit(self._event_handler, "chat:end", session_id, status="completed", duration_ms=0)
                return chat_result.reason

        interrupted = False
        t0 = time.monotonic()
        try:
            sandbox = await self._get_or_create_sandbox(session_id)
            mode = self.get_mode(session_id)
            plan_tracker: PlanProgressTracker | None = None

            _memory_user_id: str | None = None
            if self._config.enable_memory:
                _si = self._index.get(session_id)
                _memory_user_id = _si.user_id if _si else None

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
                if local_skills_prompt:
                    system_prompt = f"{system_prompt}\n\n{local_skills_prompt}"
            else:
                # Execution mode: full tool set
                plan_file = sandbox.root / "PLAN.yaml"
                if plan_file.exists() and self._event_handler is not None:
                    plan_tracker = PlanProgressTracker(
                        plan_yaml_path=plan_file,
                        profile=self._config.fast_profile(),
                        event_handler=self._event_handler,
                        session_id=session_id,
                    )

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
                    local_skills_prompt=local_skills_prompt,
                    event_handler=self._event_handler,
                    session_id=session_id,
                    session_path=trace_prefix,
                    session_name=trace_name,
                    conversation_log=conv_log,
                    bg_manager=bg_manager,
                    max_turns=self._config.max_turns,
                    pending_questions=self._pending_agent_questions,
                    ask_lock=self._agent_ask_locks.setdefault(
                        session_id, asyncio.Lock()
                    ),
                    exclude_tools=self._exclude_child_tools,
                    memory_store=self._memory_store if self._config.enable_memory else None,
                    memory_user_id=_memory_user_id,
                )
                bash_defs, bash_impls = make_bash_tools(
                    bg_manager,
                    sandbox=sandbox,
                    event_handler=self._event_handler,
                    session_id=session_id,
                    cwd=".",
                    loop_name="root",
                )
                interactive_defs: list[Any] = []
                interactive_impls: dict[str, Any] = {}
                if sandbox.supports_interactive():
                    interactive_defs, interactive_impls = make_interactive_bash_tools(
                        sandbox,
                        event_handler=self._event_handler,
                        session_id=session_id,
                        register_session=lambda sess, sid=session_id: self._register_interactive_session(sid, sess),
                        unregister_session=lambda sess, sid=session_id: self._unregister_interactive_session(sid, sess),
                    )
                skill_defs, skill_impls = make_skill_search_tools(
                    self._registry, sandbox.root,
                    memory_store=self._memory_store if self._config.enable_memory else None,
                    memory_user_id=_memory_user_id,
                )
                skill_tool_defs, skill_tool_impls = make_skill_tool_tools(
                    self._registry,
                    self._skills_path,
                    sandbox,
                )

                all_tool_defs = (
                    [fork_def] + bash_defs + interactive_defs + skill_defs + skill_tool_defs + builtin_defs
                )
                all_builtins = {
                    **builtin_impls,
                    "Agent": fork_impl,
                    **bash_impls,
                    **interactive_impls,
                    **skill_impls,
                    **skill_tool_impls,
                }

                system_prompt = EXECUTOR_SYSTEM_PROMPT
                if local_skills_prompt:
                    system_prompt = f"{system_prompt}\n\n{local_skills_prompt}"

            # Inject general (non-skill) memories into system prompt
            if self._config.enable_memory:
                memories = self._memory_store.list_recent(user_id=_memory_user_id)
                if memories:
                    memory_block = format_for_injection(memories)
                    if memory_block:
                        system_prompt = system_prompt + "\n\n" + memory_block
                        self._memory_store.increment_hit_count([m["id"] for m in memories])
                        logger.info("[Memory:召回] session=%s 注入 %d 条通用记忆到 system prompt", session_id, len(memories))
                else:
                    logger.info("[Memory:召回] session=%s 无可用记忆", session_id)

            turn_offset = self._turn_counters.get(session_id, 0)
            self._running_task = asyncio.current_task()
            try:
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
                    bg_manager=bg_manager,
                    hook_runner=self._hook_runner if self._hook_runner.has_hooks else None,
                    turn_offset=turn_offset,
                    cwd=str(session_dir),
                    plan_tracker=plan_tracker,
                )
            except BaseException:
                if plan_tracker is not None:
                    await plan_tracker.finalize()
                raise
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

            if should_generate_title:
                self._pending_session_titles[session_id] = {
                    "first_user_input": _extract_message_text(message) or message_preview,
                    "first_assistant_output": output,
                    "session_path": trace_prefix,
                    "session_name": trace_name,
                }

            # Trigger memory extraction (deferred, non-blocking)
            if self._config.enable_memory:
                interaction_messages = [
                    e["message"] for e in conv_log.entries[interaction_start:]
                    if isinstance(e, dict) and "message" in e
                ]
                if should_extract(interaction_messages):
                    detected_skill = detect_skill_from_messages(interaction_messages)
                    if detected_skill is None:
                        # Fall back to session history for skill context
                        all_session_messages = [
                            e["message"] for e in conv_log.entries
                            if isinstance(e, dict) and "message" in e
                        ]
                        detected_skill = detect_skill_from_messages(all_session_messages)
                        # If history has multiple skills but current turn has none,
                        # store as general memory rather than skipping
                        if detected_skill == _MULTI_SKILL:
                            detected_skill = None
                    if detected_skill == _MULTI_SKILL:
                        logger.info("[Memory:提取] session=%s 本轮多技能交互，跳过提取", session_id)
                    else:
                        logger.info("[Memory:提取] session=%s 排队提取，skill=%s，消息数=%d", session_id, detected_skill, len(interaction_messages))
                        self._pending_memory_extractions[session_id] = {
                            "messages": interaction_messages,
                            "user_id": _memory_user_id,
                            "skill_name": detected_skill,
                            "session_path": trace_prefix,
                            "session_name": trace_name,
                        }
                else:
                    logger.debug("[Memory:提取] session=%s 预筛未通过，跳过提取", session_id)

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
            duration_ms = int((time.monotonic() - t0) * 1000)
            self._index.update_status(session_id, SessionStatus.FAILED)
            emit(
                self._event_handler,
                "system:error",
                session_id,
                message=str(e),
                recoverable=False,
            )
            emit(
                self._event_handler,
                "chat:end",
                session_id,
                status="failed",
                duration_ms=duration_ms,
            )
            raise
        finally:
            self._running_task = None
            await self._mcp_registry.stop_all()
            # Background tasks survive user interrupt (ESC),
            # but get cleaned up on normal/error completion.
            if not interrupted and bg_manager.has_running():
                await bg_manager.stop_all()

    def list_checkpoints(self, session_id: str) -> dict:
        """List all user message checkpoints for a session."""
        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        if not conv_log.load():
            return {"nodes": [], "leaf_id": None}
        return conv_log.list_user_checkpoints()

    def _reset_checkout_state(self, session_id: str) -> None:
        self._cancel_pending_questions(session_id)
        if session_id in self._bg_managers:
            self._bg_managers[session_id].reset_tracking()
        self._turn_counters.pop(session_id, None)
        self._interact_counters.pop(session_id, None)
        self._session_modes.pop(session_id, None)
        self._pending_session_titles.pop(session_id, None)
        self._pending_memory_extractions.pop(session_id, None)

    async def _checkout_internal(
        self, session_id: str, checkpoint_id: str, position: str
    ) -> tuple[dict, str | None]:
        session_info = self._index.get(session_id)
        if not session_info:
            raise ValueError(f"Session '{session_id}' not found")

        session_dir = self._workspace / session_id
        conv_log = ConversationLog(session_dir)
        conv_log.load()

        checkpoint = conv_log.checkout(checkpoint_id, position)

        self._reset_checkout_state(session_id)

        self._index.update_status(session_id, SessionStatus.INTERRUPTED)
        emit(
            self._event_handler,
            "session:rewind",
            session_id,
            checkpoint_id=checkpoint_id,
        )

        return checkpoint, conv_log.leaf_id

    async def checkout(
        self, session_id: str, checkpoint_id: str, position: str
    ) -> dict:
        """Checkout a session to a position relative to a user checkpoint."""
        checkpoint, _ = await self._checkout_internal(
            session_id, checkpoint_id, position
        )
        return checkpoint

    async def rewind(self, session_id: str, checkpoint_id: str) -> dict:
        """Rewind a session to just before the given user message checkpoint."""
        checkpoint = await self.checkout(session_id, checkpoint_id, "before")
        return {"id": checkpoint["id"], "content": checkpoint["content"]}

    async def switch_branch(self, session_id: str, checkpoint_id: str) -> dict:
        """Switch a session to the branch ending at the given user checkpoint."""
        checkpoint, leaf_id = await self._checkout_internal(
            session_id, checkpoint_id, "turn_end"
        )
        return {"id": checkpoint["id"], "leaf_id": leaf_id}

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

    async def _register_interactive_session(
        self, session_id: str, session: InteractiveSession,
    ) -> None:
        old = self._interactive_sessions.get(session_id)
        if old is not None and old is not session:
            old._closed = True
        self._interactive_sessions[session_id] = session

    async def _unregister_interactive_session(
        self, session_id: str, session: InteractiveSession,
    ) -> None:
        """注销交互式 session，仅当当前注册的 session 与传入的相同时才移除。"""
        current = self._interactive_sessions.get(session_id)
        if current is session:
            del self._interactive_sessions[session_id]

    async def send_interactive_stdin(self, session_id: str, data: str) -> bool:
        session = self._interactive_sessions.get(session_id)
        if session is None:
            return False
        if session.closed:
            self._interactive_sessions.pop(session_id, None)
            return False
        await session.send_stdin(data)
        return True

    def take_pending_session_title(self, session_id: str) -> dict[str, str] | None:
        return self._pending_session_titles.pop(session_id, None)

    def take_pending_memory_extraction(self, session_id: str) -> dict | None:
        return self._pending_memory_extractions.pop(session_id, None)

    async def finalize_pending_memory_extraction(self, session_id: str, pending: dict | None) -> None:
        if not pending:
            return
        try:
            logger.info("[Memory:提取] session=%s 开始 LLM 提取，skill=%s", session_id, pending.get("skill_name"))
            memories = await extract_memories(
                self._profile, pending["messages"],
                session_id=session_id,
                session_path=pending.get("session_path", ""),
                session_name=pending.get("session_name", ""),
            )
            logger.info("[Memory:提取] session=%s LLM 返回 %d 条记忆", session_id, len(memories))
            for mem in memories:
                self._memory_store.add(
                    type=mem["type"], content=mem["content"],
                    source_session=session_id,
                    user_id=pending.get("user_id"),
                    skill_name=pending.get("skill_name"),
                )
        except Exception:
            logger.exception("[Memory:提取] session=%s 提取失败", session_id)

    async def finalize_pending_session_title(
        self, session_id: str, pending: dict[str, str] | None
    ) -> None:
        if not pending:
            return

        session_info = self._index.get(session_id)
        if not session_info or session_info.intent:
            return

        generated_title = await _maybe_generate_session_title(
            self._profile,
            pending["first_user_input"],
            first_assistant_output=pending["first_assistant_output"],
            session_id=session_id,
            session_path=pending["session_path"],
            session_name=pending["session_name"],
        )
        if generated_title:
            self._index.update_intent(session_id, generated_title)

    async def delete_session(self, session_id: str) -> bool:
        """Delete persisted data and in-memory state for a session."""
        session = self._index.get(session_id)
        if not session:
            return False

        bg_manager = self._bg_managers.get(session_id)
        if bg_manager and bg_manager.has_running():
            await bg_manager.stop_all()

        self._cancel_pending_questions(session_id)
        self._bg_managers.pop(session_id, None)
        self._turn_counters.pop(session_id, None)
        self._interact_counters.pop(session_id, None)
        self._session_modes.pop(session_id, None)
        self._pending_session_titles.pop(session_id, None)
        self._pending_memory_extractions.pop(session_id, None)
        self._agent_ask_locks.pop(session_id, None)
        self._session_skill_name_cache.pop(session_id, None)
        interactive = self._interactive_sessions.pop(session_id, None)
        if interactive is not None:
            for task in (interactive._forward_task, interactive._reader_task):
                if task is not None and not task.done():
                    task.cancel()
        sandbox = self._sandboxes.pop(session_id, None)
        if sandbox is not None:
            await sandbox.stop()

        conv_log = ConversationLog(self._workspace / session_id)
        conv_log.delete_files()
        return self._index.delete(session_id)

    def reset_skill_test(self, session_id: str, source_session_id: str | None = None) -> bool:
        """Reset a skill test session by clearing history and regenerating skills.

        Deletes session.jsonl to clear conversation history, recreates .agent/skills
        directory with builtin skills, and optionally copies skills from source session.

        Args:
            session_id: The test session to reset
            source_session_id: Optional source session to copy local_develop skills from

        Returns:
            True if successful, False otherwise
        """
        import shutil

        session_dir = self._workspace / session_id
        if not session_dir.exists():
            return False

        try:
            # Delete session.jsonl to clear conversation history
            session_jsonl = session_dir / ".agent" / "session.jsonl"
            if session_jsonl.exists():
                session_jsonl.unlink()

            # Delete and regenerate .agent/skills directory
            skills_dir = session_dir / ".agent" / "skills"
            if skills_dir.exists():
                shutil.rmtree(skills_dir)

            # Recreate skills directory and copy builtin skills
            skills_dir.mkdir(parents=True, exist_ok=True)
            _sync_builtin_skills(session_dir)

            # If source_session_id is provided, copy skills from source
            if source_session_id:
                from blade_agent.core.skill_registry import _extract_skill_meta_from_content

                source_dir = self._workspace / source_session_id
                source_skill = source_dir / "skill_data"

                if source_skill.exists() and source_skill.is_dir():
                    try:
                        skill_md = source_skill / "SKILL.md"
                        if skill_md.exists() and skill_md.is_file():
                            content = skill_md.read_text(encoding="utf-8")
                            skill_name, _ = _extract_skill_meta_from_content(
                                content, fallback_name="skill_data"
                            )

                            test_skill_dest = (
                                session_dir / ".agent" / "skills" / f"local_develop____{skill_name}"
                            )
                            if test_skill_dest.exists():
                                shutil.rmtree(test_skill_dest)
                            shutil.copytree(source_skill, test_skill_dest)
                    except Exception:
                        pass

            return True
        except Exception as e:
            import logging

            logging.error(f"Failed to reset skill test: {e}")
            return False
