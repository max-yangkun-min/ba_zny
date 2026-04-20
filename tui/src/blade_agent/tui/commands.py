"""Slash command implementations for the TUI."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from blade_agent.host import Engine


# All slash commands with descriptions (used for help + autocomplete)
COMMAND_META: list[tuple[str, str]] = [
    ("/new", "Create a new session"),
    ("/session", "Show current session ID"),
    ("/switch", "Switch to a different session"),
    ("/compact", "Compact the current conversation"),
    ("/rewind", "Go back to before a user message checkpoint"),
    ("/resume", "Resume a previous session"),
    ("/list", "List all sessions"),
    ("/status", "Show session status"),
    ("/skills", "List available skills or resync session skills"),
    ("/skill", "Show skill details"),
    ("/plan", "Enter planning mode"),
    ("/endplan", "Exit planning mode"),
    ("/mode", "Show current mode (planning/executing)"),
    ("/help", "Show help"),
    ("/quit", "Exit"),
]

COMMAND_NAMES = [cmd for cmd, _ in COMMAND_META]


def cmd_list(engine: Engine, _args: str) -> str:
    """List all sessions."""
    sessions = engine.list_sessions()
    if not sessions:
        return "No sessions found."

    lines = [f"{'ID':<16} {'STATUS':<14} INTENT", "-" * 60]
    for s in sessions:
        lines.append(f"{s.id:<16} {s.status.value:<14} {s.intent[:40]}")
    return "\n".join(lines)


def cmd_status(engine: Engine, args: str) -> str:
    """Show session status."""
    session_id = args.strip()
    if not session_id:
        return "Usage: /status <session_id>"

    info = engine.get_session(session_id)
    if not info:
        return f"Session not found: {session_id}"

    lines = [
        f"Session: {info.id}",
        f"Intent:  {info.intent}",
        f"Status:  {info.status.value}",
        f"Created: {info.created_at}",
        f"Updated: {info.updated_at}",
    ]
    if info.plan_summary:
        lines.append(f"Plan:    {info.plan_summary}")
    return "\n".join(lines)


def cmd_skills(engine: Engine, args: str, session_id: str = "") -> str:
    """List available skills or resync session skills."""
    subcommand = args.strip()
    if subcommand == "resync":
        if not session_id:
            return "Usage: /skills resync"
        result = engine.resync_session_skills(session_id)
        detail = (
            f"Skills resynced. copied={result['copied']} removed={result['removed']} preserved={result['preserved']}"
        )
        return detail
    if subcommand:
        return "Usage: /skills [resync]"

    skills = engine.skill_registry.all_unique()
    lines = [f"{len(skills)} skills available:", ""]
    for s in skills:
        desc = s.description[:60] if s.description else "(no description)"
        path_info = f" ({s.md_path})" if s.md_path else ""
        lines.append(f"  {s.skill_id:<30} {desc}{path_info}")
    return "\n".join(lines)


def cmd_skill(engine: Engine, args: str) -> str:
    """Show skill details."""
    name = args.strip()
    if not name:
        return "Usage: /skill <skill_id>"

    try:
        meta = engine.skill_registry.get(name)
        body = engine.skill_registry.get_body(name)
        refs = engine.skill_registry.referenced_skills(name)
    except KeyError:
        return f"Skill not found: {name}"

    lines = [
        f"Skill: {meta.skill_id}",
        f"Dir:   {meta.dir_name}",
        f"Desc:  {meta.description}",
    ]
    if refs:
        lines.append(f"Refs:  {', '.join(refs)}")
    lines.append("")
    lines.append(body[:500])
    if len(body) > 500:
        lines.append(f"  ... ({len(body)} chars total)")
    return "\n".join(lines)


def cmd_help(_engine: Engine, _args: str) -> str:
    """Show help."""
    lines = ["Commands:", f"  {'<text>':<20} Send message to current session"]
    for cmd, desc in COMMAND_META:
        lines.append(f"  {cmd:<20} {desc}")
    return "\n".join(lines)


COMMANDS: dict[str, Callable[..., Any]] = {
    "/list": cmd_list,
    "/status": cmd_status,
    "/skills": cmd_skills,
    "/skill": cmd_skill,
    "/help": cmd_help,
}
