"""Project expected User Context snapshots against model-visible history."""

from __future__ import annotations

import difflib
import hashlib
import json
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Mapping, Sequence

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
# Model-visible wording for every reason that republishes a source. The model
# gets one short line saying why it is seeing this source again; the same
# decision is recorded machine-readably on the history entry and trace.
PUBLISHED_REASON_LINES = {
    "initial": "this context key is provided for the first time",
    "changed": "the previous snapshot for this context key no longer applies",
    "rehydrated": "the previous snapshot is no longer in the visible history",
    "restored": "the source was explicitly removed earlier and is provided again",
}
REMOVED_CONTEXT_TEMPLATE = (
    "This context ({kind} / {key}) has been removed. "
    "Earlier snapshots with the same context "
    "key no longer apply."
)

# Internal history fields. They carry the complete source state so a later run
# can rebuild a diff baseline and recover the frozen snapshot; they are never
# broadcast or shared.
FULL_CONTENT_FIELD = "full_content"
UPDATE_FORMAT_FIELD = "update_format"
BASELINE_REVISION_FIELD = "baseline_revision"
_INTERNAL_DATA_FIELDS = (
    FULL_CONTENT_FIELD,
    UPDATE_FORMAT_FIELD,
    BASELINE_REVISION_FIELD,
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
    # Source identities present anywhere on the branch, including entries that
    # compaction folded out of the model-visible slice. Derived from history so a
    # restarted process classifies a restored source exactly like the process
    # that published it.
    history_identities: frozenset[tuple[str, str]] = frozenset()

    def for_contribution(self, name: str) -> PriorContext:
        return self.values.get(name, PriorContext())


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


def _published_prefix(reason: ContextUpdateReason, *, is_diff: bool) -> str:
    base = PUBLISHED_DIFF_PREFIX if is_diff else PUBLISHED_CONTEXT_PREFIX
    line = PUBLISHED_REASON_LINES.get(reason)
    if line is None:
        return base
    return f"Refresh reason: {line}.\n{base}"


def _published_content(
    content: Any,
    *,
    reason: ContextUpdateReason,
    is_diff: bool = False,
) -> Any:
    prefix = _published_prefix(reason, is_diff=is_diff)
    if isinstance(content, list):
        return [{"type": "text", "text": prefix}, *content]
    return f"{prefix}\n\n{content}"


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
        # Legacy entry: the stored message may be a patch, so the complete
        # state cannot be reconstructed. Callers fall back to a full snapshot.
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
    visible_entries = (
        context_builder.build_llm_context_entries(branch_tip=branch_tip)
        if context_builder is not None
        else []
    )
    by_identity, by_contribution = _index_context_entries(visible_entries, loop_name)
    if raw_entries is None:
        raw_entries = _raw_branch_entries(context_builder, branch_tip=branch_tip)
    if raw_entries is None:
        baseline_by_contribution = by_contribution
        history_identities = frozenset(by_identity)
    else:
        raw_by_identity, baseline_by_contribution = _index_context_entries(
            raw_entries, loop_name
        )
        history_identities = frozenset(raw_by_identity)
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
    # A surviving patch is not a baseline unless its entire chain is visible.
    usable_revisions: dict[tuple[str, str], str] = {}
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
        else:
            usable_revisions[identity] = str(data.get("revision") or "")
    return PriorContextState(
        by_identity=by_identity,
        by_contribution=by_contribution,
        values=values,
        usable_revisions=usable_revisions,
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


def frozen_contexts(prior: PriorContextState) -> tuple[AssembledContext, ...]:
    return frozen_contexts_from_values(prior.values)


def _unified_diff(
    previous: str,
    current: str,
    *,
    source: ContextSource,
    from_revision: str,
    to_revision: str,
) -> str | None:
    if previous == current:
        return None
    label = f"{source.kind}/{source.key}"
    lines = list(
        difflib.unified_diff(
            previous.splitlines(),
            current.splitlines(),
            fromfile=f"{label}@{from_revision[:19]}",
            tofile=f"{label}@{to_revision[:19]}",
            lineterm="",
            n=2,
        )
    )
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
        # Identities this same loop already published. Two contributions can
        # claim one source identity, and ``once`` must still hand the model a
        # single snapshot even before either entry exists in history.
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
                if assembled.retained_value is not None:
                    # A failed load never clears the last good value; the next
                    # logical loop may still retry because nothing was consumed.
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
            removed_content = _removed_context_content(visible_source)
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
                display=_visible_display(visible_data),
                projected=projected,
                loop_name=loop_name,
            )

        value = result.value
        full_content = value.content
        revision = context_revision(value.source, full_content)
        identity = _source_identity(value.source)
        if visible is not None and not visible_removed:
            if load_failed:
                # The visible value is what the model keeps; naming it
                # "unchanged" would hide that this run's load failed.
                return (
                    _retained_projection(
                        assembled,
                        reason="unavailable",
                        revision=visible_revision,
                        visible_entry_id=visible_id,
                    ),
                    None,
                )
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
                # The model already holds the first successful state of this
                # source identity; a later load must not inject it again.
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
            # A sibling contribution in this same loop already published this
            # identity. ``once`` keeps that first snapshot instead of stacking
            # a second one the model would have to reconcile.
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
        published_content = _published_content(full_content, reason=reason)
        baseline_revision: str | None = None
        # 只有当前模型上下文里仍能看到基线时才发 patch；压缩把基线移出可见
        # 切片后必须恢复全量，否则模型会拿着一个它已经没有的基线去应用差异。
        if (
            assembled.update_format == "diff"
            and baseline_visible
            and visible is not None
            and not visible_removed
            and prior.baseline_available
            and prior.value is not None
            and context_revision(prior.value.source, prior.content) == visible_revision
            and isinstance(prior.content, str)
            and isinstance(full_content, str)
        ):
            baseline_revision = str(visible_data.get("revision") or "") or None
            patch = _unified_diff(
                prior.content,
                full_content,
                source=value.source,
                from_revision=baseline_revision or "",
                to_revision=revision,
            )
            if patch is not None:
                published_format = "diff"
                published_content = _published_content(
                    patch, reason=reason, is_diff=True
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
        # An explicit removal the model can see makes this a fresh appearance
        # rather than an update of a snapshot it still holds.
        return "restored" if visible_removed else "changed"
    if identity in history_identities:
        # Published earlier on this branch, then folded out of the visible
        # slice. History, not process memory, decides this.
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


def strip_internal_context_fields(entry: dict[str, Any]) -> dict[str, Any]:
    """Remove internal full-state fields before broadcasting or sharing."""
    data = entry.get("data")
    if not isinstance(data, dict):
        return entry
    if not any(field in data for field in _INTERNAL_DATA_FIELDS):
        return entry
    return {
        **entry,
        "data": {
            key: value
            for key, value in data.items()
            if key not in _INTERNAL_DATA_FIELDS
        },
    }


def frozen_context_sequence(
    prior: PriorContextState,
) -> Sequence[AssembledContext]:
    """Alias kept for readability at continuation call sites."""
    return frozen_contexts(prior)
