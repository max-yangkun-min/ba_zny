"""PromptInput: multi-line text input for user messages."""

from __future__ import annotations

from textual import events, on
from textual.app import ComposeResult
from textual.message import Message
from textual.widgets import Static, TextArea

from ..commands import COMMAND_META


class _PromptTextArea(TextArea):
    """TextArea that submits on Enter and inserts newline on Shift+Enter."""

    class Submitted(Message):
        def __init__(self, text: str) -> None:
            super().__init__()
            self.text = text

    class TextChanged(Message):
        """Notify parent of text changes for completion."""

        def __init__(self, text: str) -> None:
            super().__init__()
            self.text = text

    class TabPressed(Message):
        """User pressed Tab while completion bar is visible."""

    def __init__(self) -> None:
        super().__init__(language=None, show_line_numbers=False)

    # Map keys to app-level scroll action method names
    # Only PageUp/PageDown are intercepted; Home/End are left for cursor navigation
    _SCROLL_KEY_ACTIONS = {
        "pageup": "action_scroll_up_page",
        "pagedown": "action_scroll_down_page",
        "ctrl+home": "action_scroll_to_top",
        "ctrl+end": "action_scroll_to_bottom",
    }

    async def _on_key(self, event: events.Key) -> None:
        action_name = self._SCROLL_KEY_ACTIONS.get(event.key)
        if action_name:
            event.prevent_default()
            event.stop()
            # Directly call the app's action method
            getattr(self.app, action_name)()
            return
        if event.key == "enter" and "shift" not in event.key:
            # Enter without shift -> submit
            event.prevent_default()
            event.stop()
            text = self.text.strip()
            if text:
                self.post_message(self.Submitted(text))
                self.clear()
            return
        if event.key == "tab" and self.text.startswith("/") and " " not in self.text:
            event.prevent_default()
            event.stop()
            self.post_message(self.TabPressed())
            return
        await super()._on_key(event)

    def on_text_area_changed(self) -> None:
        self.post_message(self.TextChanged(self.text))


class PromptInput(Static):
    """Input area with a TextArea and submit hint."""

    DEFAULT_CSS = """
    PromptInput {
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
    PromptInput .completion-bar {
        color: $text-muted;
        height: 1;
        padding: 0 1;
    }
    PromptInput .completion-bar.hidden {
        display: none;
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
        self._completion_bar: Static | None = None
        self._matched_commands: list[str] = []

    def compose(self) -> ComposeResult:
        self._completion_bar = Static("", classes="completion-bar hidden")
        yield self._completion_bar
        self._text_area = _PromptTextArea()
        yield self._text_area
        yield Static(
            "Enter: submit | Shift+Enter: newline | PgUp/Dn: scroll | C-Home/End: top/bottom | Esc: stop",
            classes="hint",
        )

    @on(_PromptTextArea.Submitted)
    def _on_submit(self, event: _PromptTextArea.Submitted) -> None:
        event.stop()
        text = event.text.strip()
        if text:
            self.post_message(self.Submitted(text))

    @on(_PromptTextArea.TextChanged)
    def _on_text_changed(self, event: _PromptTextArea.TextChanged) -> None:
        event.stop()
        self._update_completions(event.text)

    @on(_PromptTextArea.TabPressed)
    def _on_tab(self, event: _PromptTextArea.TabPressed) -> None:
        event.stop()
        if self._matched_commands and self._text_area:
            # Apply first match
            cmd = self._matched_commands[0]
            self._text_area.clear()
            self._text_area.insert(cmd + " ")
            self._hide_completions()

    def _update_completions(self, text: str) -> None:
        """Show/hide completion bar based on current input."""
        if text.startswith("/") and " " not in text:
            prefix = text.lower()
            matches = [cmd for cmd, desc in COMMAND_META if cmd.startswith(prefix)]
            if matches and text not in [cmd for cmd, _ in COMMAND_META]:
                self._matched_commands = matches
                display = "  ".join(
                    f"{cmd} ({desc})" for cmd, desc in COMMAND_META if cmd in matches
                )
                if self._completion_bar:
                    self._completion_bar.update(display)
                    self._completion_bar.remove_class("hidden")
                return
        self._hide_completions()

    def _hide_completions(self) -> None:
        self._matched_commands = []
        if self._completion_bar:
            self._completion_bar.add_class("hidden")

    def set_disabled(self, disabled: bool) -> None:
        if self._text_area:
            self._text_area.disabled = disabled

    def clear(self) -> None:
        if self._text_area:
            self._text_area.clear()

    def focus_input(self) -> None:
        if self._text_area:
            self._text_area.focus()
