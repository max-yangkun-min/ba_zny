"""Session routes: CRUD + checkpoints + rewind + file read."""

from __future__ import annotations

import mimetypes
from pathlib import Path
from typing import Any
from typing import Literal

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from blade_agent.host.sessions import SessionInfo, SkillEditorEntryType
from blade_agent.server.deps import (
    get_current_user_id,
    get_current_user_id_with_query_token,
    get_engine,
)
from blade_agent.services.license import check_license, is_license_check_enabled

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

MAX_UPLOAD_FILE_SIZE = 100 * 1024 * 1024
EXCEL_EXTENSIONS = {".xlsx", ".xls", ".xlsm", ".xlsb"}
EXCEL_MIME_TYPES = {
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/vnd.ms-excel.sheet.macroEnabled.12",
    "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
}


def _session_to_dict(session: SessionInfo) -> dict[str, Any]:
    return {
        "id": session.id,
        "intent": session.intent,
        "status": session.status.value,
        "created_at": session.created_at,
        "updated_at": session.updated_at,
        "plan_summary": session.plan_summary,
        "user_id": session.user_id,
        "entry_type": session.entry_type,
    }


def _safe_unlink_file(path: Path) -> None:
    """Safely remove a file that may have been partially written."""
    try:
        if path.is_file():
            path.unlink()
    except Exception:
        return


class CreateSessionRequest(BaseModel):
    intent: str = ""
    entry_type: SkillEditorEntryType | None = None


class RewindRequest(BaseModel):
    checkpoint_id: str


class CheckoutRequest(BaseModel):
    checkpoint_id: str
    position: Literal["before", "turn_end"] = "before"


class BgTaskOutputRequest(BaseModel):
    tail: int = 100


class SkillAddResourceRequest(BaseModel):
    """Request body for adding a resource to a skill.

    Example:
    {
        "id": "13",
        "name": "订单中心MySQL",
        "description": "订单中心主库",
        "tags": ["order", "production"],
        "type": "datasource",
        "subtype": "db",
        "driver": "mysql",
        "config": { ... },
        "official_skill_id": "data_source/mysql数据接入"
    }
    """

    id: str
    name: str
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    type: str  # 'datasource', 'knowledge', 'tools', or 'agent'
    subtype: str  # e.g., 'db', 'api', 'mcp', 'http'
    config: dict[str, Any] = Field(default_factory=dict)
    driver: str = ""
    official_skill_id: str | None = None
    model_config = {"extra": "allow"}


class SkillDeleteResourceRequest(BaseModel):
    type: str
    subtype: str
    id: str = ""
    name: str = ""


def _get_owned_session(engine, session_id: str, user_id: str):
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    session_user_id = getattr(session, "user_id", None)
    if session_user_id != user_id:
        raise HTTPException(403, "Access denied")
    return session


@router.get("")
def list_sessions(
    entry_type_prefix: str | None = None,
    limit: int = Query(20, ge=1),
    offset: int = Query(0, ge=0),
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    total = engine.count_sessions(
        user_id=user_id,
        entry_type_prefix=entry_type_prefix or None,
    )
    sessions = engine.list_sessions(
        user_id=user_id,
        entry_type_prefix=entry_type_prefix or None,
        limit=limit,
        offset=offset,
    )
    return {
        "items": [_session_to_dict(session) for session in sessions],
        "total": total,
        "limit": limit,
        "offset": offset,
    }


@router.get("/with-skill-data")
def list_sessions_with_skill_data(user_id: str = Depends(get_current_user_id)):
    """List sessions that have skill_data directory (skills being developed)."""
    from blade_agent.host.skills import _extract_skill_meta_from_content, resolve_skill_id

    engine = get_engine()
    sessions = engine.list_sessions(user_id=user_id)
    result = []

    for session in sessions:
        sandbox = engine.get_session_sandbox(session.id).resolve()
        skill_data_dir = sandbox / "skill_data"
        skill_md = skill_data_dir / "SKILL.md"

        if skill_data_dir.exists() and skill_data_dir.is_dir():
            skill_info: dict[str, Any] = {"session": _session_to_dict(session)}

            # Try to extract skill name and description from SKILL.md
            if skill_md.exists() and skill_md.is_file():
                try:
                    content = skill_md.read_text(encoding="utf-8")
                    name, description = _extract_skill_meta_from_content(
                        content, fallback_name=""
                    )
                    skill_id = resolve_skill_id(skill_data_dir, name or "")
                    skill_info["skill_id"] = skill_id or ""
                    skill_info["skill_description"] = description
                except Exception:
                    skill_info["skill_id"] = ""
                    skill_info["skill_description"] = ""
            else:
                skill_info["skill_id"] = ""
                skill_info["skill_description"] = ""

            result.append(skill_info)

    return result


@router.post("")
def create_session(
    body: CreateSessionRequest, user_id: str = Depends(get_current_user_id)
):
    # Check license if enabled
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    engine = get_engine()
    session_id = engine.create_session(
        body.intent,
        user_id=user_id,
        entry_type=body.entry_type or None,
    )
    return {"session_id": session_id}


@router.get("/{session_id}")
def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = _get_owned_session(engine, session_id, user_id)
    return _session_to_dict(session)


@router.delete("/{session_id}")
async def delete_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return {"deleted": await engine.delete_session_async(session_id)}


@router.get("/{session_id}/messages")
def get_session_messages(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.get_messages(session_id)


@router.get("/{session_id}/checkpoints")
def list_checkpoints(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.list_checkpoints(session_id)


@router.post("/{session_id}/rewind")
async def rewind(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return await engine.rewind(session_id, body.checkpoint_id)


@router.post("/{session_id}/checkout")
async def checkout(
    session_id: str, body: CheckoutRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.checkout(session_id, body.checkpoint_id, body.position)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/{session_id}/switch-branch")
async def switch_branch(
    session_id: str, body: RewindRequest, user_id: str = Depends(get_current_user_id)
):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    try:
        return await engine.switch_branch(session_id, body.checkpoint_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/{session_id}/tasks")
def get_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    return engine.get_tasks(session_id)


@router.get("/{session_id}/background-tasks")
def list_background_tasks(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return engine.list_background_tasks(session_id)


@router.get("/{session_id}/skill-stats")
def get_skill_stats(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return engine.get_skill_stats(session_id)


@router.get("/{session_id}/skills")
def list_session_skills(session_id: str, user_id: str = Depends(get_current_user_id)):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    return engine.list_session_skills(session_id)


@router.get("/{session_id}/background-tasks/{task_id}")
def get_background_task(
    session_id: str,
    task_id: str,
    tail: int = 100,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    task = engine.get_background_task_output(session_id, task_id, tail=tail)
    if not task:
        raise HTTPException(404, "Task not found")
    return task


@router.post("/{session_id}/background-tasks/{task_id}/stop")
async def stop_background_task(
    session_id: str,
    task_id: str,
    user_id: str = Depends(get_current_user_id),
):
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    task = await engine.stop_background_task(session_id, task_id)
    if not task:
        raise HTTPException(404, "Task not found")
    return task


@router.get("/{session_id}/ls/{dir_path:path}")
def list_dir(
    session_id: str, dir_path: str, user_id: str = Depends(get_current_user_id)
):
    """List files in a directory under a session's sandbox."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    sandbox = engine.get_session_sandbox(session_id).resolve()
    resolved = (sandbox / dir_path).resolve()
    try:
        resolved.relative_to(sandbox)
    except ValueError:
        raise HTTPException(403, "Access denied")
    if not resolved.exists() or not resolved.is_dir():
        return []
    entries = []
    for child in sorted(resolved.iterdir()):
        if child.name.startswith("."):
            continue
        entries.append(
            {
                "name": child.name,
                "path": str(child.relative_to(sandbox)),
                "is_dir": child.is_dir(),
            }
        )
    return entries


@router.get("/{session_id}/check-skill-file")
def check_skill_file(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    """Check if skill_data/SKILL.md exists in the session sandbox."""
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_file = sandbox / "skill_data" / "SKILL.md"
    exists = skill_file.exists() and skill_file.is_file()
    return {"exists": exists}


@router.get("/{session_id}/skill-info")
def get_skill_info(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """
    获取session目录里创建的skill信息 用于调试
    位置skill_data/SKILL.md和skill_data/resource/
    同时返回关联的skill_test_session_id（如果存在）
    """
    from blade_agent.host.skills import get_skill_metadata_with_resources

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data_dir = sandbox / "skill_data"

    # Get complete skill info including metadata and resources
    skill_info = (
        get_skill_metadata_with_resources(skill_data_dir)
        if skill_data_dir.exists() and skill_data_dir.is_dir()
        else {}
    )

    # Try to read skill_test_session_id from .agent directory
    skill_test_session_id_file = sandbox / ".agent" / "SKILL_TEST_SESSION_ID"
    if skill_test_session_id_file.exists():
        try:
            skill_test_session_id = skill_test_session_id_file.read_text(
                encoding="utf-8"
            ).strip()
            if skill_test_session_id:
                skill_info["skill_test_session_id"] = skill_test_session_id
        except Exception:
            pass

    return skill_info


@router.post("/{session_id}/skill-add-resource")
def skill_add_resource(
    session_id: str,
    body: SkillAddResourceRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """Add a new resource to a skill.

    Writes config JSON to ``resource/``, fetches OpenAPI spec for HTTP
    resources, downloads associated skill to ``.agent/skills/``, and
    regenerates ``resource/README.md``.
    """
    from blade_agent.host.skills import SKILL_REGISTRY_URL, add_skill_resource

    engine = get_engine()
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data_dir = sandbox / "skill_data"

    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

    if not skill_data_dir.exists() or not skill_data_dir.is_dir():
        raise HTTPException(400, "skill_data directory not found in session")

    try:
        resource_data = body.model_dump()
        result = add_skill_resource(
            skill_data_dir,
            resource_data,
            skill_registry=engine.skill_registry,
            registry_url=SKILL_REGISTRY_URL,
            sandbox_path=sandbox,
        )
        if result["success"]:
            return result
        else:
            raise HTTPException(400, result["message"])
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, f"Failed to add resource: {str(e)}") from e


@router.post("/{session_id}/skill-delete-resource")
def skill_delete_resource(
    session_id: str,
    body: SkillDeleteResourceRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """Delete a resource from a skill."""
    from blade_agent.host.skills import delete_skill_resource

    engine = get_engine()
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data_dir = sandbox / "skill_data"

    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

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
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, f"Failed to delete resource: {str(e)}") from e


@router.post("/{session_id}/create-skill-test-session")
def create_skill_test_session(
    session_id: str, body: dict, user_id: str = Depends(get_current_user_id)
) -> dict:
    """Create a new skill test session and save its ID.

    Creates a new session, initializes it with skill test data from the source session,
    and saves the test session ID to .agent/SKILL_TEST_SESSION_ID.

    Returns: {"test_session_id": "xxx"}
    """
    import shutil

    source_session_id = session_id
    engine = get_engine()
    _get_owned_session(engine, source_session_id, user_id)

    try:
        # Create a new test session
        test_session_id = engine.create_session(
            f"SKILL Test for {source_session_id}", user_id=user_id
        )

        # Initialize the test session with skill_data from the source session
        source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
        source_skill = source_sandbox / "skill_data"

        if source_skill.exists() and source_skill.is_dir():
            from blade_agent.host.skills import (
                _extract_skill_meta_from_content,
                canonical_to_disk,
                resolve_skill_id,
            )

            try:
                # Read SKILL.md from source_skill directory
                skill_md = source_skill / "SKILL.md"
                if skill_md.exists() and skill_md.is_file():
                    content = skill_md.read_text(encoding="utf-8")
                    skill_name, _ = _extract_skill_meta_from_content(
                        content, fallback_name="skill_data"
                    )
                    skill_id = resolve_skill_id(source_skill, skill_name) or skill_name

                    # Determine destination directory with skill name
                    test_sandbox = engine.get_session_sandbox(test_session_id).resolve()
                    test_skill_dest = (
                        test_sandbox
                        / ".agent"
                        / "skills"
                        / canonical_to_disk(skill_id)
                    )

                    # Copy skill_data
                    if test_skill_dest.exists():
                        shutil.rmtree(test_skill_dest)
                    shutil.copytree(source_skill, test_skill_dest)
            except Exception:
                pass

        # Save test session ID to source session's .agent directory
        agent_dir = source_sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        session_id_file = agent_dir / "SKILL_TEST_SESSION_ID"
        session_id_file.write_text(test_session_id, encoding="utf-8")

        return {"test_session_id": test_session_id}
    except Exception as e:
        import logging

        logging.error(f"Failed to create skill test session: {e}")
        raise HTTPException(500, f"Failed to create skill test session: {e}")


@router.post("/{session_id}/reset-skill-test")
def reset_skill_test(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    """Reset a skill test session by clearing history and regenerating skills.

    Keeps the session_id unchanged, deletes the conversation history (session.jsonl),
    and regenerates the .agent/skills directory from the source session.

    Body: { "source_session_id": "xxx" } (optional - for reinitializing skills)
    """
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    source_session_id = body.get("source_session_id")
    if source_session_id:
        _get_owned_session(engine, source_session_id, user_id)

    success = engine.reset_skill_test(session_id, source_session_id)
    return {"success": success}


@router.post("/{session_id}/init-skill-test")
def init_skill_test(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    """Initialize a skill test session by copying skill_data from source session.

    Reads the source_skill's SKILL.md, extracts the skill name, and copies to
    a destination directory named local_develop____{name}.
    """
    import shutil

    source_session_id = body.get("source_session_id")
    if not source_session_id:
        raise HTTPException(400, "source_session_id required")

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    _get_owned_session(engine, source_session_id, user_id)
    source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
    source_skill = source_sandbox / "skill_data"

    if not source_skill.exists() or not source_skill.is_dir():
        return {"success": False}

    from blade_agent.host.skills import (
        _extract_skill_meta_from_content,
        canonical_to_disk,
        resolve_skill_id,
    )

    try:
        # Read SKILL.md from source_skill directory
        skill_md = source_skill / "SKILL.md"
        if not skill_md.exists() or not skill_md.is_file():
            return {"success": False}

        content = skill_md.read_text(encoding="utf-8")
        skill_name, _ = _extract_skill_meta_from_content(
            content, fallback_name="skill_data"
        )
        skill_id = resolve_skill_id(source_skill, skill_name) or skill_name

        # Determine destination directory with skill name
        test_sandbox = engine.get_session_sandbox(session_id).resolve()
        test_skill_dest = (
            test_sandbox / ".agent" / "skills" / canonical_to_disk(skill_id)
        )

        # Copy skill_data
        if test_skill_dest.exists():
            shutil.rmtree(test_skill_dest)
        shutil.copytree(source_skill, test_skill_dest)
        return {"success": True}
    except Exception as e:
        import logging

        logging.error(f"Failed to init skill test: {e}")
        return {"success": False}


@router.post("/{session_id}/init-skill-creator")
def init_skill_creator(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    """Initialize a skill creator session with empty skill_data directory structure.

    Creates the following directory structure:
    skill_data/
    ├── resource/
    │   ├── agent/
    │   ├── datasource/
    │   ├── knowledge/
    │   └── tool/
    ├── scripts/
    ├── SKILL.md (with basic yaml header)
    └── tools.py (with __all__=[])

    Body: { "name": "skill_name", "description": "skill_description" }
    """
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data = sandbox / "skill_data"

    skill_name = body.get("name", "skill_data")
    skill_description = body.get("description", "")

    try:
        from blade_agent.host.skills import SKILL_ID_FILENAME

        # Create skill_data directory
        skill_data.mkdir(parents=True, exist_ok=True)

        # Create subdirectories (flat resource layout)
        (skill_data / "resource").mkdir(parents=True, exist_ok=True)
        (skill_data / "scripts").mkdir(parents=True, exist_ok=True)

        # Create SKILL.md with basic yaml header
        skill_md_content = f"""---
name: {skill_name}
description: "{skill_description}"
---

# {skill_name}
"""
        (skill_data / "SKILL.md").write_text(skill_md_content, encoding="utf-8")
        (skill_data / SKILL_ID_FILENAME).write_text(skill_name, encoding="utf-8")

        # Create tools.py
        tools_py_content = "__all__ = []\n"
        (skill_data / "tools.py").write_text(tools_py_content, encoding="utf-8")

        return {"success": True}
    except Exception as e:
        import logging

        logging.error(f"Failed to init skill creator: {e}")
        raise HTTPException(500, f"Failed to init skill creator: {e}")


@router.post("/{session_id}/init-skill-from-registry")
def init_skill_from_registry(
    session_id: str, body: dict, user_id: str = Depends(get_current_user_id)
) -> dict:
    """Initialize skill_data by downloading/copying a skill from the registry.

    This resolves the skill (local copy or remote download) and places it
    in the session's skill_data directory for development.

    Body: { "skill_id": "org/skill_name" }
    """
    import shutil

    skill_id = body.get("skill_id") or body.get("skill_name")
    if not skill_id:
        raise HTTPException(400, "skill_id required")

    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data = sandbox / "skill_data"

    try:
        from blade_agent.host.skills import SKILL_ID_FILENAME

        # Use engine's registry to resolve the skill
        resolved = engine.skill_registry.resolve_skill(skill_id, sandbox / ".tmp_skills")

        if not resolved:
            raise HTTPException(404, f"Skill '{skill_id}' not found")

        # Move the resolved skill directory to skill_data
        resolved_dir = (sandbox / ".tmp_skills" / resolved.dir_name).resolve()
        if skill_data.exists():
            shutil.rmtree(skill_data)
        shutil.move(str(resolved_dir), str(skill_data))
        resolved_skill_id = resolved.skill_id or skill_id
        (skill_data / SKILL_ID_FILENAME).write_text(resolved_skill_id, encoding="utf-8")

        # Clean up temp directory
        tmp_dir = sandbox / ".tmp_skills"
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir)

        return {
            "success": True,
            "skill_id": resolved_skill_id,
            "description": resolved.description,
        }
    except HTTPException:
        raise
    except Exception as e:
        import logging

        logging.error(f"Failed to init skill from registry: {e}")
        raise HTTPException(500, f"Failed to init skill from registry: {e}")


class SkillPublishRequest(BaseModel):
    org: str
    version: str


@router.post("/{session_id}/skill-publish")
async def skill_publish(
    session_id: str,
    body: SkillPublishRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """Package skill_data as a zip and upload to skill registry.

    Body: { "org": "my_org", "version": "1.0.0" }
    """
    import io
    import zipfile

    import httpx

    from blade_agent.host.skills import SKILL_REGISTRY_URL, parse_skill_markdown

    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

    sandbox = engine.get_session_sandbox(session_id).resolve()
    skill_data = sandbox / "skill_data"
    if not skill_data.exists() or not skill_data.is_dir():
        raise HTTPException(400, "skill_data directory not found")

    # Extract skill_name from SKILL.md
    skill_md = skill_data / "SKILL.md"
    if not skill_md.exists():
        raise HTTPException(400, "SKILL.md not found in skill_data")

    metadata = parse_skill_markdown(skill_md)
    skill_name = metadata.get("_parsed_name")
    if not skill_name:
        raise HTTPException(400, "Cannot extract skill name from SKILL.md")

    # Directories/files to exclude from the zip
    exclude_dirs = {"__pycache__", ".git", ".agent"}
    exclude_files = {".skill_id", ".env"}

    # Build zip in memory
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

    # Upload to skill registry
    upload_url = (
        f"{SKILL_REGISTRY_URL.rstrip('/')}/skills"
        f"/{body.org}/{skill_name}/versions/{body.version}"
    )
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(60)) as client:
            resp = await client.post(
                upload_url,
                files={"file": (f"{skill_name}.zip", buf, "application/zip")},
                data={"changelog": ""},
                params={"overwrite": "true"},
            )
            resp.raise_for_status()
            upload_result = resp.json()
    except httpx.HTTPStatusError as exc:
        detail = exc.response.text or "Upload failed"
        raise HTTPException(exc.response.status_code, detail) from exc
    except Exception as exc:
        raise HTTPException(502, f"Failed to upload skill: {exc}") from exc

    return {
        "success": True,
        "skill_id": f"{body.org}/{skill_name}",
        "version": body.version,
        "upload_result": upload_result,
    }


@router.post("/{session_id}/upload/{dir_path:path}")
async def upload_files(
    session_id: str,
    dir_path: str,
    files: list[UploadFile] | None = File(default=None),
    user_id: str = Depends(get_current_user_id_with_query_token),
):  # type: ignore[return]
    """Upload files to a directory under a session's sandbox."""
    if not files:
        raise HTTPException(400, "No files uploaded")

    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")

    sandbox = engine.get_session_sandbox(session_id)
    target_dir = (sandbox / dir_path).resolve()
    # Prevent path traversal outside sandbox
    try:
        target_dir.relative_to(sandbox.resolve())
    except ValueError:
        raise HTTPException(403, "Access denied")

    if target_dir.exists() and not target_dir.is_dir():
        raise HTTPException(400, "Upload path is not a directory")

    # Create target directory if it does not exist
    target_dir.mkdir(parents=True, exist_ok=True)

    uploaded: list[str] = []
    failed: list[str] = []
    has_oversized_file = False

    for upload in files:
        filename = upload.filename or ""
        filename = Path(filename).name
        if not filename or filename in {".", ".."}:
            failed.append("unknown")
            await upload.close()
            continue

        target_file = (target_dir / filename).resolve()
        # Prevent symlink escape outside sandbox
        try:
            target_file.relative_to(sandbox.resolve())
        except ValueError:
            failed.append(filename)
            await upload.close()
            continue
        # Write to a temp file first to avoid destroying existing files on failure
        tmp_file = target_file.with_suffix(target_file.suffix + ".tmp")
        # Remove any pre-existing symlink at tmp path to prevent sandbox escape
        if tmp_file.is_symlink():
            tmp_file.unlink()
        # Validate tmp_file resolves within sandbox
        try:
            tmp_file.resolve().relative_to(sandbox.resolve())
        except ValueError:
            failed.append(filename)
            await upload.close()
            continue
        size = 0
        too_large = False
        try:
            with tmp_file.open("wb") as fp:
                while True:
                    chunk = await upload.read(1024 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_UPLOAD_FILE_SIZE:
                        too_large = True
                        break
                    fp.write(chunk)

                if too_large:
                    has_oversized_file = True
                    _safe_unlink_file(tmp_file)
                    failed.append(filename)
                    while await upload.read(1024 * 1024):
                        pass
                else:
                    tmp_file.replace(target_file)
                    uploaded.append(filename)
        except Exception:
            _safe_unlink_file(tmp_file)
            failed.append(filename)
        finally:
            await upload.close()

    if has_oversized_file:
        return JSONResponse(
            status_code=413,
            content={"uploaded": uploaded, "failed": failed},
        )

    return {"uploaded": uploaded, "failed": failed}


@router.get("/{session_id}/files/{file_path:path}")
def read_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Read a file from a session's sandbox directory."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    sandbox = engine.get_session_sandbox(session_id)
    resolved = (sandbox / file_path).resolve()
    # Prevent path traversal outside sandbox
    try:
        resolved.relative_to(sandbox.resolve())
    except ValueError:
        raise HTTPException(403, "Access denied")
    if not resolved.exists() or resolved.is_dir():
        raise HTTPException(404, "File not found")
    # Serve binary files (images, PDF, Excel) as FileResponse
    mime, _ = mimetypes.guess_type(str(resolved))
    ext = resolved.suffix.lower()
    if (
        mime
        and (
            mime.startswith("image/")
            or mime == "application/pdf"
            or mime in EXCEL_MIME_TYPES
        )
    ) or ext in EXCEL_EXTENSIONS:
        if not mime:
            fallback_mime = {
                ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                ".xls": "application/vnd.ms-excel",
                ".xlsm": "application/vnd.ms-excel.sheet.macroEnabled.12",
                ".xlsb": "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
            }.get(ext, "application/octet-stream")
            return FileResponse(resolved, media_type=fallback_mime)
        return FileResponse(resolved, media_type=mime)
    try:
        content = resolved.read_text(encoding="utf-8")
    except (UnicodeDecodeError, ValueError):
        return FileResponse(resolved, media_type=mime or "application/octet-stream")
    return PlainTextResponse(content)


@router.put("/{session_id}/files/{file_path:path}")
def write_file(
    session_id: str,
    file_path: str,
    body: dict,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Write content to a file in a session's sandbox directory."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if session.user_id != user_id:
        raise HTTPException(403, "Access denied")
    sandbox = engine.get_session_sandbox(session_id)
    resolved = (sandbox / file_path).resolve()
    # Prevent path traversal outside sandbox
    try:
        resolved.relative_to(sandbox.resolve())
    except ValueError:
        raise HTTPException(403, "Access denied")

    # Create parent directories if needed
    resolved.parent.mkdir(parents=True, exist_ok=True)

    content = body.get("content", "")
    try:
        resolved.write_text(content, encoding="utf-8")
        return {"success": True}
    except Exception as e:
        raise HTTPException(500, f"Failed to write file: {e}")
