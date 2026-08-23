"""Codex-CLI-style discovery of applicable instruction files."""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
from typing import Any, Mapping, cast

from .types import (
    InstructionCandidate,
    InstructionDiscoveryConfig,
    InstructionDiscoveryResult,
    InstructionFileSystem,
    InstructionScope,
)

INSTRUCTION_CANDIDATE_NAMES = (
    "AGENTS.override.md",
    "AGENTS.md",
    "CLAUDE.md",
)
SOLUTION_TEMPLATE_NAME = "AGENTS.md.j2"
PROJECT_ROOT_MARKERS = (".git",)


def discover_instruction_files(
    config: InstructionDiscoveryConfig,
) -> InstructionDiscoveryResult:
    candidates: list[InstructionCandidate] = []
    errors: list[str] = []

    if config.home_root is not None:
        home_root = _absolute(config.home_root)
        home_file_system = cast(
            InstructionFileSystem,
            config.home_file_system or config.host_file_system,
        )
        selected = _select_one(
            home_root / ".agents",
            home_file_system,  # type: ignore[arg-type]
            INSTRUCTION_CANDIDATE_NAMES,
        )
        if selected is not None:
            candidates.append(
                _candidate(
                    selected,
                    scope="home",
                    authorized_root=home_root,
                    agent_visible_root=config.home_visible_root,
                    file_system=home_file_system,
                )
            )

    if config.solution_root is not None:
        solution_root = _absolute(config.solution_root)
        top_template = solution_root / SOLUTION_TEMPLATE_NAME
        if config.host_file_system.lexists(top_template):
            candidates.append(
                _candidate(
                    top_template,
                    scope="solution",
                    authorized_root=solution_root,
                    agent_visible_root=config.solution_visible_root,
                    file_system=config.host_file_system,
                    is_template=True,
                    template_context=config.solution_template_context,
                )
            )
        if config.role_root is not None:
            role_root = _absolute(config.role_root)
            if not role_root.is_relative_to(solution_root):
                errors.append(
                    f"role root is outside solution snapshot: {role_root}"
                )
            else:
                role_template = role_root / SOLUTION_TEMPLATE_NAME
                if config.host_file_system.lexists(role_template):
                    candidates.append(
                        _candidate(
                            role_template,
                            scope="solution-role",
                            authorized_root=solution_root,
                            agent_visible_root=config.solution_visible_root,
                            file_system=config.host_file_system,
                            is_template=True,
                            template_context=config.role_template_context,
                        )
                    )

    if config.workspace_root is not None and config.workspace_cwd is not None:
        workspace_root = _absolute(config.workspace_root)
        workspace_cwd = _absolute(config.workspace_cwd)
        if not workspace_cwd.is_relative_to(workspace_root):
            errors.append(
                f"workspace cwd is outside authorized root: {workspace_cwd}"
            )
        else:
            for directory in _workspace_directories(
                workspace_root,
                workspace_cwd,
                cast(InstructionFileSystem, config.workspace_file_system),
            ):
                selected = _select_one(
                    directory,
                    cast(InstructionFileSystem, config.workspace_file_system),
                    INSTRUCTION_CANDIDATE_NAMES,
                )
                if selected is not None:
                    candidates.append(
                        _candidate(
                            selected,
                            scope="workspace",
                            authorized_root=workspace_root,
                            agent_visible_root=config.workspace_visible_root,
                            file_system=cast(
                                InstructionFileSystem,
                                config.workspace_file_system,
                            ),
                        )
                    )

    return InstructionDiscoveryResult(
        candidates=tuple(candidates),
        errors=tuple(errors),
    )


def _workspace_directories(
    workspace_root: Path,
    cwd: Path,
    file_system: InstructionFileSystem,
) -> tuple[Path, ...]:
    current = cwd
    project_root: Path | None = None
    while True:
        if any(file_system.lexists(current / marker) for marker in PROJECT_ROOT_MARKERS):
            project_root = current
            break
        if current == workspace_root:
            break
        current = current.parent

    if project_root is None:
        project_root = workspace_root

    relative = cwd.relative_to(project_root)
    directories = [project_root]
    current = project_root
    for part in relative.parts:
        current = current / part
        directories.append(current)
    return tuple(directories)


def _select_one(
    directory: Path,
    file_system: InstructionFileSystem,
    names: tuple[str, ...],
) -> Path | None:
    for name in names:
        candidate = directory / name
        if file_system.lexists(candidate):
            return candidate
    return None


def _candidate(
    discovered_path: Path,
    *,
    scope: InstructionScope,
    authorized_root: Path,
    agent_visible_root: str,
    file_system: InstructionFileSystem,
    is_template: bool = False,
    template_context: Mapping[str, Any] | None = None,
) -> InstructionCandidate:
    relative = discovered_path.relative_to(authorized_root)
    visible = PurePosixPath(agent_visible_root) / PurePosixPath(relative.as_posix())
    return InstructionCandidate(
        discovered_path=discovered_path,
        agent_visible_path=visible.as_posix(),
        scope=scope,
        authorized_root=authorized_root,
        file_system=file_system,
        is_template=is_template,
        template_context=dict(template_context or {}),
    )


def _absolute(path: Path) -> Path:
    return Path(os.path.abspath(os.fspath(path)))
