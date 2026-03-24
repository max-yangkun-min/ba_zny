"""ChatView: scrollable container for chat messages."""

from __future__ import annotations

from textual.containers import VerticalScroll
from textual.message import Message


class ChatView(VerticalScroll):
    """Scrollable container that holds all chat messages.

    Scrollbar is hidden — all scrolling is keyboard-driven for tmux compatibility.
    Uses "sticky bottom" logic: auto-scroll only when the user hasn't scrolled up.
    """

    DEFAULT_CSS = """
    ChatView {
        height: 1fr;
        padding: 0 1;
        scrollbar-size: 0 0;
    }
    """

    class ScrollChanged(Message):
        """Emitted when scroll position changes."""

        def __init__(self, at_bottom: bool, percent: int) -> None:
            super().__init__()
            self.at_bottom = at_bottom
            self.percent = percent

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._pinned_to_bottom: bool = True

    def auto_scroll_to_bottom(self) -> None:
        """Scroll to bottom only if the user hasn't manually scrolled up."""
        if not self._pinned_to_bottom:
            return
        self.scroll_end(animate=False)
        # Guard against race during rapid streaming: re-scroll after layout settles
        self.call_later(self._ensure_at_bottom)

    def force_scroll_to_bottom(self) -> None:
        """Unconditionally scroll to bottom and re-pin."""
        self._pinned_to_bottom = True
        self.scroll_end(animate=False)

    def _ensure_at_bottom(self) -> None:
        if self._pinned_to_bottom:
            self.scroll_end(animate=False)

    # Pin/unpin is fully handled in watch_scroll_y so all scroll paths
    # (app actions, built-in bindings, programmatic scroll) are covered.

    def watch_scroll_y(self, old: float, new: float) -> None:
        """React to scroll position changes — update pin state and notify app.

        Unpin/repin is handled here so ALL scroll paths (app actions, built-in
        bindings, focus-based scroll) get consistent sticky-bottom behavior.
        """
        at_bottom = self.max_scroll_y <= 0 or new >= self.max_scroll_y - 1
        if at_bottom:
            self._pinned_to_bottom = True
        elif new < old:
            # Scrolled up — unpin regardless of how the scroll was triggered
            self._pinned_to_bottom = False
        percent = 0 if self.max_scroll_y <= 0 else int(new / self.max_scroll_y * 100)
        self.post_message(self.ScrollChanged(at_bottom=at_bottom, percent=percent))

    @property
    def is_at_bottom(self) -> bool:
        return self.max_scroll_y <= 0 or self.scroll_y >= self.max_scroll_y - 1
