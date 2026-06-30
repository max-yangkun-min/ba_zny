"""Skill data routes for session sandboxes."""

from __future__ import annotations

import logging
import re
import shutil
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_registry_pat_for_user,
)

from .sessions import _get_owned_session, _session_to_dict

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

log = logging.getLogger(__name__)


class SkillAddResourceRequest(BaseModel):
    """Request body for adding a resource to a skill."""

    id: str
    name: str
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    type: str
    subtype: str
    config: dict[str, Any] = Field(default_factory=dict)
    driver: str = ""
    official_skill_id: str | None = None
    model_config = {"extra": "allow"}


class SkillDeleteResourceRequest(BaseModel):
    type: str
    subtype: str
    id: str = ""
    name: str = ""


def _write_skill_test_agents_md(test_sandbox: Path, *, skill_id: str) -> None:
    # 写到 .agents/AGENTS.md，与 PromptBuilder 的 workspace fallback 读取路径一致。
    agents_dir = test_sandbox / ".agents"
    agents_dir.mkdir(parents=True, exist_ok=True)
    (agents_dir / "AGENTS.md").write_text(
        (
            "# SKILL 测试会话\n\n"
            f"- 当前会话用于测试技能 `{skill_id}`。\n"
            f"- 开始处理用户请求前，必须先执行 `blade skill use {skill_id}` "
            "读取待测技能内容。\n"
            "- 后续回答和工具调用都应优先按照该技能的流程执行。\n"
            "- 如果技能内容与用户请求不匹配，说明不匹配原因，并指出需要回到编辑会话调整的内容。\n"
        ),
        encoding="utf-8",
    )


def _sync_skill_data_to_test_session(
    *,
    source_sandbox: Path,
    test_sandbox: Path,
) -> str | None:
    from blade_agent.host.skills import (
        _extract_skill_meta_from_content,
        canonical_to_disk,
        resolve_skill_id,
    )

    source_skill = source_sandbox / "skill_data"
    if not source_skill.exists() or not source_skill.is_dir():
        return None

    skill_md = source_skill / "SKILL.md"
    if not skill_md.exists() or not skill_md.is_file():
        return None

    content = skill_md.read_text(encoding="utf-8")
    skill_name, _ = _extract_skill_meta_from_content(
        content, fallback_name="skill_data"
    )
    skill_id = resolve_skill_id(source_skill, skill_name) or skill_name
    test_skill_dest = test_sandbox / ".agents" / "skills" / canonical_to_disk(skill_id)

    if test_skill_dest.exists():
        shutil.rmtree(test_skill_dest)
    shutil.copytree(source_skill, test_skill_dest)
    _write_skill_test_agents_md(test_sandbox, skill_id=skill_id)
    return skill_id


def _build_registry_auth_headers(auth_user: AuthenticatedUser) -> dict[str, str] | None:
    token = get_registry_pat_for_user(auth_user.user_id, bearer_token=auth_user.token) or auth_user.token
    if not token:
        return None
    return {"Authorization": f"Bearer {token}"}


@router.get("/with-skill-data")
def list_sessions_with_skill_data(user_id: str = Depends(get_current_user_id)):
    """List sessions that have skill_data directory."""
    from blade_agent.host.skills import _extract_skill_meta_from_content, resolve_skill_id

    engine = get_engine()
    sessions = engine.list_sessions(user_id=user_id)
    result = []

    for session in sessions:
        sandbox = engine.get_session_sandbox(session.id).resolve()
        skill_data_dir = sandbox / "skill_data"
        skill_md = skill_data_dir / "SKILL.md"

        if not skill_data_dir.exists() or not skill_data_dir.is_dir():
            continue

        skill_info: dict[str, Any] = {"session": _session_to_dict(session)}
        if skill_md.exists() and skill_md.is_file():
            try:
                content = skill_md.read_text(encoding="utf-8")
                name, description = _extract_skill_meta_from_content(
                    content, fallback_name=""
                )
                skill_info["skill_id"] = resolve_skill_id(skill_data_dir, name or "") or ""
                skill_info["display_name"] = name or ""
                skill_info["skill_description"] = description
            except Exception:
                skill_info["skill_id"] = ""
                skill_info["display_name"] = ""
                skill_info["skill_description"] = ""
        else:
            skill_info["skill_id"] = ""
            skill_info["display_name"] = ""
            skill_info["skill_description"] = ""

        result.append(skill_info)

    return result


@router.get("/{session_id}/check-skill-file")
def check_skill_file(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_file = sandbox / "skill_data" / "SKILL.md"
    return {"exists": skill_file.exists() and skill_file.is_file()}


@router.get("/{session_id}/skill-info")
def get_skill_info(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """Return skill_data metadata and linked test session id when present."""
    from blade_agent.host.skills import get_skill_metadata_with_resources

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data_dir = sandbox / "skill_data"

    skill_info = (
        get_skill_metadata_with_resources(skill_data_dir)
        if skill_data_dir.exists() and skill_data_dir.is_dir()
        else {}
    )

    # 是否「编辑已有 skill」会话（由 init-skill-from-registry 打标）——编辑器据此
    # 切换开场提示词与指南分支，区别于「新建空白 skill」。
    skill_info["editing_existing"] = (
        sandbox / ".agent" / "EDITING_EXISTING_SKILL"
    ).exists()

    skill_test_session_id_file = sandbox / ".agent" / "SKILL_TEST_SESSION_ID"
    if skill_test_session_id_file.exists():
        try:
            skill_test_session_id = skill_test_session_id_file.read_text(
                encoding="utf-8"
            ).strip()
            if skill_test_session_id:
                skill_info["skill_test_session_id"] = skill_test_session_id
        except Exception:
            log.debug("Failed to read skill_test_session_id for %s", session_id, exc_info=True)

    return skill_info


@router.post("/{session_id}/skill-add-resource")
def skill_add_resource(
    session_id: str,
    body: SkillAddResourceRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    from blade_agent.host.skills import add_skill_resource

    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    engine = get_engine()
    user_id = auth_user.user_id
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()

    # Solution 场景用 solution_name/，Skill Editor 场景用 skill_data/
    skill_data_dir = sandbox / "skill_data"
    if not skill_data_dir.exists() or not skill_data_dir.is_dir():
        solution_dir = sandbox / "solution_name"
        if solution_dir.exists() and solution_dir.is_dir():
            skill_data_dir = solution_dir
        else:
            raise HTTPException(400, "skill_data or solution_name directory not found in session")

    try:
        result = add_skill_resource(
            skill_data_dir,
            body.model_dump(),
            skill_registry=engine.skill_registry,
            registry_url=registry_url,
            registry_token=get_registry_pat_for_user(auth_user.user_id, bearer_token=auth_user.token),
            sandbox_path=sandbox,
        )
        if result["success"]:
            return result
        raise HTTPException(400, result["message"])
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(500, f"Failed to add resource: {exc}") from exc


@router.post("/{session_id}/skill-delete-resource")
def skill_delete_resource(
    session_id: str,
    body: SkillDeleteResourceRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    from blade_agent.host.skills import delete_skill_resource

    engine = get_engine()
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data_dir = sandbox / "skill_data"
    _get_owned_session(engine, session_id, user_id)

    if not skill_data_dir.exists() or not skill_data_dir.is_dir():
        raise HTTPException(400, "skill_data directory not found in session")

    try:
        result = delete_skill_resource(
            skill_data_dir,
            resource_type=body.type,
            subtype=body.subtype,
            resource_name=body.name,
            resource_id=body.id,
            sandbox_path=sandbox,
        )
        if result["success"]:
            return result
        raise HTTPException(404 if result.get("not_found") else 400, result["message"])
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(500, f"Failed to delete resource: {exc}") from exc


@router.post("/{session_id}/create-skill-test-session")
def create_skill_test_session(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    del body

    source_session_id = session_id
    engine = get_engine()
    _get_owned_session(engine, source_session_id, user_id)

    try:
        test_session_id = engine.create_session(
            f"SKILL Test for {source_session_id}",
            user_id=user_id,
        )

        source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
        test_sandbox = engine.get_session_sandbox(test_session_id).resolve()
        skill_id = _sync_skill_data_to_test_session(
            source_sandbox=source_sandbox,
            test_sandbox=test_sandbox,
        )
        if not skill_id:
            raise HTTPException(400, "skill_data/SKILL.md not found in source session")

        agent_dir = source_sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        (agent_dir / "SKILL_TEST_SESSION_ID").write_text(test_session_id, encoding="utf-8")
        return {"test_session_id": test_session_id}
    except HTTPException:
        raise
    except Exception as exc:
        log.error("Failed to create skill test session: %s", exc)
        raise HTTPException(500, f"Failed to create skill test session: {exc}") from exc


@router.post("/{session_id}/reset-skill-test")
def reset_skill_test(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    source_session_id = body.get("source_session_id")
    if source_session_id:
        _get_owned_session(engine, source_session_id, user_id)

    success = engine.reset_skill_test(session_id, source_session_id)
    if success and source_session_id:
        source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
        test_sandbox = engine.get_session_sandbox(session_id).resolve()
        skill_id = _sync_skill_data_to_test_session(
            source_sandbox=source_sandbox,
            test_sandbox=test_sandbox,
        )
        success = bool(skill_id)
    return {"success": success}


@router.post("/{session_id}/init-skill-test")
def init_skill_test(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    source_session_id = body.get("source_session_id")
    if not source_session_id:
        raise HTTPException(400, "source_session_id required")

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    _get_owned_session(engine, source_session_id, user_id)
    source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
    test_sandbox = engine.get_session_sandbox(session_id).resolve()

    try:
        skill_id = _sync_skill_data_to_test_session(
            source_sandbox=source_sandbox,
            test_sandbox=test_sandbox,
        )
        return {"success": bool(skill_id)}
    except Exception as exc:
        log.error("Failed to init skill test: %s", exc)
        return {"success": False}


@router.post("/{session_id}/init-skill-creator")
def init_skill_creator(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    from blade_agent.host.skills import SKILL_ID_FILENAME

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data = sandbox / "skill_data"
    skill_name = body.get("name", "skill_data")
    skill_description = body.get("description", "")

    try:
        # 先清空 skill_data 再铺空模板：同一 session 先 from-registry 再 creator 的重入
        # 场景下，旧 skill 的 resource/、scripts/ 等不会被覆盖、会残留；下面又清掉编辑标记
        # 让 /skill-info 报 editing_existing=false，发布就会把这些旧文件一起打包进新 skill。
        if skill_data.exists():
            shutil.rmtree(skill_data)
        skill_data.mkdir(parents=True, exist_ok=True)
        (skill_data / "resource").mkdir(parents=True, exist_ok=True)
        (skill_data / "scripts").mkdir(parents=True, exist_ok=True)

        skill_md_content = f"""---
name: {skill_name}
description: "{skill_description}"
---

# {skill_name}
"""
        (skill_data / "SKILL.md").write_text(skill_md_content, encoding="utf-8")
        (skill_data / SKILL_ID_FILENAME).write_text(skill_name, encoding="utf-8")
        (skill_data / "tools.py").write_text("__all__ = []\n", encoding="utf-8")
        # 新建即清掉可能残留的「编辑已有」标记（同一 session 先 from-registry 再 creator
        # 的重入场景），保证 editing_existing 始终反映当前 skill_data 的真实模式。
        marker = sandbox / ".agent" / "EDITING_EXISTING_SKILL"
        if marker.exists():
            marker.unlink()
        return {"success": True}
    except Exception as exc:
        log.error("Failed to init skill creator: %s", exc)
        raise HTTPException(500, f"Failed to init skill creator: {exc}") from exc


@router.post("/{session_id}/init-skill-from-registry")
def init_skill_from_registry(
    session_id: str,
    body: dict,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    from blade_agent.host.skills import SKILL_ID_FILENAME

    skill_id = body.get("skill_id") or body.get("skill_name")
    if not skill_id:
        raise HTTPException(400, "skill_id required")

    engine = get_engine()
    user_id = auth_user.user_id
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data = sandbox / "skill_data"

    try:
        resolved = engine.skill_registry.resolve_skill(
            skill_id,
            sandbox / ".tmp_skills",
            registry_token=get_registry_pat_for_user(auth_user.user_id, bearer_token=auth_user.token),
        )
        if not resolved:
            raise HTTPException(404, f"Skill '{skill_id}' not found")

        resolved_dir = (sandbox / ".tmp_skills" / resolved.dir_name).resolve()
        if skill_data.exists():
            shutil.rmtree(skill_data)
        shutil.move(str(resolved_dir), str(skill_data))
        resolved_skill_id = resolved.skill_id or skill_id
        (skill_data / SKILL_ID_FILENAME).write_text(resolved_skill_id, encoding="utf-8")

        tmp_dir = sandbox / ".tmp_skills"
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir)

        # 标记本会话是「编辑已有 skill」（从市场拉取现成内容来改），供编辑器切换
        # 开场提示词与指南分支。放 .agent/ 而非 skill_data/，避免被发布打包进 skill。
        agent_dir = sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        (agent_dir / "EDITING_EXISTING_SKILL").write_text("1", encoding="utf-8")

        return {
            "success": True,
            "skill_id": resolved_skill_id,
            "description": resolved.description,
        }
    except HTTPException:
        raise
    except Exception as exc:
        log.error("Failed to init skill from registry: %s", exc)
        raise HTTPException(500, f"Failed to init skill from registry: {exc}") from exc


class SkillPublishRequest(BaseModel):
    org: str


_PUBLISHED_SLUG_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def _parse_published_skill_id(value: str | None) -> tuple[str, str] | None:
    """把 .skill_id 解析成已发布的 ``(org, slug)``——仅当它是严格的 bh canonical
    id 时（恰好 ``org/slug`` 两段、ascii 安全字符、slug 不带 ``skill--`` 前缀）。

    .skill_id 可能是脏数据（历史写过中文展示名、``skill--x``、多段路径等，见
    resolve_skill_id/init 流程），那种不能拿去当 slug 调 versions（bh 会 400 且无法
    恢复成首发）。解析失败返回 None → 调用方按"未发布"走 create 重新生成拼音 slug。
    """
    if not value or value.count("/") != 1:
        return None
    org, slug = value.split("/", 1)
    if not org or not slug:
        return None
    if not _PUBLISHED_SLUG_RE.match(org) or not _PUBLISHED_SLUG_RE.match(slug):
        return None
    if slug.startswith("skill--"):
        return None
    return org, slug


def _validate_publishable_skill_metadata(metadata: dict[str, Any], content: str) -> None:
    skill_name = str(metadata.get("_parsed_name") or "").strip()
    description = str(metadata.get("description") or "").strip()
    placeholder_markers = ("待完善", "（待完善）")

    if skill_name == "skill_data":
        raise HTTPException(400, "技能仍是默认占位模板，请先填写真实的技能名称后再发布")
    if not description or any(marker in description for marker in placeholder_markers):
        raise HTTPException(400, "技能描述仍是占位内容，请先完善后再发布")
    if any(marker in content for marker in placeholder_markers):
        raise HTTPException(400, "技能内容仍包含占位文本，请先完善后再发布")


@router.post("/{session_id}/skill-publish")
async def skill_publish(
    session_id: str,
    body: SkillPublishRequest,
    request: Request,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    import io
    import zipfile

    import httpx

    from blade_agent.host.skills import (
        SKILL_ID_FILENAME,
        parse_skill_markdown,
        read_skill_id,
    )

    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    engine = get_engine()
    _get_owned_session(engine, session_id, auth_user.user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data = sandbox / "skill_data"
    if not skill_data.exists() or not skill_data.is_dir():
        raise HTTPException(400, "skill_data directory not found")

    skill_md = skill_data / "SKILL.md"
    if not skill_md.exists():
        raise HTTPException(400, "SKILL.md not found in skill_data")

    metadata = parse_skill_markdown(skill_md)
    display_name = metadata.get("_parsed_name")
    if not display_name:
        raise HTTPException(400, "Cannot extract skill name from SKILL.md")
    content = skill_md.read_text(encoding="utf-8")
    _validate_publishable_skill_metadata(metadata, content)

    exclude_dirs = {"__pycache__", ".git", ".agent"}
    exclude_files = {".skill_id", ".env"}

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(skill_data.rglob("*")):
            if not file_path.is_file():
                continue
            rel = file_path.relative_to(skill_data)
            if any(part in exclude_dirs for part in rel.parts):
                continue
            if rel.name in exclude_files:
                continue
            zf.write(file_path, str(rel))
    buf.seek(0)

    # main-only 发布模型：发布 = 把内容同步到 skill repo 的 main 分支（检索/下载/展示
    # 都读 main），不打版本 tag、不建 release。bh 两个接口：
    #   - 首次发布：POST /api/skills（Form display_name/org + file）——bh 据 display_name
    #     生成拼音 slug 建 repo 并把内容同步到 main；返回 id=org/slug。
    #   - 再次发布：PUT /api/skills/{org}/{slug}/content（file）——把内容同步到已有 repo
    #     的 main（repo 须存在）。
    # 用 .skill_id 记录的 canonical id 区分首发/再发；首发成功后回写 .skill_id。
    published = _parse_published_skill_id(read_skill_id(skill_data))
    # 发布对话每次都让用户选 org。若该技能已发布到某 org，而这次选了不同的 org，
    # 不能拿存的旧 org 静默再发（会忽略用户选择、发错地方）——明确拒绝，让用户知情。
    if published is not None and published[0] != body.org:
        raise HTTPException(
            409,
            f"该技能已发布到组织「{published[0]}」，不能改发到「{body.org}」。"
            "如需更换组织，请重新创建技能后再发布。",
        )
    request_headers = _build_registry_auth_headers(auth_user)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(60)) as client:
            if published is not None:
                # 再次发布：把内容同步到已有 repo 的 main。
                pub_org, pub_slug = published
                published_id = f"{pub_org}/{pub_slug}"
                resp = await client.put(
                    f"{registry_url}/api/skills/{pub_org}/{pub_slug}/content",
                    headers=request_headers,
                    files={"file": (f"{pub_slug}.zip", buf, "application/zip")},
                )
                resp.raise_for_status()
                upload_result = resp.json()
            else:
                # 首次发布：bh 据 display_name 生成拼音 slug 建 repo 并同步内容到 main。
                resp = await client.post(
                    f"{registry_url}/api/skills",
                    headers=request_headers,
                    files={"file": ("skill.zip", buf, "application/zip")},
                    data={
                        "display_name": display_name,
                        "org": body.org,
                    },
                )
                resp.raise_for_status()
                upload_result = resp.json()
                # bh 的 UploadResponse.id = "org/slug"（拿 bh 生成的拼音 slug）。
                published_id = str(upload_result.get("id") or "")
                if published_id.count("/") != 1:
                    raise HTTPException(502, "registry 未返回有效 skill_id")
                # 回写 canonical id，下次发布走"同步 main"分支。
                try:
                    (skill_data / SKILL_ID_FILENAME).write_text(published_id, encoding="utf-8")
                except OSError as exc:
                    log.warning("回写 .skill_id 失败 %s: %s", published_id, exc)
    except httpx.HTTPStatusError as exc:
        if auth_user.auth_type != "casdoor" and exc.response.status_code in {401, 403}:
            raise HTTPException(
                409,
                "Skill publish requires Casdoor login when registry auth is enabled",
            ) from exc
        detail = exc.response.text or "Upload failed"
        raise HTTPException(exc.response.status_code, detail) from exc
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(502, f"Failed to upload skill: {exc}") from exc

    return {
        "success": True,
        "skill_id": published_id,
        "upload_result": upload_result,
    }
