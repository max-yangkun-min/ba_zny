"""Interactive question widget for AskUserQuestion tool.

Renders a Claude Code-style selection UI with arrow-key navigation,
single/multi-select, inline text input, and 'Chat about this' escape hatch.

Options can have ``isInput: True`` to act as inline text inputs.
Set ``show_extras=False`` to hide the generic "Type something" / "Chat about this"
items (useful for simple confirmation dialogs).

Key bindings:
  ↑↓  — always navigate between options
  ←→  — on input options: move text cursor; on regular options: switch questions
  Enter — select option / submit input text
  Backspace — on input options: delete character
  Printable keys — on input options: insert character
  Space — toggle checkbox (multi-select mode)
  Esc — cancel
"""

from __future__ import annotations

from textual import events
from textual.message import Message
from textual.widget import Widget
from rich.text import Text


class AskUserQuestionWidget(Widget, can_focus=True):
    """Interactive selection widget for agent questions."""

    DEFAULT_CSS = """
    AskUserQuestionWidget {
        padding: 0 1;
        margin: 1 0 0 1;
        height: auto;
        border-left: thick $accent;
    }
    """

    class Answered(Message):
        """User completed answering all questions."""

        def __init__(self, text: str) -> None:
            super().__init__()
            self.text = text

    class Cancelled(Message):
        """User chose 'Chat about this' or pressed Esc."""

    def __init__(self, questions: list[dict], *, show_extras: bool = True) -> None:
        super().__init__()
        self.questions = questions
        self.show_extras = show_extras
        self._q_idx = 0
        self._cursor = 0
        self._checked: dict[int, set[int]] = {i: set() for i in range(len(questions))}
        self._answers: dict[int, str] = {}
        # Per-question input buffers and text cursors (for isInput options and "Type something")
        self._type_bufs: dict[tuple[int, str], str] = {}
        self._text_cursors: dict[tuple[int, str], int] = {}

    # --- Data helpers ---

    @property
    def _q(self) -> dict:
        return self.questions[self._q_idx]

    @property
    def _opts(self) -> list[dict]:
        return self._q.get("options", [])

    @property
    def _multi(self) -> bool:
        return self._q.get("multiSelect", False)

    def _items(self) -> list[tuple[str, int | None]]:
        """Item list for current question: [(kind, option_index_or_None), ...]"""
        items: list[tuple[str, int | None]] = [
            ("option", i) for i in range(len(self._opts))
        ]
        if self.show_extras:
            items.append(("type", None))
            if self._multi:
                items.append(("submit", None))
            items.append(("chat", None))
        return items

    def _is_input_item(self, kind: str, opt_i: int | None) -> bool:
        """Whether the item at (kind, opt_i) is an inline text input."""
        if kind == "type":
            return True
        if kind == "option" and opt_i is not None:
            return self._opts[opt_i].get("isInput", False)
        return False

    def _buf_key(self, kind: str, opt_i: int | None) -> tuple[int, str]:
        """Unique key for the input buffer of this item."""
        if kind == "type":
            return (self._q_idx, "_type")
        return (self._q_idx, f"_opt_{opt_i}")

    def _get_buf(self, kind: str, opt_i: int | None) -> str:
        return self._type_bufs.get(self._buf_key(kind, opt_i), "")

    def _get_cursor_pos(self, kind: str, opt_i: int | None) -> int:
        return self._text_cursors.get(self._buf_key(kind, opt_i), 0)

    # --- Rendering ---

    def render(self) -> Text:
        t = Text()

        # Multi-question progress tabs
        if len(self.questions) > 1:
            tabs = []
            for i in range(len(self.questions)):
                q_label = self.questions[i].get("question", "")[:15]
                if i < self._q_idx:
                    tabs.append(f"✓ {q_label}")
                elif i == self._q_idx:
                    tabs.append(f"▸ {q_label}")
                else:
                    tabs.append(f"  {q_label}")
            t.append("— " + "  ".join(tabs) + " —\n\n", style="dim")

        # Question text
        hint = "（可多选）" if self._multi else ""
        t.append(f"{self._q.get('question', '')}{hint}\n\n", style="bold")

        items = self._items()
        for idx, (kind, opt_i) in enumerate(items):
            is_cur = idx == self._cursor
            arrow = "❯ " if is_cur else "  "
            is_input = self._is_input_item(kind, opt_i)

            if kind == "option":
                assert opt_i is not None
                opt = self._opts[opt_i]
                label = opt.get("label", "")
                desc = opt.get("description", "")
                num = opt_i + 1

                if is_input:
                    buf = self._get_buf(kind, opt_i)
                    if buf or is_cur:
                        # Show input field
                        if self._multi:
                            t.append(f"{arrow}{num}. ", style="bold" if is_cur else "")
                        else:
                            t.append(f"{arrow}{num}. ", style="bold" if is_cur else "")
                        self._render_input_field(t, kind, opt_i, is_cur, label)
                        t.append("\n")
                    else:
                        # Show as regular option with label
                        if self._multi:
                            mark = "x" if opt_i in self._checked[self._q_idx] else " "
                            t.append(
                                f"{arrow}{num}. [{mark}] {label}\n",
                                style="bold" if is_cur else "",
                            )
                        else:
                            t.append(
                                f"{arrow}{num}. {label}\n",
                                style="bold" if is_cur else "",
                            )
                    if desc:
                        pad = "       " if self._multi else "     "
                        t.append(f"{pad}{desc}\n", style="dim")
                else:
                    if self._multi:
                        mark = "x" if opt_i in self._checked[self._q_idx] else " "
                        main = f"{arrow}{num}. [{mark}] {label}\n"
                    else:
                        main = f"{arrow}{num}. {label}\n"
                    t.append(main, style="bold" if is_cur else "")
                    if desc:
                        pad = "       " if self._multi else "     "
                        t.append(f"{pad}{desc}\n", style="dim")

            elif kind == "type":
                num = len(self._opts) + 1
                buf = self._get_buf(kind, opt_i)
                if buf or is_cur:
                    t.append(f"{arrow}{num}. ", style="bold" if is_cur else "")
                    self._render_input_field(t, kind, opt_i, is_cur, "Type something")
                    t.append("\n")
                else:
                    t.append(
                        f"{arrow}{num}. Type something.\n",
                        style="bold" if is_cur else "",
                    )

            elif kind == "submit":
                t.append(
                    f"{arrow}   Submit\n",
                    style="bold green" if is_cur else "green",
                )

            elif kind == "chat":
                t.append("\n")
                t.append(
                    f"{arrow}   Chat about this\n",
                    style="bold" if is_cur else "dim",
                )

        t.append(
            "\nEnter: select · ↑↓: navigate · Esc: cancel",
            style="dim",
        )
        return t

    def _render_input_field(
        self, t: Text, kind: str, opt_i: int | None, is_cur: bool, placeholder: str
    ) -> None:
        """Render an inline input field with cursor."""
        buf = self._get_buf(kind, opt_i)
        cursor_pos = self._get_cursor_pos(kind, opt_i)

        if not buf and not is_cur:
            t.append(placeholder, style="dim")
            return

        if is_cur and buf:
            # Show text with cursor
            before = buf[:cursor_pos]
            after = buf[cursor_pos:]
            t.append(before, style="bold")
            if after:
                t.append(after[0], style="bold reverse")
                t.append(after[1:], style="bold")
            else:
                t.append("█", style="bold dim")
        elif is_cur:
            # Empty buffer, show cursor
            t.append("█", style="bold dim")
        else:
            t.append(buf, style="bold")

    # --- Key handling ---

    # Keys that should pass through to app-level scroll actions
    _SCROLL_KEYS = frozenset({"pageup", "pagedown", "ctrl+home", "ctrl+end"})

    def on_key(self, event: events.Key) -> None:
        # Let scroll keys bubble to app-level bindings
        if event.key in self._SCROLL_KEYS:
            return

        items = self._items()
        kind, opt_i = items[self._cursor]
        on_input = self._is_input_item(kind, opt_i)

        if event.key == "up" or (event.key == "k" and not on_input):
            event.prevent_default()
            event.stop()
            if self._cursor > 0:
                self._cursor -= 1
                self.refresh()

        elif event.key == "down" or (event.key == "j" and not on_input):
            event.prevent_default()
            event.stop()
            if self._cursor < len(items) - 1:
                self._cursor += 1
                self.refresh()

        elif event.key == "left":
            event.prevent_default()
            event.stop()
            if on_input:
                key = self._buf_key(kind, opt_i)
                pos = self._text_cursors.get(key, 0)
                if pos > 0:
                    self._text_cursors[key] = pos - 1
                    self.refresh()
            elif len(self.questions) > 1 and self._q_idx > 0:
                self._q_idx -= 1
                self._cursor = 0
                self.refresh()

        elif event.key == "right":
            event.prevent_default()
            event.stop()
            if on_input:
                key = self._buf_key(kind, opt_i)
                buf = self._type_bufs.get(key, "")
                pos = self._text_cursors.get(key, 0)
                if pos < len(buf):
                    self._text_cursors[key] = pos + 1
                    self.refresh()
            elif len(self.questions) > 1 and self._q_idx < len(self.questions) - 1:
                self._q_idx += 1
                self._cursor = 0
                self.refresh()

        elif event.key == "enter":
            event.prevent_default()
            event.stop()
            self._select_current()

        elif event.key == "space":
            event.prevent_default()
            event.stop()
            if on_input:
                self._insert_char(kind, opt_i, " ")
            elif self._multi and kind == "option" and opt_i is not None:
                self._checked[self._q_idx].symmetric_difference_update({opt_i})
                self.refresh()

        elif event.key == "backspace":
            event.prevent_default()
            event.stop()
            if on_input:
                key = self._buf_key(kind, opt_i)
                buf = self._type_bufs.get(key, "")
                pos = self._text_cursors.get(key, 0)
                if pos > 0:
                    self._type_bufs[key] = buf[: pos - 1] + buf[pos:]
                    self._text_cursors[key] = pos - 1
                    self.refresh()

        elif event.key == "escape":
            event.prevent_default()
            event.stop()
            self.post_message(self.Cancelled())

        elif event.character and event.character.isprintable() and on_input:
            event.prevent_default()
            event.stop()
            self._insert_char(kind, opt_i, event.character)

        else:
            # Consume all other keys so they don't leak to the app
            event.prevent_default()
            event.stop()

    def _insert_char(self, kind: str, opt_i: int | None, ch: str) -> None:
        """Insert a character at cursor position in the input buffer."""
        key = self._buf_key(kind, opt_i)
        buf = self._type_bufs.get(key, "")
        pos = self._text_cursors.get(key, 0)
        self._type_bufs[key] = buf[:pos] + ch + buf[pos:]
        self._text_cursors[key] = pos + 1
        self.refresh()

    def _select_current(self) -> None:
        items = self._items()
        kind, opt_i = items[self._cursor]

        if kind == "option":
            assert opt_i is not None
            opt = self._opts[opt_i]
            if opt.get("isInput", False):
                # Submit typed text
                buf = self._get_buf(kind, opt_i).strip()
                if buf:
                    self._answers[self._q_idx] = buf
                    self._advance()
                # If empty, do nothing (user needs to type something first)
            elif self._multi:
                self._checked[self._q_idx].symmetric_difference_update({opt_i})
                self.refresh()
            else:
                self._answers[self._q_idx] = opt.get("label", "")
                self._advance()

        elif kind == "type":
            buf = self._get_buf(kind, opt_i).strip()
            if buf:
                self._answers[self._q_idx] = buf
                self._advance()

        elif kind == "submit":
            sel = self._checked[self._q_idx]
            if sel:
                labels = [self._opts[i].get("label", "") for i in sorted(sel)]
                self._answers[self._q_idx] = ", ".join(labels)
            else:
                self._answers[self._q_idx] = "（未选择）"
            self._advance()

        elif kind == "chat":
            self.post_message(self.Cancelled())

    def _advance(self) -> None:
        """Move to next question or submit all answers."""
        if self._q_idx < len(self.questions) - 1:
            self._q_idx += 1
            self._cursor = 0
            self.refresh()
        else:
            self._submit_all()

    def _submit_all(self) -> None:
        parts = []
        for i, q in enumerate(self.questions):
            q_text = q.get("question", "")
            answer = self._answers.get(i, "（未回答）")
            parts.append(f"- {q_text} -> {answer}")
        formatted = "关于需要确认的问题，用户的回答如下：\n" + "\n".join(parts)
        self.post_message(self.Answered(formatted))

    @property
    def answer_summary(self) -> str:
        """Brief display text of answers for UserMessage."""
        if len(self._answers) == 1:
            return list(self._answers.values())[0]
        return " | ".join(self._answers.get(i, "?") for i in range(len(self.questions)))
