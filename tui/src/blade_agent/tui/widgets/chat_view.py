"""ChatView: scrollable container for chat messages."""

from __future__ import annotations

from textual.containers import VerticalScroll


class ChatView(VerticalScroll):
    """Scrollable container that holds all chat messages."""

    DEFAULT_CSS = """
    ChatView {
        height: 1fr;
        padding: 0 1;
    }
    """

    def auto_scroll_to_bottom(self) -> None:
        self.scroll_end(animate=False)
