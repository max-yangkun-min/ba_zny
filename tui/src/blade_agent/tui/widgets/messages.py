"""Chat message widgets: user messages, assistant responses, tool calls, notices."""

from __future__ import annotations

from textual.app import ComposeResult
from textual.widgets import Collapsible, Markdown, Static


class UserMessage(Static):
    """Displays a user input message."""

    DEFAULT_CSS = """
    UserMessage {
        background: $surface;
        padding: 0 1;
        margin: 1 0 0 0;
        border-left: thick $secondary;
    }
    """

    def __init__(self, text: str) -> None:
        super().__init__(f"> {text}")


class AssistantMessage(Markdown):
    """Displays an assistant response with streaming support."""

    DEFAULT_CSS = """
    AssistantMessage {
        margin: 0 0 0 0;
        padding: 0 1;
    }
    """

    def __init__(self, color: str | None = None) -> None:
        super().__init__("")
        self._buffer = ""
        self._color = color

    def on_mount(self) -> None:
        if self._color:
            self.styles.color = self._color

    def append_text(self, text: str) -> None:
        self._buffer += text
        self.update(self._buffer)

    def finalize(self) -> None:
        if self._buffer:
            self.update(self._buffer)


class ThinkingBlock(Collapsible):
    """Collapsible block showing LLM thinking/reasoning content."""

    DEFAULT_CSS = """
    ThinkingBlock {
        margin: 0 0 0 1;
        padding: 0;
    }
    ThinkingBlock > Contents {
        padding: 0 1;
    }
    """

    def __init__(self) -> None:
        super().__init__(title="[thinking...]", collapsed=False)
        self._content_widget: Static | None = None
        self._buffer = ""

    def compose(self) -> ComposeResult:
        yield self._title
        with self.Contents():
            self._content_widget = Static(self._buffer, classes="thinking-content")
            yield self._content_widget

    def append_text(self, text: str) -> None:
        self._buffer += text
        if self._content_widget:
            self._content_widget.update(self._buffer)

    def finalize(self) -> None:
        self.title = "[thinking]"
        self.collapsed = True


class ToolCallBlock(Collapsible):
    """Collapsible block showing a tool call with its arguments and result."""

    DEFAULT_CSS = """
    ToolCallBlock {
        margin: 0 0 0 1;
        padding: 0;
    }
    ToolCallBlock > Contents {
        padding: 0 1;
    }
    """

    def __init__(
        self,
        tool_name: str,
        args_summary: str = "",
        color: str | None = None,
    ) -> None:
        title = f"[tool] {tool_name}"
        if args_summary:
            title += f"  {args_summary}"
        super().__init__(title=title, collapsed=True)
        self._tool_name = tool_name
        self._args = args_summary
        self._color = color
        self._result_preview: str | None = None
        self._result_widget: Static | None = None
        self._pending_result: str | None = None

    def on_mount(self) -> None:
        if self._color:
            self._title.styles.color = self._color

    def compose(self) -> ComposeResult:
        yield self._title
        with self.Contents():
            initial = (
                self._pending_result
                if self._pending_result is not None
                else "(running...)"
            )
            self._result_widget = Static(initial, classes="tool-result")
            yield self._result_widget
            self._pending_result = None

    def _rebuild_title(self) -> None:
        parts = [f"[tool] {self._tool_name}"]
        if self._result_preview:
            parts.append(f"→ {self._result_preview}")
        if self._args:
            parts.append(self._args)
        self.title = "  ".join(parts)

    def set_args(self, args: str) -> None:
        self._args = args
        self._rebuild_title()

    def set_result(self, result: str) -> None:
        if self._result_widget:
            self._result_widget.update(result)
        else:
            self._pending_result = result
        preview = result.replace("\n", " ")
        if len(preview) > 80:
            preview = preview[:80] + "..."
        self._result_preview = preview
        self._rebuild_title()


class SystemNotice(Static):
    """Displays system-level notifications (session events, errors, etc.)."""

    DEFAULT_CSS = """
    SystemNotice {
        color: $text-muted;
        margin: 0 0 0 1;
        padding: 0 1;
    }
    SystemNotice.error {
        color: $error;
    }
    SystemNotice.success {
        color: $success;
    }
    """

    def __init__(
        self,
        text: str,
        severity: str = "info",
        color: str | None = None,
    ) -> None:
        if color:
            # Rich markup 嵌入颜色，绕过 CSS $text-muted 覆盖问题。
            # 先转义文本中的 [...] 防止被 Rich 解析为样式标签。
            from rich.markup import escape

            super().__init__(f"[{color}]{escape(text)}[/{color}]")
        else:
            super().__init__(text)
            if severity == "error":
                self.add_class("error")
            elif severity == "success":
                self.add_class("success")
