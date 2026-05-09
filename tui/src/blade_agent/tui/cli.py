"""CLI entrypoints for the TUI package."""

from __future__ import annotations

from blade_agent.host.asyncio_windows import configure_windows_subprocess_asyncio

configure_windows_subprocess_asyncio()

import asyncio
import logging
import os
from pathlib import Path
from typing import Any

from blade_agent.host import Engine, EngineConfig
from blade_agent.host.skills.source_paths import resolve_skill_source_paths

from .app import AgentApp
from .event_bridge import TextualEventBridge
from .event_logger import EventFileLogger, MultiEventHandler
from .stdout_display import StdoutDisplay


def _find_repo_root() -> Path:
    current = Path(__file__).resolve().parent
    while current != current.parent:
        if (current / ".git").exists():
            return current
        current = current.parent
    return Path.cwd().resolve()


async def _run_once(
    engine: Engine,
    prompt_arg: str,
    display: StdoutDisplay | None = None,
) -> None:
    p = Path(prompt_arg)
    message = p.read_text(encoding="utf-8").strip() if p.is_file() else prompt_arg

    session_id = engine.create_session(intent=message[:60])
    print(f"> {message[:120]}{'...' if len(message) > 120 else ''}\n")

    response = await engine.chat(session_id, message)
    pending_title = engine.take_pending_session_title(session_id)
    if pending_title:
        try:
            await engine.finalize_pending_session_title(session_id, pending_title)
        except Exception:
            logging.exception("Session title generation failed")
    pending_memory = engine.take_pending_memory_extraction(session_id)
    if pending_memory:
        try:
            await engine.finalize_pending_memory_extraction(session_id, pending_memory)
        except Exception:
            logging.exception("Memory extraction failed")
    if response and (display is None or not display.has_streamed_text):
        print(f"\n{response}")


def main() -> None:
    """Entry point for python -m blade_agent.tui."""
    import argparse

    parser = argparse.ArgumentParser(description="Agent CLI")
    parser.add_argument("--workspace", default="./workspace", help="Workspace directory")
    parser.add_argument("--skills", default=None, help="Skills directory")
    parser.add_argument(
        "--model",
        default=None,
        help="LLM model name (default: MODEL_ID from .env)",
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

    if args.prompt:
        logging.basicConfig(
            level=logging.DEBUG if args.debug else logging.WARNING,
            format="%(name)s %(levelname)s: %(message)s",
        )
    else:
        log_path = Path("logs/agent.log")
        log_path.parent.mkdir(parents=True, exist_ok=True)
        logging.basicConfig(
            level=logging.DEBUG if args.debug else logging.WARNING,
            format="%(asctime)s %(name)s %(levelname)s: %(message)s",
            filename=str(log_path),
            filemode="w",
        )

    config = EngineConfig(**{"model": args.model} if args.model else {})
    skill_config = resolve_skill_source_paths(
        cli_paths=[Path(args.skills)] if args.skills else (),
        env_multi=os.environ.get("BLADE_SKILL_PATHS"),
        env_single=os.environ.get("SKILLS_PATH"),
        env_download_cache=os.environ.get("BLADE_SKILL_DOWNLOAD_CACHE"),
        default_relative=Path("agent_env/skills"),
        repo_root=_find_repo_root(),
    )

    if args.prompt:
        display = StdoutDisplay(verbose=verbose)
        if os.environ.get("AGENT_EVENT_LOG"):
            handler: Any = MultiEventHandler(display, EventFileLogger())
        else:
            handler = display
        engine = Engine(
            skill_source_paths=skill_config.source_paths,
            workspace_path=Path(args.workspace),
            config=config,
            download_cache_path=skill_config.download_cache_path,
            event_handler=handler,
        )
        asyncio.run(_run_once(engine, args.prompt, display=display))
        return

    engine = Engine(
        skill_source_paths=skill_config.source_paths,
        workspace_path=Path(args.workspace),
        config=config,
        download_cache_path=skill_config.download_cache_path,
    )
    app = AgentApp(engine=engine, verbose=verbose)
    event_bridge = TextualEventBridge(app)
    if os.environ.get("AGENT_EVENT_LOG"):
        handler = MultiEventHandler(event_bridge, EventFileLogger())
    else:
        handler = event_bridge
    engine.set_event_handler(handler)
    app.run()
