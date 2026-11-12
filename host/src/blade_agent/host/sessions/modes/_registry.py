"""Mode registry and history-based resolution."""

from __future__ import annotations

from blade_agent.core.protocols.history import HistoryStore

from ..history import JsonlHistoryStore
from ..mode_helpers import is_planning_enter, is_planning_exit
from ._types import ModeId, ModeSpec
from .executing import EXECUTING_MODE
from .planning import PLANNING_MODE

MODES: dict[ModeId, ModeSpec] = {
    PLANNING_MODE.id: PLANNING_MODE,
    EXECUTING_MODE.id: EXECUTING_MODE,
}


class ModeManager:
    """Infer current mode from session history."""

    def __init__(
        self,
        *,
        specs: dict[ModeId | str, ModeSpec] | None = None,
    ) -> None:
        source = specs or MODES
        self._specs = {ModeId(str(mode)): spec for mode, spec in source.items()}

    def get_mode(
        self,
        history: HistoryStore,
        branch_tip: str | None = None,
    ) -> ModeId:
        current = ModeId.EXECUTING
        entries = (history.branch_records(branch_tip=branch_tip)
                   if isinstance(history, JsonlHistoryStore) else history.entries(branch_tip=branch_tip))
        for entry in entries:
            if is_planning_enter(entry):
                current = ModeId.PLANNING
                continue
            if is_planning_exit(entry):
                current = ModeId.EXECUTING
                continue
            if entry.get("kind") != "mode_change":
                continue
            data = entry.get("data")
            if not isinstance(data, dict):
                continue
            target = data.get("to")
            if target in (None, ""):
                continue
            try:
                current = ModeId(str(target))
            except ValueError:
                continue
        return current

    def get_spec(self, mode: ModeId | str) -> ModeSpec:
        return self._specs[ModeId(str(mode))]
