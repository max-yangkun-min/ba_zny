"""agent-instructions Context contribution."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from pathlib import Path, PureWindowsPath
import asyncio
import logging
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
    render_instruction_blocks,
    render_instruction_document,
    wrap_instruction_blocks,
)
from .types import (
    InlineInstructionSource,
    InstructionBlock,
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
        ContextLoadContext,
        Present,
        Unavailable,
    )

_SCOPE_ORDER = {
    "home": 0,
    "solution": 1,
    "solution-role": 2,
    "workspace": 3,
}
# 按变化速度分组：Solution 与角色说明在会话建立时定下（中变化），
# 用户的 home 与项目内说明随时可能被改写（快变化）。
_SCOPE_GROUPS: dict[str, tuple[str, ...]] = {
    "solution": ("solution", "solution-role"),
    "home": ("home",),
    "workspace": ("workspace",),
}
_GROUP_OF_SCOPE = {
    scope: group for group, scopes in _SCOPE_GROUPS.items() for scope in scopes
}
_GROUP_TITLES = {
    "solution": "方案说明",
    "home": "全局说明",
    "workspace": "项目说明",
}
_SHARED_BLOCKS_KEY = "agent-instructions:blocks"
logger = logging.getLogger(__name__)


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
    runtime_state_display = getattr(session_manager, "runtime_state_display_path", None)
    solution_visible_root = (
        str(runtime_state_display(session_id) / "solution")
        if callable(runtime_state_display)
        else "/runtime/solution"
    )
    snapshot = blade_meta_dir / "session-solution" if blade_meta_dir else None
    solution_root = snapshot if snapshot is not None and snapshot.is_dir() else None
    setup_role_id = (
        str(setup.get("biz_role_id") or "default") if isinstance(setup, dict) else None
    )
    role_root = (
        solution_root / "roles" / setup_role_id
        if solution_root is not None and setup_role_id is not None
        else None
    )
    host_fs = LocalInstructionFileSystem()
    provider = getattr(getattr(runtime, "sandbox", None), "provider", None)
    shared_home = getattr(provider, "_user_home_host_path", None)
    cold_sandbox = callable(getattr(provider, "cold_agents_md", None))
    if cold_sandbox:
        local_sandbox = not getattr(provider, "remote_filesystem", False)
        if local_sandbox and shared_home is None and not getattr(provider, "_is_persistent", True):
            shared_home = provider.root / ".root"
        shared_roots = [(runtime_home, Path(shared_home))] if shared_home is not None else []
        if (
            local_sandbox
            and getattr(provider, "_user_home_host_path", None) is None
            and getattr(provider, "CONTAINER_SESSION_DIR", "")
        ):
            shared_roots.insert(0, (str(Path(provider.CONTAINER_SESSION_DIR).parent), provider.root.parent))
        # Only the server-owned shared HOME maps to host files. Container-only
        # directories never turn into arbitrary host paths or start a sandbox.
        def shared_path(value: str) -> Path | None:
            expanded = _expand_runtime_home(value, runtime_home)
            for visible, source in shared_roots:
                try:
                    relative = Path(expanded).relative_to(visible)
                except ValueError:
                    continue
                if ".." in relative.parts:
                    return None
                return source / relative
            return None

        config = InstructionDiscoveryConfig(
            host_file_system=host_fs,
            home_file_system=host_fs,
            workspace_file_system=host_fs,
            home_root=Path(shared_home) if shared_home is not None else None,
            solution_root=solution_root,
            role_root=role_root,
            workspace_root=shared_path(workspace_root_text),
            workspace_cwd=shared_path(workspace_cwd_text),
            home_visible_root=runtime_home,
            solution_visible_root=solution_visible_root,
            workspace_visible_root=_expand_runtime_home(workspace_root_text, runtime_home),
        )
    elif PureWindowsPath(workspace_root_text).drive or not callable(
        getattr(runtime, "run_command", None)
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
    for alias in ("$HOME", "${HOME}", "~"):
        if path == alias:
            return runtime_home
        if path.startswith(f"{alias}/"):
            return f"{runtime_home.rstrip('/')}/{path.removeprefix(alias + '/')}"
    return path


@dataclass(frozen=True, slots=True)
class _LoadedInstructions:
    """One assembly's instruction pipeline result, shared by the three atoms."""

    blocks: tuple[InstructionBlock, ...] = ()
    diagnostics: tuple[Any, ...] = ()
    # Discovery failures belong to their source scopes; shared_error is reserved
    # for failures of the final rendering shared by all instruction atoms.
    shared_error: str | None = None
    # 单份文件读失败或模板渲染失败可以按 scope 归因，只影响所属的那个原子。
    scope_errors: dict[str, str] = field(default_factory=dict)


async def _load_instructions(context: AssembleContext) -> _LoadedInstructions:
    from blade_agent.host.solutions.prompt_contribution import (
        render_solution_instruction_body,
    )

    inline_sources = list(context.instruction_inline_sources)

    discovery_failures: dict[str, str] = {}
    if context.instruction_config is None:
        read_result = InstructionReadResult(documents=(), diagnostics=())
    else:
        config = context.instruction_config
        host_config = replace(
            config, home_root=None, workspace_root=None, workspace_cwd=None,
            home_file_system=None, workspace_file_system=config.host_file_system,
        )
        external_config = replace(config, solution_root=None, role_root=None)
        host_result, external_result = await asyncio.gather(
            _read_instruction_source(host_config, context, ("solution", "solution-role")),
            _read_instruction_source(external_config, context, ("home", "workspace")),
        )
        read_result = _merge_read_results(external_result[0], host_result[0])
        discovery_failures = {**host_result[1], **external_result[1]}

    read_result = _without_empty_documents(
        _render_templates_once(_without_empty_documents(read_result))
    )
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

    role_render_errors: dict[str, str] = {}
    if (
        "solution-role" not in primary_scopes
        and not any(item.scope == "solution-role" for item in inline_sources)
        and ("solution" not in primary_scopes or has_distinct_role_template)
    ):
        try:
            solution_body = render_solution_instruction_body(context)
        except Exception:
            # 角色模板渲染失败只影响方案说明。提前 return 会把已经读好的 home 和
            # workspace 文档一起丢掉，它们的原子会看到空内容返回 Absent，
            # 于是用户的全局说明和项目说明被标成 removed——反而比不修更糟。
            role_render_errors["solution-role"] = "agent-instructions-render-failed"
            solution_body = ""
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
        _render_templates_once(_merge_inline_sources(read_result, selected_fallbacks))
    )
    fallback_scopes = {
        item.scope
        for item in combined.diagnostics[fallback_diagnostic_start:]
        if item.adopted
    }
    scope_errors = {
        **discovery_failures,
        **role_render_errors,
        **_transient_failures_by_scope(
            combined.diagnostics,
            fallback_diagnostic_start=fallback_diagnostic_start,
            fallback_scopes=fallback_scopes,
        ),
    }
    if not combined.documents:
        return _LoadedInstructions(
            diagnostics=combined.diagnostics,
            scope_errors=scope_errors,
        )

    try:
        blocks, diagnostics = render_instruction_blocks(combined)
    except Exception:
        return _LoadedInstructions(shared_error="agent-instructions-render-failed")
    return _LoadedInstructions(
        blocks=blocks,
        diagnostics=diagnostics,
        scope_errors=scope_errors,
    )


async def _read_instruction_source(
    config: InstructionDiscoveryConfig,
    context: AssembleContext,
    scopes: tuple[str, ...],
) -> tuple[InstructionReadResult, dict[str, str]]:
    """Keep external discovery errors from discarding host-owned role files."""
    runtime_fs = config.workspace_file_system
    runtime_batch = isinstance(runtime_fs, RuntimeInstructionFileSystem) and (
        config.home_file_system is runtime_fs or config.home_root is None
    )
    try:
        if runtime_batch:
            result, errors = await runtime_fs.batch_discover_and_read(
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
        else:
            def read_files():
                discovered = discover_instruction_files(config)
                return read_instruction_files(discovered.candidates), discovered.errors

            result, errors = await asyncio.to_thread(read_files)
    except Exception:
        logger.exception(
            "instruction source read failed (session=%s loop=%s scopes=%s)",
            context.session_id, context.loop_name, scopes,
        )
        code = "agent-instructions-discovery-failed" if runtime_batch else "agent-instructions-read-failed"
        return InstructionReadResult((), ()), {scope: code for scope in scopes}
    if errors:
        logger.warning(
            "instruction discovery errors (session=%s loop=%s scopes=%s): %s",
            context.session_id, context.loop_name, scopes, errors,
        )
        return result, {scope: "agent-instructions-read-failed" for scope in scopes}
    return result, {}


async def _shared_instructions(context: AssembleContext) -> _LoadedInstructions:
    """Share discovery and one rendering budget across all instruction atoms."""
    task = context.shared.get(_SHARED_BLOCKS_KEY)
    if task is None:
        task = asyncio.ensure_future(_load_instructions(context))
        context.shared[_SHARED_BLOCKS_KEY] = task
    return await task


async def _render_instruction_group(
    context: AssembleContext,
    group: str,
) -> Present | Absent | Unavailable:
    from blade_agent.host.prompting.types import (
        Absent,
        ContextSource,
        ContextValue,
        Present,
        Unavailable,
    )

    loaded = await _shared_instructions(context)
    if loaded.shared_error is not None:
        logger.warning(
            "instruction group failed (session=%s loop=%s group=%s error=%s)",
            context.session_id, context.loop_name, group, loaded.shared_error,
        )
        return Unavailable(error_code=loaded.shared_error)
    scopes = _SCOPE_GROUPS[group]
    for scope in scopes:
        error_code = loaded.scope_errors.get(scope)
        if error_code is not None:
            logger.warning(
                "instruction source failed (session=%s loop=%s scope=%s error=%s)",
                context.session_id, context.loop_name, scope, error_code,
            )
            return Unavailable(error_code=error_code)

    blocks = [block for block in loaded.blocks if block.scope in scopes]
    # 诊断按 scope 全量带上，包括没被采纳的——UI 靠它显示哪个文件被拒绝、为什么。
    sources = [
        _display_source(item) for item in loaded.diagnostics if item.scope in scopes
    ]
    content = wrap_instruction_blocks(blocks)
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="agent-instructions",
                form="instructions",
                # 旧 workspace key 曾混入项目指令。新 key 让纯工作区快照拥有
                # 独立身份；旁边的迁移 contribution 负责有条件撤回旧快照。
                key="workspace-files" if group == "workspace" else group,
            ),
            display={
                "title": _GROUP_TITLES[group],
                "sources": sources,
            },
        )
    )


async def render_solution_instructions_context(
    context: AssembleContext,
) -> Present | Absent | Unavailable:
    return await _render_instruction_group(context, "solution")


async def render_home_instructions_context(
    context: AssembleContext,
) -> Present | Absent | Unavailable:
    return await _render_instruction_group(context, "home")


async def render_workspace_instructions_context(
    context: AssembleContext,
) -> Present | Absent | Unavailable:
    return await _render_instruction_group(context, "workspace")


async def render_legacy_workspace_instructions_context(
    context: AssembleContext,
) -> Absent | Unavailable:
    """Retire the old mixed snapshot only after workspace discovery succeeds."""
    from blade_agent.host.prompting.types import Absent, Unavailable

    loaded = await _shared_instructions(context)
    error_code = loaded.shared_error or loaded.scope_errors.get("workspace")
    if error_code is not None:
        return Unavailable(error_code=error_code)
    return Absent()


async def load_chat_group_instructions_context(
    context: ContextLoadContext,
) -> Present | Absent | Unavailable:
    fetcher = context.services.group_instruction
    if fetcher is None:
        return _chat_group_instructions_result(None)
    try:
        group_instruction = await fetcher(context)
    except Exception:
        from blade_agent.host.prompting.types import Unavailable

        return Unavailable(error_code="chat-group-instructions-read-failed")
    return _chat_group_instructions_result(group_instruction)


def _chat_group_instructions_result(
    group_instruction: tuple[str, str] | None,
) -> Present | Absent:
    from blade_agent.host.prompting.types import (
        Absent,
        ContextSource,
        ContextValue,
        Present,
    )

    if group_instruction is None:
        return Absent()
    group_id, instructions = group_instruction
    if not instructions.strip():
        return Absent()
    content = wrap_instruction_blocks(
        (
            InstructionBlock(
                scope="workspace",
                diagnostic_index=0,
                body=(
                    '  <instruction_file scope="workspace" path="分组指令">\n'
                    f"{instructions}\n"
                    "  </instruction_file>\n"
                ),
            ),
        )
    )
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="agent-instructions",
                form="instructions",
                key="chat-group",
                data={"group_id": group_id},
            ),
            display={
                "title": "分组指令",
                "sources": [
                    {
                        "agent_visible_path": "分组指令",
                        "scope": "workspace",
                        "adopted": True,
                        "truncated": False,
                    }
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


def _transient_failures_by_scope(
    diagnostics: tuple[InstructionDiagnostic, ...],
    *,
    fallback_diagnostic_start: int,
    fallback_scopes: set[str],
) -> dict[str, str]:
    """Map each scope with an uncovered transient failure to its error code.

    Attribution is per scope so one unreadable file only takes down the atom it
    belongs to; before the split any of these failed the whole block.
    """
    failures: dict[str, str] = {}
    for index, diagnostic in enumerate(diagnostics):
        category = rejection_category(diagnostic.rejection_reason)
        if category not in TRANSIENT_FAILURE_CATEGORIES:
            continue
        if index < fallback_diagnostic_start and diagnostic.scope in fallback_scopes:
            continue
        failures.setdefault(
            diagnostic.scope,
            "agent-instructions-render-failed"
            if category == "template-render-failed"
            else "agent-instructions-read-failed",
        )
    return failures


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
    # Solution 说明在会话建立时定下（中变化）；用户的 home 与项目说明
    # 随时可能被改写（快变化），所以分处两个号段。
    registry.context(
        name="agent-instructions-solution",
        order=350,
        render=render_solution_instructions_context,
    )
    registry.context(
        name="agent-instructions-home",
        order=510,
        render=render_home_instructions_context,
    )
    registry.context(
        name="agent-instructions-workspace",
        order=519,
        render=render_legacy_workspace_instructions_context,
    )
    registry.context(
        name="agent-instructions-workspace-files",
        order=520,
        render=render_workspace_instructions_context,
    )
    registry.context(
        name="agent-instructions-chat-group",
        order=525,
        load=load_chat_group_instructions_context,
    )
