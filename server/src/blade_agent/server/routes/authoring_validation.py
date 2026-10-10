"""Validate authored Skill and Solution directories in a session workspace."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.host.skills import parse_skill_markdown
from blade_agent.host.skills.mcp_runtime import native_mcp2cli_command
from blade_agent.host.solutions import SolutionLoadError, SolutionNotFound, load_manifest
from blade_agent.host.tool_host._plan_skill_validators import validate_skill_flow, validate_skill_md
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

    error = _flows_dir_error(skill_dir / "flows")
    if error is not None:
        raise HTTPException(422, error)

    mcp_manifest = skill_dir / "mcp.json"
    if mcp_manifest.is_file():
        try:
            native_mcp2cli_command(
                mcp_manifest,
                skill_dir=str(skill_dir),
            )
        except (OSError, UnicodeError, ValueError) as exc:
            raise HTTPException(422, f"mcp.json 运行配置无效：{exc}") from exc
    return name.strip()


def _read_flow(flow_file: Path) -> tuple[str | None, str | None]:
    """(内容, 错误)。读不出内容(超限/非 UTF-8)时内容为 None;读得出但不合法时两者都有。"""
    from blade_agent.host.resources.limits import LIMITS

    from blade_agent.host.resources.fetch import read_manifest_nofollow

    cap = LIMITS.flow_file_bytes
    # 沙盒可在检查之后把 skill_data / flows / 文件换成链接:逐级 O_NOFOLLOW 打开、有上限地读,
    # 与运行时 load_flow 同一条路
    raw = read_manifest_nofollow(flow_file, cap)
    if raw is None:
        return None, f"{flow_file.name} 不是普通文件、路径里有链接或超过 {cap // 1024} KiB"
    try:
        content = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None, f"{flow_file.name} 必须使用 UTF-8 编码"
    return content, validate_skill_flow(flow_file, content)[1]


_MAX_FLOW_FILES = 64


def _flows_dir_error(flows_dir: Path) -> str | None:
    """逐个校验 flows/ 下的流程文件。目录逐级 O_NOFOLLOW 打开、在同一个描述符上列目录和读文件:
    沙盒在预检之后把 flows 换成链接,也列不到宿主目录。flows_dir 须是规范路径。"""
    import errno
    import os
    import stat

    from blade_agent.host.resources.fetch import read_manifest_bytes
    from blade_agent.host.resources.limits import LIMITS

    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(flows_dir.anchor, flags)
    try:
        for part in flows_dir.parts[1:]:
            try:
                child = os.open(part, flags, dir_fd=fd)
            except OSError as exc:
                if exc.errno == errno.ENOENT:
                    return None  # 没有 flows/,不是流程技能
                if exc.errno in {errno.ELOOP, errno.ENOTDIR}:
                    return "flows 路径里不能有链接,flows 必须是目录"
                raise
            os.close(fd)
            fd = child
        names = sorted(os.listdir(fd))
        if len(names) > _MAX_FLOW_FILES:
            return f"flows 目录里最多 {_MAX_FLOW_FILES} 个文件"
        cap = LIMITS.flow_file_bytes
        for name in names:
            mode = os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode
            if stat.S_ISDIR(mode):
                continue
            raw = read_manifest_bytes(name, cap, dir_fd=fd) if stat.S_ISREG(mode) else None
            if raw is None:
                return f"{name} 不是普通文件、是链接或超过 {cap // 1024} KiB"
            try:
                content = raw.decode("utf-8")
            except UnicodeDecodeError:
                return f"{name} 必须使用 UTF-8 编码"
            error = validate_skill_flow(Path(name), content)[1]
            if error is not None:
                return error
        return None
    finally:
        os.close(fd)


@router.get("/{session_id}/skill-flow-check")
def check_skill_flow(
    session_id: str,
    name: str,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
    engine: Any = Depends(get_engine),
) -> dict[str, str | None]:
    """技能编辑器「可视化」用:skill_data/flows/<name>.yaml 的内容(有上限,不走通用文件读取)
    与按运行时规则的结论(不合法给原因)。文件不存在时两者都为 None。"""
    from blade_agent.host.resources.flow import FLOW_NAME_RE

    if not FLOW_NAME_RE.match(name):
        raise HTTPException(400, "流程名不合法")
    _get_owned_session(engine, session_id, auth_user.user_id)
    flow_file = engine.get_session_sandbox(session_id).resolve()
    for part in ("skill_data", "flows", f"{name}.yaml"):
        flow_file /= part
        if flow_file.is_symlink():
            return {"error": "流程文件路径里不能有符号链接", "content": None}
    if not flow_file.is_file():
        return {"error": None, "content": None}
    content, error = _read_flow(flow_file)
    return {"error": error, "content": content}


class FlowCheckRequest(BaseModel):
    name: str
    content: str


@router.post("/{session_id}/skill-flow-check")
def check_skill_flow_content(
    session_id: str,
    body: FlowCheckRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
    engine: Any = Depends(get_engine),
) -> dict[str, str | None]:
    """人工编辑写回前先过一遍运行时规则:文件写入接口本身不校验流程。"""
    from blade_agent.host.resources.flow import FLOW_NAME_RE

    if not FLOW_NAME_RE.match(body.name):
        raise HTTPException(400, "流程名不合法")
    _get_owned_session(engine, session_id, auth_user.user_id)
    return {"error": validate_skill_flow(Path(f"{body.name}.yaml"), body.content)[1]}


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
