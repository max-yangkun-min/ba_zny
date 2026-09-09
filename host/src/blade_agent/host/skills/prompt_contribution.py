"""Skill-owned System Section contribution."""

from __future__ import annotations

import json
import logging
import shlex
from collections.abc import Sequence
from html import escape
from pathlib import Path, PurePosixPath, PureWindowsPath

from blade_agent.host.paths import to_display_cwd
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembleContext,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)
from blade_agent.host.skills.mcp_runtime import native_mcp2cli_command
from blade_agent.host.skills.registry import SkillMeta

logger = logging.getLogger(__name__)


def build_skills_prompt(
    skills: Sequence[SkillMeta],
    *,
    user_workspace: Path | None = None,
    session_skill_root: Path | None = None,
    session_skill_display_root: str | PurePosixPath | None = None,
    path_namespace: str = "sandbox",
) -> str:
    if not skills:
        return ""
    workspace_root = user_workspace.resolve() if user_workspace is not None else None
    skill_root = (
        session_skill_root.resolve() if session_skill_root is not None else None
    )
    display_root_text = str(session_skill_display_root or "")
    skill_display_root = None
    if display_root_text:
        skill_display_root = (
            PureWindowsPath(display_root_text)
            if PureWindowsPath(display_root_text).drive or "\\" in display_root_text
            else PurePosixPath(display_root_text)
        )
    lines = [
        "<available_skills>",
        "These Skills are already local. Read the path directly; do not search or load them with Blade CLI.",
    ]
    for skill in skills:
        skill_id = escape(skill.skill_id, quote=True)
        description = escape(str(skill.description or ""), quote=False)
        path_attr = ""
        tool_attr = ""
        sandbox_md_path: PurePosixPath | None = None
        raw_md_path = str(skill.md_path or "").strip()
        if getattr(skill, "source_kind", "host") == "container" and raw_md_path:
            path_attr = f' path="{escape(raw_md_path, quote=True)}"'
        elif raw_md_path:
            raw_path = Path(raw_md_path)
            if (
                skill_root is not None
                and skill_display_root is not None
                and raw_path.is_absolute()
            ):
                try:
                    rel_path = raw_path.resolve().relative_to(skill_root)
                except (OSError, RuntimeError, ValueError):
                    pass
                else:
                    sandbox_path = skill_display_root / PurePosixPath(
                        rel_path.as_posix()
                    )
                    sandbox_md_path = sandbox_path
                    path_attr = f' path="{escape(str(sandbox_path), quote=True)}"'
            if (
                not path_attr
                and workspace_root is not None
                and raw_path.is_absolute()
            ):
                try:
                    rel_path = raw_path.resolve().relative_to(workspace_root)
                except (OSError, RuntimeError, ValueError):
                    pass
                else:
                    sandbox_path = PurePosixPath(
                        to_display_cwd(workspace_root)
                    ) / PurePosixPath(rel_path.as_posix())
                    sandbox_md_path = sandbox_path
                    path_attr = f' path="{escape(str(sandbox_path), quote=True)}"'
            skill_dir = raw_path.parent
            manifest_path = skill_dir / "mcp.json"
            if (
                path_namespace == "sandbox"
                and manifest_path.is_file()
                and sandbox_md_path is not None
                and workspace_root is not None
            ):
                try:
                    command = native_mcp2cli_command(
                        manifest_path,
                        skill_dir=str(sandbox_md_path.parent),
                        session_dir=str(PurePosixPath(to_display_cwd(workspace_root))),
                        plugin_scope=not getattr(skill, "local", True),
                    )
                except (OSError, ValueError, json.JSONDecodeError) as exc:
                    logger.warning(
                        "Ignore invalid local Skill MCP manifest %s: %s",
                        manifest_path,
                        exc,
                    )
                else:
                    tool_attr = f' tool_command="{escape(command, quote=True)}"'
            elif path_namespace == "sandbox" and (
                (skill_dir / "tools.py").is_file()
                or (skill_dir / "tools" / "__init__.py").is_file()
            ):
                command = shlex.join(
                    [
                        "mcp2cli",
                        "--mcp-stdio",
                        shlex.join(
                            ["blade", "mcp", "legacy", "--skill", skill.skill_id]
                        ),
                    ]
                )
                tool_attr = f' tool_command="{escape(command, quote=True)}"'
        lines.append(
            f'  <skill id="{skill_id}"{path_attr}{tool_attr}>{description}</skill>'
        )
    lines.append("</available_skills>")
    return "\n".join(lines)


def _render_catalog_text(context: AssembleContext) -> str:
    user_workspace = (
        context.workspace.host_path
        if context.workspace.validate_host_path
        else None
    )
    return build_skills_prompt(
        context.skills,
        user_workspace=user_workspace,
        session_skill_root=context.session_skill_root,
        session_skill_display_root=context.session_skill_display_root,
        path_namespace=context.workspace.path_namespace,
    )


def render_skill_catalog(
    context: AssembleContext,
) -> Present | Absent | Unavailable:
    try:
        content = _render_catalog_text(context)
    except Exception:
        logger.exception("failed to render skill catalog")
        return Unavailable(error_code="skill-catalog-render-failed")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="skill-catalog",
                form="catalog",
                key="available-skills",
            ),
            display={"title": "可用能力"},
        )
    )


def render_child_skill_layer(context: AssembleContext) -> str | None:
    return context.child_skill_layer if context.is_child_agent else None


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.section(
        name="child-agent:skill-layer",
        order=1700,
        render=render_child_skill_layer,
    )
    registry.context(
        name="skill-catalog",
        order=530,
        render=render_skill_catalog,
    )
