"""Session manager wiring index and history storage."""

from __future__ import annotations

import shutil
from dataclasses import dataclass
from pathlib import Path

from .context import ContextBuilder
from .history import JsonlHistoryStore
from .index import SessionIndex, SessionInfo
from .modes import ModeManager


@dataclass(frozen=True, slots=True)
class SessionConfig:
    model: str | None = None
    enable_thinking: bool | None = None


class SessionManager:
    """Host-level session lifecycle manager."""

    def __init__(
        self,
        workspace: Path,
        *,
        index: SessionIndex | None = None,
        mode_manager: ModeManager | None = None,
        default_model: str = "",
    ) -> None:
        self._workspace = workspace.resolve()
        self._workspace.mkdir(parents=True, exist_ok=True)
        self._index = index or SessionIndex(self._workspace)
        self._mode_manager = mode_manager or ModeManager()
        self._default_model = default_model

    @property
    def workspace(self) -> Path:
        return self._workspace

    @property
    def index(self) -> SessionIndex:
        return self._index

    @property
    def mode_manager(self) -> ModeManager:
        return self._mode_manager

    def session_dir(self, session_id: str) -> Path:
        return self._workspace / session_id

    def history_store(self, session_id: str) -> JsonlHistoryStore:
        return JsonlHistoryStore(self.session_dir(session_id))

    def context_builder(self, session_id: str) -> ContextBuilder:
        return ContextBuilder(self.history_store(session_id))

    def create_session(
        self,
        session_id: str,
        intent: str,
        *,
        user_id: str | None = None,
        model: str | None = None,
        template_id: str | None = None,
    ) -> tuple[SessionInfo, JsonlHistoryStore]:
        info = self._index.create(
            session_id,
            intent,
            user_id=user_id,
            template_id=template_id,
        )
        history = self.history_store(session_id)
        history.create_header(
            session_id=session_id,
            model=model or self._default_model or None,
            intent=intent,
        )
        return info, history

    def get_mode(self, session_id: str, *, branch_tip: str | None = None) -> str:
        return self._mode_manager.get_mode(self.history_store(session_id), branch_tip)

    def get_session_config(self, session_id: str) -> SessionConfig:
        header = self.history_store(session_id).session_header() or {}
        model = header.get("model")
        enable_thinking = header.get("enable_thinking")
        return SessionConfig(
            model=(
                str(model)
                if model not in (None, "")
                else (self._default_model or None)
            ),
            enable_thinking=(
                bool(enable_thinking)
                if isinstance(enable_thinking, bool)
                else None
            ),
        )

    def delete_session(self, session_id: str) -> bool:
        deleted = self._index.delete(session_id)
        session_dir = self.session_dir(session_id)
        if session_dir.exists():
            shutil.rmtree(session_dir)
        return deleted
