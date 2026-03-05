"""REPL application: interactive CLI for the agent engine."""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import termios
import time
import tty
from pathlib import Path

from prompt_toolkit import PromptSession
from prompt_toolkit.history import InMemoryHistory
from prompt_toolkit.styles import Style

from blade_agent.core import Engine
from blade_agent.core.config import EngineConfig

from .commands import COMMANDS, SlashCompleter
from .display import TerminalDisplay
from .event_logger import EventFileLogger, MultiEventHandler
from . import theme as t

_STYLE = Style.from_dict(
    {
        "toolbar": "bg:#333333 #aaaaaa",
        "toolbar.label": "bg:#444444 #00d7ff bold",
    }
)


async def _watch_escape(engine: Engine) -> None:
    """Monitor stdin for ESC key in raw mode; call engine.stop() when detected."""
    loop = asyncio.get_running_loop()
    fd = sys.stdin.fileno()
    old_settings = termios.tcgetattr(fd)
    try:
        tty.setcbreak(fd)
        while True:
            ch = await loop.run_in_executor(None, lambda: sys.stdin.read(1))
            if ch == "\x1b":  # ESC
                engine.stop()
                break
    finally:
        termios.tcsetattr(fd, termios.TCSADRAIN, old_settings)


async def _chat(
    engine: Engine,
    session_id: str,
    message: str,
    display: TerminalDisplay | None = None,
) -> None:
    """Send a message and print the response. ESC interrupts the agent loop."""
    if display:
        display.reset_stream_state()
    watcher = asyncio.create_task(_watch_escape(engine))
    try:
        response = await engine.chat(session_id, message)
        # Only print response if streaming didn't already display text
        # (e.g. fallback summary when agent produced no text output)
        if response and not (display and display.has_streamed_text):
            print(f"\n{t.GREEN}{response}{t.RESET}")
    except Exception as e:
        print(f"\n{t.bold_red('[ERROR]')} {e}")
    finally:
        watcher.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await watcher


async def _pick_checkpoint(
    engine: Engine,
    session_id: str,
    args: str,
    prompt_session: PromptSession,
) -> tuple[str, str] | None:
    """Show checkpoint list and let user pick one. Returns (id, content) or None."""
    checkpoints = engine.list_checkpoints(session_id)
    if not checkpoints:
        print(f"  {t.yellow('No checkpoints found in this session.')}")
        return None

    idx_arg = args.strip()

    # If a number is given directly, use it
    if idx_arg.isdigit():
        idx = int(idx_arg)
        if 1 <= idx <= len(checkpoints):
            cp = checkpoints[idx - 1]
            return cp["id"], cp["content"]
        print(f"  {t.yellow('Invalid number.')} Range: 1-{len(checkpoints)}")
        return None

    # Show list and prompt for selection
    print(f"\n  {t.bold('Checkpoints:')}")
    for i, cp in enumerate(checkpoints, 1):
        ts = cp["timestamp"][:19].replace("T", " ") if cp["timestamp"] else ""
        preview = cp["content_preview"].replace("\n", " ")
        print(f"    {t.cyan(str(i))}. {t.dim(f'[{ts}]')} {preview}")
    print()

    try:
        choice = await prompt_session.prompt_async(f"  Pick (1-{len(checkpoints)}): ")
        choice = choice.strip()
    except (EOFError, KeyboardInterrupt):
        return None

    if not choice.isdigit():
        print(f"  {t.dim('Cancelled.')}")
        return None
    idx = int(choice)
    if not 1 <= idx <= len(checkpoints):
        print(f"  {t.yellow('Invalid number.')}")
        return None

    cp = checkpoints[idx - 1]
    return cp["id"], cp["content"]


async def _pick_session(
    engine: Engine,
    args: str,
    prompt_session: PromptSession,
) -> str | None:
    """Show resumable sessions and let user pick one. Returns session_id or None."""
    sessions = engine.list_resumable_sessions()
    if not sessions:
        print(f"  {t.yellow('No resumable sessions found.')}")
        return None

    idx_arg = args.strip()
    if idx_arg.isdigit():
        idx = int(idx_arg)
        if 1 <= idx <= len(sessions):
            return sessions[idx - 1].id
        print(f"  {t.yellow('Invalid number.')} Range: 1-{len(sessions)}")
        return None

    print(f"\n  {t.bold('Resumable sessions:')}")
    for i, s in enumerate(sessions, 1):
        ts = str(s.updated_at)[:19] if s.updated_at else ""
        intent = s.intent[:50] if s.intent else t.dim("(no intent)")
        status = t.yellow(s.status.value)
        print(f"    {t.cyan(str(i))}. {t.dim(f'[{ts}]')} {s.id}  {status}  {intent}")
    print()

    try:
        choice = await prompt_session.prompt_async(f"  Pick (1-{len(sessions)}): ")
        choice = choice.strip()
    except (EOFError, KeyboardInterrupt):
        return None

    if not choice.isdigit():
        print(f"  {t.dim('Cancelled.')}")
        return None
    idx = int(choice)
    if not 1 <= idx <= len(sessions):
        print(f"  {t.yellow('Invalid number.')}")
        return None
    return sessions[idx - 1].id


async def _run_once(
    engine: Engine, prompt_arg: str, display: TerminalDisplay | None = None
) -> None:
    """Run a single prompt and exit. prompt_arg can be a file path or literal string."""
    p = Path(prompt_arg)
    message = p.read_text(encoding="utf-8").strip() if p.is_file() else prompt_arg

    session_id = engine.create_session(intent=message[:60])
    preview = message[:120] + ("..." if len(message) > 120 else "")
    print(f"{t.bold_cyan('>')} {preview}\n")
    await _chat(engine, session_id, message, display=display)


async def repl(engine: Engine, display: TerminalDisplay) -> None:
    """Main REPL loop with prompt_toolkit for proper CJK input and toolbar.

    ESC during agent execution interrupts the current loop.
    Ctrl+C twice exits the REPL.
    """
    print(f"\n  {t.bold_cyan('Agent CLI')}")
    print(f"  model:  {t.bold(engine.model)}")
    print(f"  skills: {t.bold(str(engine._registry.count))}")
    if display.verbose:
        print(f"  cwd:    {t.bold(os.getcwd())}")
    print(f"\n  {t.dim('Type a message to chat, or /help for commands.')}")
    print(f"  {t.dim('ESC to interrupt, Ctrl+C twice to exit.')}\n")

    current_session = engine.create_session()
    if display.verbose:
        print(f"  {t.tag('session')} {t.bold(current_session)}\n")

    def _toolbar():
        return display.get_toolbar_text()

    session: PromptSession = PromptSession(
        history=InMemoryHistory(),
        style=_STYLE,
        bottom_toolbar=_toolbar,
        completer=SlashCompleter(),
        complete_while_typing=True,
    )

    last_ctrl_c = 0.0

    while True:
        try:
            line = await session.prompt_async("> ")
            line = line.strip()
        except EOFError:
            print(f"\n{t.dim('Bye.')}")
            break
        except KeyboardInterrupt:
            now = time.monotonic()
            if now - last_ctrl_c < 2.0:
                print(f"\n{t.dim('Bye.')}")
                break
            last_ctrl_c = now
            print(f"\n{t.dim('Press Ctrl+C again to exit.')}")
            continue

        if not line:
            continue

        if line in ("/quit", "/exit", "/q"):
            print(t.dim("Bye."))
            break

        parts = line.split(maxsplit=1)
        cmd = parts[0]
        cmd_args = parts[1] if len(parts) > 1 else ""

        if cmd == "/new":
            current_session = engine.create_session(intent=cmd_args)
            if display.verbose:
                print(f"  {t.tag('session')} {t.bold(current_session)}")
            continue

        if cmd == "/session":
            print(f"Current session: {t.bold(current_session)}")
            continue

        if cmd == "/switch":
            sid = cmd_args.strip()
            if not sid:
                print(f"Usage: {t.dim('/switch <session_id>')}")
                continue
            info = engine.get_session(sid)
            if not info:
                print(f"{t.yellow('Session not found:')} {sid}")
                continue
            current_session = sid
            print(f"Switched to session: {t.bold(current_session)}")
            continue

        if cmd == "/rewind":
            checkpoint = await _pick_checkpoint(
                engine,
                current_session,
                cmd_args,
                session,
            )
            if checkpoint is None:
                continue
            cp_id, cp_content = checkpoint
            await engine.rewind(current_session, cp_id)
            print(
                f"  {t.green('Rewound.')} {t.dim('Edit or press Enter to re-send:')}\n"
            )
            try:
                edited = await session.prompt_async("> ", default=cp_content)
                edited = edited.strip()
            except (EOFError, KeyboardInterrupt):
                continue
            if edited:
                await _chat(engine, current_session, edited, display=display)
            continue

        if cmd == "/resume":
            picked = await _pick_session(engine, cmd_args, session)
            if picked is None:
                continue
            current_session = picked
            print(f"  {t.green('Resumed')} session: {t.bold(current_session)}\n")
            continue

        if cmd in COMMANDS:
            COMMANDS[cmd](engine, cmd_args)
            continue

        if cmd.startswith("/"):
            print(
                f"{t.yellow('Unknown command:')} {cmd}. Type {t.cyan('/help')} for available commands."
            )
            continue

        await _chat(engine, current_session, line, display=display)


def main() -> None:
    """Entry point for python -m blade_agent.tui."""
    import argparse
    import logging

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

    logging.basicConfig(
        level=logging.DEBUG if args.debug else logging.WARNING,
        format="%(name)s %(levelname)s: %(message)s",
    )

    verbose = args.verbose or os.environ.get("AGENT_VERBOSE", "").lower() in (
        "1",
        "true",
        "yes",
    )
    display = TerminalDisplay(verbose=verbose)
    config = EngineConfig(**{"model": args.model} if args.model else {})

    # Event logging: set AGENT_EVENT_LOG=1 to write logs/events.log
    if os.environ.get("AGENT_EVENT_LOG"):
        event_handler = MultiEventHandler(display, EventFileLogger())
    else:
        event_handler = display

    engine = Engine(
        skills_path=Path(args.skills),
        workspace_path=Path(args.workspace),
        config=config,
        event_handler=event_handler,
    )

    if args.prompt:
        asyncio.run(_run_once(engine, args.prompt, display=display))
    else:
        asyncio.run(repl(engine, display))
