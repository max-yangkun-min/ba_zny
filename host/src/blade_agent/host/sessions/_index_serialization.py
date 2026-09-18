"""Serialization helpers for the SQLite-backed session index."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import datetime, timezone
import json
from typing import Any

from ..solutions import (
    BUILTIN_SOLUTION_IDS,
    CorruptedSessionError,
    SessionSolutionIdentity,
    SolutionRefError,
    resolve_for_db,
    solution_ref_from_external_id,
    session_solution_identity_from_json,
)
from ._index_models import SessionInfo, SessionShareInfo, SessionStatus
from .templates import TemplateId, coerce_template_id


def now() -> datetime:
    return datetime.now(timezone.utc)


def escape_like_prefix(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def extract_task_ids(value: object) -> set[str]:
    task_ids: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "task_id":
                task_id = str(item or "").strip()
                if task_id:
                    task_ids.add(task_id)
            task_ids.update(extract_task_ids(item))
    if isinstance(value, list):
        for item in value:
            task_ids.update(extract_task_ids(item))
    return task_ids


def clean_optional(value: str | None) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def load_replay_state(value: object) -> dict[str, object] | None:
    if value is None:
        return None
    try:
        loaded = json.loads(str(value))
    except (TypeError, ValueError):
        return None
    return loaded if isinstance(loaded, dict) else None


def dump_session_env(value: dict[str, str] | None) -> str:
    return json.dumps(dict(value or {}), ensure_ascii=False, separators=(",", ":"))


def load_session_env(value: object) -> dict[str, str]:
    if value is None:
        return {}
    try:
        loaded = json.loads(str(value))
    except (TypeError, ValueError):
        return {}
    if not isinstance(loaded, dict):
        return {}
    return {str(key): str(item) for key, item in loaded.items()}


def load_string_list_json(value: object) -> list[str]:
    if value in (None, ""):
        return []
    try:
        data = json.loads(str(value))
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    return [str(item) for item in data if isinstance(item, (str, int, float))]


def row_to_share(row: Sequence[Any]) -> SessionShareInfo:
    token, session_id, created_by, created_at, expires_at, revoked = row
    return SessionShareInfo(
        token=str(token),
        session_id=str(session_id),
        created_by=None if created_by is None else str(created_by),
        created_at=datetime.fromisoformat(str(created_at).replace("Z", "+00:00")),
        expires_at=(
            None
            if expires_at is None
            else datetime.fromisoformat(str(expires_at).replace("Z", "+00:00"))
        ),
        revoked=bool(revoked),
    )


def row_to_info(
    row: Sequence[Any],
    *,
    legacy_checker: Callable[[str], bool] | None,
) -> SessionInfo:
    (
        sid,
        intent,
        status,
        created,
        updated,
        summary,
        uid,
        solution_id,
        solution_identity_json,
        biz_role_id,
        template_id,
        model,
        shared,
        primary_skill_id,
        bound_skill_id,
        replay_state,
        is_pinned,
        pinned_at,
        is_example,
        memory_enabled,
        is_persistent,
        is_headless,
        session_env,
        compaction_ratio,
        workspace_id,
        workspace_path,
        disable_tools_json,
        ba_version,
        sandbox_version,
        chat_group_id,
        initiator,
    ) = row
    session_id = str(sid)
    solution_identity = None
    if solution_identity_json not in (None, ""):
        try:
            solution_identity = session_solution_identity_from_json(
                str(solution_identity_json)
            )
        except SolutionRefError as exc:
            raise CorruptedSessionError(
                f"session {session_id!r} has invalid solution_identity_json: {exc}"
            ) from exc
    clean_solution_id = clean_optional(
        None if solution_id is None else str(solution_id)
    )
    clean_template_id = clean_optional(
        None if template_id is None else str(template_id)
    )
    if clean_solution_id and clean_template_id == TemplateId.DEFAULT.value:
        clean_template_id = None
    if clean_solution_id and clean_template_id:
        raise CorruptedSessionError(
            f"session {session_id!r} has both solution_id={clean_solution_id!r} "
            f"and template_id={clean_template_id!r}"
        )
    if clean_template_id is not None:
        try:
            clean_template_id = coerce_template_id(clean_template_id).value
        except ValueError:
            pass
    if solution_identity is not None:
        if clean_template_id is not None:
            raise CorruptedSessionError(
                f"session {session_id!r} has both solution_identity and "
                f"template_id={clean_template_id!r}"
            )
        clean_template_id = None
    else:
        solution_ref = None
        if clean_solution_id is not None or clean_template_id is not None:
            resolved = resolve_for_db(
                solution_id=clean_solution_id,
                template_id=clean_template_id,
            )
            clean_solution_id = resolved.id if resolved.kind == "solution" else None
            if clean_solution_id is not None:
                try:
                    solution_ref = solution_ref_from_external_id(
                        clean_solution_id,
                        builtin_names=BUILTIN_SOLUTION_IDS,
                    )
                except SolutionRefError:
                    # Before the one-time filesystem-aware migration runs, an
                    # unqualified legacy ID is intentionally snapshot-only.
                    solution_ref = None
            clean_template_id = (
                resolved.id
                if resolved.kind == "template"
                and resolved.id != TemplateId.DEFAULT.value
                else None
            )
        if solution_ref is not None:
            solution_identity = SessionSolutionIdentity.from_source_ref(solution_ref)
        elif clean_solution_id is not None:
            solution_identity = SessionSolutionIdentity.from_snapshot(clean_solution_id)
    return SessionInfo(
        id=session_id,
        intent=str(intent),
        status=SessionStatus(str(status)),
        created_at=datetime.fromisoformat(str(created).replace("Z", "+00:00")),
        updated_at=datetime.fromisoformat(str(updated).replace("Z", "+00:00")),
        plan_summary=None if summary is None else str(summary),
        user_id=None if uid is None else str(uid),
        solution_identity=solution_identity,
        template_id=clean_template_id,
        biz_role_id=None if biz_role_id is None else str(biz_role_id),
        model=None if model is None else str(model),
        shared=bool(shared) if shared is not None else False,
        legacy=legacy_checker(session_id) if legacy_checker is not None else False,
        primary_skill_id=None if primary_skill_id is None else str(primary_skill_id),
        bound_skill_id=None if bound_skill_id is None else str(bound_skill_id),
        replay_state=load_replay_state(replay_state),
        is_pinned=bool(is_pinned) if is_pinned is not None else False,
        pinned_at=(
            None
            if pinned_at is None
            else datetime.fromisoformat(str(pinned_at).replace("Z", "+00:00"))
        ),
        is_example=bool(is_example) if is_example is not None else False,
        memory_enabled=bool(memory_enabled) if memory_enabled is not None else True,
        is_persistent=bool(is_persistent) if is_persistent is not None else False,
        initiator=None if initiator is None else str(initiator),
        is_headless=bool(is_headless) if is_headless is not None else False,
        session_env=load_session_env(session_env),
        compaction_ratio=None if compaction_ratio is None else float(compaction_ratio),
        workspace_id=None if workspace_id is None else str(workspace_id),
        workspace_path=None if workspace_path is None else str(workspace_path),
        disable_tools=tuple(
            item for item in load_string_list_json(disable_tools_json) if item.strip()
        ),
        ba_version=None if ba_version is None else str(ba_version),
        sandbox_version=None if sandbox_version is None else str(sandbox_version),
        chat_group_id=None if chat_group_id is None else str(chat_group_id),
    )
