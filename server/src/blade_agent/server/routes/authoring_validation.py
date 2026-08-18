"""Validate authored Skill and Solution directories in a session workspace."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.host.skills import parse_skill_markdown
from blade_agent.host.skills.mcp_runtime import native_mcp2cli_command
from blade_agent.host.solutions import SolutionLoadError, SolutionNotFound, load_manifest
from blade_agent.host.tool_host._plan_skill_validators import validate_skill_md
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine

from .sessions_helpers import _get_owned_session
from .skill_data import _validate_publishable_skill_metadata
from .solution_name import (
    _load_solution_yaml,
    _validate_publishable_solution_metadata,
)


router = APIRouter(
    prefix="/api/sessions",
    tags=["authoring-validation"],
    include_in_schema=False,
)


class AuthoringValidateRequest(BaseModel):
    path: str


def _resolve_artifact_dir(
    *,
    engine: Any,
    session_id: str,
    user_id: str,
    raw_path: str,
    required_file: str,
) -> tuple[Path, Path, str]:
    _get_owned_session(engine, session_id, user_id)
    workspace = engine.get_session_sandbox(session_id).resolve()
    path = raw_path.strip()
    if not path:
        raise HTTPException(400, "path 不能为空")
    relative = Path(path)
    if relative.is_absolute():
        raise HTTPException(400, "path 必须是当前工作区内的相对路径")
    if ".." in relative.parts:
        raise HTTPException(400, "path 不能超出当前工作区")
    unresolved = workspace
    for part in relative.parts:
        unresolved /= part
        if unresolved.is_symlink():
            raise HTTPException(422, f"校验目录不允许符号链接：{path}")
    target = unresolved.resolve()
    try:
        normalized_path = target.relative_to(workspace).as_posix()
    except ValueError as exc:
        raise HTTPException(400, "path 不能超出当前工作区") from exc
    if not target.is_dir():
        raise HTTPException(400, f"目录不存在：{path}")
    if not (target / required_file).is_file():
        raise HTTPException(400, f"{path} 下缺少 {required_file}")
    _validate_tree_paths(workspace, target)
    return workspace, target, normalized_path


def _validate_tree_paths(workspace: Path, root: Path) -> None:
    for entry in root.rglob("*"):
        relative = entry.relative_to(workspace).as_posix()
        if entry.is_symlink():
            raise HTTPException(422, f"校验内容不允许符号链接：{relative}")
        try:
            entry.resolve(strict=True).relative_to(workspace)
        except (OSError, ValueError) as exc:
            raise HTTPException(422, f"校验内容超出当前工作区：{relative}") from exc


def _validate_skill_dir(
    skill_dir: Path,
    *,
    workspace: Path,
    required_workflow: str | None,
) -> str:
    skill_md = skill_dir / "SKILL.md"
    try:
        content = skill_md.read_text(encoding="utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(422, "SKILL.md 必须使用 UTF-8 编码") from exc

    metadata = parse_skill_markdown(skill_md)
    name = metadata.get("_parsed_name")
    description = metadata.get("description")
    if not isinstance(name, str) or not name.strip():
        raise HTTPException(422, "SKILL.md frontmatter 的 name 必须是非空字符串")
    if not isinstance(description, str) or not description.strip():
        raise HTTPException(
            422,
            "SKILL.md frontmatter 的 description 必须是非空字符串",
        )
    _validate_publishable_skill_metadata(metadata, content)

    if required_workflow is not None:
        _, error = validate_skill_md(
            content,
            workflow_titles=(required_workflow,),
        )
        if error is not None:
            raise HTTPException(422, error)

    mcp_manifest = skill_dir / "mcp.json"
    if mcp_manifest.is_file():
        try:
            native_mcp2cli_command(
                mcp_manifest,
                skill_dir=str(skill_dir),
                session_dir=str(workspace),
            )
        except (OSError, UnicodeError, ValueError) as exc:
            raise HTTPException(422, f"mcp.json 运行配置无效：{exc}") from exc
    return name.strip()


@router.post("/{session_id}/skill-validate")
def validate_skill(
    session_id: str,
    body: AuthoringValidateRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
    engine: Any = Depends(get_engine),
) -> dict[str, object]:
    workspace, skill_dir, normalized_path = _resolve_artifact_dir(
        engine=engine,
        session_id=session_id,
        user_id=auth_user.user_id,
        raw_path=body.path,
        required_file="SKILL.md",
    )
    name = _validate_skill_dir(
        skill_dir,
        workspace=workspace,
        required_workflow="执行流程" if skill_dir.name == "skill_data" else None,
    )
    return {
        "valid": True,
        "artifact_type": "skill",
        "name": name,
        "path": normalized_path,
    }


@router.post("/{session_id}/solution-validate")
def validate_solution(
    session_id: str,
    body: AuthoringValidateRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
    engine: Any = Depends(get_engine),
) -> dict[str, object]:
    workspace, solution_dir, normalized_path = _resolve_artifact_dir(
        engine=engine,
        session_id=session_id,
        user_id=auth_user.user_id,
        raw_path=body.path,
        required_file="solution.yaml",
    )
    raw = _load_solution_yaml(solution_dir)
    solution_id, _, _ = _validate_publishable_solution_metadata(raw)
    try:
        manifest = load_manifest(solution_dir)
        solution = engine.solution_registry.load_snapshot(
            manifest.id,
            solution_dir,
            skill_registry=engine.skill_registry,
            validate_imported_skills=True,
        )
    except (SolutionLoadError, SolutionNotFound) as exc:
        detail = str(exc).replace(str(solution_dir), normalized_path)
        raise HTTPException(422, detail) from exc

    skill_count = 0
    skills_dir = solution_dir / "skills"
    if skills_dir.is_dir():
        for skill_md in sorted(
            skills_dir.rglob("SKILL.md"),
            key=lambda item: item.relative_to(skills_dir).as_posix(),
        ):
            skill_dir = skill_md.parent
            if "_common" in skill_dir.relative_to(skills_dir).parts:
                continue
            _validate_skill_dir(
                skill_dir,
                workspace=workspace,
                required_workflow=(
                    "工作流程" if solution_dir.name == "solution_name" else None
                ),
            )
            skill_count += 1

    return {
        "valid": True,
        "artifact_type": "solution",
        "name": solution_id,
        "path": normalized_path,
        "role_count": len(solution.roles),
        "skill_count": skill_count,
    }
