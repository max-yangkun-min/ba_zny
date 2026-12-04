"""会话索引——SQLAlchemy ORM，双 SQLite/PG。"""

from __future__ import annotations

from blade_agent.host.runner_reads import runner_read

import hashlib
import json
import secrets
import threading
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import sqlalchemy as sa
from sqlalchemy.exc import IntegrityError

from .. import db
from ..session_skill_mutation import SessionSkillMutationCoordinator
from ._payload_bodies import PayloadBodyStore
from .chat_groups import claim_group, validate_group_session
from ..db_models import LlmCallMetric, LlmPayload, OpsBatch, ResultFeedbackRow
from ..db_models import SessionExtraInfo as SessionExtraInfoRow
from ..db_models import (
    SessionExtraTaskIndex,
    SessionRow,
    ScheduledSessionRow,
    SessionShare,
)
from ..solutions.constants import BUILTIN_SOLUTION_IDS, GENERAL_CHAT_SOLUTION_ID
from ..solutions import (
    BuiltinSolutionRef,
    SessionSolutionIdentity,
    SessionSolutionFilter,
    SolutionRef,
    SolutionManifestIdFilter,
    SolutionSourceFilter,
    session_solution_identity_json_prefix,
    session_solution_identity_to_json,
    solution_ref_from_external_id,
)
from . import _index_serialization, _index_title
from ._index_models import (
    ResultFeedback,
    SessionExtraInfo,
    SessionInfo,
    SessionShareInfo,
    SessionStatus,
)
from ._index_serialization import (
    clean_optional as _clean_optional,
    dump_session_env as _dump_session_env,
    escape_like_prefix as _escape_like_prefix,
    now as _now,
    row_to_info as _row_to_info,
    row_to_share as _row_to_share,
)
from ._task_ids import extract_task_ids as _extract_task_ids

_load_replay_state = _index_serialization.load_replay_state
_load_session_env = _index_serialization.load_session_env
_load_string_list_json = _index_serialization.load_string_list_json

_SELECT_COLUMNS = (
    SessionRow.id,
    SessionRow.intent,
    SessionRow.status,
    SessionRow.created_at,
    SessionRow.updated_at,
    SessionRow.plan_summary,
    SessionRow.user_id,
    SessionRow.solution_id,
    SessionRow.solution_identity_json,
    SessionRow.biz_role_id,
    SessionRow.model,
    SessionRow.shared,
    SessionRow.replay_state,
    SessionRow.is_pinned,
    SessionRow.pinned_at,
    SessionRow.is_example,
    SessionRow.memory_enabled,
    SessionRow.is_persistent,
    SessionRow.is_headless,
    SessionRow.session_env,
    SessionRow.compaction_ratio,
    SessionRow.compaction_preference,
    SessionRow.workspace_id,
    SessionRow.workspace_path,
    SessionRow.disable_tools_json,
    SessionRow.ba_version,
    SessionRow.sandbox_version,
    SessionRow.chat_group_id,
    SessionRow.initiator,
    SessionRow.parent_session_id,
    SessionRow.subagent_name,
    SessionRow.subagent_create_request_id,
    SessionRow.subagent_isolation,
    SessionRow.subagent_readonly,
    SessionRow.runtime_kind,
)

_SEQUENCE_BLOCK_SIZE = 512


class SessionIndex:
    """Session index stored at ``workspace/.sessions.db``（SQLite）或共享 PG 库。"""

    _SELECT_COLUMNS = _SELECT_COLUMNS
    _SEQUENCE_BLOCK_SIZE = _SEQUENCE_BLOCK_SIZE

    def __init__(
        self,
        workspace: Path,
        *,
        legacy_checker: Callable[[str], bool] | None = None,
    ) -> None:
        self._workspace = workspace
        self._db_path = workspace / ".sessions.db"
        self._lock = threading.Lock()
        self._plugin_mutations = SessionSkillMutationCoordinator()
        self._legacy_checker = legacy_checker
        self._sequence_blocks: dict[str, tuple[int, int]] = {}
        workspace.mkdir(parents=True, exist_ok=True)
        self._sessionmaker = db.get_sessionmaker(self._db_path)

    def set_legacy_checker(
        self,
        checker: Callable[[str], bool] | None,
    ) -> None:
        self._legacy_checker = checker

    def create(
        self,
        session_id: str,
        intent: str,
        user_id: str | None = None,
        solution_id: str | None = None,
        solution_ref: SolutionRef | None = None,
        solution_identity: SessionSolutionIdentity | None = None,
        biz_role_id: str | None = None,
        model: str | None = None,
        memory_enabled: bool = True,
        is_persistent: bool = False,
        is_headless: bool = False,
        session_env: dict[str, str] | None = None,
        compaction_ratio: float | None = None,
        compaction_preference: str = "default",
        workspace_id: str | None = None,
        workspace_path: str | None = None,
        disable_tools: tuple[str, ...] | list[str] | None = None,
        chat_group_id: str | None = None,
        ba_version: str | None = None,
        sandbox_version: str | None = None,
        scheduled_task: dict[str, Any] | None = None,
        enabled_plugin_ids: tuple[str, ...] = (),
        parent_session_id: str | None = None,
        subagent_name: str | None = None,
        subagent_create_request_id: str | None = None,
        subagent_isolation: str | None = None,
        subagent_readonly: bool = False,
        runtime_kind: str = "sandbox",
    ) -> SessionInfo:
        now = _now()
        now_str = now.isoformat()
        solution_id = _clean_optional(solution_id)
        if solution_identity is not None and (
            solution_ref is not None or solution_id is not None
        ):
            raise ValueError(
                "solution_identity cannot be combined with legacy Solution arguments"
            )
        if solution_ref is not None and solution_id is not None:
            raise ValueError("solution_ref and solution_id are mutually exclusive")
        if solution_id is not None:
            solution_ref = solution_ref_from_external_id(
                solution_id,
                builtin_names=BUILTIN_SOLUTION_IDS,
            )
            solution_id = None
        if solution_identity is None and solution_ref is not None:
            solution_identity = SessionSolutionIdentity.from_source_ref(solution_ref)
        biz_role_id = _clean_optional(biz_role_id)
        logical_solution_id = (
            solution_identity.solution_id if solution_identity is not None else None
        )
        if solution_identity is None:
            solution_ref = BuiltinSolutionRef(GENERAL_CHAT_SOLUTION_ID)
            solution_identity = SessionSolutionIdentity.from_source_ref(solution_ref)
            logical_solution_id = GENERAL_CHAT_SOLUTION_ID
        validate_group_session(
            chat_group_id, logical_solution_id, solution_identity=solution_identity,
        )
        if logical_solution_id == GENERAL_CHAT_SOLUTION_ID and biz_role_id is None:
            biz_role_id = "default"
        if biz_role_id and solution_identity is None:
            raise ValueError("biz_role_id requires solution_identity")
        workspace_id = _clean_optional(workspace_id)
        workspace_path = _clean_optional(workspace_path)
        disable_tools_json = json.dumps(
            [str(item).strip() for item in (disable_tools or []) if str(item).strip()],
            ensure_ascii=False,
        )
        serialized_session_env = _dump_session_env(session_env)
        with self._lock, self._sessionmaker() as s:
            chat_group_value: str | None = _clean_optional(chat_group_id)
            if chat_group_value is not None:
                if not claim_group(s, chat_group_value, user_id):
                    raise ValueError("聊天分组不存在或正在删除")
            s.execute(
                sa.insert(SessionRow).values(
                    id=session_id,
                    intent=intent,
                    status=SessionStatus.CREATED.value,
                    created_at=now_str,
                    updated_at=now_str,
                    user_id=user_id,
                    solution_id=None,
                    solution_identity_json=(
                        session_solution_identity_to_json(solution_identity)
                        if solution_identity is not None
                        else None
                    ),
                    biz_role_id=biz_role_id,

                    model=model,
                    memory_enabled=memory_enabled,
                    is_persistent=is_persistent,
                    is_headless=is_headless,
                    session_env=serialized_session_env,
                    compaction_ratio=compaction_ratio,
                    compaction_preference=compaction_preference,
                    workspace_id=workspace_id,
                    workspace_path=workspace_path,
                    disable_tools_json=disable_tools_json,
                    ba_version=_clean_optional(ba_version),
                    sandbox_version=_clean_optional(sandbox_version),
                    chat_group_id=chat_group_value,
                    parent_session_id=parent_session_id,
                    subagent_name=subagent_name,
                    subagent_create_request_id=subagent_create_request_id,
                    subagent_isolation=subagent_isolation,
                    subagent_readonly=subagent_readonly,
                    runtime_kind=runtime_kind,
                    plugin_selection=json.dumps(enabled_plugin_ids, ensure_ascii=False),
                )
            )
            if scheduled_task is not None:
                s.execute(sa.insert(ScheduledSessionRow).values(
                    session_id=session_id, task_id=scheduled_task["task_id"],
                    context_json=json.dumps(scheduled_task, ensure_ascii=False),
                ))
            s.commit()
        info = SessionInfo(
            id=session_id,
            intent=intent,
            status=SessionStatus.CREATED,
            created_at=now,
            updated_at=now,
            user_id=user_id,
            solution_identity=solution_identity,
            biz_role_id=biz_role_id,

            model=model,
            memory_enabled=memory_enabled,
            is_persistent=is_persistent,
            is_headless=is_headless,
            session_env=dict(session_env or {}),
            compaction_ratio=compaction_ratio,
            compaction_preference=compaction_preference,
            workspace_id=workspace_id,
            workspace_path=workspace_path,
            disable_tools=tuple(
                str(item).strip() for item in (disable_tools or []) if str(item).strip()
            ),
            ba_version=_clean_optional(ba_version),
            sandbox_version=_clean_optional(sandbox_version),
            chat_group_id=chat_group_value,
            parent_session_id=parent_session_id,
            subagent_name=subagent_name,
            subagent_create_request_id=subagent_create_request_id,
            subagent_isolation=subagent_isolation,
            subagent_readonly=subagent_readonly,
            runtime_kind=runtime_kind,
        )
        return info

    def find_subagent(
        self, parent_id: str, user_id: str, *, request_id: str | None = None, name: str | None = None,
    ) -> SessionInfo | None:
        reference = (
            SessionRow.subagent_create_request_id == request_id
            if request_id is not None else SessionRow.subagent_name == name
        )
        with self._sessionmaker() as session:
            row = session.execute(sa.select(*_SELECT_COLUMNS).where(
                SessionRow.parent_session_id == parent_id, SessionRow.user_id == user_id, reference,
            )).first()
        return _row_to_info(row, legacy_checker=self._legacy_checker) if row is not None else None

    def scheduled_task_context(self, session_id: str) -> dict[str, Any] | None:
        with self._sessionmaker() as session:
            row = session.execute(sa.select(ScheduledSessionRow.context_json).where(
                ScheduledSessionRow.session_id == session_id,
            )).first()
        return json.loads(row[0]) if row else None

    def get_plugin_selection(self, session_id: str) -> set[str]:
        """Internal session metadata, independent of customer extra_info."""
        with self._sessionmaker() as s:
            row = s.execute(sa.select(SessionRow.plugin_selection).where(
                SessionRow.id == session_id
            )).first()
        if row is None:
            raise ValueError("会话不存在")
        return set(_load_string_list_json(row[0]))

    def set_plugin_selected(self, session_id: str, name: str, active: bool) -> set[str]:
        with self._lock, self._sessionmaker.begin() as s:
            if db.is_postgresql(s):
                db.lock_session_transaction(s, session_id)
            else:
                # Reserve SQLite's writer slot before reading, across workers.
                # PostgreSQL uses the session advisory lock without a dummy UPDATE.
                s.execute(sa.text("BEGIN IMMEDIATE"))
            row = s.execute(sa.select(SessionRow.plugin_selection).where(
                SessionRow.id == session_id
            )).first()
            if row is None:
                raise ValueError("会话不存在")
            selected = set(_load_string_list_json(row[0]))
            if (name in selected) == active:
                return selected
            if active:
                selected.add(name)
            else:
                selected.discard(name)
            s.execute(sa.update(SessionRow).where(SessionRow.id == session_id).values(
                plugin_selection=json.dumps(sorted(selected), ensure_ascii=False)
            ))
        return selected

    def _plugin_lock_root(self, session_id: str) -> Path:
        key = str(int.from_bytes(hashlib.sha256(session_id.encode("utf-8")).digest()[:4], "big") % 1024)
        return self._workspace / ".plugin-mutations" / key

    def run_plugin_mutation(self, session_id: str, mutation: Callable[[], Any]) -> Any:
        """Serialize local plugin writes with session deletion across workers.

        File IO must not hold SQLite's database-wide write lock. Deletion takes
        this same filesystem lock before its short database transaction; once
        the row is gone a late writer cannot recreate session files.
        """
        with self._plugin_mutations.lock(self._plugin_lock_root(session_id)):
            if self.get(session_id) is None:
                raise ValueError("会话不存在")
            return mutation()

    def update_session_env(
        self, session_id: str, session_env: dict[str, str]
    ) -> SessionInfo | None:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(
                    session_env=_dump_session_env(session_env),
                    updated_at=_now().isoformat(),
                )
            )
            s.commit()
        if db.rowcount(result) == 0:
            return None
        return self.get(session_id)

    def update_sandbox_version(self, session_id: str, sandbox_version: str) -> None:
        """Record the tag selected by the session's first ready container."""
        value = _clean_optional(sandbox_version)
        if value is None:
            return
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(sandbox_version=value)
            )
            s.commit()

    def update_user_tool_disabled(
        self, user_id: str, tool_name: str, disabled: bool
    ) -> int:
        """Apply a user-level tool preference to all of the user's sessions."""
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(SessionRow.id, SessionRow.disable_tools_json).where(
                    SessionRow.user_id == user_id
                )
            ).all()
            changed = 0
            for session_id, raw_tools in rows:
                tools = _load_string_list_json(raw_tools)
                next_tools = [item for item in tools if item != tool_name]
                if disabled:
                    next_tools.append(tool_name)
                if next_tools == tools:
                    continue
                s.execute(
                    sa.update(SessionRow)
                    .where(SessionRow.id == session_id)
                    .values(
                        disable_tools_json=json.dumps(next_tools, ensure_ascii=False),
                    )
                )
                changed += 1
            s.commit()
        return changed

    def update_replay_state(
        self,
        session_id: str,
        replay_state: dict[str, object] | None,
    ) -> None:
        serialized = (
            json.dumps(replay_state, ensure_ascii=False, separators=(",", ":"))
            if replay_state is not None
            else None
        )
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(replay_state=serialized, updated_at=_now().isoformat())
            )
            s.commit()

    def merge_replay_state(
        self,
        session_id: str,
        merge: Callable[[dict[str, object]], dict[str, object] | None],
    ) -> dict[str, object] | None:
        """在锁内做 read-modify-write，返回落库后的状态。

        回放状态有两个写入者——回放引擎每轮结束写回播放进度，用户随时可能改
        倍速或退出。两边都必须走这里：任何一侧拆成"先读再写"，都会用自己读到
        的旧快照覆盖对方这期间的写入。

        ``merge`` 返回 None 表示放弃修改（例如这根本不是回放会话），不写库。
        """
        with self._lock, self._sessionmaker() as s:
            raw = s.execute(
                sa.select(SessionRow.replay_state).where(SessionRow.id == session_id)
            ).scalar_one_or_none()
            merged = merge(_load_replay_state(raw) or {})
            if merged is None:
                return None
            serialized = json.dumps(merged, ensure_ascii=False, separators=(",", ":"))
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(replay_state=serialized, updated_at=_now().isoformat())
            )
            s.commit()
        return merged

    def update_status(
        self,
        session_id: str,
        status: SessionStatus,
        *,
        plan_summary: str | None = None,
        workspace_snapshot: tuple[str | None, str | None] | None = None,
    ) -> None:
        now_str = _now().isoformat()
        values: dict[str, Any] = {"status": status.value, "updated_at": now_str}
        if plan_summary is not None:
            values["plan_summary"] = plan_summary
        if status != SessionStatus.COMPLETED:
            values["feedback_eligible_entry_id"] = None
        with self._lock, self._sessionmaker() as s:
            if status != SessionStatus.COMPLETED:
                db.lock_session_transaction(s, session_id)
            conditions = [SessionRow.id == session_id]
            if workspace_snapshot is not None:
                path, group_id = workspace_snapshot
                conditions.extend((SessionRow.workspace_path == path, SessionRow.chat_group_id == group_id))
            result = s.execute(sa.update(SessionRow).where(*conditions).values(**values))
            if workspace_snapshot is not None and db.rowcount(result) != 1:
                raise ValueError("准备期间工作目录或分组已变化，请重新发送消息")
            s.commit()

    def touch(self, session_id: str) -> None:
        with self._lock, self._sessionmaker() as s:
            s.execute(sa.update(SessionRow).where(SessionRow.id == session_id).values(updated_at=_now().isoformat()))
            s.commit()

    def update_intent(self, session_id: str, intent: str) -> None:
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(intent=intent, updated_at=_now().isoformat())
            )
            s.commit()

    def update_chat_group_id(
        self,
        session_id: str,
        chat_group_id: str | None,
        *,
        workspace_path: str | None = None,
    ) -> SessionInfo | None:
        with self._lock, self._sessionmaker() as s:
            if chat_group_id is not None:
                user_id = s.execute(sa.select(SessionRow.user_id).where(
                    SessionRow.id == session_id
                )).scalar_one_or_none()
                if user_id is None:
                    return None
                if not claim_group(s, chat_group_id, user_id):
                    raise ValueError("聊天分组不存在或正在删除")
            result = s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id, SessionRow.status != SessionStatus.RUNNING.value)
                .values(
                    chat_group_id=chat_group_id,
                    **(
                        {"workspace_path": workspace_path}
                        if workspace_path is not None
                        else {}
                    ),
                )
            )
            if db.rowcount(result) == 0:
                exists = s.execute(sa.select(SessionRow.id).where(SessionRow.id == session_id)).first()
                s.rollback()
                if exists is not None:
                    raise ValueError("请等待当前对话运行结束后再移动分组")
                return None
            s.commit()
        return self.get(session_id)

    def set_intent_if_empty(self, session_id: str, intent: str) -> bool:
        return _index_title.set_if_empty(self, session_id, intent)

    def update_model(self, session_id: str, model: str) -> None:
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(model=model, updated_at=_now().isoformat())
            )
            s.commit()

    def update_workspace_path(
        self, session_id: str, workspace_path: str | None
    ) -> SessionInfo | None:
        """Replace the standalone session's sole persisted workspace path."""
        cleaned = _clean_optional(workspace_path)
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SessionRow)
                .where(
                    SessionRow.id == session_id,
                    sa.or_(SessionRow.chat_group_id.is_(None), SessionRow.workspace_path == cleaned),
                )
                .values(workspace_path=cleaned, updated_at=_now().isoformat())
            )
            if db.rowcount(result) == 0:
                exists = s.execute(sa.select(SessionRow.id).where(SessionRow.id == session_id)).first()
                s.rollback()
                if exists is not None:
                    raise ValueError("分组会话不能单独切换工作目录，请先移出分组")
                return None
            row = s.execute(
                sa.select(*_SELECT_COLUMNS).where(SessionRow.id == session_id)
            ).first()
            s.commit()
        return (
            _row_to_info(row, legacy_checker=self._legacy_checker)
            if row is not None
            else None
        )

    def update_solution_binding(
        self,
        session_id: str,
        *,
        solution_ref: SolutionRef | None = None,
        solution_identity: SessionSolutionIdentity | None = None,
        biz_role_id: str | None,
    ) -> None:
        """把已存在的 session 重新绑到某个 solution / biz_role。

        biz_role_id 跟着 Solution 走，独立传也允许。
        """
        if solution_identity is not None and solution_ref is not None:
            raise ValueError(
                "solution_identity cannot be combined with legacy Solution arguments"
            )
        if solution_identity is None and solution_ref is not None:
            solution_identity = SessionSolutionIdentity.from_source_ref(solution_ref)
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(
                    solution_identity_json=(
                        session_solution_identity_to_json(solution_identity)
                        if solution_identity is not None
                        else None
                    ),
                    biz_role_id=_clean_optional(biz_role_id),
                    updated_at=_now().isoformat(),
                )
            )
            s.commit()

    def update_configuration(self, session_id: str, values: dict[str, Any]) -> None:
        """Commit validated configuration fields in one SQL transaction."""
        allowed = {"model", "memory_enabled", "compaction_ratio", "compaction_preference", "session_env",
                   "disable_tools_json", "solution_identity_json", "biz_role_id"}
        if set(values) - allowed:
            raise ValueError("Unsupported session configuration field")
        if not values:
            return
        with self._lock, self._sessionmaker() as s:
            result = s.execute(sa.update(SessionRow).where(SessionRow.id == session_id)
                               .values(**values, updated_at=_now().isoformat()))
            if getattr(result, "rowcount", 0) != 1:
                raise ValueError("Session not found")
            s.commit()

    def set_pinned(self, session_id: str, pinned: bool) -> SessionInfo | None:
        """置顶或取消置顶。pinned=True 时记录 pinned_at；False 时清空。

        不更新 updated_at，避免置顶/取消置顶导致会话在时间分组里跳来跳去。
        """
        pinned_at_str = _now().isoformat() if pinned else None
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(is_pinned=pinned, pinned_at=pinned_at_str)
            )
            s.commit()
        if db.rowcount(result) == 0:
            return None
        return self.get(session_id)

    def set_example(self, session_id: str, is_example: bool) -> SessionInfo | None:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(is_example=is_example)
            )
            s.commit()
        if db.rowcount(result) == 0:
            return None
        return self.get(session_id)

    def set_intent(self, session_id: str, intent: str) -> SessionInfo | None:
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(intent=intent, updated_at=_now().isoformat())
            )
            s.commit()
        if db.rowcount(result) == 0:
            return None
        return self.get(session_id)


    @runner_read
    def get(self, session_id: str) -> SessionInfo | None:
        with self._sessionmaker() as s:
            row = s.execute(
                sa.select(*_SELECT_COLUMNS).where(SessionRow.id == session_id)
            ).first()
        return (
            None
            if row is None
            else _row_to_info(row, legacy_checker=self._legacy_checker)
        )

    @runner_read
    def access_metadata(self, session_ids: list[str]) -> dict[str, tuple[str | None, bool, bool]]:
        """Read ownership, sharing and readonly flags without loading session content."""
        with self._sessionmaker() as session:
            rows = session.execute(
                sa.select(SessionRow.id, SessionRow.user_id, SessionRow.shared, SessionRow.subagent_readonly)
                .where(SessionRow.id.in_(session_ids))
            )
            return {sid: (owner, shared, readonly) for sid, owner, shared, readonly in rows}

    def is_subagent_readonly(self, session_id: str) -> bool:
        with self._sessionmaker() as session:
            return bool(session.scalar(
                sa.select(SessionRow.subagent_readonly).where(SessionRow.id == session_id)
            ))

    @staticmethod
    def _build_filters(
        user_id: str | None = None,
        solution_filter: SessionSolutionFilter | None = None,
        chat_group_id: str | None = None,
        *,
        include_scheduled: bool = False,
    ) -> list[Any]:
        conditions: list[Any] = [
            sa.or_(SessionRow.parent_session_id.is_(None), SessionRow.subagent_readonly.is_(False)),
        ]
        if not include_scheduled:
            conditions.append(~sa.exists().where(ScheduledSessionRow.session_id == SessionRow.id))
        if user_id is not None:
            conditions.append(SessionRow.user_id == user_id)
        if chat_group_id is not None:
            conditions.append(
                SessionRow.chat_group_id.is_(None)
                if chat_group_id == "none"
                else SessionRow.chat_group_id == chat_group_id
            )
        if isinstance(solution_filter, SolutionSourceFilter):
            source_identity = SessionSolutionIdentity.from_source_ref(
                solution_filter.source_ref
            )
            conditions.append(
                SessionRow.solution_identity_json
                == session_solution_identity_to_json(source_identity)
            )
        elif isinstance(solution_filter, SolutionManifestIdFilter):
            identity_prefix = session_solution_identity_json_prefix(
                solution_filter.solution_id
            )
            conditions.append(
                sa.func.substr(
                    SessionRow.solution_identity_json,
                    1,
                    len(identity_prefix),
                )
                == identity_prefix
            )
        return conditions

    def list(
        self,
        user_id: str | None = None,
        limit: int | None = None,
        offset: int = 0,
        solution_filter: SessionSolutionFilter | None = None,
        chat_group_id: str | None = None,
        *,
        include_scheduled: bool = False,
    ) -> list[SessionInfo]:
        conditions = self._build_filters(
            user_id, solution_filter=solution_filter,
            chat_group_id=chat_group_id, include_scheduled=include_scheduled,
        )
        stmt = sa.select(*_SELECT_COLUMNS)
        if conditions:
            stmt = stmt.where(sa.and_(*conditions))
        stmt = stmt.order_by(
            SessionRow.is_pinned.desc(),
            SessionRow.pinned_at.desc(),
            SessionRow.created_at.desc(),
        )
        if limit is not None:
            stmt = stmt.limit(limit).offset(offset)
        with self._sessionmaker() as s:
            rows = s.execute(stmt).all()
        return [_row_to_info(row, legacy_checker=self._legacy_checker) for row in rows]

    def list_running_for_reaper(self) -> list[tuple[str, datetime]]:
        """Return IDs and activity timestamps, including scheduled sessions."""
        stmt = sa.select(SessionRow.id, SessionRow.updated_at).where(
            SessionRow.status == SessionStatus.RUNNING.value,
            *self._build_filters(include_scheduled=True),
        )
        with self._sessionmaker() as session:
            rows = session.execute(stmt).all()
        return [(session_id, datetime.fromisoformat(updated_at)) for session_id, updated_at in rows]

    def count(
        self,
        user_id: str | None = None,
        solution_filter: SessionSolutionFilter | None = None,
        chat_group_id: str | None = None,
    ) -> int:
        conditions = self._build_filters(
            user_id, solution_filter=solution_filter,
            chat_group_id=chat_group_id,
        )
        stmt = sa.select(sa.func.count()).select_from(SessionRow)
        if conditions:
            stmt = stmt.where(sa.and_(*conditions))
        with self._sessionmaker() as s:
            value = s.execute(stmt).scalar_one()
        return int(value)

    @staticmethod
    def _console_like(value: str) -> str:
        return f"%{_escape_like_prefix(value)}%"

    def _build_console_filters(
        self,
        *,
        user_id: str | None,
        q: str | None,
        owner_user_ids: set[str] | None,
        run_state: str | None,
        live_session_ids: set[str],
    ) -> tuple[list[Any], Any]:
        conditions = self._build_filters(user_id=user_id)
        if q:
            pattern = self._console_like(q)
            def _search(column: Any) -> Any:
                if db.is_sqlite(self._db_path):
                    return sa.func.unicode_lower(column).like(
                        sa.func.unicode_lower(pattern), escape="\\"
                    )
                return column.ilike(pattern, escape="\\")

            search_terms: list[Any] = [
                _search(SessionRow.id),
                _search(SessionRow.intent),
            ]
            if owner_user_ids:
                search_terms.append(SessionRow.user_id.in_(owner_user_ids))
            conditions.append(sa.or_(*search_terms))

        live_states = (SessionStatus.CREATED.value, SessionStatus.RUNNING.value)
        live_clause = sa.and_(
            SessionRow.status.in_(live_states),
            (
                SessionRow.id.in_(live_session_ids)
                if live_session_ids
                else sa.false()
            ),
        )
        if run_state == "live":
            conditions.append(live_clause)
        elif run_state == "running":
            conditions.append(SessionRow.status.in_(live_states))
        elif run_state == "stale":
            conditions.extend(
                [
                    SessionRow.status.in_(live_states),
                    (
                        ~SessionRow.id.in_(live_session_ids)
                        if live_session_ids
                        else sa.true()
                    ),
                ]
            )
        elif run_state == "waiting":
            conditions.append(SessionRow.status == SessionStatus.WAITING_FOR_INPUT.value)
        elif run_state in {
            SessionStatus.INTERRUPTED.value,
            SessionStatus.COMPLETED.value,
            SessionStatus.FAILED.value,
        }:
            conditions.append(SessionRow.status == run_state)
        elif run_state is not None:
            raise ValueError(f"invalid console run_state: {run_state}")
        return conditions, live_clause

    def list_console(
        self,
        *,
        user_id: str | None,
        q: str | None,
        owner_user_ids: set[str] | None,
        run_state: str | None,
        live_session_ids: set[str],
        limit: int,
        offset: int,
    ) -> list[SessionInfo]:
        conditions, live_clause = self._build_console_filters(
            user_id=user_id,
            q=q,
            owner_user_ids=owner_user_ids,
            run_state=run_state,
            live_session_ids=live_session_ids,
        )
        stmt = sa.select(*_SELECT_COLUMNS).order_by(
            sa.case((live_clause, 0), else_=1),
            SessionRow.updated_at.desc(),
            SessionRow.is_pinned.desc(),
            SessionRow.pinned_at.desc(),
            SessionRow.created_at.desc(),
        )
        if conditions:
            stmt = stmt.where(sa.and_(*conditions))
        stmt = stmt.limit(limit).offset(offset)
        with self._sessionmaker() as s:
            rows = s.execute(stmt).all()
        return [_row_to_info(row, legacy_checker=None) for row in rows]

    def count_console(
        self,
        *,
        user_id: str | None,
        q: str | None,
        owner_user_ids: set[str] | None,
        run_state: str | None,
        live_session_ids: set[str],
    ) -> int:
        conditions, _live_clause = self._build_console_filters(
            user_id=user_id,
            q=q,
            owner_user_ids=owner_user_ids,
            run_state=run_state,
            live_session_ids=live_session_ids,
        )
        stmt = sa.select(sa.func.count()).select_from(SessionRow)
        if conditions:
            stmt = stmt.where(sa.and_(*conditions))
        with self._sessionmaker() as s:
            return int(s.execute(stmt).scalar_one())

    def list_all(
        self,
        user_id: str | None = None,
        solution_filter: SessionSolutionFilter | None = None,
        chat_group_id: str | None = None,
    ) -> list[SessionInfo]:
        return self.list(
            user_id=user_id,

            solution_filter=solution_filter,
            chat_group_id=chat_group_id,
        )

    def find_stale_operations_analytics_sessions(self) -> list[str]:
        waiters = sa.table("session_run_waiters", sa.column("session_id"), sa.column("state"))
        prefix = "ops-analytics-"
        stmt = sa.select(SessionRow.id).where(
            *self._build_filters(),
            SessionRow.is_headless.is_(True),
            SessionRow.id.startswith(prefix),
            # A worker can create the session before it registers a run waiter.
            ~sa.exists().where(
                SessionRow.id == sa.literal(prefix).concat(OpsBatch.id),
                OpsBatch.lease_key.is_not(None),
                OpsBatch.lease_expires_at > _now().isoformat(),
            ),
            ~sa.exists().where(
                waiters.c.session_id == SessionRow.id,
                waiters.c.state != "settled",
            ),
        )
        with self._sessionmaker() as session:
            return list(session.scalars(stmt))

    def find_stale_unpinned(self, cutoff: datetime) -> list[str]:
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(SessionRow.id).where(
                    SessionRow.is_pinned.is_(False),
                    SessionRow.updated_at < cutoff.isoformat(),
                )
            ).all()
        return [str(row[0]) for row in rows]

    def update_shared(self, session_id: str, shared: bool) -> None:
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(shared=shared, updated_at=_now().isoformat())
            )
            s.commit()

    def update_memory_enabled(self, session_id: str, enabled: bool) -> None:
        with self._lock, self._sessionmaker() as s:
            s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(memory_enabled=enabled, updated_at=_now().isoformat())
            )
            s.commit()

    def record_initiator(self, session_id: str, source: str) -> None:
        if source not in {"ui", "sdk", "unknown"}:
            raise ValueError("Unknown session initiator")
        with self._sessionmaker() as s:
            s.execute(sa.update(SessionRow).where(
                SessionRow.id == session_id, SessionRow.initiator.is_(None),
            ).values(initiator=source))
            s.commit()

    def create_share(
        self,
        session_id: str,
        user_id: str | None,
        ttl_seconds: int | None = None,
    ) -> str:
        now = _now()
        expires_at = (
            now + timedelta(seconds=ttl_seconds) if ttl_seconds is not None else None
        )
        created_at_str = now.isoformat()
        expires_at_str = expires_at.isoformat() if expires_at is not None else None
        with self._lock, self._sessionmaker() as s:
            for _ in range(5):
                token = secrets.token_urlsafe(32)
                try:
                    s.execute(
                        sa.insert(SessionShare).values(
                            token=token,
                            session_id=session_id,
                            created_by=user_id,
                            created_at=created_at_str,
                            expires_at=expires_at_str,
                        )
                    )
                except IntegrityError:
                    s.rollback()
                    continue
                s.commit()
                return token
            raise RuntimeError("failed to allocate unique share token")

    def revoke_share(self, token: str, session_id: str | None = None) -> bool:
        conditions: list[Any] = [SessionShare.token == token]
        if session_id is not None:
            conditions.append(SessionShare.session_id == session_id)
        with self._lock, self._sessionmaker() as s:
            result = s.execute(
                sa.update(SessionShare).where(*conditions).values(revoked=True)
            )
            s.commit()
        return db.rowcount(result) > 0

    def get_share(self, token: str) -> SessionShareInfo | None:
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(
                    SessionShare.token,
                    SessionShare.session_id,
                    SessionShare.created_by,
                    SessionShare.created_at,
                    SessionShare.expires_at,
                    SessionShare.revoked,
                ).where(SessionShare.token == token)
            ).first()
        return None if row is None else _row_to_share(row)

    def resolve_share(self, token: str) -> str | None:
        share = self.get_share(token)
        if share is None or share.revoked:
            return None
        if share.expires_at is not None and share.expires_at < _now():
            return None
        return share.session_id

    def upsert_extra_info(
        self,
        session_id: str,
        extra: dict[str, Any],
    ) -> SessionExtraInfo:
        now = _now()
        now_text = now.isoformat()
        extra_json = json.dumps(extra, ensure_ascii=False, sort_keys=True)
        task_ids = sorted(_extract_task_ids(extra))
        with self._lock, self._sessionmaker() as s:
            existing = s.execute(
                sa.select(SessionExtraInfoRow.created_at).where(
                    SessionExtraInfoRow.session_id == session_id
                )
            ).first()
            created_at_text = str(existing[0]) if existing is not None else now_text
            stmt = db.dialect_insert(s)(SessionExtraInfoRow).values(
                session_id=session_id,
                extra_json=extra_json,
                created_at=created_at_text,
                updated_at=now_text,
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=["session_id"],
                set_={
                    "extra_json": stmt.excluded.extra_json,
                    "updated_at": stmt.excluded.updated_at,
                },
            )
            s.execute(stmt)
            s.execute(
                sa.delete(SessionExtraTaskIndex).where(
                    SessionExtraTaskIndex.session_id == session_id
                )
            )
            if task_ids:
                s.execute(
                    sa.insert(SessionExtraTaskIndex),
                    [
                        {
                            "task_id": task_id,
                            "session_id": session_id,
                            "created_at": now_text,
                            "updated_at": now_text,
                        }
                        for task_id in task_ids
                    ],
                )
            s.commit()
        return SessionExtraInfo(
            session_id=session_id,
            extra=extra,
            created_at=datetime.fromisoformat(created_at_text),
            updated_at=now,
        )

    def get_extra_info(self, session_id: str) -> SessionExtraInfo | None:
        with self._lock, self._sessionmaker() as s:
            row = s.execute(
                sa.select(
                    SessionExtraInfoRow.session_id,
                    SessionExtraInfoRow.extra_json,
                    SessionExtraInfoRow.created_at,
                    SessionExtraInfoRow.updated_at,
                ).where(SessionExtraInfoRow.session_id == session_id)
            ).first()
        if row is None:
            return None
        extra = json.loads(str(row[1]))
        if not isinstance(extra, dict):
            extra = {}
        return SessionExtraInfo(
            session_id=str(row[0]),
            extra=extra,
            created_at=datetime.fromisoformat(str(row[2])),
            updated_at=datetime.fromisoformat(str(row[3])),
        )

    def find_extra_info_by_task_id(self, task_id: str) -> list[SessionExtraInfo]:
        with self._lock, self._sessionmaker() as s:
            rows = s.execute(
                sa.select(
                    SessionExtraInfoRow.session_id,
                    SessionExtraInfoRow.extra_json,
                    SessionExtraInfoRow.created_at,
                    SessionExtraInfoRow.updated_at,
                )
                .select_from(SessionExtraTaskIndex)
                .join(
                    SessionExtraInfoRow,
                    SessionExtraInfoRow.session_id == SessionExtraTaskIndex.session_id,
                )
                .where(SessionExtraTaskIndex.task_id == task_id)
                .order_by(SessionExtraTaskIndex.updated_at.desc())
            ).all()
        result: list[SessionExtraInfo] = []
        for row in rows:
            extra = json.loads(str(row[1]))
            if not isinstance(extra, dict):
                continue
            result.append(
                SessionExtraInfo(
                    session_id=str(row[0]),
                    extra=extra,
                    created_at=datetime.fromisoformat(str(row[2])),
                    updated_at=datetime.fromisoformat(str(row[3])),
                )
            )
        return result


    def next_sequence(self, session_id: str) -> int:
        with self._lock:
            block = self._sequence_blocks.get(session_id)
            if block is None or block[0] > block[1]:
                block = self._reserve_sequence_block(session_id)
            value = block[0]
            self._sequence_blocks[session_id] = (value + 1, block[1])
        return value

    def _reserve_sequence_block(self, session_id: str) -> tuple[int, int]:
        """从 DB 预留一段序号区间，返回 (区间起点, 区间上限)。调用方需持有锁。"""
        with self._sessionmaker() as s:
            row = s.execute(
                sa.update(SessionRow)
                .where(SessionRow.id == session_id)
                .values(
                    last_sequence=SessionRow.last_sequence + self._SEQUENCE_BLOCK_SIZE
                )
                .returning(SessionRow.last_sequence)
            ).first()
            if row is None:
                s.rollback()
                raise KeyError(f"Session '{session_id}' not found")
            s.commit()
        ceiling = int(row[0])
        return (ceiling - self._SEQUENCE_BLOCK_SIZE + 1, ceiling)

    def current_sequence(self, session_id: str) -> int:
        with self._lock:
            block = self._sequence_blocks.get(session_id)
            if block is not None:
                return block[0] - 1
            with self._sessionmaker() as s:
                row = s.execute(
                    sa.select(SessionRow.last_sequence).where(
                        SessionRow.id == session_id
                    )
                ).first()
        if row is None:
            raise KeyError(f"Session '{session_id}' not found")
        return int(row[0])

    def list_result_feedback(
        self,
        session_id: str,
        user_id: str,
    ) -> list[ResultFeedback]:
        with self._lock, self._sessionmaker() as s:
            rows = (
                s.execute(
                    sa.select(ResultFeedbackRow)
                    .where(
                        ResultFeedbackRow.session_id == session_id,
                        ResultFeedbackRow.user_id == user_id,
                    )
                    .order_by(ResultFeedbackRow.created_at.asc())
                )
                .scalars()
                .all()
            )
        return [
            ResultFeedback(
                user_id=str(row.user_id),
                session_id=str(row.session_id),
                assistant_entry_id=str(row.assistant_entry_id),
                surface=str(row.surface),
                project_id=(
                    str(row.project_id) if row.project_id is not None else None
                ),
                helpful=bool(row.helpful),
                reason=(str(row.reason) if row.reason is not None else None),
                created_at=datetime.fromisoformat(str(row.created_at)),
                updated_at=datetime.fromisoformat(str(row.updated_at)),
            )
            for row in rows
        ]

    def set_result_feedback_eligibility(
        self,
        session_id: str,
        assistant_entry_id: str | None,
    ) -> bool:
        """Publish the current eligible result only while the session is completed."""
        with self._lock, self._sessionmaker() as s:
            db.lock_session_transaction(s, session_id)
            result = s.execute(
                sa.update(SessionRow)
                .where(
                    SessionRow.id == session_id,
                    SessionRow.status == SessionStatus.COMPLETED.value,
                )
                .values(feedback_eligible_entry_id=assistant_entry_id)
            )
            s.commit()
        return db.rowcount(result) == 1

    def upsert_result_feedback(
        self,
        *,
        user_id: str,
        session_id: str,
        assistant_entry_id: str,
        surface: str,
        project_id: str | None,
        helpful: bool,
        reason: str | None,
    ) -> ResultFeedback | None:
        now = _now()
        now_str = now.isoformat()
        with self._lock, self._sessionmaker() as s:
            try:
                db.lock_session_transaction(s, session_id)
                eligible_values = sa.select(
                    sa.literal(user_id),
                    sa.literal(session_id),
                    sa.literal(assistant_entry_id),
                    sa.literal(surface),
                    sa.literal(project_id),
                    sa.literal(helpful),
                    sa.literal(reason),
                    sa.literal(now_str),
                    sa.literal(now_str),
                ).where(
                    SessionRow.id == session_id,
                    SessionRow.status == SessionStatus.COMPLETED.value,
                    SessionRow.feedback_eligible_entry_id == assistant_entry_id,
                )
                stmt = db.dialect_insert(s)(ResultFeedbackRow).from_select(
                    [
                        "user_id",
                        "session_id",
                        "assistant_entry_id",
                        "surface",
                        "project_id",
                        "helpful",
                        "reason",
                        "created_at",
                        "updated_at",
                    ],
                    eligible_values,
                )
                stmt = stmt.on_conflict_do_update(
                    index_elements=["user_id", "session_id", "assistant_entry_id"],
                    set_={
                        "surface": stmt.excluded.surface,
                        "project_id": stmt.excluded.project_id,
                        "helpful": stmt.excluded.helpful,
                        "reason": stmt.excluded.reason,
                        "updated_at": stmt.excluded.updated_at,
                    },
                )
                result = s.execute(stmt)
                if db.rowcount(result) != 1:
                    s.rollback()
                    return None
                row = s.execute(
                    sa.select(ResultFeedbackRow).where(
                        ResultFeedbackRow.user_id == user_id,
                        ResultFeedbackRow.session_id == session_id,
                        ResultFeedbackRow.assistant_entry_id == assistant_entry_id,
                    )
                ).scalar_one()
                feedback = ResultFeedback(
                    user_id=str(row.user_id),
                    session_id=str(row.session_id),
                    assistant_entry_id=str(row.assistant_entry_id),
                    surface=str(row.surface),
                    project_id=(
                        str(row.project_id) if row.project_id is not None else None
                    ),
                    helpful=bool(row.helpful),
                    reason=(str(row.reason) if row.reason is not None else None),
                    created_at=datetime.fromisoformat(str(row.created_at)),
                    updated_at=datetime.fromisoformat(str(row.updated_at)),
                )
                s.commit()
            except Exception:
                s.rollback()
                raise
        return feedback

    def delete(self, session_id: str, *, expected_chat_group_id: str | None = None) -> bool:
        with self._plugin_mutations.lock(self._plugin_lock_root(session_id)), self._lock, self._sessionmaker() as s:
            self._sequence_blocks.pop(session_id, None)
            db.lock_session_transaction(s, session_id)
            if expected_chat_group_id is not None:
                claimed = s.execute(sa.update(SessionRow).where(
                    SessionRow.id == session_id,
                    SessionRow.chat_group_id == expected_chat_group_id,
                    SessionRow.status != SessionStatus.RUNNING.value,
                ).values(chat_group_id=SessionRow.chat_group_id))
                if db.rowcount(claimed) != 1:
                    raise ValueError("会话已移出分组、开始运行或已删除，请刷新后重试")
            s.execute(sa.delete(LlmPayload).where(LlmPayload.session_id == session_id))
            s.execute(
                sa.delete(LlmCallMetric).where(LlmCallMetric.session_id == session_id)
            )
            s.execute(
                sa.delete(ResultFeedbackRow).where(
                    ResultFeedbackRow.session_id == session_id
                )
            )
            result = s.execute(sa.delete(SessionRow).where(SessionRow.id == session_id))
            s.execute(
                sa.delete(SessionShare).where(SessionShare.session_id == session_id)
            )
            s.execute(
                sa.delete(SessionExtraInfoRow).where(
                    SessionExtraInfoRow.session_id == session_id
                )
            )
            s.execute(
                sa.delete(SessionExtraTaskIndex).where(
                    SessionExtraTaskIndex.session_id == session_id
                )
            )
            s.commit()
        PayloadBodyStore.for_workspace(self._workspace).purge_session(session_id)
        return db.rowcount(result) > 0

    def close(self) -> None:
        """兼容旧调用点的 no-op：连接生命周期由共享 engine 注册表管理。"""
