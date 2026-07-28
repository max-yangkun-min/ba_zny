"""Internal helpers extracted from engine.py to stay within PyArmor trial limits."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import string
import uuid
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Iterator

import yaml

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient as LLMClientProtocol
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.core.tracing import TRACE_SOURCE_HEADER, build_trace_headers, extract_trace_context

from ._async_io import run_sync_cancellation_safe
from .checkpoints import (
    ROOT_SNAPSHOT_KEY,
    SKILL_EDITOR_SOLUTION_ID,
    FileSnapshotStore,
    is_file_checkpoints_enabled,
)
from .network_env import NetworkEnv, resolve_registry
from .fork_pause import ChildPauseState
from .memory import (
    has_explicit_memory_request,
    is_low_value_session,
)
from .orchestrator import load_tasks_from_plan_yaml
from .orchestrator.chat_history import (
    _emit_and_persist_tool_bridge,
    _emit_and_persist_tool_ui,
    normalize_runtime_entry_in_place,
)
from .sandbox import SandboxConfig
from .sessions.compaction.token_budget import estimate_tokens
from .solutions import BizRole, GENERAL_CHAT_SOLUTION_ID, Solution, compile_template
from .skills.registry import copy_skill_common

logger = logging.getLogger(__name__)

_SESSION_TITLE_SYSTEM_PROMPT = (
    "你是一个会话标题生成器。"
    "请根据第一次用户输入和第一次助手输出，生成一个简短的中文标题。"
    "标题的生成要更多地考虑用户输入的内容和意图，而不是助手输出的细节。"
    "只输出标题本身，不要解释，不要换行，不要引号，不要前缀。"
    "标题尽量控制在 25 个中文字符以内。"
)

_SESSION_TITLE_SYSTEM_PROMPT_MULTI = (
    "你是一个会话标题生成器。"
    "请根据下方前几轮用户与助手的对话摘录，概括用户的主要意图，生成一个简短的中文标题。"
    "只输出标题本身，不要解释，不要换行，不要引号，不要前缀。"
    "标题尽量控制在 25 个中文字符以内。"
)

# 第 N 条用户消息后首次生成标题；之后每 REFRESH_EVERY 轮刷新一次
AUTO_TITLE_AFTER_USER_MESSAGES = 1
AUTO_TITLE_REFRESH_EVERY = 3

_SYSTEM_REMINDER_MESSAGE_RE = re.compile(
    r"^\s*<system-reminder>\s*[\s\S]*?\s*</system-reminder>\s*$",
    re.IGNORECASE,
)


def _is_internal_user_message(message: dict[str, Any]) -> bool:
    if message.get("role") != "user":
        return False
    return bool(
        _SYSTEM_REMINDER_MESSAGE_RE.match(
            extract_message_text(message.get("content", ""))
        )
    )


def _title_message_text(message: dict[str, Any]) -> str:
    display_content = message.get("_display_content")
    if message.get("role") == "user" and display_content is not None:
        return extract_message_text(display_content)
    return extract_message_text(message.get("content", ""))


def count_user_message_entries(entries: list[dict[str, Any]]) -> int:
    n = 0
    for entry in entries:
        if entry.get("kind") != "message":
            continue
        msg = entry.get("message")
        if (
            isinstance(msg, dict)
            and msg.get("role") == "user"
            and not _is_internal_user_message(msg)
        ):
            n += 1
    return n


def _apply_session_setup_snapshot(
    session_manager: Any, session_id: str, solution: Solution
) -> Solution:
    read_snapshot = getattr(session_manager, "read_session_setup_snapshot", None)
    if read_snapshot is None:
        return solution
    snapshot = read_snapshot(session_id)
    if not isinstance(snapshot, dict) or snapshot.get("solution_id") != solution.id:
        return solution
    biz_role_id = snapshot.get("biz_role_id")
    prompt_source = snapshot.get("prompt_source")
    if not isinstance(biz_role_id, str) or not isinstance(prompt_source, str):
        return solution
    setup_dir_value = snapshot.get("role_setup_dir")
    setup_dir = (
        Path(setup_dir_value)
        if isinstance(setup_dir_value, str)
        else solution.source_dir
    )
    role = BizRole(
        id=biz_role_id,
        name=str(snapshot.get("biz_role_name") or biz_role_id),
        version=str(snapshot.get("biz_role_version") or ""),
        setup_dir=setup_dir,
        layout_type=str(snapshot.get("layout_type"))
        if isinstance(snapshot.get("layout_type"), str)
        else None,
        initial_mode=str(snapshot.get("initial_mode"))
        if isinstance(snapshot.get("initial_mode"), str)
        else None,
        initial_message=(
            str(snapshot.get("initial_message"))
            if isinstance(snapshot.get("initial_message"), str)
            else None
        ),
        compiled_template=compile_template(
            prompt_source,
            name=f"session:{session_id}:setup",
        ),
    )
    return replace(solution, roles=(role,))


def _build_virtual_solution_from_session_setup_snapshot(
    session_manager: Any,
    session_id: str,
) -> tuple[Solution | None, str | None]:
    read_snapshot = getattr(session_manager, "read_session_setup_snapshot", None)
    if read_snapshot is None:
        return None, None
    snapshot = read_snapshot(session_id)
    if not isinstance(snapshot, dict):
        return None, None
    if not bool(snapshot.get("virtual_solution")):
        return None, None
    prompt_source = snapshot.get("prompt_source")
    if not isinstance(prompt_source, str) or not prompt_source.strip():
        return None, None
    solution_id = (
        str(snapshot.get("solution_id") or "prod_agent").strip() or "prod_agent"
    )
    biz_role_id = str(snapshot.get("biz_role_id") or "default").strip() or "default"
    biz_role_name = (
        str(snapshot.get("biz_role_name") or biz_role_id).strip() or biz_role_id
    )
    setup_dir_value = snapshot.get("role_setup_dir")
    setup_dir = Path(setup_dir_value) if isinstance(setup_dir_value, str) else Path(".")
    role = BizRole(
        id=biz_role_id,
        name=biz_role_name,
        setup_dir=setup_dir,
        compiled_template=compile_template(
            prompt_source,
            name=f"session:{session_id}:virtual-setup",
        ),
    )
    solution = Solution(
        id=solution_id,
        name=solution_id,
        version="prod-agent",
        layout_type="default",
        source_dir=setup_dir,
        compiled_template=role.compiled_template,
        roles=(role,),
    )
    return solution, biz_role_id


def _with_parent_fork_tool_call_id(
    entry: dict[str, Any],
    parent_tool_call_id: str | None,
) -> dict[str, Any]:
    parent_id = str(parent_tool_call_id or "")
    message = entry.get("message")
    if not parent_id:
        return entry
    if not isinstance(message, dict) and isinstance(entry.get("role"), str):
        enriched = dict(entry)
        enriched["_parent_fork_tool_call_id"] = parent_id
        return enriched
    if not isinstance(message, dict):
        return entry
    enriched = dict(entry)
    enriched_message = dict(message)
    enriched_message["_parent_fork_tool_call_id"] = parent_id
    enriched["message"] = enriched_message
    return enriched


def build_auto_title_conversation_excerpt(
    entries: list[dict[str, Any]],
    *,
    max_rounds: int = 3,
    max_chars_per_turn: int = 450,
    recent: bool = False,
) -> str:
    """从 history entries 抽取 user/assistant 文本，供自动标题 LLM 使用。

    recent=True 时取最近 max_rounds 轮（用于 refresh），否则取最前 max_rounds 轮。
    """
    message_entries: list[dict[str, Any]] = [
        e
        for e in entries
        if e.get("kind") == "message"
        and isinstance(e.get("message"), dict)
        and not _is_internal_user_message(e["message"])
    ]

    pairs: list[tuple[str, str]] = []
    i = 0
    while i < len(message_entries):
        msg = message_entries[i]["message"]
        if msg.get("role") != "user":
            i += 1
            continue
        utext = _title_message_text(msg)[:max_chars_per_turn]
        atext = ""
        i += 1
        while i < len(message_entries):
            am = message_entries[i]["message"]
            if am.get("role") == "assistant":
                atext = extract_message_text(am.get("content", ""))[:max_chars_per_turn]
                i += 1
                break
            if am.get("role") == "user":
                break
            i += 1
        pairs.append((utext, atext))

    selected = pairs[-max_rounds:] if recent else pairs[:max_rounds]
    parts: list[str] = []
    for utext, atext in selected:
        parts.append(f"用户：{utext or '（空）'}")
        parts.append(f"助手：{atext or '（空）'}")
    return "\n".join(parts)


_CHILD_AGENT_ASKUSER_INSTRUCTION = (
    "重要说明：你是一个子智能体。你的文本输出只会作为任务结论返回给父智能体，用户不会直接看到。"
    "如果你需要向用户提问、确认信息或请求澄清，必须调用 AskUserQuestion 工具；这是你与用户沟通的唯一渠道。"
    "不要把问题直接写在 assistant 消息里。"
)


def build_sandbox_config(
    host_config: Any,
    *,
    network_env: NetworkEnv | None = None,
) -> SandboxConfig:
    configured_pip = getattr(host_config, "sandbox_pip_index_url", "")
    configured_npm = getattr(host_config, "sandbox_npm_config_registry", "")
    if network_env is not None:
        configured_pip, configured_npm = resolve_registry(
            configured_pip=configured_pip,
            configured_npm=configured_npm,
            network_env=network_env,
        )
    return SandboxConfig(
        image=host_config.sandbox_image,
        pip_index_url=configured_pip,
        npm_config_registry=configured_npm,
        max_pipe_capture_bytes=host_config.sandbox_max_pipe_capture_bytes,
        daemon_enabled=getattr(host_config, "sandbox_daemon_enabled", False),
        temp_mem_limit=getattr(host_config, "sandbox_temp_mem_limit", "768m"),
        temp_cpu_shares=getattr(host_config, "sandbox_temp_cpu_shares", 512),
        temp_storage_size=getattr(host_config, "sandbox_temp_storage_size", "5G"),
        persistent_mem_limit=getattr(host_config, "sandbox_persistent_mem_limit", "4g"),
        persistent_cpu_shares=getattr(
            host_config, "sandbox_persistent_cpu_shares", 1024
        ),
        persistent_storage_size=getattr(
            host_config, "sandbox_persistent_storage_size", "8G"
        ),
        pids_limit=getattr(host_config, "sandbox_pids_limit", 512),
        browser_mirror_enabled=getattr(host_config, "sandbox_browser_mirror_enabled", False),
        browser_seccomp=getattr(host_config, "sandbox_browser_seccomp", "unconfined"),
        browser_persist_profile=getattr(
            host_config, "sandbox_browser_persist_profile", False
        ),
        browser_profile_ttl=getattr(
            host_config, "sandbox_browser_profile_ttl", "168h"
        ),
    )


def sync_session_skills(skill_root: Path, registry: Any) -> list[str]:
    """Copy registered skill sources into the session skill directory."""
    target_dir = skill_root
    target_dir.mkdir(parents=True, exist_ok=True)

    written: list[str] = []
    copied_src: set[Path] = set()
    for meta in registry.all_unique():
        src_dir = getattr(meta, "source_dir", None)
        if src_dir is None:
            continue
        src = Path(src_dir).resolve()
        if not src.is_dir() or src in copied_src:
            continue
        dest = target_dir / meta.dir_name
        if dest.exists():
            shutil.rmtree(dest)
        copy_skill_common(src, target_dir, meta.dir_name)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(src, dest)
        written.append(meta.dir_name)
        copied_src.add(src)
    return written


def _llm_visible_message(message: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in message.items() if not key.startswith("_")}


def _memory_visible_message(message: dict[str, Any]) -> dict[str, Any]:
    visible = _llm_visible_message(message)
    display_content = message.get("_display_content")
    if message.get("role") == "user" and isinstance(display_content, str):
        visible["content"] = display_content
    return visible


def write_session_skill_sources_manifest(
    skill_root: Path, synced_from_sources: list[str]
) -> None:
    skill_root.mkdir(parents=True, exist_ok=True)
    manifest = {
        "version": 1,
        "synced_from_sources": synced_from_sources,
        "last_sync": datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z"),
    }
    (skill_root / ".sources.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def read_session_skill_sources_manifest(skill_root: Path) -> set[str]:
    manifest_path = skill_root / ".sources.json"
    if not manifest_path.is_file():
        return set()
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        logger.warning(
            "failed to read session skill manifest: %s", manifest_path, exc_info=True
        )
        return set()

    entries = payload.get("synced_from_sources")
    if not isinstance(entries, list):
        return set()
    return {item.strip() for item in entries if isinstance(item, str) and item.strip()}


def _find_session_skill(
    skill_registry: Any, session_skill_root: Path, skill_id: str
) -> Any | None:
    for meta in skill_registry.get_session_skills(session_skill_root):
        if skill_id in meta.aliases():
            return meta
    return None


def prepare_sandbox_skill_mount(
    workspace_root: Path,
    skill_source_paths: tuple[Path, ...],
    registry: Any,
) -> Path | None:
    if not skill_source_paths:
        return None
    if len(skill_source_paths) == 1:
        return skill_source_paths[0]

    mount_root = workspace_root / ".sandbox-skill-sources"
    if mount_root.exists():
        shutil.rmtree(mount_root)
    mount_root.mkdir(parents=True, exist_ok=True)
    copied_src: set[Path] = set()
    for meta in registry.all_unique():
        src_dir = getattr(meta, "source_dir", None)
        if src_dir is None:
            continue
        src = Path(src_dir).resolve()
        if src in copied_src:
            continue
        dest = mount_root / meta.dir_name
        if dest.exists():
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        copy_skill_common(src, mount_root, meta.dir_name)
        # Always copy: Docker sandbox only mounts mount_root, so absolute
        # symlinks to host paths become dangling inside the container.
        shutil.copytree(src, dest)
        copied_src.add(src)
    return mount_root


def prepare_builtin_skill_mount(
    workspace_root: Path,
    source_dirs: Iterable[Path],
) -> Path:
    """Materialize builtin Skills once under the host-visible workspace mount."""
    mount_root = workspace_root / ".builtin-skills"
    mount_root.mkdir(parents=True, exist_ok=True)
    for existing in mount_root.iterdir():
        if existing.is_dir():
            shutil.rmtree(existing)
        else:
            existing.unlink()
    for source in source_dirs:
        shutil.copytree(source, mount_root / source.name)
    return mount_root


def short_session_id() -> str:
    chars = string.ascii_lowercase + string.digits
    now = datetime.now(timezone.utc)
    rand = "".join(chars[b % len(chars)] for b in os.urandom(8))
    return f"{now.strftime('%Y-%m%d-%H%M')}-{rand}"


def extract_message_text(message: Any) -> str:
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


def build_loop_turn_id_factory(loop_name: str) -> Callable[[int], str]:
    first_turn_id = str(uuid.uuid4())

    def _factory(turn_number: int) -> str:
        if turn_number == 1:
            return first_turn_id
        return f"turn:{loop_name}:{turn_number}:{uuid.uuid4().hex}"

    return _factory


def fallback_session_title(first_user_input: str) -> str | None:
    title = re.sub(r"\s+", " ", first_user_input).strip()
    title = title[:80].strip()
    return title or None


async def maybe_generate_session_title(
    llm: LLMClientProtocol,
    profile: Any,
    first_user_input: str,
    first_assistant_output: str,
    *,
    conversation_excerpt: str = "",
    trace_context: dict[str, str] | None = None,
) -> str | None:
    excerpt = conversation_excerpt.strip()
    fallback_title = fallback_session_title(first_user_input)
    if excerpt:
        system_prompt = _SESSION_TITLE_SYSTEM_PROMPT_MULTI
        user_content = f"对话摘录：\n{excerpt}\n\n请生成标题。"
    else:
        system_prompt = _SESSION_TITLE_SYSTEM_PROMPT
        user_content = (
            "第一次用户输入：\n"
            f"{first_user_input.strip() or '(空)'}\n\n"
            "第一次助手输出：\n"
            f"{first_assistant_output.strip() or '(空)'}\n\n"
            "请生成标题。"
        )

    config = LLMRequestConfig(model=profile.model)
    trace_session_id, chat_run_id, _ = extract_trace_context(trace_context)
    headers = (
        build_trace_headers(
            trace_session_id,
            chat_run_id,
            "meta:title",
            source=str((trace_context or {}).get(TRACE_SOURCE_HEADER, "ui")),
        )
        if trace_session_id and chat_run_id
        else None
    )
    from .eval_headers import ROOT_AGENT_ID, merge_eval_headers

    config = config.with_extra_headers(
        merge_eval_headers(
            headers,
            trace_session_id,
            agent_id=ROOT_AGENT_ID,
            agent_kind="main",
            call_role="meta:title",
        )
    )

    try:
        response = await llm.complete(
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_content},
            ],
            config=config,
        )
    except Exception:
        logger.warning(
            "session title request failed; using fallback title (session_id=%s, model=%s)",
            trace_session_id or "unknown",
            profile.model,
            exc_info=True,
        )
        return fallback_title

    title = extract_message_text(response.get("content", "")).strip()
    if not title:
        logger.warning(
            "session title response was empty; using fallback title "
            "(session_id=%s, model=%s)",
            trace_session_id or "unknown",
            profile.model,
        )
        return fallback_title
    title = title.splitlines()[0].strip()
    title = re.sub(r"^\s*(?:标题|title)\s*[:：-]\s*", "", title, flags=re.IGNORECASE)
    title = title.strip("\"'`''「」『』[]()（）【】<>《》")
    title = re.sub(r"\s+", " ", title).strip().rstrip("。．.!！？?：:;,，；")
    title = title[:28].strip()
    return title or fallback_title


class EngineHelperMixin:
    def get_session_sandbox(self, session_id: str) -> Path:
        return self._session_manager.sandbox_workspace_for_session(session_id)

    # -- skill-editor file checkpoints -------------------------------------
    def _file_checkpoints_active(self, session_id: str) -> bool:
        """Gate: feature flag on AND this is a skill_editor session."""
        if not is_file_checkpoints_enabled():
            return False
        info = self._session_manager.index.get(session_id)
        return bool(
            info and getattr(info, "solution_id", None) == SKILL_EDITOR_SOLUTION_ID
        )

    def _file_snapshot_store(self, session_id: str) -> FileSnapshotStore:
        root = self._session_manager.blade_meta_dir(session_id) / "file-snapshots"
        return FileSnapshotStore(root)

    def _skill_data_dir(self, session_id: str) -> Path:
        # Persistent skill_editor sessions resolve skill_data under the shared
        # user home, so use the sandbox workspace, NOT user_workspace().
        return self.get_session_sandbox(session_id) / "skill_data"

    def _reject_rewind_if_chat_running(self, session_id: str) -> None:
        """Reject a destructive rewind/restore if a chat turn is still active.

        The running agent still holds the branch tip and keeps appending; a
        truncate or file restore now would orphan history or get overwritten.
        The picker disables this while streaming, but another tab / direct API
        bypasses the UI, so the backend must guard too.
        """
        chat_task = self._chat_orchestrator.running_tasks.get(session_id)
        if chat_task is not None and not chat_task.done():
            raise ValueError("会话正在进行中，请等待本轮结束后再回溯")

    @contextmanager
    def _file_checkpoint_operation(self, session_id: str) -> Iterator[None]:
        """Make a file restore/rewind mutually exclusive with new chat runs."""

        self._reject_rewind_if_chat_running(session_id)
        preparing_chats = self._chat_orchestrator._chat_entry_operations
        active = self._chat_orchestrator._file_checkpoint_operations
        if session_id in preparing_chats:
            raise ValueError("会话正在进行中，请等待本轮结束后再回溯")
        if session_id in active:
            raise ValueError("会话正在执行回溯，请等待操作完成")
        active.add(session_id)
        try:
            yield
        finally:
            active.discard(session_id)

    @contextmanager
    def _chat_operation(self, session_id: str) -> Iterator[None]:
        """Reserve a session before chat preparation can write history/files."""

        active_files = self._chat_orchestrator._file_checkpoint_operations
        active_chats = self._chat_orchestrator._chat_entry_operations
        if session_id in active_files:
            raise RuntimeError(
                f"Session '{session_id}' is restoring a checkpoint"
            )
        if session_id in active_chats:
            raise RuntimeError(f"Session '{session_id}' is already running")
        active_chats.add(session_id)
        try:
            yield
        finally:
            active_chats.discard(session_id)

    async def _resnapshot_current_tip(self, session_id: str, tip: str | None) -> None:
        """Re-capture skill_data/ under the current tip after a files-only restore.

        Files-only restore changes the on-disk files without moving the
        conversation tip, so the tip's existing (write-once) manifest goes stale.
        Overwrite it so continuing from this tip — and any later rewind back to
        it — reflects the files the user actually continued from.
        """
        if not self._file_checkpoints_active(session_id):
            return
        try:
            snapshot_store = self._file_snapshot_store(session_id)
            skill_data_dir = self._skill_data_dir(session_id)

            def _resnapshot() -> None:
                history_store = self._session_manager.history_store(session_id)
                snapshot_store.snapshot(
                    skill_data_dir,
                    tip or ROOT_SNAPSHOT_KEY,
                    overwrite=True,
                    base_keys=[
                        *history_store.ancestor_chain_ids(tip),
                        ROOT_SNAPSHOT_KEY,
                    ],
                )

            await run_sync_cancellation_safe(_resnapshot)
        except Exception:
            logger.warning(
                "resnapshot after code restore failed session=%s",
                session_id,
                exc_info=True,
            )

    async def _restore_skill_files(self, session_id: str, target: str | None) -> bool:
        """Reconcile skill_data/ to the nearest snapshot at/above ``target``.

        Returns whether files were restored (False when the feature is inactive
        or no snapshot exists for the target chain). Errors propagate: this is
        an explicit, user-initiated restore, so a corrupt snapshot must surface
        rather than report false success. Emits ``workspace:changed`` so the
        frontend file panels refetch.
        """
        if not self._file_checkpoints_active(session_id):
            return False
        snapshot_store = self._file_snapshot_store(session_id)
        skill_data_dir = self._skill_data_dir(session_id)

        def _restore() -> bool:
            store = self._session_manager.history_store(session_id)
            keys = [*store.ancestor_chain_ids(target), ROOT_SNAPSHOT_KEY]
            return snapshot_store.restore(skill_data_dir, keys)

        restored = await run_sync_cancellation_safe(_restore)
        if restored:
            emit(
                self._event_handler_for_session(session_id),
                "workspace:changed",
                session_id,
                loop_name="root",
            )
        return restored

    def _get_existing_modern_session(self, session_id: str):
        session = self.get_session(session_id)
        if session is None:
            raise ValueError(f"Session '{session_id}' not found")
        self._session_manager.assert_modern_layout(session_id)
        return session

    def set_session_example(self, session_id: str, is_example: bool):
        return self._session_manager.index.set_example(session_id, is_example)

    def rename_session(self, session_id: str, intent: str):
        return self._session_manager.index.set_intent(session_id, intent)

    def get_messages(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        self._get_existing_modern_session(session_id)
        store = self._session_manager.history_store(session_id)
        return store.entries(branch_tip=branch_tip)

    def get_context_stats(
        self,
        session_id: str,
        *,
        branch_tip: str | None = None,
    ) -> dict[str, Any]:
        history_store = self._session_manager.history_store(session_id)
        context_builder = self._session_manager.context_builder(session_id)
        history_entries = history_store.entries(branch_tip=branch_tip)
        messages = context_builder.build_llm_context(branch_tip=branch_tip)
        session_config = self._session_manager.get_session_config(session_id)
        profile = self.resolve_model_profile(session_config.model)
        context_window = (
            profile.context_window if profile.context_window > 0 else 128_000
        )
        return {
            "tokens_used": estimate_tokens(
                messages,
                history_entries=history_entries,
                supports_vision=profile.supports_vision,
            ),
            "context_window": context_window,
            "compaction_ratio": self._config.compaction_ratio,
        }

    def resync_session_skills(self, session_id: str) -> dict[str, int]:
        session = self._get_existing_modern_session(session_id)
        solution_id = getattr(session, "solution_id", None)
        if solution_id and solution_id != GENERAL_CHAT_SOLUTION_ID:
            return {"copied": 0, "removed": 0, "preserved": 0}
        skill_root = self._session_manager.sandbox_skill_root(session_id)
        skill_root.parent.mkdir(parents=True, exist_ok=True)

        synced_from_sources = read_session_skill_sources_manifest(skill_root)
        preserved_dirs: list[tuple[Path, str]] = []
        removed = 0
        if skill_root.is_dir():
            for org_dir in sorted(skill_root.iterdir(), key=lambda item: item.name):
                if org_dir.name == ".sources.json" or not org_dir.is_dir():
                    continue
                if org_dir.name == "_common":
                    continue

                common_dir = org_dir / "_common"
                org_has_synced_skill = False
                for entry in sorted(org_dir.iterdir(), key=lambda item: item.name):
                    if not entry.is_dir() or entry.name == "_common":
                        continue
                    dir_name = entry.relative_to(skill_root).as_posix()
                    if dir_name in synced_from_sources:
                        removed += 1
                        org_has_synced_skill = True
                    else:
                        preserved_dirs.append((entry, dir_name))
                if common_dir.is_dir() and not org_has_synced_skill:
                    preserved_dirs.append(
                        (common_dir, common_dir.relative_to(skill_root).as_posix())
                    )

        if not self._skill_source_paths:
            return {
                "copied": 0,
                "removed": 0,
                "preserved": len(preserved_dirs),
            }

        copied_dirs: list[tuple[Path, str]] = []
        copied_src: set[Path] = set()
        for meta in self._skill_registry.all_unique():
            src_dir = getattr(meta, "source_dir", None)
            if src_dir is None:
                continue
            src = Path(src_dir).resolve()
            if not src.is_dir() or src in copied_src:
                continue
            copied_dirs.append((src, meta.dir_name))
            copied_src.add(src)

        if not copied_dirs and not preserved_dirs and not removed:
            return {"copied": 0, "removed": 0, "preserved": 0}

        temp_root = skill_root.with_name(f"{skill_root.name}.new")
        backup_root = skill_root.with_name(f"{skill_root.name}.old")
        if temp_root.exists():
            shutil.rmtree(temp_root, ignore_errors=True)
        if backup_root.exists():
            shutil.rmtree(backup_root, ignore_errors=True)

        temp_root.mkdir(parents=True, exist_ok=False)
        try:
            for preserved_dir, dir_name in preserved_dirs:
                dest = temp_root / dir_name
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(preserved_dir, dest)
            synced_dir_names: list[str] = []
            for src_dir, dir_name in copied_dirs:
                copy_skill_common(src_dir, temp_root, dir_name)
                dest = temp_root / dir_name
                if dest.exists():
                    shutil.rmtree(dest)
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(src_dir, dest)
                synced_dir_names.append(dir_name)
            write_session_skill_sources_manifest(temp_root, synced_dir_names)
        except Exception:
            shutil.rmtree(temp_root, ignore_errors=True)
            raise

        backup_created = False
        try:
            if skill_root.exists():
                skill_root.rename(backup_root)
                backup_created = True
            temp_root.rename(skill_root)
        except Exception:
            if temp_root.exists():
                shutil.rmtree(temp_root, ignore_errors=True)
            if backup_created and backup_root.exists() and not skill_root.exists():
                try:
                    backup_root.rename(skill_root)
                except Exception:
                    logger.exception(
                        "failed to restore skill root after resync rollback: %s",
                        skill_root,
                    )
            raise

        if backup_root.exists():
            try:
                shutil.rmtree(backup_root)
            except Exception:
                logger.warning(
                    "failed to remove resync backup directory: %s", backup_root
                )

        self._skill_registry.invalidate_session_skills(skill_root)

        return {
            "copied": len(copied_dirs),
            "removed": removed,
            "preserved": len(preserved_dirs),
        }

    async def _queue_post_chat_tasks(
        self,
        session_id: str,
        *,
        message: Any,
        interaction_start: int,
        should_generate_title: bool,
        is_title_refresh: bool = False,
        interaction_messages: tuple[dict[str, Any], ...] | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> None:
        history = await asyncio.to_thread(
            self._session_manager.history_store, session_id
        )
        if interaction_messages is None:
            interaction_messages_list = [
                _memory_visible_message(entry["message"])
                for entry in history.entries()[interaction_start:]
                if isinstance(entry, dict) and "message" in entry
            ]
        else:
            interaction_messages_list = [
                _memory_visible_message(message) for message in interaction_messages
            ]

        if should_generate_title:
            first_assistant_output = next(
                (
                    extract_message_text(entry.get("content", ""))
                    for entry in interaction_messages_list
                    if entry.get("role") == "assistant"
                ),
                "",
            )
            all_entries = history.entries()
            excerpt = build_auto_title_conversation_excerpt(
                all_entries, recent=is_title_refresh
            )
            first_user_for_fallback = ""
            for entry in all_entries:
                if entry.get("kind") != "message":
                    continue
                msg = entry.get("message")
                if (
                    isinstance(msg, dict)
                    and msg.get("role") == "user"
                    and not _is_internal_user_message(msg)
                ):
                    first_user_for_fallback = _title_message_text(msg)
                    break
            if not first_user_for_fallback.strip():
                first_user_for_fallback = extract_message_text(message)
            self._pending_session_titles[session_id] = {
                "first_user_input": first_user_for_fallback,
                "first_assistant_output": first_assistant_output,
                "conversation_excerpt": excerpt,
                "trace_context": dict(trace_context or {}),
                "is_refresh": is_title_refresh,
            }

        if self._memory_store is None:
            return
        all_messages = [
            _memory_visible_message(entry["message"])
            for entry in history.entries()
            if isinstance(entry, dict) and "message" in entry
        ]
        session = self.get_session(session_id)
        if session is not None and not getattr(session, "memory_enabled", True):
            return
        if is_low_value_session(all_messages):
            return

        # 技能归因不再从消息扫描推断：写记忆时由智能体经 blade memory write --skill 自填
        detected_skill = None

        self._pending_memory_extractions[session_id] = {
            "messages": all_messages,
            "user_id": session.user_id if session is not None else None,
            "skill_name": detected_skill,
            "solution_id": session.solution_id if session is not None else None,
            "biz_role_id": session.biz_role_id if session is not None else None,
            "trace_context": dict(trace_context or {}),
            "last_user_message_at": datetime.now(timezone.utc).isoformat(),
            "force_review": has_explicit_memory_request(interaction_messages_list),
        }
        self._schedule_pending_memory_review(session_id)

    @staticmethod
    def _build_plan_summary(plan_yaml: str) -> str:
        if not plan_yaml.strip():
            return "（规划阶段无产出）"
        try:
            data = yaml.safe_load(plan_yaml)
        except yaml.YAMLError as exc:
            return f"计划文件存在 YAML 语法错误：{exc}"
        if not isinstance(data, dict):
            return "计划文件格式无效"
        title = str(data.get("title") or "").strip()
        objective = str(data.get("objective") or "").strip()
        lines = ["## 计划摘要"]
        if title:
            lines.append(f"标题: {title}")
        if objective:
            lines.append(f"目标: {objective}")
        lines.append("已记录 PLAN.yaml，可开始执行。")
        return "\n".join(lines)

    def _remember_session_event_handler(
        self,
        session_id: str,
        event_handler: EventHandler | None,
    ) -> None:
        if event_handler is None:
            return
        self._session_event_handlers[session_id] = event_handler

    def _record_fork_entry(
        self,
        session_id: str,
        loop_name: str,
        entry: dict[str, Any],
        event_handler: EventHandler | None = None,
    ) -> str:
        history_store = self._session_manager.history_store(session_id)
        normalized = normalize_runtime_entry_in_place(entry)
        entry_payload = dict(normalized.entry)
        if isinstance(entry_payload.get("kind"), str):
            payload = dict(entry_payload)
            payload["loop_name"] = loop_name
        else:
            payload = {
                "kind": "message",
                "loop_name": loop_name,
                "message": entry_payload,
            }
        if normalized.turn_id:
            payload["id"] = normalized.turn_id
        entry_id = history_store.append(payload)
        current_branch_tip_ref = [entry_id]
        if normalized.ui is not None:
            _emit_and_persist_tool_ui(
                entry_payload,
                normalized.ui,
                history_store=history_store,
                current_branch_tip_ref=current_branch_tip_ref,
                session_id=session_id,
                event_handler=event_handler,
                loop_name=loop_name,
            )
        if normalized.bridges:
            _emit_and_persist_tool_bridge(
                entry_payload,
                list(normalized.bridges),
                history_store=history_store,
                current_branch_tip_ref=current_branch_tip_ref,
                session_id=session_id,
                event_handler=event_handler,
                loop_name=loop_name,
            )
        return entry_id

    def _set_fork_pause_state(self, state: ChildPauseState) -> None:
        self._fork_pause_registry[state.child_pause_tool_call_id] = state

    def _get_fork_pause_state(self, tool_call_id: str) -> ChildPauseState | None:
        return self._fork_pause_registry.get(tool_call_id)

    def _pop_fork_pause_state(self, tool_call_id: str) -> ChildPauseState | None:
        return self._fork_pause_registry.pop(tool_call_id, None)

    def _clear_fork_pause_states(self, session_id: str) -> None:
        stale_ids = [
            tool_call_id
            for tool_call_id, state in self._fork_pause_registry.items()
            if state.session_id == session_id
        ]
        for tool_call_id in stale_ids:
            self._fork_pause_registry.pop(tool_call_id, None)

    async def finalize_planning(
        self,
        session_id: str,
        history: Any,
        event_handler: EventHandler | None = None,
    ) -> dict[str, Any]:
        session_dir = self._session_manager.sandbox_workspace_for_session(session_id)
        self._remember_session_event_handler(session_id, event_handler)
        plan_path = session_dir / "PLAN.yaml"
        plan_yaml = (
            await asyncio.to_thread(plan_path.read_text, encoding="utf-8")
            if plan_path.exists()
            else ""
        )
        tasks = load_tasks_from_plan_yaml(plan_yaml)
        summary = self._build_plan_summary(plan_yaml)
        history.append(
            {
                "kind": "plan_status",
                "loop_name": "root",
                "data": {
                    "plan_yaml": plan_yaml,
                    "statuses": {},
                },
            }
        )
        history.append(
            {
                "kind": "planning_summary",
                "loop_name": "root",
                "message": {
                    "role": "user",
                    "content": f"<planning-summary>\n{summary}\n</planning-summary>",
                },
            }
        )
        session = self._session_manager.index.get(session_id)
        if session is not None:
            self._session_manager.index.update_status(
                session_id,
                session.status,
                plan_summary=summary,
            )
        emit(
            event_handler or self._event_handler,
            "task:synced",
            session_id,
            tasks=tasks,
        )
        return {"summary_length": len(summary), "task_count": len(tasks)}


# Re-export spawn_fork_agent so existing callers still find it here.
# 实际定义在 _engine_fork_helper.py，拆分是为了让本文件不超过 PyArmor 试用版限制。
from ._engine_fork_helper import spawn_fork_agent  # noqa: E402,F401
