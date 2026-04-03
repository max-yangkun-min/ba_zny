"""Entry types for the two-layer conversation history.

Layer 1 (EventLog): mixed list of Entry objects persisted to JSONL.
Layer 2 (LLM context): filtered subset of entries suitable for LLM API calls.
"""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, Field


class EntryKind(str, Enum):
    MESSAGE = "message"
    PLANNING_ENTER = "planning_enter"
    PLANNING_EXIT = "planning_exit"
    PLANNING_SUMMARY = "planning_summary"
    ARTIFACT = "artifact"
    ASK_USER_ANSWER = "ask_user_answer"
    COMPACTION = "compaction"
    REWIND_MARKER = "rewind_marker"
    SESSION_HEADER = "session_header"


class _EntryBase(BaseModel):
    id: str
    parent_id: str | None
    timestamp: datetime
    loop_name: str = "root"


class MessageEntry(_EntryBase):
    kind: Literal[EntryKind.MESSAGE] = EntryKind.MESSAGE
    message: dict[str, Any]


class PlanningEnterEntry(_EntryBase):
    kind: Literal[EntryKind.PLANNING_ENTER] = EntryKind.PLANNING_ENTER


class PlanningExitEntry(_EntryBase):
    kind: Literal[EntryKind.PLANNING_EXIT] = EntryKind.PLANNING_EXIT
    data: dict[str, Any] = Field(default_factory=dict)


class PlanningSummaryEntry(_EntryBase):
    kind: Literal[EntryKind.PLANNING_SUMMARY] = EntryKind.PLANNING_SUMMARY
    message: dict[str, Any]  # {role: "user", content: "<planning-summary>..."}


class ArtifactEntry(_EntryBase):
    kind: Literal[EntryKind.ARTIFACT] = EntryKind.ARTIFACT
    data: dict[str, Any]  # {file_path, content_type, title, content}


class AskUserAnswerEntry(_EntryBase):
    kind: Literal[EntryKind.ASK_USER_ANSWER] = EntryKind.ASK_USER_ANSWER
    data: dict[str, Any]


class CompactionEntry(_EntryBase):
    kind: Literal[EntryKind.COMPACTION] = EntryKind.COMPACTION
    message: dict[str, Any]  # {role: "user", content: "<summary>..."}


class RewindMarkerEntry(BaseModel):
    """Rewind markers have no id/parent_id — they are control entries only."""

    kind: Literal[EntryKind.REWIND_MARKER] = EntryKind.REWIND_MARKER
    timestamp: datetime
    target_id: str | None


class SessionHeaderEntry(BaseModel):
    """Session header — first entry in a JSONL file."""

    kind: Literal[EntryKind.SESSION_HEADER] = EntryKind.SESSION_HEADER
    id: str | None = None
    timestamp: datetime
    model: str | None = None
    intent: str | None = None
    # For subagent sessions
    parent_session: str | None = None
    agent_id: str | None = None
    skill_name: str | None = None


Entry = Annotated[
    Union[
        MessageEntry,
        PlanningEnterEntry,
        PlanningExitEntry,
        PlanningSummaryEntry,
        ArtifactEntry,
        AskUserAnswerEntry,
        CompactionEntry,
        RewindMarkerEntry,
        SessionHeaderEntry,
    ],
    Field(discriminator="kind"),
]

# Entries that carry an LLM message (have a .message field with role/content)
MESSAGE_BEARING_KINDS = frozenset(
    {EntryKind.MESSAGE, EntryKind.PLANNING_SUMMARY, EntryKind.COMPACTION}
)

# Entries visible in the UI
UI_VISIBLE_KINDS = frozenset(
    {
        EntryKind.MESSAGE,
        EntryKind.PLANNING_ENTER,
        EntryKind.PLANNING_EXIT,
        EntryKind.PLANNING_SUMMARY,
        EntryKind.ARTIFACT,
        EntryKind.ASK_USER_ANSWER,
        EntryKind.COMPACTION,
    }
)

# Entries included in LLM context
LLM_CONTEXT_KINDS = frozenset(
    {EntryKind.MESSAGE, EntryKind.PLANNING_SUMMARY, EntryKind.COMPACTION}
)


def _now() -> datetime:
    return datetime.now(timezone.utc)
