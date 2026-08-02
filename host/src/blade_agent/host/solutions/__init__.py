"""Solution package support for Blade Agent."""

from .constants import (
    BUILTIN_SOLUTION_IDS,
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
from .identity import (
    SessionSolutionIdentity,
    SessionSolutionFilter,
    SolutionManifestIdFilter,
    SolutionSourceFilter,
    session_solution_identity_json_prefix,
    session_solution_identity_from_dict,
    session_solution_identity_from_json,
    session_solution_identity_to_dict,
    session_solution_identity_to_json,
)
from .model import BizRole, BizRoleManifest, Solution, SolutionManifest
from .prompt_renderer import (
    PortMapping,
    SolutionRenderContext,
    compile_template,
    render,
)
from .ref import (
    BuiltinSolutionRef,
    HubSolutionRef,
    SolutionRef,
    SolutionRefError,
    hub_solution_ref_from_id,
    published_solution_guidance,
    solution_ref_from_dict,
    solution_ref_from_external_id,
    solution_ref_from_json,
    solution_ref_manifest_id,
    solution_ref_scope_key,
    solution_ref_to_dict,
    solution_ref_to_json,
)
from .registry import SolutionNotFound, SolutionRegistry
from .session_input import (
    CreateFromSessionSnapshot,
    CreateWithLatestSolution,
    CreateWithSolutionPackage,
    SessionSolutionInput,
)
from .skill_sync import (
    copy_session_skill_snapshot,
    sync_solution_skills,
    validate_session_solution_skills,
)

__all__ = [
    "CorruptedSessionError",
    "CreateFromSessionSnapshot",
    "CreateWithLatestSolution",
    "CreateWithSolutionPackage",
    "BUILTIN_SOLUTION_IDS",
    "GENERAL_CHAT_SOLUTION_ID",
    "REQUIRED_BUILTIN_SOLUTION_IDS",
    "ResolvedTopLevel",
    "BizRole",
    "BizRoleManifest",
    "BuiltinSolutionRef",
    "build_biz_role_owner",
    "Solution",
    "SolutionInitFailed",
    "SolutionLoadError",
    "SolutionManifest",
    "SessionSolutionIdentity",
    "SessionSolutionFilter",
    "SolutionManifestIdFilter",
    "SolutionSourceFilter",
    "SolutionNotFound",
    "SolutionRef",
    "SolutionRefError",
    "SessionSolutionInput",
    "SolutionRegistry",
    "HubSolutionRef",
    "PortMapping",
    "SolutionRenderContext",
    "compile_template",
    "copy_session_skill_snapshot",
    "hub_solution_ref_from_id",
    "load_manifest",
    "published_solution_guidance",
    "render",
    "resolve_for_create",
    "resolve_for_db",
    "run",
    "solution_ref_from_dict",
    "solution_ref_from_external_id",
    "solution_ref_from_json",
    "solution_ref_manifest_id",
    "solution_ref_scope_key",
    "solution_ref_to_dict",
    "solution_ref_to_json",
    "sync_solution_skills",
    "validate_session_solution_skills",
    "session_solution_identity_from_dict",
    "session_solution_identity_from_json",
    "session_solution_identity_json_prefix",
    "session_solution_identity_to_dict",
    "session_solution_identity_to_json",
]
