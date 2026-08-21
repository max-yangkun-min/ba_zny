"""agent-instructions Context contribution."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path, PureWindowsPath
from typing import TYPE_CHECKING, Any

from .discovery import (
    INSTRUCTION_CANDIDATE_NAMES,
    PROJECT_ROOT_MARKERS,
    discover_instruction_files,
)
from .reader import (
    MAX_INSTRUCTION_FILE_BYTES,
    LocalInstructionFileSystem,
    RuntimeInstructionFileSystem,
    read_instruction_files,
)
from .renderer import (
    MAX_AGENT_INSTRUCTIONS_BYTES,
    render_agent_instructions,
    render_instruction_document,
)
from .types import (
    InlineInstructionSource,
    InstructionDiagnostic,
    InstructionDiscoveryConfig,
    InstructionDocument,
    InstructionReadResult,
    TRANSIENT_FAILURE_CATEGORIES,
    rejection_category,
)

if TYPE_CHECKING:
    from blade_agent.host.prompting.registry import PromptRegistry
    from blade_agent.host.prompting.types import (
        Absent,
        AssembleContext,
        Present,
        Unavailable,
    )

BAKED_AGENTS_VISIBLE_PATH = "/opt/blade/sandbox-meta/AGENTS.md"
_SCOPE_ORDER = {
    "home": 0,
    "solution": 1,
    "solution-role": 2,
    "workspace": 3,
}


def sandbox_agents_instruction(content: str) -> InlineInstructionSource:
    return InlineInstructionSource(
        source_path=BAKED_AGENTS_VISIBLE_PATH,
        agent_visible_path=BAKED_AGENTS_VISIBLE_PATH,
        scope="home",
        content=content.strip(),
    )


def build_instruction_inputs(
    *,
    session_id: str,
    session_manager: Any,
    workspace: Any,
    runtime: Any | None,
) -> tuple[InstructionDiscoveryConfig, tuple[InlineInstructionSource, ...]]:
    workspace_display_path, blade_meta_dir, setup = (
        _read_available_session_instruction_inputs(session_id, session_manager)
    )
    runtime_home = str(getattr(workspace, "runtime_home", None) or "/root")
    workspace_root_text = str(
        workspace_display_path
        or getattr(workspace, "tool_cwd", None)
        or getattr(workspace, "cwd", None)
        or "."
    )
    workspace_cwd_text = str(
        getattr(workspace, "tool_cwd", None)
        or getattr(workspace, "cwd", None)
        or workspace_root_text
    )
    runtime_state_display = getattr(
        session_manager, "runtime_state_display_path", None
    )
    solution_visible_root = (
        str(runtime_state_display(session_id) / "solution")
        if callable(runtime_state_display)
        else "/runtime/solution"
    )
    snapshot = blade_meta_dir / "session-solution" if blade_meta_dir else None
    solution_root = snapshot if snapshot is not None and snapshot.is_dir() else None
    setup_role_id = (
        str(setup.get("biz_role_id") or "default")
        if isinstance(setup, dict)
        else None
    )
    role_root = (
        solution_root / "roles" / setup_role_id
        if solution_root is not None and setup_role_id is not None
        else None
    )
    host_fs = LocalInstructionFileSystem()
    if (
        PureWindowsPath(workspace_root_text).drive
        or not callable(getattr(runtime, "run_command", None))
    ):
        # Known limitation: the runtime batch currently uses POSIX pathlib/open
        # semantics and cannot safely discover Windows daemon Home/Workspace
        # paths. Do not fall back to host IO across that boundary; host-owned
        # Solution snapshots and persisted Role fallbacks remain available.
        config = InstructionDiscoveryConfig(
            host_file_system=host_fs,
            home_file_system=None,
            workspace_file_system=host_fs,
            solution_root=solution_root,
            role_root=role_root,
            solution_visible_root=solution_visible_root,
        )
    else:
        workspace_root = _expand_runtime_home(workspace_root_text, runtime_home)
        workspace_cwd = _expand_runtime_home(workspace_cwd_text, runtime_home)
        runtime_fs = RuntimeInstructionFileSystem(runtime)
        config = InstructionDiscoveryConfig(
            host_file_system=host_fs,
            home_file_system=runtime_fs,
            workspace_file_system=runtime_fs,
            home_root=Path(runtime_home) if runtime_home else None,
            solution_root=solution_root,
            role_root=role_root,
            workspace_root=Path(workspace_root),
            workspace_cwd=Path(workspace_cwd),
            home_visible_root=runtime_home,
            solution_visible_root=solution_visible_root,
            workspace_visible_root=workspace_root,
        )

    inline: list[InlineInstructionSource] = []
    if isinstance(setup, dict):
        prompt_source = setup.get("prompt_source")
        if isinstance(prompt_source, str) and prompt_source.strip():
            role_id = setup_role_id or "default"
            inline.append(
                InlineInstructionSource(
                    source_path=f"session-setup:{session_id}:{role_id}:AGENTS.md.j2",
                    agent_visible_path=(
                        f"{solution_visible_root.rstrip('/')}/roles/"
                        f"{role_id}/AGENTS.md.j2"
                    ),
                    scope="solution-role",
                    content=prompt_source,
                    is_template=True,
                )
            )
    return config, tuple(inline)


def _read_available_session_instruction_inputs(
    session_id: str,
    session_manager: Any,
) -> tuple[str | None, Path | None, dict[str, Any] | None]:
    workspace_display_path = getattr(session_manager, "workspace_display_path", None)
    blade_meta_dir = getattr(session_manager, "blade_meta_dir", None)
    read_setup = getattr(session_manager, "read_session_setup_snapshot", None)
    workspace_path = (
        str(workspace_display_path(session_id))
        if callable(workspace_display_path)
        else None
    )
    meta_dir = Path(blade_meta_dir(session_id)) if callable(blade_meta_dir) else None
    setup = read_setup(session_id) if callable(read_setup) else None
    return workspace_path, meta_dir, setup if isinstance(setup, dict) else None


def _expand_runtime_home(path: str, runtime_home: str) -> str:
    if path == "$HOME":
        return runtime_home
    if path.startswith("$HOME/"):
        return f"{runtime_home.rstrip('/')}/{path.removeprefix('$HOME/')}"
    return path


async def render_agent_instructions_context(
    context: AssembleContext,
) -> Present | Absent | Unavailable:
    from blade_agent.host.prompting.types import (
        Absent,
        ContextSource,
        ContextValue,
        Present,
        Unavailable,
    )
    from blade_agent.host.solutions.prompt_contribution import (
        render_solution_instruction_body,
    )

    inline_sources = list(context.instruction_inline_sources)

    if context.instruction_config is None:
        read_result = InstructionReadResult(documents=(), diagnostics=())
        discovery_errors: tuple[str, ...] = ()
    else:
        config = context.instruction_config
        runtime_fs = config.workspace_file_system
        if (
            isinstance(runtime_fs, RuntimeInstructionFileSystem)
            and (config.home_file_system is runtime_fs or config.home_root is None)
        ):
            try:
                runtime_read, runtime_errors = await runtime_fs.batch_discover_and_read(
                    home_root=config.home_root,
                    home_visible_root=config.home_visible_root,
                    workspace_root=config.workspace_root,
                    workspace_cwd=config.workspace_cwd,
                    workspace_visible_root=config.workspace_visible_root,
                    project_root_markers=PROJECT_ROOT_MARKERS,
                    candidate_names=INSTRUCTION_CANDIDATE_NAMES,
                    max_file_bytes=MAX_INSTRUCTION_FILE_BYTES,
                    max_total_bytes=MAX_AGENT_INSTRUCTIONS_BYTES,
                )
                host_config = replace(
                    config,
                    home_root=None,
                    workspace_root=None,
                    workspace_cwd=None,
                    home_file_system=None,
                    workspace_file_system=config.host_file_system,
                )
                host_discovered = discover_instruction_files(host_config)
                host_read = read_instruction_files(host_discovered.candidates)
            except Exception:
                return Unavailable(error_code="agent-instructions-discovery-failed")
            discovery_errors = (*runtime_errors, *host_discovered.errors)
            read_result = _merge_read_results(runtime_read, host_read)
        else:
            try:
                discovered = discover_instruction_files(config)
            except Exception:
                return Unavailable(error_code="agent-instructions-discovery-failed")
            discovery_errors = discovered.errors
            try:
                read_result = read_instruction_files(discovered.candidates)
            except Exception:
                return Unavailable(error_code="agent-instructions-read-failed")

    read_result = _without_empty_documents(
        _render_templates_once(_without_empty_documents(read_result))
    )
    if discovery_errors:
        return Unavailable(error_code="agent-instructions-read-failed")
    primary_scopes = {document.scope for document in read_result.documents}
    solution = context.solution
    role_id = context.biz_role_id or "default"
    role = (
        next(
            (item for item in solution.roles if item.id == role_id),
            None,
        )
        if solution is not None
        else None
    )
    has_distinct_role_template = bool(
        role is not None
        and role.compiled_template is not None
        and role.compiled_template.name != solution.compiled_template.name
    )

    if (
        "solution-role" not in primary_scopes
        and not any(item.scope == "solution-role" for item in inline_sources)
        and ("solution" not in primary_scopes or has_distinct_role_template)
    ):
        try:
            solution_body = render_solution_instruction_body(context)
        except Exception:
            return Unavailable(error_code="agent-instructions-render-failed")
        if solution_body.strip():
            inline_sources.append(
                InlineInstructionSource(
                    source_path=f"solution:{context.solution.id if context.solution else ''}:{role_id}",
                    agent_visible_path=(
                        f"/runtime/solution/roles/{role_id}/AGENTS.md.j2"
                    ),
                    scope="solution-role",
                    content=solution_body,
                )
            )

    selected_fallbacks = [
        item for item in inline_sources if item.scope not in primary_scopes
    ]
    fallback_diagnostic_start = len(read_result.diagnostics)
    combined = _without_empty_documents(
        _render_templates_once(
            _merge_inline_sources(read_result, selected_fallbacks)
        )
    )
    fallback_scopes = {
        item.scope
        for item in combined.diagnostics[fallback_diagnostic_start:]
        if item.adopted
    }
    failure_code = _uncovered_transient_failure(
        combined.diagnostics,
        fallback_diagnostic_start=fallback_diagnostic_start,
        fallback_scopes=fallback_scopes,
    )
    if failure_code is not None:
        return Unavailable(error_code=failure_code)
    if not combined.documents:
        return Absent()

    try:
        rendered = render_agent_instructions(combined)
    except Exception:
        return Unavailable(error_code="agent-instructions-render-failed")
    if not rendered.content:
        return Absent()
    return Present(
        ContextValue(
            content=rendered.content,
            source=ContextSource(
                kind="agent-instructions",
                form="instructions",
                key="baseline",
            ),
            display={
                "title": "项目说明",
                "sources": [
                    _display_source(item) for item in rendered.diagnostics
                ],
            },
        )
    )


def _render_templates_once(
    read_result: InstructionReadResult,
) -> InstructionReadResult:
    diagnostics = list(read_result.diagnostics)
    documents: list[InstructionDocument] = []
    for document in read_result.documents:
        if not document.is_template:
            documents.append(document)
            continue
        try:
            content = render_instruction_document(document)
        except Exception:
            diagnostics[document.diagnostic_index] = replace(
                diagnostics[document.diagnostic_index],
                adopted=False,
                rejection_reason="template-render-failed",
            )
            continue
        documents.append(replace(document, content=content, is_template=False))
    return InstructionReadResult(tuple(documents), tuple(diagnostics))


def _uncovered_transient_failure(
    diagnostics: tuple[InstructionDiagnostic, ...],
    *,
    fallback_diagnostic_start: int,
    fallback_scopes: set[str],
) -> str | None:
    for index, diagnostic in enumerate(diagnostics):
        category = rejection_category(diagnostic.rejection_reason)
        if category not in TRANSIENT_FAILURE_CATEGORIES:
            continue
        if (
            index < fallback_diagnostic_start
            and diagnostic.scope in fallback_scopes
        ):
            continue
        return (
            "agent-instructions-render-failed"
            if category == "template-render-failed"
            else "agent-instructions-read-failed"
        )
    return None


def _display_source(diagnostic: InstructionDiagnostic) -> dict[str, object]:
    return {
        "agent_visible_path": diagnostic.agent_visible_path,
        "scope": diagnostic.scope,
        "adopted": diagnostic.adopted,
        "rejection_reason": rejection_category(diagnostic.rejection_reason),
        "truncated": diagnostic.truncated,
    }


def _merge_inline_sources(
    read_result: InstructionReadResult,
    inline_sources: list[InlineInstructionSource],
) -> InstructionReadResult:
    diagnostics = list(read_result.diagnostics)
    documents = list(read_result.documents)
    for source in inline_sources:
        diagnostic_index = len(diagnostics)
        diagnostics.append(
            InstructionDiagnostic(
                discovered_path=source.source_path,
                resolved_target=source.source_path,
                agent_visible_path=source.agent_visible_path,
                scope=source.scope,
                adopted=True,
                rejection_reason=None,
                truncated=False,
            )
        )
        documents.append(
            InstructionDocument(
                discovered_path=Path(source.source_path),
                resolved_target=Path(source.source_path),
                agent_visible_path=source.agent_visible_path,
                scope=source.scope,
                content=source.content,
                is_template=source.is_template,
                template_context=dict(source.template_context),
                diagnostic_index=diagnostic_index,
            )
        )
    documents.sort(key=lambda item: _SCOPE_ORDER[item.scope])
    return InstructionReadResult(tuple(documents), tuple(diagnostics))


def _merge_read_results(
    first: InstructionReadResult,
    second: InstructionReadResult,
) -> InstructionReadResult:
    diagnostics = [*first.diagnostics, *second.diagnostics]
    offset = len(first.diagnostics)
    documents = [
        *first.documents,
        *(
            replace(document, diagnostic_index=document.diagnostic_index + offset)
            for document in second.documents
        ),
    ]
    return InstructionReadResult(tuple(documents), tuple(diagnostics))


def _without_empty_documents(
    read_result: InstructionReadResult,
) -> InstructionReadResult:
    diagnostics = list(read_result.diagnostics)
    documents: list[InstructionDocument] = []
    for document in read_result.documents:
        if document.content.strip():
            documents.append(document)
            continue
        diagnostics[document.diagnostic_index] = replace(
            diagnostics[document.diagnostic_index],
            adopted=False,
        )
    return InstructionReadResult(tuple(documents), tuple(diagnostics))


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="agent-instructions",
        order=100,
        render=render_agent_instructions_context,
    )
