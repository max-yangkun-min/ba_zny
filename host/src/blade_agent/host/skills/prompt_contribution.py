"""Skill-owned System Section contribution."""

from __future__ import annotations

import asyncio
from dataclasses import replace
import json
import logging
import shlex
from collections.abc import Mapping, Sequence
from html import escape
from pathlib import Path, PurePosixPath

from blade_agent.host.paths import to_display_cwd
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembleContext,
    ContextContribution,
    ContextLoadContext,
    ContextSource,
    ContextValue,
    Present,
    PriorContext,
    Unavailable,
)

from blade_agent.host.skills.mcp_runtime import native_mcp2cli_command
from blade_agent.host.skills.path_display import session_skill_display_path
from blade_agent.host.skills.registry import SkillMeta
from blade_agent.host.solutions.skill_snapshot import session_solution_prefill_paths

logger = logging.getLogger(__name__)

MAX_PREFILL_SKILL_CHARS = 20_000
MAX_PREFILL_TOTAL_CHARS = 60_000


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
    skill_root = session_skill_root.resolve() if session_skill_root is not None else None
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
            source_dir = getattr(skill, "source_dir", None)
            if path_namespace == "sandbox" and source_dir is not None:
                manifest = Path(source_dir) / "mcp.json"
                if manifest.is_file():
                    try:
                        command = native_mcp2cli_command(
                            manifest, skill_dir=str(PurePosixPath(raw_md_path).parent),
                        )
                    except (OSError, ValueError) as exc:
                        logger.warning("Invalid global Skill MCP %s: %s", manifest, exc)
                        tool_attr = f' mcp_error="{escape(str(exc), quote=True)}"'
                    else:
                        tool_attr = f' tool_command="{escape(command, quote=True)}"'
        elif raw_md_path:
            raw_path = Path(raw_md_path)
            runtime_path = session_skill_display_path(
                raw_md_path,
                session_skill_root=skill_root,
                session_skill_display_root=session_skill_display_root,
            )
            if runtime_path is not None:
                sandbox_md_path = PurePosixPath(runtime_path)
                path_attr = f' path="{escape(runtime_path, quote=True)}"'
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
                    )
                except (OSError, ValueError, json.JSONDecodeError) as exc:
                    tool_attr = f' mcp_error="{escape(str(exc), quote=True)}"'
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


async def load_skill_references(context: ContextLoadContext) -> Present | Absent:
    """Identify explicit mentions without deciding whether the user wants execution."""
    if not context.skill_refs or context.snapshot is None:
        return Absent()
    snapshot = context.snapshot
    aliases = {alias: skill for skill in snapshot.skills for alias in skill.aliases()}
    selected: list[SkillMeta] = []
    missing: list[str] = []
    seen: set[str] = set()
    for ref in context.skill_refs:
        skill_id = ref["id"]
        if skill_id in seen:
            continue
        seen.add(skill_id)
        skill = aliases.get(skill_id)
        if skill is None:
            missing.append(skill_id)
        else:
            selected.append(skill)
    # Reuse the exact catalog path rules, including existing runtime namespaces.
    # Catalog rendering can inspect manifests, so keep it off the event loop.
    catalog = ""
    if selected:
        try:
            # Finish before the assembler's 5s budget so failure still publishes
            # this message's identities rather than retaining a prior selection.
            catalog = await asyncio.wait_for(
                asyncio.to_thread(_render_catalog_text, replace(snapshot, skills=tuple(selected))),
                timeout=4,
            )
        except Exception:
            logger.warning("Referenced skill catalog could not be rendered", exc_info=True)
            catalog = "本轮引用的技能描述和路径暂时无法读取；不要使用先前引用的技能信息代替。"
    lines = ["用户消息中的以下 @引用对应技能，描述和路径来自本轮技能目录。"]
    for ref in context.skill_refs:
        lines.append(f"- @{ref['label']} → Skill ID: {ref['id']}")
    if catalog:
        lines.append(catalog)
    for skill_id in missing:
        lines.append(f"技能 {skill_id} 当前未加载，没有可确认的本地路径；如任务需要使用，可通过 blade hub skill use {shlex.quote(skill_id)} 加载，并根据反馈处理安装。")
    return Present(ContextValue(
        content="\n".join(lines),
        source=ContextSource(kind="skill-references", form="diff", key="message", data={"ids": sorted(seen)}),
        display={"title": "引用的技能"},
    ))


def render_child_skill_layer(context: AssembleContext) -> str | None:
    return context.child_skill_layer if context.is_child_agent else None


def skill_prefill_contributions(
    context: AssembleContext,
    *,
    prior: Mapping[str, PriorContext] | None = None,
) -> tuple[ContextContribution, ...]:
    """Build one traceable, once-only Context source per role-declared Skill."""
    requested: tuple[str, ...] = ()
    if context.solution is not None:
        try:
            role = context.solution.role(context.biz_role_id)
        except KeyError:
            pass
        else:
            requested = getattr(role, "prefill_skills", ())
    if context.is_child_agent and context.active_skill_id:
        active_aliases = {
            context.active_skill_id,
            *context.active_skill_aliases,
        }
        if not context.active_skill_aliases:
            for skill in context.skills:
                aliases = set(skill.aliases())
                if context.active_skill_id in aliases:
                    active_aliases.update(aliases)
                    break
        requested = tuple(
            skill_id for skill_id in requested if skill_id not in active_aliases
        )
    prefix = "skill-prefill/"
    prior_contexts = prior or {}
    removed = tuple(
        sorted(
            name.removeprefix(prefix)
            for name, previous in prior_contexts.items()
            if name.startswith(prefix)
            and name.removeprefix(prefix) not in requested
            and previous.model_visible
        )
    )
    contribution_ids = (*requested, *removed)
    if not contribution_ids:
        return ()

    state: dict[
        str,
        asyncio.Task[tuple[dict[str, str | ContextValue], dict[str, str]]] | None,
    ] = {"task": None}

    async def load_all(
        load_context: ContextLoadContext,
    ) -> tuple[dict[str, str | ContextValue], dict[str, str]]:
        def read() -> tuple[dict[str, str | ContextValue], dict[str, str]]:
            by_id: dict[str, SkillMeta] = {}
            pending_ids = set(requested)
            for skill in context.skills:
                aliases = pending_ids.intersection(skill.aliases())
                for alias in aliases:
                    by_id[alias] = skill
            contents: dict[str, str | ContextValue] = {}
            errors: dict[str, str] = {}
            total = 0
            for skill_id in requested:
                prior = load_context.prior.get(f"skill-prefill/{skill_id}")
                if prior is None or not prior.model_visible or prior.value is None:
                    continue
                value = prior.value.source.data.get("body_chars", 0)
                body_chars = value if isinstance(value, int) else 0
                total += body_chars
                contents[skill_id] = prior.value

            pending = tuple(skill_id for skill_id in requested if skill_id not in contents)
            snapshot_paths: dict[str, Path] = {}
            if (
                pending
                and context.session_skill_root is not None
                and context.solution is not None
            ):
                root = context.session_skill_root.resolve()
                for skill_id, relative_path in session_solution_prefill_paths(
                    context.solution, context.biz_role_id, pending
                ).items():
                    path = (root / relative_path / "SKILL.md").resolve()
                    try:
                        path.relative_to(root)
                    except ValueError:
                        continue
                    snapshot_paths[skill_id] = path
            for skill_id in pending:
                skill = by_id.get(skill_id)
                path = snapshot_paths.get(skill_id)
                if path is None and skill is not None and skill.source_kind == "host" and skill.md_path:
                    path = Path(skill.md_path)
                if path is None:
                    errors[skill_id] = "skill-prefill-unavailable"
                    continue
                try:
                    with path.open(encoding="utf-8") as skill_file:
                        content = skill_file.read(MAX_PREFILL_SKILL_CHARS + 1)
                except (OSError, UnicodeError):
                    errors[skill_id] = "skill-prefill-read-failed"
                    continue
                if len(content) > MAX_PREFILL_SKILL_CHARS:
                    errors[skill_id] = "skill-prefill-too-large"
                    continue
                if total + len(content) > MAX_PREFILL_TOTAL_CHARS:
                    errors[skill_id] = "skill-prefill-total-too-large"
                    continue
                total += len(content)
                contents[skill_id] = content
            return contents, errors

        return await asyncio.to_thread(read)

    def contribution(skill_id: str) -> ContextContribution:
        async def load(_load_context: ContextLoadContext):
            if skill_id not in requested:
                return Absent()
            task = state["task"]
            if task is None:
                task = asyncio.create_task(load_all(_load_context))
                state["task"] = task
            try:
                contents, errors = await asyncio.shield(task)
            except Exception:
                logger.exception("failed to prefill Solution Skills")
                return Unavailable(error_code="skill-prefill-read-failed")
            loaded = contents.get(skill_id)
            if loaded is None:
                return Unavailable(
                    error_code=errors.get(skill_id, "skill-prefill-unavailable")
                )
            if isinstance(loaded, ContextValue):
                return Present(loaded)
            content = loaded
            return Present(
                ContextValue(
                    content=(
                        f'<prefilled_skill id="{escape(skill_id, quote=True)}">\n'
                        "以下是该 Skill 的规则与参考资料；路径和工具用法仍以 "
                        "<available_skills> 中同 id 条目为准。\n\n"
                        f"{content}\n</prefilled_skill>"
                    ),
                    source=ContextSource(
                        kind="skill-prefill",
                        form="snapshot",
                        key=skill_id,
                        data={"body_chars": len(content)},
                    ),
                    display={"title": f"预加载能力：{skill_id}"},
                )
            )

        return ContextContribution(
            name=f"skill-prefill/{skill_id}",
            order=535,
            load=load,
            injection_policy="once",
            unavailable_retention="visible",
        )

    return tuple(contribution(skill_id) for skill_id in contribution_ids)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(name="skill-references", order=531, load=load_skill_references)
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
