"""Project expected User Context snapshots against model-visible history."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, replace
from typing import Any, Mapping

from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    ContextSource,
    Present,
    ProjectedContext,
    Unavailable,
)

PUBLISHED_CONTEXT_PREFIX = (
    "Current context snapshot. This snapshot supersedes earlier snapshots "
    "with the same context key."
)
PUBLISHED_DIFF_PREFIX = (
    "The following is a context delta for the same context key. Apply additions "
    "and removals to the previous value; unchanged items remain valid. "
    "If no +/- markers are present, this is a complete baseline: reconcile the "
    "key set exactly, including removing keys not listed."
)
REMOVED_CONTEXT_TEMPLATE = (
    "This context ({kind} / {key}) has been removed. "
    "Earlier snapshots with the same context "
    "key no longer apply."
)


@dataclass(frozen=True, slots=True)
class ContextProjectionError:
    name: str
    error_code: str


@dataclass(frozen=True, slots=True)
class ContextProjection:
    projected: tuple[ProjectedContext, ...]
    history_entries: tuple[dict[str, Any], ...]
    errors: tuple[ContextProjectionError, ...]


def with_persisted_entry_ids(
    projection: ContextProjection,
    entry_ids: Mapping[str, str],
) -> ContextProjection:
    """Attach IDs only after Context history entries have been persisted."""
    return replace(
        projection,
        projected=tuple(
            replace(item, entry_id=entry_ids.get(item.name))
            for item in projection.projected
        ),
    )


def canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )


def context_revision(source: ContextSource | dict[str, Any], content: Any) -> str:
    source_dict = asdict(source) if isinstance(source, ContextSource) else source
    payload = {
        "source": {
            "kind": source_dict.get("kind"),
            "form": source_dict.get("form"),
            "key": source_dict.get("key"),
            "version": source_dict.get("version", 1),
        },
        "content": content,
    }
    digest = hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()
    return f"sha256:{digest}"


def _published_content(content: Any, *, is_diff: bool = False) -> Any:
    if isinstance(content, str):
        prefix = PUBLISHED_DIFF_PREFIX if is_diff else PUBLISHED_CONTEXT_PREFIX
        return f"{prefix}\n\n{content}"
    if isinstance(content, list):
        return [
            {"type": "text", "text": PUBLISHED_DIFF_PREFIX if is_diff else PUBLISHED_CONTEXT_PREFIX},
            *content,
        ]
    return f"{PUBLISHED_CONTEXT_PREFIX}\n\n{content}"


def _source_identity(
    source: ContextSource | dict[str, Any],
) -> tuple[str, str]:
    if isinstance(source, ContextSource):
        return source.kind, source.key
    return str(source.get("kind") or ""), str(source.get("key") or "")


def _removed_context_content(source: dict[str, Any]) -> str:
    kind, key = _source_identity(source)
    return REMOVED_CONTEXT_TEMPLATE.format(kind=kind, key=key)


def latest_visible_context_entries(
    visible_entries: list[dict[str, Any]],
) -> dict[tuple[str, str], dict[str, Any]]:
    """Index the latest visible Context entry for each source identity.

    This is intentionally a pure history scan.  The projector and compactor
    therefore agree on published/removed state without duplicating a state
    machine or relying on a request-specific snapshot.
    """
    result: dict[tuple[str, str], dict[str, Any]] = {}
    for entry in visible_entries:
        if entry.get("kind") != "context":
            continue
        source = entry.get("source")
        if not isinstance(source, dict):
            continue
        result[_source_identity(source)] = entry
    return result


class ContextProjector:
    """Three-action Context state machine backed only by visible history."""

    def __init__(self) -> None:
        self._seen_by_session: dict[str, set[tuple[str, str]]] = {}

    def clear_session(self, session_id: str) -> None:
        self._seen_by_session.pop(session_id, None)

    def project(
        self,
        *,
        session_id: str,
        context_builder: Any,
        expected: tuple[AssembledContext, ...],
        branch_tip: str | None,
    ) -> ContextProjection:
        if not expected:
            return ContextProjection(projected=(), history_entries=(), errors=())

        visible_entries = context_builder.build_llm_context_entries(
            branch_tip=branch_tip
        )
        by_source_identity = latest_visible_context_entries(visible_entries)
        by_contribution: dict[str, dict[str, Any]] = {}
        seen = self._seen_by_session.setdefault(session_id, set())
        for entry in visible_entries:
            if entry.get("kind") != "context":
                continue
            source = entry.get("source")
            data = entry.get("data")
            if not isinstance(source, dict) or not isinstance(data, dict):
                continue
            contribution_name = data.get("contribution_name")
            if isinstance(contribution_name, str):
                by_contribution[contribution_name] = entry
            seen.add(_source_identity(source))

        projected: list[ProjectedContext] = []
        history_entries: list[dict[str, Any]] = []
        errors: list[ContextProjectionError] = []
        for assembled in sorted(expected, key=lambda item: (item.order, item.name)):
            result = assembled.result
            if isinstance(result, Unavailable):
                errors.append(
                    ContextProjectionError(
                        name=assembled.name,
                        error_code=result.error_code,
                    )
                )
            visible = self._visible_for_result(
                assembled,
                by_source_identity=by_source_identity,
                by_contribution=by_contribution,
            )
            item, history_entry = self._project_one(
                session_id=session_id,
                assembled=assembled,
                visible=visible,
            )
            if item is not None:
                projected.append(item)
            if history_entry is not None:
                history_entries.append(history_entry)
            if isinstance(result, Present):
                seen.add(_source_identity(result.value.source))

        return ContextProjection(
            projected=tuple(projected),
            history_entries=tuple(history_entries),
            errors=tuple(errors),
        )

    @staticmethod
    def _visible_for_result(
        assembled: AssembledContext,
        *,
        by_source_identity: dict[tuple[str, str], dict[str, Any]],
        by_contribution: dict[str, dict[str, Any]],
    ) -> dict[str, Any] | None:
        if isinstance(assembled.result, Present):
            source = assembled.result.value.source
            return by_source_identity.get(_source_identity(source))
        return by_contribution.get(assembled.name)

    def _project_one(
        self,
        *,
        session_id: str,
        assembled: AssembledContext,
        visible: dict[str, Any] | None,
    ) -> tuple[ProjectedContext | None, dict[str, Any] | None]:
        result = assembled.result
        visible_id = _entry_id(visible)
        visible_data = _entry_data(visible)
        visible_revision = str(visible_data.get("revision") or "")
        visible_removed = visible_data.get("action") == "removed"

        if isinstance(result, Unavailable):
            return (
                ProjectedContext(
                    name=assembled.name,
                    order=assembled.order,
                    action="retained",
                    reason="",
                    revision=visible_revision,
                    message=None,
                    visible_entry_id=visible_id,
                    supersedes_entry_id=None,
                ),
                None,
            )

        if isinstance(result, Absent):
            if visible is None:
                return None, None
            if visible_removed:
                return (
                    ProjectedContext(
                        name=assembled.name,
                        order=assembled.order,
                        action="retained",
                        reason="",
                        revision=visible_revision,
                        message=None,
                        visible_entry_id=visible_id,
                        supersedes_entry_id=None,
                    ),
                    None,
                )
            source = visible.get("source")
            if not isinstance(source, dict):
                return None, None
            removed_content = _removed_context_content(source)
            message = {"role": "user", "content": removed_content}
            revision = context_revision(source, removed_content)
            projected = ProjectedContext(
                name=assembled.name,
                order=assembled.order,
                action="removed",
                reason="",
                revision=revision,
                message=message,
                visible_entry_id=visible_id,
                supersedes_entry_id=visible_id,
            )
            return projected, _history_entry(
                assembled=assembled,
                source=source,
                display=_visible_display(visible_data),
                projected=projected,
            )

        value = result.value
        published_content = _published_content(
            value.content, is_diff=value.source.form == "diff"
        )
        revision = context_revision(value.source, published_content)
        if visible is not None and not visible_removed and visible_revision == revision:
            return (
                ProjectedContext(
                    name=assembled.name,
                    order=assembled.order,
                    action="retained",
                    reason="",
                    revision=revision,
                    message=None,
                    visible_entry_id=visible_id,
                    supersedes_entry_id=None,
                ),
                None,
            )

        identity = _source_identity(value.source)
        reason = (
            "changed"
            if visible is not None
            else (
                "rehydrated"
                if identity in self._seen_by_session.setdefault(session_id, set())
                else "initial"
            )
        )
        message = {"role": "user", "content": published_content}
        projected = ProjectedContext(
            name=assembled.name,
            order=assembled.order,
            action="published",
            reason=reason,
            revision=revision,
            message=message,
            visible_entry_id=visible_id,
            supersedes_entry_id=visible_id,
        )
        return projected, _history_entry(
            assembled=assembled,
            source=asdict(value.source),
            display=value.display,
            projected=projected,
        )


def _entry_id(entry: dict[str, Any] | None) -> str | None:
    if entry is None:
        return None
    entry_id = entry.get("id")
    return entry_id if isinstance(entry_id, str) else None


def _entry_data(entry: dict[str, Any] | None) -> dict[str, Any]:
    if entry is None:
        return {}
    data = entry.get("data")
    return data if isinstance(data, dict) else {}


def _visible_display(data: dict[str, Any]) -> dict[str, Any]:
    display = data.get("display")
    return dict(display) if isinstance(display, dict) else {}


def _history_entry(
    *,
    assembled: AssembledContext,
    source: dict[str, Any],
    display: dict[str, Any],
    projected: ProjectedContext,
) -> dict[str, Any]:
    return {
        "kind": "context",
        "loop_name": "root",
        "source": dict(source),
        "message": dict(projected.message or {}),
        "data": {
            "contribution_name": assembled.name,
            "order": assembled.order,
            "revision": projected.revision,
            "action": projected.action,
            "reason": projected.reason,
            "supersedes_entry_id": projected.supersedes_entry_id,
            "display": dict(display),
        },
    }
