"""PromptInput: multi-line text input for user messages."""

from __future__ import annotations

from textual import events, on
from textual.app import ComposeResult
from textual.message import Message
from textual.widgets import Static, TextArea


class _PromptTextArea(TextArea):
    """TextArea that submits on Enter and inserts newline on Shift+Enter."""

    class Submitted(Message):
        def __init__(self, text: str) -> None:
            super().__init__()
            self.text = text

    def __init__(self) -> None:
        super().__init__(language=None, show_line_numbers=False)

    def _on_key(self, event: events.Key) -> None:
        if event.key == "enter" and "shift" not in event.key:
            # Enter without shift -> submit
            event.prevent_default()
            event.stop()
            text = self.text.strip()
            if text:
                self.post_message(self.Submitted(text))
                self.clear()
            return
        super()._on_key(event)


class PromptInput(Static):
    """Input area with a TextArea and submit hint."""

    DEFAULT_CSS = """
    PromptInput {
        dock: bottom;
        height: auto;
        max-height: 12;
        padding: 0 1;
        background: $panel;
    }
    PromptInput TextArea {
        height: auto;
        max-height: 10;
        min-height: 1;
        background: transparent;
        border: tall transparent;
    }
    PromptInput TextArea:focus {
        border: tall $accent;
    }
    PromptInput .hint {
        color: $text-muted;
        text-align: right;
        height: 1;
    }
    """

    class Submitted(Message):
        """User submitted a message."""

        def __init__(self, text: str) -> None:
            super().__init__()
            self.text = text

    class InterruptRequested(Message):
        """User pressed ESC to interrupt."""

    def __init__(self) -> None:
        super().__init__()
        self._text_area: _PromptTextArea | None = None

    def compose(self) -> ComposeResult:
        self._text_area = _PromptTextArea()
        yield self._text_area
        yield Static(
            "Enter: submit | Shift+Enter: newline | Esc: interrupt",
            classes="hint",
        )

    @on(_PromptTextArea.Submitted)
    def _on_submit(self, event: _PromptTextArea.Submitted) -> None:
        event.stop()
        text = event.text.strip()
        if text:
            self.post_message(self.Submitted(text))

    def set_disabled(self, disabled: bool) -> None:
        if self._text_area:
            self._text_area.disabled = disabled

    def clear(self) -> None:
        if self._text_area:
            self._text_area.clear()

    def focus_input(self) -> None:
        if self._text_area:
            self._text_area.focus()
