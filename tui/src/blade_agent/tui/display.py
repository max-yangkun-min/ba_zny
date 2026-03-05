"""Terminal display: EventHandler implementation that renders events to stdout.

Maintains state for background tasks so the prompt_toolkit toolbar can
display persistent status between user interactions.

Streaming strategy:
- Buffer incoming chunks per stream_id
- Flush to terminal every ~1 second (on each chunk arrival, check elapsed time)
- On stream end, flush remaining content
- Parallel forks: Rich Live multi-column with periodic refresh
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Any

from prompt_toolkit.formatted_text import FormattedText
from rich.live import Live
from rich.table import Table
from rich.text import Text

from blade_agent.core.events import Event

from . import theme as t

_FLUSH_INTERVAL = 0.4  # seconds between periodic flushes

# Color cycle for fork columns
_FORK_COLORS = ["cyan", "green", "yellow", "magenta", "blue", "red"]

# Tool name display mapping (English -> Chinese)
_TOOL_NAME_MAP: dict[str, str] = {
    "Bash": "执行命令",
    "Read": "读取文件",
    "Write": "写入文件",
    "Edit": "编辑文件",
    "Agent": "调用技能",
    "AskUserQuestion": "提问用户",
    "TaskCreate": "创建任务",
    "TaskUpdate": "更新任务",
    "TaskList": "任务列表",
    "TaskOutput": "任务输出",
    "TaskStop": "停止任务",
    "plan": "生成计划",
    "sync_plan_task": "同步任务",
}


def _display_tool_name(name: str) -> str:
    """返回工具名称的中文展示名，未知工具保持原名。"""
    return _TOOL_NAME_MAP.get(name, name)


def _term_width() -> int:
    try:
        return os.get_terminal_size().columns
    except OSError:
        return 80


class TerminalDisplay:
    """Renders engine events to the terminal and maintains state for toolbar."""

    def __init__(self, verbose: bool = False) -> None:
        self.verbose = verbose

        # State for toolbar (persistent between chats)
        self._bg_tasks: dict[str, dict[str, Any]] = {}

        # Verbose: track turn start time per loop_name for per-turn latency
        self._turn_starts: dict[str, float] = {}

        # Streaming state
        self._stream_buffers: dict[str, str] = {}  # stream_id -> unflushed text
        self._active_streams: set[str] = set()
        self._last_flush: dict[str, float] = {}  # stream_id -> last flush time
        self._has_streamed_text: bool = False

        # Tool call overwrite state
        self._pending_tool_starts: int = 0

        # Multi-column state (parallel forks only)
        self._live: Live | None = None
        self._fork_totals: dict[str, str] = {}  # stream_id -> all text so far

        # Debug: track received vs flushed chars
        self._debug_received: dict[str, int] = {}
        self._debug_flushed: dict[str, int] = {}

    def on_event(self, event: Event) -> None:
        ev = event.type
        p = event.payload

        if ev == "session:created":
            _print(f"\n{t.tag('session')} Created: {t.bold(p.get('id', ''))}")

        elif ev == "chat:start":
            pass

        elif ev == "chat:end":
            dur = _fmt_ms(p.get("duration_ms", 0))
            _print(f"\n{t.tag('chat', t.green)} Done {t.dim(f'({dur})')}")

        elif ev == "loop:turn":
            loop_name = p.get("loop_name", "")
            turn = p.get("turn", 0)
            label = f"{loop_name}:{turn}"
            if self.verbose:
                self._turn_starts[loop_name] = time.monotonic()
            _print(t.rule(label, _term_width()))

        elif ev == "plan:start":
            _print(f"\n{t.tag('plan', t.magenta)} Generating plan...")

        elif ev == "plan:end":
            skills = p.get("skills", [])
            if skills:
                label = ", ".join(t.bold_cyan(s) for s in skills)
            else:
                label = t.dim("no matching skills (native mode)")
            _print(f"{t.tag('plan', t.magenta)} Skills: {label}")
            # plan_md is NOT printed here -- the planner sub-agent already
            # streamed the full plan text to stdout via llm:content:delta events.

        elif ev == "plan:analyze:start":
            _print(f"  {t.tag('plan', t.magenta)} Analyzing intent...")
        elif ev == "plan:analyze:end":
            skills = p.get("skills", [])
            if skills:
                label = ", ".join(t.bold_cyan(s) for s in skills)
            else:
                label = t.dim("no matching skills")
            _print(f"  {t.tag('plan', t.magenta)} Matched skills: {label}")
        elif ev == "plan:create:start":
            _print(f"  {t.tag('plan', t.magenta)} Creating plan...")
        elif ev == "plan:create:end":
            _print(f"  {t.tag('plan', t.magenta)} Plan created")

        elif ev == "skill:start":
            _print(
                f"  {t.tag('skill', t.blue)} Starting: {t.bold(p.get('skill_name', ''))}"
            )
        elif ev == "skill:end":
            name = p.get("skill_name", "")
            duration = t.dim(f"({_fmt_ms(p.get('duration_ms', 0))})")
            if p.get("ok"):
                _print(
                    f"  {t.tag('skill', t.blue)} {t.bold(name)} {t.bold_green('->')} ok {duration}"
                )
            else:
                _print(
                    f"  {t.tag('skill', t.blue)} {t.bold(name)} {t.bold_red('->')} FAILED {duration}"
                )

        elif ev == "system:compaction:start":
            tokens = f"~{p.get('estimated_tokens', 0):,}"
            _print(
                f"  {t.tag('compaction', t.yellow)} Triggered at {t.bold(tokens)} tokens"
            )
        elif ev == "system:compaction:end":
            before = f"{p.get('before_tokens', 0):,}"
            after = f"~{p.get('after_tokens', 0):,}"
            _print(
                f"  {t.tag('compaction', t.yellow)} {before} -> {t.bold_green(after)} tokens"
            )

        elif ev == "llm:tool_call:created":
            fn = p.get("function", {})
            tool_name = fn.get("name", "")
            display_name = _display_tool_name(tool_name)
            # Flush any buffered stream text before printing tool line
            for sid in list(self._stream_buffers):
                if self._stream_buffers.get(sid):
                    self._flush_single(sid)
                    _write("\n")
            _print(f"  {t.tag('tool', t.yellow)} {t.bold(display_name)}...")
            self._pending_tool_starts += 1

        elif ev == "llm:response:done":
            tool_calls = p.get("tool_calls", [])
            if tool_calls and self._pending_tool_starts > 0:
                # Overwrite start lines with full tool call info
                _write(f"\033[{self._pending_tool_starts}A")
                self._pending_tool_starts = 0
                for tc in tool_calls:
                    fn = tc.get("function", {})
                    name = fn.get("name", "")
                    display_name = _display_tool_name(name)
                    args_limit = None if self.verbose else 60
                    args = (
                        fn.get("arguments", "")
                        if args_limit is None
                        else fn.get("arguments", "")[:args_limit]
                    )
                    _write("\033[2K\r")
                    _print(
                        f"  {t.tag('tool', t.yellow)} {t.bold(display_name)}{t.dim(f'({args})')}"
                    )
            if self.verbose:
                usage = p.get("usage", {})
                if usage:
                    prompt_tokens = usage.get("prompt_tokens", 0)
                    completion_tokens = usage.get("completion_tokens", 0)
                    total_tokens = usage.get("total_tokens", 0)
                    loop_name = p.get("loop_name", "")
                    turn_start = self._turn_starts.pop(loop_name, 0)
                    elapsed = time.monotonic() - turn_start if turn_start else 0
                    parts = [
                        f"in={t.bold(str(prompt_tokens))}",
                        f"out={t.bold(str(completion_tokens))}",
                        f"total={t.bold(str(total_tokens))}",
                    ]
                    if elapsed > 0:
                        parts.append(f"time={t.bold(_fmt_ms(int(elapsed * 1000)))}")
                    _print(f"  {t.tag('tokens', t.cyan)} {t.dim(' | '.join(parts))}")

        elif ev == "tool:result:done":
            fn = p.get("function", {})
            tool_name = fn.get("name", "")
            display_name = _display_tool_name(tool_name)
            content = p.get("content", "")
            result = content if self.verbose else content[:30]
            _print(f"  {t.tag('tool', t.yellow)} {display_name} {t.dim('->')} {result}")

        elif ev == "llm:content:delta":
            self._handle_chunk(p)

        elif ev == "llm:content:done":
            self._handle_chunk_end(p)

        elif ev == "bg:started":
            tid = p.get("task_id", "")
            command = p.get("command", "")
            self._bg_tasks[tid] = {"command": command, "status": "running"}
            _print(
                f"  {t.tag('bg', t.blue)} Started: {t.bold(tid)} {t.dim(f'({command})')}"
            )

        elif ev == "bg:tasks_completed":
            task_ids = p.get("task_ids", [])
            for tid in task_ids:
                if tid in self._bg_tasks:
                    self._bg_tasks[tid]["status"] = "done"
            count = p.get("count", 0)
            ids_str = ", ".join(t.bold(tid) for tid in task_ids)
            _print(f"\n  {t.tag('bg', t.green)} {count} task(s) completed: {ids_str}")

        elif ev == "task:updated":
            tasks = p.get("tasks", [])
            _print_task_list(tasks)

        elif ev == "system:error":
            _print(f"\n{t.bold_red('[ERROR]')} {p.get('message', '')}")

    # ---- Streaming: periodic flush every ~0.4s ----

    @property
    def has_streamed_text(self) -> bool:
        """Whether any text was flushed to terminal via streaming."""
        return self._has_streamed_text

    def reset_stream_state(self) -> None:
        """Reset streaming flags for the next chat round."""
        self._has_streamed_text = False
        self._pending_tool_starts = 0

    def _handle_chunk(self, payload: dict[str, Any]) -> None:
        stream_id = payload.get("stream_id", "root")
        text = payload.get("content", "")

        self._stream_buffers.setdefault(stream_id, "")
        self._stream_buffers[stream_id] += text
        self._active_streams.add(stream_id)

        # Debug: track total received chars
        self._debug_received.setdefault(stream_id, 0)
        self._debug_received[stream_id] += len(text)

        # Initialize flush timer on first chunk
        if stream_id not in self._last_flush:
            self._last_flush[stream_id] = time.monotonic()

        # Check if we're in multi-column mode
        fork_streams = {s for s in self._active_streams if s.startswith("fork:")}
        if len(fork_streams) >= 2:
            self._handle_chunk_multi(stream_id)
        else:
            self._handle_chunk_single(stream_id)

    def _handle_chunk_single(self, stream_id: str) -> None:
        """Single stream: flush buffer to stdout every _FLUSH_INTERVAL."""
        now = time.monotonic()
        if now - self._last_flush.get(stream_id, 0) >= _FLUSH_INTERVAL:
            self._flush_single(stream_id)

    def _handle_chunk_multi(self, stream_id: str) -> None:
        """Multiple fork streams: update Rich Live table."""
        # Track total text per fork for the Live display
        self._fork_totals.setdefault(stream_id, "")
        buf = self._stream_buffers.get(stream_id, "")
        if buf:
            self._fork_totals[stream_id] += buf
            self._stream_buffers[stream_id] = ""
            self._last_flush[stream_id] = time.monotonic()

        if self._live is None:
            self._live = Live(
                self._build_multi_column_table(),
                console=_get_console(),
                refresh_per_second=1,
                vertical_overflow="visible",
            )
            self._live.start()
        else:
            self._live.update(self._build_multi_column_table())

    def _handle_chunk_end(self, payload: dict[str, Any]) -> None:
        stream_id = payload.get("stream_id", "root")
        self._active_streams.discard(stream_id)

        fork_streams = {s for s in self._active_streams if s.startswith("fork:")}
        is_multi = self._live is not None or len(fork_streams) >= 2

        if is_multi:
            self._handle_chunk_end_multi(stream_id)
        else:
            self._handle_chunk_end_single(stream_id)

    def _handle_chunk_end_single(self, stream_id: str) -> None:
        """Single stream ended: flush remaining buffer + newline."""
        self._flush_single(stream_id)
        # Skip newline if tool_call:start lines already ended the text
        if self._pending_tool_starts == 0:
            _write("\n\n")

        # Debug: dump received vs flushed
        if os.environ.get("AGENT_STREAM_DEBUG"):
            received = self._debug_received.get(stream_id, 0)
            flushed = self._debug_flushed.get(stream_id, 0)
            _dump_display_debug(stream_id, received, flushed)
            self._debug_received.pop(stream_id, None)
            self._debug_flushed.pop(stream_id, None)

        self._stream_buffers.pop(stream_id, None)
        self._last_flush.pop(stream_id, None)

    def _handle_chunk_end_multi(self, stream_id: str) -> None:
        """One fork stream ended in multi-column mode."""
        # Merge remaining buffer into totals
        buf = self._stream_buffers.pop(stream_id, "")
        if buf:
            self._fork_totals.setdefault(stream_id, "")
            self._fork_totals[stream_id] += buf
        self._last_flush.pop(stream_id, None)

        if self._active_streams:
            # Other streams still active: update Live
            if self._live:
                self._live.update(self._build_multi_column_table())
            return

        # All streams done: stop Live, print final table permanently
        if self._live is not None:
            self._live.stop()
            self._live = None

        if self._fork_totals:
            _get_console().print(self._build_multi_column_table())
            self._has_streamed_text = True

        self._fork_totals.clear()
        self._stream_buffers.clear()

    def _flush_single(self, stream_id: str) -> None:
        """Write buffered text for a single stream to stdout and reset buffer."""
        buf = self._stream_buffers.get(stream_id, "")
        if not buf:
            return
        _write(buf)
        self._stream_buffers[stream_id] = ""
        self._last_flush[stream_id] = time.monotonic()
        self._has_streamed_text = True

        # Debug: track flushed chars
        self._debug_flushed.setdefault(stream_id, 0)
        self._debug_flushed[stream_id] += len(buf)

    def _build_multi_column_table(self) -> Table:
        """Build a rich Table with one column per fork stream."""
        fork_ids = sorted(self._fork_totals)
        table = Table(
            show_header=True,
            show_edge=False,
            pad_edge=False,
            expand=True,
        )
        for i, sid in enumerate(fork_ids):
            skill_name = sid.removeprefix("fork:")
            color = _FORK_COLORS[i % len(_FORK_COLORS)]
            table.add_column(skill_name, style=color, ratio=1)

        cells = []
        for sid in fork_ids:
            buf = self._fork_totals.get(sid, "")
            # Show last N lines to keep display manageable
            lines = buf.split("\n")
            visible = "\n".join(lines[-30:]) if len(lines) > 30 else buf
            cells.append(Text(visible))

        if cells:
            table.add_row(*cells)
        return table

    def get_toolbar_text(self) -> FormattedText | None:
        """Build toolbar text for prompt_toolkit (bg tasks only).

        Returns None when there is no content, so prompt_toolkit
        hides the toolbar area entirely and avoids rendering glitches.
        """
        running_bg = [
            (tid, info)
            for tid, info in self._bg_tasks.items()
            if info.get("status") == "running"
        ]
        if not running_bg:
            return None

        parts: list[tuple[str, str]] = [("class:toolbar.label", " [bg] ")]
        items = []
        for tid, info in running_bg:
            cmd = info.get("command", "")[:20]
            items.append(f"{tid}({cmd})")
        parts.append(("class:toolbar", " | ".join(items)))
        return FormattedText(parts)


_TASK_ICONS = {
    "pending": t.dim("[ ]"),
    "in_progress": t.bold_yellow("[>]"),
    "done": t.bold_green("[x]"),
    "failed": t.bold_red("[!]"),
    "skipped": t.dim("[-]"),
}


def _print_task_list(tasks: list[dict[str, Any]]) -> None:
    """Print task list in markdown todo style."""
    if not tasks:
        return
    _print(f"  {t.tag('tasks')}")
    for task in tasks:
        icon = _TASK_ICONS.get(task.get("status", "pending"), t.dim("[ ]"))
        goal = task.get("goal", "")
        tid = t.dim(task.get("id", ""))
        _print(f"    {icon} {tid}: {goal}")


def _fmt_ms(ms: int) -> str:
    if ms < 1000:
        return f"{ms}ms"
    return f"{ms / 1000:.1f}s"


def _print(msg: str) -> None:
    try:
        print(msg)
        sys.stdout.flush()
    except BrokenPipeError:
        pass


def _write(text: str) -> None:
    """Write raw text to stdout."""
    try:
        sys.stdout.write(text)
        sys.stdout.flush()
    except BrokenPipeError:
        pass


# Lazy-init a shared rich Console (avoid creating multiple instances)
_console = None


def _get_console():
    global _console
    if _console is None:
        from rich.console import Console

        _console = Console(highlight=False)
    return _console


def _dump_display_debug(stream_id: str, received: int, flushed: int) -> None:
    """Write display-side char counts to debug file."""
    debug_dir = Path("logs/stream_debug")
    debug_dir.mkdir(parents=True, exist_ok=True)
    path = debug_dir / "display.log"
    with path.open("a", encoding="utf-8") as f:
        ts = time.strftime("%H:%M:%S")
        lost = received - flushed
        status = "OK" if lost == 0 else f"LOST {lost} chars!"
        f.write(
            f"[{ts}] stream={stream_id}  received={received}  flushed={flushed}  {status}\n"
        )
