"""Slash command implementations for the CLI REPL."""

from __future__ import annotations

from prompt_toolkit.completion import Completer, Completion
from prompt_toolkit.document import Document

from blade_agent.core import Engine

from . import theme as t


# All slash commands with descriptions (used for help + autocomplete)
COMMAND_META: list[tuple[str, str]] = [
    ("/new", "Create a new session"),
    ("/session", "Show current session ID"),
    ("/switch", "Switch to a different session"),
    ("/rewind", "Go back to before a user message checkpoint"),
    ("/resume", "Resume a previous session"),
    ("/list", "List all sessions"),
    ("/status", "Show session status"),
    ("/skills", "List available skills"),
    ("/skill", "Show skill details"),
    ("/help", "Show help"),
    ("/quit", "Exit"),
]


class SlashCompleter(Completer):
    """Autocomplete slash commands when input starts with '/'."""

    def get_completions(self, document: Document, complete_event):  # noqa: ANN001
        text = document.text_before_cursor
        # Only complete at the start of input (no space before cursor = first word)
        if " " in text:
            return
        if not text.startswith("/"):
            return
        for cmd, desc in COMMAND_META:
            if cmd.startswith(text):
                yield Completion(
                    cmd,
                    start_position=-len(text),
                    display_meta=desc,
                )


def cmd_list(engine: Engine, _args: str) -> None:
    """List all sessions."""
    sessions = engine.list_sessions()
    if not sessions:
        print(t.dim("No sessions found."))
        return

    header = f"  {t.bold('ID'):<28} {t.bold('STATUS'):<26} {t.bold('INTENT')}"
    print(f"\n{header}")
    print(f"  {t.dim('-' * 60)}")
    for s in sessions:
        status = s.status.value
        status_colored = {
            "running": t.bold_green(status),
            "completed": t.green(status),
            "failed": t.red(status),
            "interrupted": t.yellow(status),
        }.get(status, t.dim(status))
        print(f"  {s.id:<16} {status_colored:<26} {s.intent[:40]}")
    print()


def cmd_status(engine: Engine, args: str) -> None:
    """Show session status."""
    session_id = args.strip()
    if not session_id:
        print(f"Usage: {t.dim('/status <session_id>')}")
        return

    info = engine.get_session(session_id)
    if not info:
        print(f"{t.yellow('Session not found:')} {session_id}")
        return

    print(f"\n  {t.bold('Session:')} {info.id}")
    print(f"  {t.cyan('Intent:')}  {info.intent}")
    print(f"  {t.cyan('Status:')}  {t.bold(info.status.value)}")
    print(f"  {t.cyan('Created:')} {t.dim(str(info.created_at))}")
    print(f"  {t.cyan('Updated:')} {t.dim(str(info.updated_at))}")
    if info.plan_summary:
        print(f"  {t.cyan('Plan:')}    {info.plan_summary}")
    print()


def cmd_skills(engine: Engine, _args: str) -> None:
    """List available skills."""
    skills = engine._registry.all_unique()
    print(f"\n  {t.bold(str(len(skills)))} skills available:\n")
    for s in skills:
        desc = s.description[:60] if s.description else t.dim("(no description)")
        path_info = f" {t.dim('(' + s.path + ')')}" if s.path else ""
        print(f"    {t.cyan(s.name):<42} {desc}{path_info}")
    print()


def cmd_skill(engine: Engine, args: str) -> None:
    """Show skill details."""
    name = args.strip()
    if not name:
        print(f"Usage: {t.dim('/skill <name>')}")
        return

    try:
        meta = engine._registry.get(name)
        body = engine._registry.get_body(name)
        refs = engine._registry.referenced_skills(name)
    except KeyError:
        print(f"{t.yellow('Skill not found:')} {name}")
        return

    print(f"\n  {t.bold('Skill:')} {t.bold_cyan(meta.name)}")
    print(f"  {t.cyan('Dir:')}   {t.dim(meta.dir_name)}")
    print(f"  {t.cyan('Desc:')}  {meta.description}")
    if refs:
        refs_str = ", ".join(t.cyan(r) for r in refs)
        print(f"  {t.cyan('Refs:')}  {refs_str}")
    print(f"\n{body[:500]}")
    if len(body) > 500:
        print(t.dim(f"  ... ({len(body)} chars total)"))
    print()


def cmd_help(_engine: Engine, _args: str) -> None:
    """Show help."""
    print(f"\n  {t.bold('Commands:')}")
    print(f"    {t.cyan('<text>'):<30} {t.dim('Send message to current session')}")
    for cmd, desc in COMMAND_META:
        print(f"    {t.cyan(cmd):<30} {t.dim(desc)}")
    print()


COMMANDS: dict[str, callable] = {
    "/list": cmd_list,
    "/status": cmd_status,
    "/skills": cmd_skills,
    "/skill": cmd_skill,
    "/help": cmd_help,
}
