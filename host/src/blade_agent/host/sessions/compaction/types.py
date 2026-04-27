from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

MIN_KEPT_BUDGET = 20_000


@dataclass(frozen=True, slots=True)
class CompactionConfig:
    ratio: float = 0.75
    context_window: int = 128_000
    supports_vision: bool = True

    def __post_init__(self) -> None:
        if not 0 <= self.ratio < 1:
            raise ValueError("ratio must be within [0, 1)")
        if self.context_window <= 0:
            raise ValueError("context_window must be positive")

    @property
    def enabled(self) -> bool:
        return self.ratio > 0

    @property
    def trigger_threshold(self) -> int:
        return int(self.context_window * self.ratio)

    @property
    def target_kept_budget(self) -> int:
        return max(MIN_KEPT_BUDGET, int(self.context_window * (1 - self.ratio)))


@dataclass(frozen=True, slots=True)
class ArchivedFile:
    tool_name: str
    filename: str
    relative_path: str
    size_bytes: int


@dataclass(frozen=True, slots=True)
class ArchivedToolCall:
    tool_call_id: str
    tool_name: str
    archive_path: str
    replacement_content: str
    entry_id: str | None = None


@dataclass(slots=True)
class InlineArchiveResult:
    rewritten_messages: list[dict]
    archived_files: list[ArchivedFile]
    archived_tool_calls: list[ArchivedToolCall]
    txn: ArchiveTransaction | None


@dataclass(frozen=True, slots=True)
class CompactionResult:
    compaction_id: str
    new_branch_tip: str
    summary_text: str
    archived_files: list[ArchivedFile]
    tokens_before: int
    tokens_after: int

    @property
    def saved_ratio(self) -> float:
        if self.tokens_before <= 0:
            return 0.0
        return 1 - (self.tokens_after / self.tokens_before)


class CompactionSkipped(Exception):
    pass


@dataclass(slots=True)
class ArchiveTransaction:
    compaction_id: str
    temp_dir: Path
    final_dir: Path
    written_paths: list[Path] = field(default_factory=list)
    committed: bool = False


class SummarizerError(RuntimeError):
    pass
