"""Solution package support for Blade Agent."""

from .init_runner import SolutionInitFailed, run
from .legacy_resolver import (
    LEGACY_TEMPLATE_TO_SOLUTION,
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
    "LEGACY_TEMPLATE_TO_SOLUTION",
    "CorruptedSessionError",
    "ResolvedTopLevel",
    "BizRole",
    "BizRoleManifest",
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
