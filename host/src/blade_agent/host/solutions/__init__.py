"""Solution package support for Blade Agent."""

from .constants import (
    GENERAL_CHAT_SOLUTION_ID,
    REQUIRED_BUILTIN_SOLUTION_IDS,
    build_biz_role_owner,
)
from .init_runner import SolutionInitFailed, run
from .legacy_resolver import (
    CorruptedSessionError,
    ResolvedTopLevel,
    resolve_for_create,
    resolve_for_db,
)
from .manifest import SolutionLoadError, load_manifest
from .model import BizRole, BizRoleManifest, Solution, SolutionManifest
from .prompt_renderer import PortMapping, SolutionRenderContext, compile_template, render
from .registry import SolutionCollisionError, SolutionNotFound, SolutionRegistry
from .skill_sync import sync_solution_skills

__all__ = [
    "CorruptedSessionError",
    "GENERAL_CHAT_SOLUTION_ID",
    "REQUIRED_BUILTIN_SOLUTION_IDS",
    "ResolvedTopLevel",
    "BizRole",
    "BizRoleManifest",
    "build_biz_role_owner",
    "Solution",
    "SolutionCollisionError",
    "SolutionInitFailed",
    "SolutionLoadError",
    "SolutionManifest",
    "SolutionNotFound",
    "SolutionRegistry",
    "PortMapping",
    "SolutionRenderContext",
    "compile_template",
    "load_manifest",
    "render",
    "resolve_for_create",
    "resolve_for_db",
    "run",
    "sync_solution_skills",
]
