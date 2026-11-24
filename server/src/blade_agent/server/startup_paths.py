"""Filesystem configuration shared by app startup and the migration command."""

import logging
import os
from pathlib import Path

from dotenv import load_dotenv

def resolve_repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def resolve_repo_relative_path(
    configured: str | None, *, default_relative: str
) -> Path:
    repo_root = resolve_repo_root()
    if configured:
        path = Path(configured).expanduser()
        if path.is_absolute():
            return path.resolve()
        return (repo_root / path).resolve()
    return (repo_root / default_relative).resolve()


def resolve_workspace() -> Path:
    return resolve_repo_relative_path(
        os.environ.get("WORKSPACE_PATH"), default_relative="workspace"
    )


def migrate_database() -> None:
    """Prepare the business database without creating the server application."""
    from blade_agent.host.db import prepare_business_database

    load_dotenv(resolve_repo_root() / ".env")
    logging.basicConfig(level=logging.INFO)
    prepare_business_database(resolve_workspace() / ".sessions.db")
