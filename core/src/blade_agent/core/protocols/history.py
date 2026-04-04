"""Provisional history storage protocol."""

from __future__ import annotations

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

    @property
    def branches(self) -> list[str]: ...

    @property
    def active_branch(self) -> str | None: ...
