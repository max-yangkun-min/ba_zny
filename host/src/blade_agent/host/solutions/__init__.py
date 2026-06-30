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
from .publish_sync import (
    SolutionPackError,
    pack_solution_archive,
    read_solution_id,
    validate_solution_dir,
)
from .registry import SolutionNotFound, SolutionRegistry
from .skill_sync import sync_solution_skills

__all__ = [
    "LEGACY_TEMPLATE_TO_SOLUTION",
    "CorruptedSessionError",
    "ResolvedTopLevel",
    "BizRole",
    "BizRoleManifest",
    "Solution",
    "SolutionInitFailed",
    "SolutionLoadError",
    "SolutionManifest",
    "SolutionNotFound",
    "SolutionRegistry",
    "PortMapping",
    "SolutionPackError",
    "SolutionRenderContext",
    "compile_template",
    "load_manifest",
    "pack_solution_archive",
    "read_solution_id",
    "render",
    "validate_solution_dir",
    "resolve_for_create",
    "resolve_for_db",
    "run",
    "sync_solution_skills",
]
