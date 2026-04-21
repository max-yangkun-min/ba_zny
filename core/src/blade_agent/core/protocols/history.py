"""Provisional history storage protocol."""

from __future__ import annotations

from collections.abc import Sequence
from enum import Enum
from typing import Any, Protocol, runtime_checkable

from ..runtime.types import Entry


class CheckpointGranularity(str, Enum):
    USER_MESSAGE = "user_message"
    TOOL_CALL = "tool_call"
    ANY = "any"


@runtime_checkable
class HistoryStore(Protocol):
    def append(self, entry: Entry, *, branch_tip: str | None = None) -> str: ...

    def entries(self, *, branch_tip: str | None = None) -> list[Entry]: ...

    def list_checkpoints(
        self,
        *,
        granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]: ...

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]: ...

    def get_pending_tool_calls(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[tuple[str, dict[str, Any]]]: ...

    def mark_deprecated(self, entry_ids: Sequence[str], reason: str) -> None:
        """Mark entries as logically deprecated without deleting them.

        Used by What-if rerun (R5.8) to flag step[N..END] messages so that
        context builders can prefix `[已作废 · {reason}] ` to them, preventing
        the LLM from reusing stale conclusions when retrying the tail of a
        skill run. Append-only implementations should record a
        `mark_deprecated` event entry rather than mutating existing records.
        """
        ...

    def deprecated_ids(self, *, branch_tip: str | None = None) -> frozenset[str]:
        """Return the set of entry ids currently flagged as deprecated.

        When `branch_tip` is provided, only `mark_deprecated` events reachable
        from that tip contribute to the returned set (branch-scoped view).
        Without it, implementations should return the global accumulated set
        for backward compatibility with legacy callers.
        """
        ...

    @property
    def branches(self) -> list[str]: ...

    @property
    def active_branch(self) -> str | None: ...
