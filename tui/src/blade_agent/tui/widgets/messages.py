"""Chat message widgets: user messages, assistant responses, tool calls, notices."""

from __future__ import annotations

import json

from textual.app import ComposeResult
from textual.widgets import Collapsible, Markdown, Static

from blade_agent.host.projections import TurnProjection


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


class ProjectionTurnWidget(Markdown):
    """Single markdown block rendered from a TurnProjection."""

    DEFAULT_CSS = """
    ProjectionTurnWidget {
        margin: 0 0 1 0;
        padding: 0 1;
    }
    """

    def __init__(self, projection: TurnProjection, color: str | None = None) -> None:
        super().__init__("")
        self._projection = projection
        self._color = color
        self.update_projection(projection)

    def on_mount(self) -> None:
        if self._color:
            self.styles.color = self._color

    def update_projection(self, projection: TurnProjection) -> None:
        self._projection = projection
        self.update(self._render_projection())

    def _render_projection(self) -> str:
        projection = self._projection
        if str(getattr(projection, "kind", "")) == "compaction":
            return _render_compaction(projection)
        if projection.role == "user":
            text = "\n\n".join(_content_to_text(block.content) for block in projection.blocks)
            return f"> {text}".strip()

        if projection.blocks:
            first_block = projection.blocks[0]
            if first_block.type == "mode_change":
                return _render_mode_change(first_block.content)
            if first_block.type == "planning_enter":
                return "--- 进入规划模式 ---"
            if first_block.type == "planning_exit":
                return "--- 规划完成 ---"
            if first_block.type == "plan_status":
                return _content_to_text(first_block.content)
            if first_block.type == "system_notification":
                return _content_to_text(first_block.content)

        sections: list[str] = []
        for block in projection.blocks:
            if block.type == "thinking":
                sections.append(f"[thinking]\n{_content_to_text(block.content)}")
            elif block.type == "text":
                sections.append(_content_to_text(block.content))
            elif block.type == "tool_use":
                sections.append(
                    "\n".join(
                        [
                            f"[tool] {block.display_name or block.tool_name or 'tool'}",
                            "```json",
                            _content_to_text(block.content) or "{}",
                            "```",
                        ]
                    )
                )
            elif block.type == "tool_result":
                sections.append(
                    "\n".join(
                        [
                            f"[result] {block.display_name or block.tool_name or 'tool'}",
                            "```",
                            _content_to_text(block.content),
                            "```",
                        ]
                    )
                )
            elif block.type == "system_notification":
                sections.append(_content_to_text(block.content))
        rendered = "\n\n".join(section for section in sections if section).strip()
        if projection.status == "streaming":
            return f"{rendered}\n\n▌".strip()
        return rendered


def _content_to_text(content: object) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            str(item.get("text", ""))
            for item in content
            if isinstance(item, dict) and item.get("type") == "text"
        )
    if isinstance(content, dict):
        return json.dumps(content, ensure_ascii=False, indent=2)
    return str(content)


def _render_compaction(projection: TurnProjection) -> str:
    compaction_id = (projection.compaction_id or "")[:6] or "------"
    before = projection.tokens_before or 0
    after = projection.tokens_after or 0
    if projection.status == "streaming":
        return f"[整理中 #{compaction_id}] 正在整理对话历史… 当前约 {before} token"
    if projection.status == "interrupted":
        return f"[整理已取消 #{compaction_id}]"
    if projection.status == "failed":
        reason = projection.failure_reason or "未知原因"
        if projection.fallback_applied:
            return f"[整理失败 #{compaction_id}] {reason}（已使用备用方案）"
        return f"[整理失败 #{compaction_id}] {reason}"
    return f"[已整理 #{compaction_id}] {before} → {after} token"


def _render_mode_change(content: object) -> str:
    if not isinstance(content, dict):
        return "--- 模式已切换 ---"

    previous = content.get("from")
    target = content.get("to")
    if target == "planning":
        return "--- 进入规划模式 ---"
    if previous == "planning":
        return "--- 规划完成 ---"
    if isinstance(previous, str) and isinstance(target, str) and previous and target:
        return f"--- 模式切换：{previous} -> {target} ---"
    return "--- 模式已切换 ---"
