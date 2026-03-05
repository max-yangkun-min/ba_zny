"""StatusBar: bottom bar showing session info and agent status."""

from __future__ import annotations

from textual.reactive import reactive
from textual.widgets import Static


class StatusBar(Static):
    """Bottom status bar showing session and model info."""

    DEFAULT_CSS = """
    StatusBar {
        dock: bottom;
        height: 1;
        background: $primary-background;
        color: $text-muted;
        padding: 0 1;
    }
    """

    session_id: reactive[str] = reactive("")
    model_name: reactive[str] = reactive("")
    status: reactive[str] = reactive("idle")
    bg_count: reactive[int] = reactive(0)

    def render(self) -> str:
        parts = []
        if self.session_id:
            parts.append(f"session: {self.session_id}")
        if self.model_name:
            parts.append(f"model: {self.model_name}")
        parts.append(self.status)
        if self.bg_count > 0:
            parts.append(f"bg: {self.bg_count}")
        return " | ".join(parts)
