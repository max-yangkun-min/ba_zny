"""Project expected User Context snapshots against model-visible history."""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Mapping

from blade_agent.host.prompting.types import (
    AssembledContext,
    ContextSource,
    ContextValue,
    Present,
    PriorContext,
)

MAX_CONSECUTIVE_CHANGES = 8

FULL_CONTENT_FIELD = "full_content"
UPDATE_FORMAT_FIELD = "update_format"
BASELINE_REVISION_FIELD = "baseline_revision"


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


class ContextProjector:
    """Read prior Context state for the runner from the selected branch."""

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

def _entry_id(entry: dict[str, Any] | None) -> str | None:
    if entry is None:
        return None
    entry_id = entry.get("id")
    return entry_id if isinstance(entry_id, str) else None


def _visible_display(data: dict[str, Any]) -> dict[str, Any]:
    display = data.get("display")
    return dict(display) if isinstance(display, dict) else {}
