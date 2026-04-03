"""Textual-based TUI application for the agent engine."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Any

from textual import on, work
from textual.app import App, ComposeResult
from textual.binding import Binding

from blade_agent.core import Engine
from blade_agent.core.config import EngineConfig

from .commands import COMMANDS
from .event_bridge import (
    AgentEvent,
    LoopColorMap,
    TextualEventBridge,
    display_tool_name,
)
from .event_logger import EventFileLogger, MultiEventHandler
from .widgets.chat_view import ChatView
from .widgets.ask_user import AskUserQuestionWidget
from .widgets.messages import (
    AssistantMessage,
    SystemNotice,
    ThinkingBlock,
    ToolCallBlock,
    UserMessage,
)
from .widgets.prompt_input import PromptInput
from .widgets.status_bar import StatusBar


def _fmt_ms(ms: int) -> str:
    if ms < 1000:
        return f"{ms}ms"
    return f"{ms / 1000:.1f}s"


@dataclass
class _LoopRenderState:
    assistant_msg: AssistantMessage | None = None
    stream_buffer: str = ""
    thinking_block: ThinkingBlock | None = None
    tool_blocks: dict[str, ToolCallBlock] = field(default_factory=dict)
    tool_call_index: dict[int, ToolCallBlock] = field(default_factory=dict)
    last_flush_time: float = 0.0
    flush_pending: bool = False


class AgentApp(App):
    """Main TUI application."""

    TITLE = "Agent CLI"

    BINDINGS = [
        Binding("ctrl+c", "quit_guard", "Quit (2x)", show=False),
        Binding("escape", "interrupt", "Interrupt", show=False),
        Binding("pageup", "scroll_up_page", "Page Up", show=False),
        Binding("pagedown", "scroll_down_page", "Page Down", show=False),
        Binding("ctrl+home", "scroll_to_top", "Top", show=False),
        Binding("ctrl+end", "scroll_to_bottom", "Bottom", show=False),
    ]

    CSS = """
    Screen {
        layout: vertical;
    }
    """

    def __init__(
        self,
        engine: Engine,
        verbose: bool = False,
    ) -> None:
        super().__init__()
        self.engine = engine
        self.verbose = verbose

        self._session_id: str = ""
        self._chat_view: ChatView | None = None
        self._prompt_input: PromptInput | None = None
        self._status_bar: StatusBar | None = None
        self._loop_colors = LoopColorMap()
        self._loop_states: dict[str, _LoopRenderState] = {}
        self._active_loop = "root"
        self._is_running = False
        self._last_ctrl_c = 0.0
        self._turn_starts: dict[str, float] = {}
        self._worker_loop: asyncio.AbstractEventLoop | None = None
        self._pending_ask_questions: list[dict] | None = None  # AskUserQuestion data
        self._ask_widget: AskUserQuestionWidget | None = None
        self._ask_context: str = ""  # "ask_user" or "plan_exit"

    def compose(self) -> ComposeResult:
        self._chat_view = ChatView()
        yield self._chat_view
        self._prompt_input = PromptInput()
        yield self._prompt_input
        self._status_bar = StatusBar()
        yield self._status_bar

    def on_mount(self) -> None:
        self._session_id = self.engine.create_session()
        if self._status_bar:
            self._status_bar.model_name = self.engine.model
        self._sync_session_status()
        connected, remote_count = self.engine._registry.check_remote()
        local_count = self.engine._registry.count
        if connected:
            registry_status = f"registry: ✓ ({remote_count} skills)"
        elif local_count:
            registry_status = f"registry: ✗ offline  |  local skills: {local_count}"
        else:
            registry_status = "registry: ✗ offline"
        self._add_notice(
            f"Agent CLI  |  model: {self.engine.model}  |  {registry_status}"
        )
        self._add_notice("Type a message to chat, or /help for commands.")
        if self._prompt_input:
            self._prompt_input.focus_input()

    # ---- Event handling ----

    @on(AgentEvent)
    def _on_agent_event(self, message: AgentEvent) -> None:
        ev = message.event
        p = ev.payload
        ev_type = ev.type

        if ev_type == "chat:start":
            self._set_running(True)

        elif ev_type == "chat:end":
            dur = _fmt_ms(p.get("duration_ms", 0))
            status = p.get("status", "completed")
            pause_tool = p.get("pause_tool")
            self._add_notice(f"Done ({status}, {dur})", "success")
            self._finalize_all_loop_states()
            # Prepare interactive widget data before _set_running clears focus
            ask_questions = None
            ask_context = ""
            if pause_tool == "ExitPlanMode":
                ask_questions = [
                    {
                        "question": "计划已提交，是否确认退出规划模式并开始执行？",
                        "options": [
                            {
                                "label": "确认执行",
                                "description": "退出规划模式，开始按计划执行",
                            },
                            {
                                "label": "给出意见",
                                "description": "输入反馈继续完善计划",
                                "isInput": True,
                            },
                        ],
                    }
                ]
                ask_context = "plan_exit"
            elif pause_tool == "AskUserQuestion" and self._pending_ask_questions:
                ask_questions = self._pending_ask_questions
                self._pending_ask_questions = None
                ask_context = "ask_user"
            else:
                self._pending_ask_questions = None
            self._set_running(False)

            # Mount interactive widget after _set_running so we can override focus
            if ask_questions:
                extras = ask_context != "plan_exit"
                self._mount_ask_widget(
                    ask_questions, context=ask_context, show_extras=extras
                )

        elif ev_type == "loop:turn":
            # Finalize this loop's own previous turn state so that the next
            # turn's text creates a new widget *after* the previous tool call
            # blocks.  Do NOT finalize a different loop — it may still be
            # streaming concurrently.
            loop_name = p.get("loop_name", self._active_loop) or "root"
            color = self._loop_colors.get(loop_name)
            self._finalize_loop_state(loop_name)
            self._active_loop = loop_name
            self._get_loop_state(loop_name)
            turn = p.get("turn", 0)
            if self.verbose:
                self._turn_starts[loop_name] = time.monotonic()
            self._add_notice(f"--- {loop_name}:{turn} ---", color=color)

        elif ev_type == "agent:start":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            color = self._loop_colors.get(loop_name)
            self._get_loop_state(loop_name)
            desc = p.get("description") or p.get("skill_id") or ""
            self._add_notice(f"[agent] Starting: {desc}", color=color)
        elif ev_type == "agent:end":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            color = self._loop_colors.get(loop_name)
            dur = _fmt_ms(p.get("duration_ms", 0))
            has_error = p.get("error")
            severity = "error" if has_error else "success"
            self._finalize_loop_state(loop_name)
            self._add_notice(
                f"--- {loop_name} {'失败' if has_error else '完成'} ({dur}) ---",
                severity,
                color=color,
            )
            self._loop_states.pop(loop_name, None)
            if self._active_loop == loop_name:
                self._active_loop = "root"

        elif ev_type == "system:compaction:start":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            tokens = p.get("estimated_tokens", 0)
            self._add_notice(
                f"[compaction] Triggered at ~{tokens:,} tokens", color=color
            )
        elif ev_type == "system:compaction:end":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            before = p.get("before_tokens", 0)
            after = p.get("after_tokens", 0)
            self._add_notice(
                f"[compaction] {before:,} -> ~{after:,} tokens", color=color
            )

        elif ev_type == "llm:tool_call:created":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            state = self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            self._flush_stream_buffer(loop_name)
            fn = p.get("function", {})
            tool_name = fn.get("name", "")
            display_name = display_tool_name(tool_name)
            index = p.get("index", 0)
            block = ToolCallBlock(display_name, color=color)
            # Store by index so llm:response:done can update with full args
            state.tool_call_index[index] = block
            state.tool_blocks[f"_idx_{index}"] = block
            if self._chat_view:
                self._chat_view.mount(block)
                self._chat_view.auto_scroll_to_bottom()

        elif ev_type == "llm:response:done":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            state = self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            tool_calls = p.get("tool_calls", [])
            # Track AskUserQuestion args for display at chat:end
            for tc in tool_calls:
                if tc.get("function", {}).get("name") == "AskUserQuestion":
                    try:
                        questions = json.loads(
                            tc["function"].get("arguments", "{}")
                        ).get("questions", [])
                        if isinstance(questions, list) and questions:
                            self._pending_ask_questions = questions
                    except (ValueError, KeyError):
                        pass
            # Update existing blocks with full arguments and remap by tool_call_id
            for i, tc in enumerate(tool_calls):
                fn = tc.get("function", {})
                name = fn.get("name", "")
                display_name = display_tool_name(name)
                tc_id = tc.get("id", "")
                args = fn.get("arguments", "")
                block = state.tool_call_index.get(i)
                if not block:
                    # Fallback: create block if llm:tool_call:created was missed
                    self._flush_stream_buffer(loop_name)
                    block = ToolCallBlock(display_name, color=color)
                    if self._chat_view:
                        self._chat_view.mount(block)
                        self._chat_view.auto_scroll_to_bottom()
                block.set_args(args)
                # Remap: remove index key, add by tool_call_id
                state.tool_blocks.pop(f"_idx_{i}", None)
                state.tool_blocks[tc_id] = block

            if self.verbose:
                usage = p.get("usage", {})
                if usage:
                    prompt_t = usage.get("prompt_tokens", 0)
                    comp_t = usage.get("completion_tokens", 0)
                    total_t = usage.get("total_tokens", 0)
                    turn_start = self._turn_starts.pop(loop_name, 0)
                    elapsed = time.monotonic() - turn_start if turn_start else 0
                    parts = [f"in={prompt_t}", f"out={comp_t}", f"total={total_t}"]
                    if elapsed > 0:
                        parts.append(f"time={_fmt_ms(int(elapsed * 1000))}")
                    self._add_notice(f"[tokens] {' | '.join(parts)}", color=color)
            state.tool_call_index.clear()

        elif ev_type == "tool:result:done":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            state = self._get_loop_state(loop_name)
            tc_id = p.get("tool_call_id", "")
            content = p.get("content", "")
            result = (
                content
                if self.verbose
                else (content[:500] + "..." if len(content) > 500 else content)
            )
            block = state.tool_blocks.get(tc_id)
            if block:
                block.set_result(result)

        elif ev_type == "llm:thinking:delta":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            text = p.get("content", "")
            if text:
                self._handle_reasoning_chunk(loop_name, text)

        elif ev_type == "llm:content:delta":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            text = p.get("content", "")
            if text:
                self._flush_reasoning_buffer(loop_name)
                self._handle_stream_chunk(loop_name, text)

        elif ev_type == "llm:content:done":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            self._flush_reasoning_buffer(loop_name)
            self._flush_stream_buffer(loop_name)

        elif ev_type == "bg:started":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            tid = p.get("task_id", "")
            command = p.get("command", "")
            self._add_notice(f"[bg] Started: {tid} ({command})", color=color)
            if self._status_bar:
                self._status_bar.bg_count += 1

        elif ev_type == "bg:tasks_completed":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            task_ids = p.get("task_ids", [])
            count = p.get("count", 0)
            self._add_notice(
                f"[bg] {count} task(s) completed: {', '.join(task_ids)}",
                "success",
                color=color,
            )
            if self._status_bar:
                self._status_bar.bg_count = max(0, self._status_bar.bg_count - count)

        elif ev_type == "system:error":
            loop_name = p.get("loop_name", self._active_loop) or "root"
            self._get_loop_state(loop_name)
            color = self._loop_colors.get(loop_name)
            self._add_notice(f"[ERROR] {p.get('message', '')}", "error", color=color)

    # ---- Streaming text ----

    def _get_loop_state(self, loop_name: str) -> _LoopRenderState:
        if loop_name not in self._loop_states:
            self._loop_states[loop_name] = _LoopRenderState()
        return self._loop_states[loop_name]

    def _finalize_loop_state(self, loop_name: str) -> None:
        state = self._loop_states.get(loop_name)
        if not state:
            return
        self._flush_reasoning_buffer(loop_name)
        if state.stream_buffer:
            self._flush_stream_buffer(loop_name)
        if state.assistant_msg:
            state.assistant_msg.finalize()
            state.assistant_msg = None
        state.tool_blocks.clear()
        state.tool_call_index.clear()
        state.stream_buffer = ""
        state.last_flush_time = 0.0
        state.flush_pending = False

    def _finalize_all_loop_states(self) -> None:
        for loop_name in list(self._loop_states):
            self._finalize_loop_state(loop_name)
        self._loop_states.clear()
        self._active_loop = "root"

    def _handle_stream_chunk(self, loop_name: str, text: str) -> None:
        state = self._get_loop_state(loop_name)
        state.stream_buffer += text
        now = time.monotonic()
        if now - state.last_flush_time >= 0.15:
            self._flush_stream_buffer(loop_name)
        elif not state.flush_pending:
            state.flush_pending = True
            self.set_timer(0.15, partial(self._deferred_flush, loop_name))

    def _deferred_flush(self, loop_name: str) -> None:
        state = self._loop_states.get(loop_name)
        if not state:
            return
        state.flush_pending = False
        self._flush_stream_buffer(loop_name)

    def _flush_stream_buffer(self, loop_name: str) -> None:
        state = self._loop_states.get(loop_name)
        if not state or not state.stream_buffer:
            return
        color = self._loop_colors.get(loop_name)

        if state.assistant_msg is None:
            state.assistant_msg = AssistantMessage(color=color)
            if self._chat_view:
                self._chat_view.mount(state.assistant_msg)

        state.assistant_msg.append_text(state.stream_buffer)
        state.stream_buffer = ""
        state.last_flush_time = time.monotonic()

        if self._chat_view:
            self._chat_view.auto_scroll_to_bottom()

    def _handle_reasoning_chunk(self, loop_name: str, text: str) -> None:
        state = self._get_loop_state(loop_name)
        if state.thinking_block is None:
            state.thinking_block = ThinkingBlock()
            if self._chat_view:
                self._chat_view.mount(state.thinking_block)
                self._chat_view.auto_scroll_to_bottom()
        state.thinking_block.append_text(text)

    def _flush_reasoning_buffer(self, loop_name: str) -> None:
        state = self._loop_states.get(loop_name)
        if not state or state.thinking_block is None:
            return
        state.thinking_block.finalize()
        state.thinking_block = None

    def _mount_ask_widget(
        self, questions: list[dict], context: str = "", show_extras: bool = True
    ) -> None:
        """Mount interactive question widget and give it focus."""
        widget = AskUserQuestionWidget(questions, show_extras=show_extras)
        self._ask_widget = widget
        self._ask_context = context
        if self._chat_view:
            self._chat_view.mount(widget)
            # Force scroll: interactive widgets must be visible regardless of pin state
            self._chat_view.force_scroll_to_bottom()
        if self._prompt_input:
            self._prompt_input.set_disabled(True)
        widget.focus()

    def _dismiss_ask_widget(self) -> None:
        """Remove the ask widget and restore prompt input."""
        if not self._ask_widget:
            return
        self._ask_widget.remove()
        self._ask_widget = None
        if self._prompt_input:
            self._prompt_input.set_disabled(False)
            self._prompt_input.focus_input()

    @on(AskUserQuestionWidget.Answered)
    def _on_ask_answered(self, message: AskUserQuestionWidget.Answered) -> None:
        message.stop()
        summary = self._ask_widget.answer_summary if self._ask_widget else ""
        context = self._ask_context
        self._dismiss_ask_widget()

        if context == "plan_exit":
            if summary == "确认执行":
                self._add_notice("正在退出规划模式并开始执行...")
                self._handle_plan_exit(auto_start=True)
            else:
                # "继续修改" or custom text — send as feedback in planning mode
                if self._chat_view:
                    self._chat_view.mount(UserMessage(summary))
                    self._chat_view.auto_scroll_to_bottom()
                self._run_chat(summary)
        else:
            if self._chat_view and summary:
                self._chat_view.mount(UserMessage(summary))
                self._chat_view.auto_scroll_to_bottom()
            self._run_chat(message.text)

    @on(AskUserQuestionWidget.Cancelled)
    def _on_ask_cancelled(self, message: AskUserQuestionWidget.Cancelled) -> None:
        message.stop()
        context = self._ask_context
        self._dismiss_ask_widget()
        if context == "plan_exit":
            self._add_notice("已取消。可输入反馈继续修改计划，或 /endplan 手动退出。")
        else:
            self._add_notice("已取消选择，可直接输入文字回复。")

    # ---- Chat ----

    @on(PromptInput.Submitted)
    def _on_prompt_submitted(self, message: PromptInput.Submitted) -> None:
        text = message.text

        # Handle slash commands — force scroll since user is actively interacting
        if text.startswith("/"):
            if self._chat_view:
                self._chat_view.force_scroll_to_bottom()
            self._handle_command(text)
            if self._prompt_input:
                self._prompt_input.clear()
            return

        # Regular chat message — force scroll since user is actively interacting
        if self._chat_view:
            self._chat_view.mount(UserMessage(text))
            self._chat_view.force_scroll_to_bottom()
        if self._prompt_input:
            self._prompt_input.clear()
        self._run_chat(text)

    @work(exclusive=True, thread=True)
    def _run_chat(self, message: str) -> None:
        """Run engine.chat in a worker thread with its own event loop."""
        import traceback

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._worker_loop = loop
        pending_memory = None
        try:
            loop.run_until_complete(self.engine.chat(self._session_id, message))
            pending_memory = self.engine.take_pending_memory_extraction(self._session_id)
        except asyncio.CancelledError:
            pass
        except Exception as e:
            # 打印完整的 traceback 到日志
            logging.exception("Chat error:")
            # 在 UI 中显示错误消息
            if self.verbose:
                # verbose 模式：显示完整 traceback
                tb_str = traceback.format_exc()
                error_msg = f"[ERROR] {e}\n\n{tb_str}"
            else:
                # 普通模式：只显示错误消息
                error_msg = f"[ERROR] {e}"
            self.call_from_thread(self._add_notice, error_msg, "error")
        finally:
            # Clean up pending tasks to avoid "Task was destroyed" warnings
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(
                    asyncio.gather(*pending, return_exceptions=True)
                )
            loop.run_until_complete(loop.shutdown_asyncgens())
            # Finalize memory extraction after UI is idle
            if pending_memory:
                _mem_loop = asyncio.new_event_loop()
                try:
                    _mem_loop.run_until_complete(
                        self.engine.finalize_pending_memory_extraction(
                            self._session_id, pending_memory
                        )
                    )
                except Exception:
                    logging.exception("Memory extraction failed")
                finally:
                    _mem_loop.close()
            loop.close()
            self._worker_loop = None
            # Ensure running state is reset even if chat:end event was not emitted
            # (e.g. hook denial, exception paths in engine.chat)
            self.call_from_thread(self._ensure_idle)

    # ---- Commands ----

    def _handle_command(self, text: str) -> None:
        parts = text.split(maxsplit=1)
        cmd = parts[0]
        cmd_args = parts[1] if len(parts) > 1 else ""

        if cmd in ("/quit", "/exit", "/q"):
            self.exit()
            return

        if cmd == "/new":
            self._session_id = self.engine.create_session(intent=cmd_args)
            self._sync_session_status()
            self._add_notice(f"New session: {self._session_id}")
            return

        if cmd == "/session":
            self._add_notice(f"Current session: {self._session_id}")
            return

        if cmd == "/switch":
            sid = cmd_args.strip()
            if not sid:
                self._add_notice("Usage: /switch <session_id>")
                return
            info = self.engine.get_session(sid)
            if not info:
                self._add_notice(f"Session not found: {sid}", "error")
                return
            self._session_id = sid
            self._sync_session_status()
            self._add_notice(f"Switched to session: {sid}")
            return

        if cmd == "/plan":
            self._handle_plan_enter()
            return

        if cmd == "/endplan":
            self._handle_plan_exit()
            return

        if cmd == "/mode":
            mode = self.engine.get_mode(self._session_id)
            self._add_notice(f"Current mode: {mode}")
            return

        if cmd == "/rewind":
            self._handle_rewind(cmd_args)
            return

        if cmd == "/resume":
            self._handle_resume(cmd_args)
            return

        if cmd in COMMANDS:
            result = COMMANDS[cmd](self.engine, cmd_args)
            self._add_notice(result)
            return

        if cmd.startswith("/"):
            self._add_notice(
                f"Unknown command: {cmd}. Type /help for available commands.", "error"
            )

    def _handle_plan_enter(self) -> None:
        mode = self.engine.get_mode(self._session_id)
        if mode == "planning":
            self._add_notice("Already in planning mode.", "error")
            return
        self.engine.enter_planning_mode(self._session_id)
        self._sync_session_status()
        self._add_notice(
            "已进入规划模式。智能体只能读取文件和写入 PLAN.yaml。\n"
            "智能体完成规划后会调用 ExitPlanMode，或手动 /endplan 退出。"
        )

    def _handle_plan_exit(self, auto_start: bool = False) -> None:
        mode = self.engine.get_mode(self._session_id)
        if mode != "planning":
            self._add_notice("当前不在规划模式。", "error")
            return
        self._set_running(True)
        self._do_plan_exit(self._session_id, auto_start=auto_start)

    @work(thread=True)
    def _do_plan_exit(self, session_id: str, auto_start: bool = False) -> None:
        loop = asyncio.new_event_loop()
        try:
            result = loop.run_until_complete(self.engine.exit_planning_mode(session_id))
            task_count = result.get("task_count", 0)
            sync_error = result.get("sync_error")
            msg = f"已退出规划模式。同步任务: {task_count}"
            if sync_error:
                msg += f"\n警告: 任务同步错误: {sync_error}"
            self.call_from_thread(self._add_notice, msg)
            self.call_from_thread(self._sync_session_status)

            if auto_start:
                # Auto-send a kickoff message to start execution
                loop.run_until_complete(
                    self.engine.chat(session_id, "用户已确认计划，请开始执行。")
                )
                _pm = self.engine.take_pending_memory_extraction(session_id)
                if _pm:
                    loop.run_until_complete(
                        self.engine.finalize_pending_memory_extraction(session_id, _pm)
                    )
        except Exception as e:
            self.call_from_thread(self._add_notice, f"退出规划模式出错: {e}", "error")
        finally:
            loop.close()
            self.call_from_thread(self._set_running, False)

    def _handle_rewind(self, args: str) -> None:
        tree = self.engine.list_checkpoints(self._session_id)
        checkpoints = tree.get("nodes", []) if isinstance(tree, dict) else tree
        if not checkpoints:
            self._add_notice("No checkpoints found in this session.")
            return

        idx_arg = args.strip()
        if not idx_arg.isdigit():
            # Show checkpoint list
            lines = ["Checkpoints:"]
            for i, cp in enumerate(checkpoints, 1):
                ts = cp["timestamp"][:19].replace("T", " ") if cp["timestamp"] else ""
                preview = cp["content_preview"].replace("\n", " ")
                lines.append(f"  {i}. [{ts}] {preview}")
            lines.append(f"\nUse: /rewind <1-{len(checkpoints)}>")
            self._add_notice("\n".join(lines))
            return

        idx = int(idx_arg)
        if not 1 <= idx <= len(checkpoints):
            self._add_notice(f"Invalid number. Range: 1-{len(checkpoints)}")
            return

        cp = checkpoints[idx - 1]
        # Disable input during rewind to prevent concurrent session mutations
        self._set_running(True)
        # Capture session_id now to avoid race if user switches session before worker runs
        self._do_rewind(self._session_id, cp["id"], idx)

    def _handle_resume(self, args: str) -> None:
        sessions = self.engine.list_resumable_sessions()
        if not sessions:
            self._add_notice("No resumable sessions found.")
            return

        idx_arg = args.strip()
        if not idx_arg.isdigit():
            lines = ["Resumable sessions:"]
            for i, s in enumerate(sessions, 1):
                ts = str(s.updated_at)[:19] if s.updated_at else ""
                intent = s.intent[:50] if s.intent else "(no intent)"
                lines.append(f"  {i}. [{ts}] {s.id}  {s.status.value}  {intent}")
            lines.append(f"\nUse: /resume <1-{len(sessions)}>")
            self._add_notice("\n".join(lines))
            return

        idx = int(idx_arg)
        if not 1 <= idx <= len(sessions):
            self._add_notice(f"Invalid number. Range: 1-{len(sessions)}")
            return

        self._session_id = sessions[idx - 1].id
        self._sync_session_status()
        self._add_notice(f"Resumed session: {self._session_id}")

    # ---- Scroll actions (keyboard-driven, tmux-friendly) ----

    def action_scroll_up_page(self) -> None:
        if self._chat_view:
            self._chat_view.scroll_page_up(animate=False)

    def action_scroll_down_page(self) -> None:
        if self._chat_view:
            self._chat_view.scroll_page_down(animate=False)

    def action_scroll_to_top(self) -> None:
        if self._chat_view:
            self._chat_view.scroll_home(animate=False)

    def action_scroll_to_bottom(self) -> None:
        if self._chat_view:
            self._chat_view.force_scroll_to_bottom()

    @on(ChatView.ScrollChanged)
    def _on_scroll_changed(self, message: ChatView.ScrollChanged) -> None:
        if self._status_bar:
            self._status_bar.scroll_info = (
                "" if message.at_bottom else f"↑ {message.percent}%"
            )

    # ---- Interrupt / Quit ----

    @on(PromptInput.InterruptRequested)
    def _on_interrupt(self) -> None:
        self._stop_engine()

    def action_interrupt(self) -> None:
        self._stop_engine()

    def _stop_engine(self) -> None:
        """Thread-safely cancel the running chat on the worker loop."""
        if not self._is_running:
            return
        loop = self._worker_loop
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(self.engine.stop)
        else:
            self.engine.stop()
        self._pending_ask_questions = None
        self._dismiss_ask_widget()
        # Force scroll: user actively interrupted, notice must be visible
        if self._chat_view:
            self._chat_view.force_scroll_to_bottom()
        self._add_notice("[interrupted]")

    def action_quit_guard(self) -> None:
        now = time.monotonic()
        if now - self._last_ctrl_c < 2.0:
            self.exit()
        else:
            self._last_ctrl_c = now
            # Force scroll: quit warning must be visible
            if self._chat_view:
                self._chat_view.force_scroll_to_bottom()
            self._add_notice("Press Ctrl+C again to exit.")

    # ---- Async command helpers (run via worker to avoid nested event loop) ----

    @work(thread=True)
    def _do_rewind(self, session_id: str, checkpoint_id: str, idx: int) -> None:
        import traceback

        loop = asyncio.new_event_loop()
        try:
            loop.run_until_complete(self.engine.rewind(session_id, checkpoint_id))
            self.call_from_thread(self._sync_session_status)
            self.call_from_thread(
                self._add_notice,
                f"Rewound to checkpoint {idx}. Send a new message to continue.",
            )
        except Exception as e:
            # 打印完整的 traceback 到日志
            logging.exception("Rewind error:")
            # 在 UI 中显示错误
            if self.verbose:
                tb_str = traceback.format_exc()
                error_msg = f"[ERROR] rewind: {e}\n\n{tb_str}"
            else:
                error_msg = f"[ERROR] rewind: {e}"
            self.call_from_thread(self._add_notice, error_msg, "error")
        finally:
            loop.close()
            self.call_from_thread(self._set_running, False)

    # ---- Helpers ----

    def _ensure_idle(self) -> None:
        """Reset to idle if still marked as running (safety net for missed chat:end)."""
        if self._is_running:
            self._finalize_all_loop_states()
            self._set_running(False)

    def _set_running(self, running: bool) -> None:
        self._is_running = running
        if self._prompt_input:
            self._prompt_input.set_disabled(running)
        if self._status_bar:
            self._status_bar.status = "running..." if running else "idle"
        if not running and self._prompt_input:
            self._prompt_input.focus_input()

    def _sync_session_status(self) -> None:
        """Sync status bar with current session state (id + mode)."""
        if self._status_bar:
            self._status_bar.session_id = self._session_id
            mode = self.engine.get_mode(self._session_id)
            self._status_bar.mode = "plan" if mode == "planning" else "exec"

    def _add_notice(
        self,
        text: str,
        severity: str = "info",
        color: str | None = None,
    ) -> None:
        if self._chat_view:
            self._chat_view.mount(SystemNotice(text, severity, color=color))
            self._chat_view.auto_scroll_to_bottom()


# ---- Single-shot mode (no TUI) ----


class _StdoutDisplay:
    """Minimal event handler for single-shot mode: streams text to stdout."""

    def __init__(self, verbose: bool = False) -> None:
        self.verbose = verbose
        self._has_streamed = False

    def on_event(self, event: Any) -> None:
        import sys

        from .event_bridge import display_tool_name

        p = event.payload
        ev = event.type

        if ev == "llm:thinking:delta":
            if self.verbose:
                text = p.get("content", "")
                if text:
                    sys.stdout.write(f"\033[2m{text}\033[0m")
                    sys.stdout.flush()
        elif ev == "llm:content:delta":
            text = p.get("content", "")
            if text:
                sys.stdout.write(text)
                sys.stdout.flush()
                self._has_streamed = True
        elif ev == "llm:content:done":
            if self._has_streamed:
                sys.stdout.write("\n")
                sys.stdout.flush()
        elif ev == "llm:tool_call:created":
            fn = p.get("function", {})
            name = display_tool_name(fn.get("name", ""))
            print(f"  [tool] {name}...")
        elif ev == "tool:result:done":
            content = p.get("content", "")
            result = content if self.verbose else content[:80]
            print(f"  [tool] -> {result}")
        elif ev == "system:error":
            print(f"  [ERROR] {p.get('message', '')}")

    @property
    def has_streamed_text(self) -> bool:
        return self._has_streamed


async def _run_once(
    engine: Engine, prompt_arg: str, display: _StdoutDisplay | None = None
) -> None:
    """Run a single prompt in non-interactive mode."""
    p = Path(prompt_arg)
    message = p.read_text(encoding="utf-8").strip() if p.is_file() else prompt_arg

    session_id = engine.create_session(intent=message[:60])
    print(f"> {message[:120]}{'...' if len(message) > 120 else ''}\n")

    response = await engine.chat(session_id, message)
    # Finalize deferred memory extraction
    pending_memory = engine.take_pending_memory_extraction(session_id)
    if pending_memory:
        try:
            await engine.finalize_pending_memory_extraction(session_id, pending_memory)
        except Exception:
            logging.exception("Memory extraction failed")
    # Print fallback only when no text was streamed (e.g. hook-deny paths)
    if response and (display is None or not display.has_streamed_text):
        print(f"\n{response}")


# ---- Entry point ----


def main() -> None:
    """Entry point for python -m blade_agent.tui."""
    import argparse

    parser = argparse.ArgumentParser(description="Agent CLI")
    parser.add_argument(
        "--workspace", default="./workspace", help="Workspace directory"
    )
    parser.add_argument(
        "--skills", default="./agent_env/skills", help="Skills directory"
    )
    parser.add_argument(
        "--model", default=None, help="LLM model name (default: MODEL_ID from .env)"
    )
    parser.add_argument(
        "--prompt",
        default=None,
        help="Run a single prompt (file path or string) then exit",
    )
    parser.add_argument("--debug", action="store_true", help="Enable debug logging")
    parser.add_argument(
        "--verbose",
        "-v",
        action="store_true",
        help="Verbose output: full tool args/results, token usage, timing",
    )
    args = parser.parse_args()

    verbose = args.verbose or os.environ.get("AGENT_VERBOSE", "").lower() in (
        "1",
        "true",
        "yes",
    )

    # Configure logging: in TUI mode, redirect to file to avoid polluting Textual;
    # in single-shot mode, log to stderr as usual.
    if args.prompt:
        logging.basicConfig(
            level=logging.DEBUG if args.debug else logging.WARNING,
            format="%(name)s %(levelname)s: %(message)s",
        )
    else:
        # TUI mode: log to file so warnings don't appear in Textual's display
        log_path = Path("logs/agent.log")
        log_path.parent.mkdir(parents=True, exist_ok=True)
        logging.basicConfig(
            level=logging.DEBUG if args.debug else logging.WARNING,
            format="%(asctime)s %(name)s %(levelname)s: %(message)s",
            filename=str(log_path),
            filemode="w",
        )

    config = EngineConfig(**{"model": args.model} if args.model else {})

    if args.prompt:
        # Single-shot mode: no TUI, just run and print
        import asyncio

        display = _StdoutDisplay(verbose=verbose)
        if os.environ.get("AGENT_EVENT_LOG"):
            handler: Any = MultiEventHandler(display, EventFileLogger())
        else:
            handler = display
        engine = Engine(
            skills_path=Path(args.skills),
            workspace_path=Path(args.workspace),
            config=config,
            event_handler=handler,
        )
        asyncio.run(_run_once(engine, args.prompt, display=display))
    else:
        # Interactive TUI mode
        engine = Engine(
            skills_path=Path(args.skills),
            workspace_path=Path(args.workspace),
            config=config,
        )

        app = AgentApp(engine=engine, verbose=verbose)

        # Create event bridge and wire it up
        event_bridge = TextualEventBridge(app)
        if os.environ.get("AGENT_EVENT_LOG"):
            handler: Any = MultiEventHandler(event_bridge, EventFileLogger())
        else:
            handler = event_bridge
        engine.set_event_handler(handler)

        app.run()
