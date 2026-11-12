"""Project expected User Context snapshots against model-visible history."""

from __future__ import annotations

import difflib
import hashlib
import json
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Mapping

from blade_agent.host.prompting.types import (
    Absent,
    AssembledContext,
    ContextSource,
    ContextUpdateReason,
    ContextValue,
    MessageContent,
    Present,
    PriorContext,
    ProjectedContext,
    Unavailable,
)

MAX_CONSECUTIVE_CHANGES = 8

FULL_CONTENT_FIELD = "full_content"
UPDATE_FORMAT_FIELD = "update_format"
BASELINE_REVISION_FIELD = "baseline_revision"


def _escape_xml_attr(value: str) -> str:
    return (
        value.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#x27;")
    )


def _display_title_attr(display: Mapping[str, Any] | None) -> str:
    if not isinstance(display, Mapping):
        return ""
    title = display.get("title")
    if not isinstance(title, str) or not title:
        return ""
    return f' title="{_escape_xml_attr(title)}"'


def _format_snapshot_content(
    content: Any,
    *,
    source: ContextSource | Mapping[str, Any],
    display: Mapping[str, Any] | None = None,
) -> Any:
    kind, key = _source_identity(source)
    open_tag = f'<context_snapshot key="{_escape_xml_attr(f"{kind}/{key}")}"{_display_title_attr(display)}>'
    close_tag = "</context_snapshot>"
    if isinstance(content, list):
        return [
            {"type": "text", "text": open_tag},
            *content,
            {"type": "text", "text": close_tag},
        ]
    return f"{open_tag}\n{content}\n{close_tag}"


def _format_change_content(
    patch: str,
    *,
    source: ContextSource | Mapping[str, Any],
    display: Mapping[str, Any] | None = None,
) -> str:
    kind, key = _source_identity(source)
    open_tag = f'<context_change key="{_escape_xml_attr(f"{kind}/{key}")}"{_display_title_attr(display)}>'
    return f"{open_tag}\n{patch}\n</context_change>"


@dataclass(frozen=True, slots=True)
class ContextProjectionError:
    name: str
    error_code: str


@dataclass(frozen=True, slots=True)
class ContextProjection:
    projected: tuple[ProjectedContext, ...]
    history_entries: tuple[dict[str, Any], ...]
    errors: tuple[ContextProjectionError, ...]


@dataclass(frozen=True, slots=True)
class PriorContextState:
    """Latest frozen state per source on one branch and loop.

    Built from raw history, not the compacted model-visible slice, so a folded
    Context entry still yields its complete ``full_content`` baseline.
    """

    by_identity: Mapping[tuple[str, str], dict[str, Any]] = field(
        default_factory=dict
    )
    by_contribution: Mapping[str, dict[str, Any]] = field(default_factory=dict)
    values: Mapping[str, PriorContext] = field(default_factory=dict)
    usable_revisions: Mapping[tuple[str, str], str] = field(default_factory=dict)
    consecutive_changes: Mapping[tuple[str, str], int] = field(default_factory=dict)
    raw_removed_contributions: frozenset[str] = frozenset()
    raw_removed_identities: frozenset[tuple[str, str]] = frozenset()
    # Source identities present anywhere on the branch, including entries that
    # compaction folded out of the model-visible slice. Derived from history so a
    # restarted process classifies a restored source exactly like the process
    # that published it.
    history_identities: frozenset[tuple[str, str]] = frozenset()

    def for_contribution(self, name: str) -> PriorContext:
        return self.values.get(name, PriorContext())


def canonical_json(value: Any) -> str:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )


def context_revision(source: ContextSource | dict[str, Any], content: Any) -> str:
    """Revision of the source's complete state, never of a derived patch."""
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


def _source_identity(
    source: ContextSource | Mapping[str, Any],
) -> tuple[str, str]:
    if isinstance(source, ContextSource):
        return source.kind, source.key
    return str(source.get("kind") or ""), str(source.get("key") or "")


def _removed_context_content(
    source: Mapping[str, Any],
    display: Mapping[str, Any] | None = None,
) -> str:
    kind, key = _source_identity(source)
    return f'<context_removed key="{_escape_xml_attr(f"{kind}/{key}")}"{_display_title_attr(display)} />'


def latest_visible_context_entries(
    visible_entries: list[dict[str, Any]],
) -> dict[tuple[str, str], dict[str, Any]]:
    """Index the latest visible Context entry for each source identity.

    This is intentionally a pure history scan.  The projector and compactor
    therefore agree on published/removed state without duplicating a state
    machine or relying on a request-specific snapshot.
    """
    result: dict[tuple[str, str], dict[str, Any]] = {}
    identity_by_entry_id: dict[str, tuple[str, str]] = {}
    for entry in visible_entries:
        if entry.get("kind") != "context":
            continue
        source = entry.get("source")
        if not isinstance(source, dict):
            continue
        data = _entry_data(entry)
        superseded_id = data.get("supersedes_entry_id")
        if isinstance(superseded_id, str):
            superseded_identity = identity_by_entry_id.get(superseded_id)
            if superseded_identity is not None:
                result.pop(superseded_identity, None)
        identity = _source_identity(source)
        result[identity] = entry
        entry_id = _entry_id(entry)
        if entry_id:
            identity_by_entry_id[entry_id] = identity
    return result


def _entry_data(entry: dict[str, Any] | None) -> dict[str, Any]:
    if entry is None:
        return {}
    data = entry.get("data")
    return data if isinstance(data, dict) else {}


def _entry_loop_name(entry: dict[str, Any]) -> str:
    return str(entry.get("loop_name") or "root")


def _context_value_from_entry(entry: dict[str, Any]) -> PriorContext:
    source = entry.get("source")
    data = _entry_data(entry)
    order = data.get("order")
    order = order if isinstance(order, int) and not isinstance(order, bool) else None
    update_format = data.get(UPDATE_FORMAT_FIELD)
    if update_format not in ("snapshot", "diff"):
        update_format = "snapshot"
    common = {"order": order, "update_format": update_format}
    if not isinstance(source, dict):
        return PriorContext(**common)
    if data.get("action") == "removed":
        return PriorContext(**common)
    full_content = data.get(FULL_CONTENT_FIELD)
    if full_content is None:
        return PriorContext(baseline_available=False, **common)
    try:
        value = ContextValue(
            content=full_content,
            source=ContextSource(**source),
            display=_visible_display(data),
        )
    except TypeError:
        return PriorContext(baseline_available=False, **common)
    return PriorContext(
        value=value,
        content=full_content,
        baseline_available=True,
        **common,
    )


def _index_context_entries(
    entries: list[dict[str, Any]],
    loop_name: str,
) -> tuple[dict[tuple[str, str], dict[str, Any]], dict[str, dict[str, Any]]]:
    by_identity: dict[tuple[str, str], dict[str, Any]] = {}
    by_contribution: dict[str, dict[str, Any]] = {}
    for entry in entries:
        if entry.get("kind") != "context":
            continue
        if _entry_loop_name(entry) != loop_name:
            continue
        source = entry.get("source")
        data = entry.get("data")
        if not isinstance(source, dict) or not isinstance(data, dict):
            continue
        by_identity[_source_identity(source)] = entry
        name = data.get("contribution_name")
        if isinstance(name, str):
            by_contribution[name] = entry
    return by_identity, by_contribution


def _raw_branch_entries(
    context_builder: Any | None,
    *,
    branch_tip: str | None,
) -> list[dict[str, Any]] | None:
    """Read branch history before folding, when the builder can provide it.

    The projector must classify a source that left the visible slice without
    keeping per-process memory; ``ContextBuilder.branch_entries`` is that
    pre-fold read. Builders without it degrade to visible-only history.
    """
    reader = getattr(context_builder, "branch_entries", None)
    if not callable(reader):
        return None
    entries = reader(branch_tip=branch_tip)
    return entries if isinstance(entries, list) else None


def prior_context_state(
    *,
    context_builder: Any | None = None,
    branch_tip: str | None,
    loop_name: str = "root",
    raw_entries: list[dict[str, Any]] | None = None,
) -> PriorContextState:
    """Scan the active branch for the latest Context state of each source.

    Visibility (what the model can currently see) comes from the LLM-visible
    slice; diff baselines and source identity history come from raw history so a
    compacted-away entry still yields its complete ``full_content`` and still
    counts as already published. The two differ after compaction, and conflating
    them would either lose the baseline or wrongly retain a source the model can
    no longer see.
    """
    if context_builder is None and raw_entries is None:
        return PriorContextState()
    state_reader = getattr(context_builder, "context_state_entries", None)
    if callable(state_reader) and raw_entries is None:
        raw_entries, visible_entries = state_reader(branch_tip=branch_tip)
    else:
        visible_entries = (
            context_builder.build_llm_context_entries(branch_tip=branch_tip)
            if context_builder is not None else []
        )
    by_identity, by_contribution = _index_context_entries(visible_entries, loop_name)
    if raw_entries is None:
        raw_entries = _raw_branch_entries(context_builder, branch_tip=branch_tip)
    if raw_entries is None:
        raw_by_identity = by_identity
        baseline_by_contribution = by_contribution
        history_identities = frozenset(by_identity)
    else:
        raw_by_identity, baseline_by_contribution = _index_context_entries(
            raw_entries, loop_name
        )
        history_identities = frozenset(raw_by_identity)
    raw_removed_contributions = frozenset(
        name
        for name, entry in baseline_by_contribution.items()
        if _entry_data(entry).get("action") == "removed"
    )
    raw_removed_identities = frozenset(
        identity
        for identity, entry in raw_by_identity.items()
        if _entry_data(entry).get("action") == "removed"
    )
    values = {}
    for name, entry in baseline_by_contribution.items():
        visible_entry = by_contribution.get(name)
        values[name] = replace(
            _context_value_from_entry(entry),
            model_visible=(
                visible_entry is not None
                and _entry_data(visible_entry).get("action") != "removed"
            ),
        )
    usable_revisions: dict[tuple[str, str], str] = {}
    consecutive_changes: dict[tuple[str, str], int] = {}
    for entry in visible_entries:
        if entry.get("kind") != "context" or _entry_loop_name(entry) != loop_name:
            continue
        source = entry.get("source")
        if not isinstance(source, dict):
            continue
        identity = _source_identity(source)
        data = _entry_data(entry)
        if data.get("action") == "removed" or (
            data.get(UPDATE_FORMAT_FIELD) == "diff"
            and (
                identity not in usable_revisions
                or data.get(BASELINE_REVISION_FIELD) != usable_revisions[identity]
            )
        ):
            usable_revisions.pop(identity, None)
            consecutive_changes.pop(identity, None)
        else:
            usable_revisions[identity] = str(data.get("revision") or "")
            if data.get(UPDATE_FORMAT_FIELD) == "diff":
                consecutive_changes[identity] = consecutive_changes.get(identity, 0) + 1
            else:
                consecutive_changes[identity] = 0
    return PriorContextState(
        by_identity=by_identity,
        by_contribution=by_contribution,
        values=values,
        usable_revisions=usable_revisions,
        consecutive_changes=consecutive_changes,
        raw_removed_contributions=raw_removed_contributions,
        raw_removed_identities=raw_removed_identities,
        history_identities=history_identities,
    )


def frozen_contexts_from_values(
    prior: Mapping[str, PriorContext],
) -> tuple[AssembledContext, ...]:
    """Rebuild the run's frozen Context list from persisted history.

    Used by AskUser/child continuations so they reuse the state loaded at the
    original run start instead of loading again. Sources without a recoverable
    complete state are dropped. An empty frozen set is valid and must not
    trigger a fresh load during continuation. These values never come from a
    loader, so the injection policy cannot change their projection outcome and
    the placeholder default stays harmless.
    """
    items: list[AssembledContext] = []
    for name, state in prior.items():
        if state.value is None or state.order is None:
            continue
        update_format = state.update_format if state.update_format in ("snapshot", "diff") else "snapshot"
        items.append(
            AssembledContext(
                name=name,
                order=state.order,
                result=Present(state.value),
                update_format=update_format,
            )
        )
    return tuple(sorted(items, key=lambda item: (item.order, item.name)))


def _compact_diff(
    previous: str,
    current: str,
) -> str | None:
    if previous == current:
        return None
    norm_prev = previous.replace("\r\n", "\n")
    norm_curr = current.replace("\r\n", "\n")
    if "\n" not in norm_prev and "\n" not in norm_curr:
        return None
    prev_trimmed = norm_prev.removesuffix("\n")
    curr_trimmed = norm_curr.removesuffix("\n")
    prev_lines = prev_trimmed.split("\n") if prev_trimmed else []
    curr_lines = curr_trimmed.split("\n") if curr_trimmed else []
    lines = list(
        difflib.unified_diff(
            prev_lines,
            curr_lines,
            fromfile="a",
            tofile="b",
            lineterm="",
            n=1,
        )
    )
    if len(lines) > 2 and lines[0].startswith("--- ") and lines[1].startswith("+++ "):
        lines = lines[2:]
    if not lines:
        return None
    return "\n".join(lines)


class ContextProjector:
    """Three-action Context state machine backed only by branch history.

    The projector holds no per-session state: every published/retained/removed
    decision comes from the history it is handed, so a restarted process, a
    sibling worker or a concurrent loop reaches the same verdict for the same
    branch tip. ``session_id`` stays in the call contract for callers, not as a
    memory key.
    """

    def prior_state(
        self,
        *,
        context_builder: Any | None = None,
        branch_tip: str | None,
        loop_name: str = "root",
        raw_entries: list[dict[str, Any]] | None = None,
    ) -> PriorContextState:
        return prior_context_state(
            context_builder=context_builder,
            branch_tip=branch_tip,
            loop_name=loop_name,
            raw_entries=raw_entries,
        )

    def project(
        self,
        *,
        session_id: str,
        context_builder: Any | None = None,
        expected: tuple[AssembledContext, ...],
        branch_tip: str | None,
        loop_name: str = "root",
        prior: PriorContextState | None = None,
        raw_entries: list[dict[str, Any]] | None = None,
    ) -> ContextProjection:
        if not expected:
            return ContextProjection(projected=(), history_entries=(), errors=())

        if prior is None:
            prior = self.prior_state(
                context_builder=context_builder,
                branch_tip=branch_tip,
                loop_name=loop_name,
                raw_entries=raw_entries,
            )

        projected: list[ProjectedContext] = []
        history_entries: list[dict[str, Any]] = []
        errors: list[ContextProjectionError] = []
        published_identities: dict[tuple[str, str], str] = {}
        for assembled in sorted(expected, key=lambda item: (item.order, item.name)):
            result = assembled.result
            load_failed = isinstance(result, Unavailable)
            if load_failed:
                errors.append(
                    ContextProjectionError(
                        name=assembled.name,
                        error_code=result.error_code,
                    )
                )
                if (
                    assembled.retained_value is not None
                    and assembled.name not in prior.raw_removed_contributions
                    and _source_identity(assembled.retained_value.source)
                    not in prior.raw_removed_identities
                ):
                    assembled = replace(assembled, result=Present(assembled.retained_value))
            item, history_entry = self._project_one(
                assembled=assembled,
                prior_state=prior,
                loop_name=loop_name,
                load_failed=load_failed,
                published_identities=published_identities,
            )
            if item is not None:
                projected.append(item)
            if history_entry is not None:
                history_entries.append(history_entry)
                if item is not None and item.action == "published":
                    published_identities[_source_identity(history_entry["source"])] = (
                        item.revision
                    )

        return ContextProjection(
            projected=tuple(projected),
            history_entries=tuple(history_entries),
            errors=tuple(errors),
        )

    @staticmethod
    def _visible_for_result(
        assembled: AssembledContext,
        *,
        prior: PriorContextState,
    ) -> dict[str, Any] | None:
        if isinstance(assembled.result, Present):
            source = assembled.result.value.source
            if source.data.get("replace_contribution") is True:
                return prior.by_contribution.get(assembled.name)
            return prior.by_identity.get(_source_identity(source))
        return prior.by_contribution.get(assembled.name)

    def _project_one(
        self,
        *,
        assembled: AssembledContext,
        prior_state: PriorContextState,
        loop_name: str,
        load_failed: bool,
        published_identities: Mapping[tuple[str, str], str],
    ) -> tuple[ProjectedContext | None, dict[str, Any] | None]:
        result = assembled.result
        visible = self._visible_for_result(assembled, prior=prior_state)
        prior = prior_state.for_contribution(assembled.name)
        visible_id = _entry_id(visible)
        visible_data = _entry_data(visible)
        visible_revision = str(visible_data.get("revision") or "")
        visible_removed = visible_data.get("action") == "removed"
        visible_source = visible.get("source") if isinstance(visible, dict) else None
        baseline_visible = (
            isinstance(visible_source, dict)
            and prior_state.usable_revisions.get(_source_identity(visible_source))
            == visible_data.get("revision")
        )

        if isinstance(result, Unavailable):
            return (
                _retained_projection(
                    assembled,
                    reason="unavailable",
                    revision=visible_revision,
                    visible_entry_id=visible_id,
                ),
                None,
            )

        if isinstance(result, Absent):
            if visible is None:
                return None, None
            if visible_removed:
                return (
                    _retained_projection(
                        assembled,
                        reason="already-removed",
                        revision=visible_revision,
                        visible_entry_id=visible_id,
                    ),
                    None,
                )
            if not isinstance(visible_source, dict):
                return None, None
            visible_display = _visible_display(visible_data)
            removed_content = _removed_context_content(visible_source, visible_display)
            message = {"role": "user", "content": removed_content}
            projected = ProjectedContext(
                name=assembled.name,
                order=assembled.order,
                action="removed",
                reason="removed",
                revision=context_revision(visible_source, removed_content),
                message=message,
                visible_entry_id=visible_id,
                supersedes_entry_id=visible_id,
            )
            return projected, _history_entry(
                assembled=assembled,
                source=visible_source,
                display=visible_display,
                projected=projected,
                loop_name=loop_name,
            )

        value = result.value
        full_content = value.content
        revision = context_revision(value.source, full_content)
        identity = _source_identity(value.source)
        if visible is not None and load_failed:
            return (
                _retained_projection(
                    assembled,
                    reason="unavailable",
                    revision=visible_revision,
                    visible_entry_id=visible_id,
                ),
                None,
            )
        if visible is not None and not visible_removed:
            if baseline_visible and visible_revision == revision:
                return (
                    _retained_projection(
                        assembled,
                        reason="unchanged",
                        revision=visible_revision,
                        visible_entry_id=visible_id,
                    ),
                    None,
                )
            visible_identity = (
                _source_identity(visible_source)
                if isinstance(visible_source, dict)
                else None
            )
            if assembled.injection_policy == "once" and visible_identity == identity:
                return (
                    _retained_projection(
                        assembled,
                        reason="once-consumed",
                        revision=visible_revision,
                        visible_entry_id=visible_id,
                    ),
                    None,
                )
        elif (
            assembled.injection_policy == "once"
            and identity in published_identities
        ):
            return (
                _retained_projection(
                    assembled,
                    reason="once-consumed",
                    revision=published_identities[identity],
                    visible_entry_id=visible_id,
                ),
                None,
            )

        reason = _publish_reason(
            visible=visible,
            visible_removed=visible_removed,
            identity=identity,
            history_identities=prior_state.history_identities,
        )
        published_format = "snapshot"
        published_content = _format_snapshot_content(
            full_content,
            source=value.source,
            display=value.display,
        )
        baseline_revision: str | None = None
        if (
            assembled.update_format == "diff"
            and baseline_visible
            and visible is not None
            and not visible_removed
            and prior_state.consecutive_changes.get(identity, 0) < MAX_CONSECUTIVE_CHANGES
            and prior.baseline_available
            and prior.value is not None
            and context_revision(prior.value.source, prior.content) == visible_revision
            and isinstance(prior.content, str)
            and isinstance(full_content, str)
        ):
            patch = _compact_diff(
                prior.content,
                full_content,
            )
            if patch is not None and isinstance(published_content, str):
                change_content = _format_change_content(
                    patch,
                    source=value.source,
                    display=value.display,
                )
                if (
                    len(change_content.encode("utf-8")) * 4
                    < len(published_content.encode("utf-8")) * 3
                ):
                    baseline_revision = str(visible_data.get("revision") or "") or None
                    published_format = "diff"
                    published_content = change_content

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
            loop_name=loop_name,
            full_content=full_content,
            published_format=published_format,
            baseline_revision=baseline_revision,
        )


def _retained_projection(
    assembled: AssembledContext,
    *,
    reason: ContextUpdateReason,
    revision: str,
    visible_entry_id: str | None,
) -> ProjectedContext:
    """Keep the entry the model already sees, only naming why nothing changed."""
    return ProjectedContext(
        name=assembled.name,
        order=assembled.order,
        action="retained",
        reason=reason,
        revision=revision,
        message=None,
        visible_entry_id=visible_entry_id,
        supersedes_entry_id=None,
    )


def _publish_reason(
    *,
    visible: dict[str, Any] | None,
    visible_removed: bool,
    identity: tuple[str, str],
    history_identities: frozenset[tuple[str, str]],
) -> ContextUpdateReason:
    """Name why this source is being handed to the model again."""
    if visible is not None:
        return "restored" if visible_removed else "changed"
    if identity in history_identities:
        return "rehydrated"
    return "initial"


def _entry_id(entry: dict[str, Any] | None) -> str | None:
    if entry is None:
        return None
    entry_id = entry.get("id")
    return entry_id if isinstance(entry_id, str) else None


def _visible_display(data: dict[str, Any]) -> dict[str, Any]:
    display = data.get("display")
    return dict(display) if isinstance(display, dict) else {}


def _history_entry(
    *,
    assembled: AssembledContext,
    source: dict[str, Any],
    display: dict[str, Any],
    projected: ProjectedContext,
    loop_name: str,
    full_content: MessageContent | None = None,
    published_format: str | None = None,
    baseline_revision: str | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "contribution_name": assembled.name,
        "order": assembled.order,
        "revision": projected.revision,
        "action": projected.action,
        "reason": projected.reason,
        "supersedes_entry_id": projected.supersedes_entry_id,
        "display": dict(display),
    }
    if full_content is not None:
        data[FULL_CONTENT_FIELD] = full_content
        data[UPDATE_FORMAT_FIELD] = published_format or "snapshot"
        if baseline_revision is not None:
            data[BASELINE_REVISION_FIELD] = baseline_revision
    return {
        "kind": "context",
        "loop_name": loop_name,
        "source": dict(source),
        "message": dict(projected.message or {}),
        "data": data,
    }
