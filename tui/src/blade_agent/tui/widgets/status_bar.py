"""StatusBar: bottom bar showing session info and agent status."""

from __future__ import annotations

from textual.reactive import reactive
from textual.widgets import Static


class StatusBar(Static):
    """Bottom status bar showing context info for debugging in tmux."""

    DEFAULT_CSS = """
    StatusBar {
        height: 1;
        background: $primary-background;
        color: $text-muted;
        padding: 0 1;
    }
    """

    session_id: reactive[str] = reactive("")
    model_name: reactive[str] = reactive("")
    mode: reactive[str] = reactive("exec")
    status: reactive[str] = reactive("idle")
    bg_count: reactive[int] = reactive(0)
    scroll_info: reactive[str] = reactive("")

    def render(self) -> str:
        parts = []
        if self.model_name:
            parts.append(self.model_name)
        if self.session_id:
            parts.append(self.session_id)
        parts.append(self.mode)
        parts.append(self.status)
        if self.bg_count > 0:
            parts.append(f"bg:{self.bg_count}")
        if self.scroll_info:
            parts.append(self.scroll_info)
        return " | ".join(parts)
