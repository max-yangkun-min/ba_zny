"""Vibe coding routes: create and manage vibe coding sessions."""

from __future__ import annotations

import io
import logging
import shutil
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from blade_agent.host.sessions import TemplateId
from blade_agent.server.deps import get_current_user_id, get_engine, get_vibe_coding_store
from blade_agent.services import vibe_coding as svc

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/vibe-coding", tags=["vibe-coding"])

_IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}


# ---------------------------------------------------------------------------
# Helpers (route-layer only)
# ---------------------------------------------------------------------------


def _require_owned_vibe_session(session_id: str, user_id: str) -> Path:
    """Verify the session exists, belongs to the user, and return its directory."""
    engine = get_engine()
    session = engine.get_session(session_id)
    if not session:
        raise HTTPException(404, "Session not found")
    if getattr(session, "user_id", None) != user_id:
        raise HTTPException(403, "Access denied")
    store = get_vibe_coding_store()
    if store.get(session_id) is None:
        raise HTTPException(404, "Not a vibe coding session")
    return engine.get_session_sandbox(session_id)


def _get_config_or_404(session_id: str, detail: str = "No vibe coding session config") -> Any:
    config = get_vibe_coding_store().get(session_id)
    if config is None:
        raise HTTPException(404, detail)
    return config


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------


class CreateVibeCodingSessionRequest(BaseModel):
    name: str = ""
    coding_template: str = "basic-app"
    test_port: int | None = None
    model: str | None = None


class DeploySessionRequest(BaseModel):
    note: str = ""
    bump: str = "patch"


# ---------------------------------------------------------------------------
# Session CRUD
# ---------------------------------------------------------------------------


@router.post("/sessions")
def create_vibe_coding_session(
    body: CreateVibeCodingSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    from blade_agent.services.license_client import LicenseCheckFailed, get_license_client
    try:
        get_license_client().require_valid_license()
    except LicenseCheckFailed as exc:
        raise HTTPException(403, f"证书校验失败: {exc}") from exc

    templates_dir = svc.resolve_templates_dir()
    try:
        source_path = svc.template_source_path(templates_dir, body.coding_template)
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc

    engine = get_engine()
    session_id = engine.create_session(
        "",
        user_id=user_id,
        model=body.model,
        template_id=TemplateId.VIBE_CODING,
    )

    session_dir = engine.get_session_sandbox(session_id)
    workspace_dir = session_dir
    workspace_dir.mkdir(parents=True, exist_ok=True)

    try:
        svc.copy_template_into_workspace(source_path, workspace_dir)
    except Exception as exc:
        raise HTTPException(500, f"拷贝模版失败: {exc}") from exc

    store = get_vibe_coding_store()
    debug_service = f"{svc.DEBUG_SERVICE_PREFIX}-{session_id}"
    try:
        config = store.create(
            session_id=session_id,
            name=body.name.strip(),
            coding_template=body.coding_template,
            test_port=body.test_port,
            test_service=debug_service,
        )
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc

    compose_content = svc.generate_debug_compose_content(
        debug_service, config.test_port, session_id, body.coding_template,
    )
    (session_dir / svc.COMPOSE_FILE).write_text(compose_content, encoding="utf-8")

    return {"session_id": session_id, "test_port": config.test_port}


@router.get("/sessions/status")
def get_all_sessions_status(user_id: str = Depends(get_current_user_id)):
    store = get_vibe_coding_store()
    configs = store.list_for_user(user_id)
    return {"items": [svc.config_to_dict(config) for config in configs]}


@router.get("/sessions/{session_id}/status")
def get_session_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id)
    return svc.config_to_dict(config)


@router.delete("/sessions/{session_id}")
def delete_vibe_coding_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    store.delete(session_id)
    engine = get_engine()
    engine.delete_session(session_id)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Export / Import
# ---------------------------------------------------------------------------


@router.get("/sessions/{session_id}/export")
def export_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    """将 workspace 目录打包为 zip 导出，过滤 node_modules 等无用文件。"""
    _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id)

    engine = get_engine()
    session_root = engine.get_session_sandbox(session_id).parent

    root_name = session_id
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(session_root.rglob("*")):
            rel = file_path.relative_to(session_root)
            if _IGNORED_DIRS.intersection(rel.parts):
                continue
            if file_path.is_file():
                zf.write(file_path, f"{root_name}/{rel}")

    buf.seek(0)
    raw_name = config.name or session_id
    safe_name = raw_name.encode("ascii", "replace").decode("ascii") + ".zip"
    utf8_name = urllib.parse.quote(raw_name + ".zip")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={
            "Content-Disposition": (f'attachment; filename="{safe_name}"; ' f"filename*=UTF-8''{utf8_name}"),
        },
    )


@router.post("/sessions/import")
def import_session(
    file: UploadFile = File(...),
    name: str = Form(""),
    coding_template: str = Form("basic-app"),
    user_id: str = Depends(get_current_user_id),
):
    """从导出的 zip 创建新 session，重新分配端口。"""
    from blade_agent.services.license_client import LicenseCheckFailed, get_license_client
    try:
        get_license_client().require_valid_license()
    except LicenseCheckFailed as exc:
        raise HTTPException(403, f"证书校验失败: {exc}") from exc
    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    engine = get_engine()
    session_id = engine.create_session("", user_id=user_id, template_id=TemplateId.VIBE_CODING)

    session_root = engine.get_session_sandbox(session_id).parent
    session_root.mkdir(parents=True, exist_ok=True)

    try:
        all_names = zf.namelist()
        top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
        strip_prefix = ""
        if len(top_dirs) == 1:
            strip_prefix = top_dirs.pop() + "/"

        for member in all_names:
            rel = member[len(strip_prefix):] if strip_prefix and member.startswith(strip_prefix) else member
            if not rel or rel.endswith("/"):
                continue
            if _IGNORED_DIRS.intersection(Path(rel).parts):
                continue
            target = session_root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(member) as src, open(target, "wb") as dst:
                shutil.copyfileobj(src, dst)
    except Exception as exc:
        raise HTTPException(500, f"解压失败: {exc}") from exc
    finally:
        zf.close()

    store = get_vibe_coding_store()
    debug_service = f"{svc.DEBUG_SERVICE_PREFIX}-{session_id}"
    try:
        config = store.create(
            session_id=session_id,
            name=name.strip() or (file.filename or "").replace(".zip", ""),
            coding_template=coding_template,
            test_port=None,
            test_service=debug_service,
        )
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc

    compose_content = svc.generate_debug_compose_content(
        debug_service, config.test_port, session_id, coding_template,
    )
    sandbox_dir = engine.get_session_sandbox(session_id)
    (sandbox_dir / svc.COMPOSE_FILE).write_text(compose_content, encoding="utf-8")

    return {"session_id": session_id, "test_port": config.test_port}


# ---------------------------------------------------------------------------
# Debug service
# ---------------------------------------------------------------------------


@router.get("/sessions/debug/status")
def get_all_debug_sessions_status(user_id: str = Depends(get_current_user_id)):
    store = get_vibe_coding_store()
    configs = store.list_for_user(user_id)
    items = []
    for config in configs:
        try:
            status = svc.compose_debug_status(config)
        except RuntimeError:
            logger.exception("读取调试服务状态失败: %s", config.session_id)
            status = {"running": False, "test_running": False, "ports": []}
        items.append({"session_id": config.session_id, **status})
    return {"items": items}


@router.get("/sessions/{session_id}/debug/status")
def get_session_debug_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id)
    try:
        status = svc.compose_debug_status(config)
    except RuntimeError:
        logger.exception("读取调试服务状态失败: %s", session_id)
        status = {"running": False, "test_running": False, "ports": []}
    return {"session_id": session_id, **status}


@router.post("/sessions/{session_id}/update_debug_service")
def update_debug_service(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    """根据当前配置重新生成调试服务的 docker-compose 文件。"""
    session_dir = _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id)

    debug_service = config.test_service or f"{svc.DEBUG_SERVICE_PREFIX}-{session_id}"
    compose_content = svc.generate_debug_compose_content(
        debug_service, config.test_port, session_id, config.coding_template,
    )
    (session_dir / svc.COMPOSE_FILE).write_text(compose_content, encoding="utf-8")

    return {"ok": True, "session_id": session_id}


@router.post("/sessions/{session_id}/start")
def start_session_service(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id)
    tmpl_cfg = svc.get_template_config(config.coding_template)
    image = tmpl_cfg["image"]
    try:
        if not svc.image_exists(image):
            raise HTTPException(
                503,
                f"本地未找到沙盒镜像 {image}，请先拉取后重试：docker pull {image}",
            )
        result = svc.run_compose(session_dir, "up", "-d")
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc
    return {"ok": True, "details": result["stdout"]}


@router.post("/sessions/{session_id}/stop")
def stop_session_service(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    try:
        result = svc.run_compose(session_dir, "down")
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    return {"ok": True, "details": result["stdout"]}


# ---------------------------------------------------------------------------
# Probe
# ---------------------------------------------------------------------------


@router.get("/sessions/{session_id}/probe")
def probe_session_service(session_id: str, url: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=3) as resp:
            reachable = resp.status < 500
    except Exception:
        reachable = False
    return {"reachable": reachable}


# ---------------------------------------------------------------------------
# Deploy service
# ---------------------------------------------------------------------------


@router.post("/sessions/{session_id}/deploy")
def deploy_session_service(
    session_id: str,
    body: DeploySessionRequest | None = None,
    user_id: str = Depends(get_current_user_id),
):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = _get_config_or_404(session_id, "Not a vibe coding session")

    bump = svc.normalize_bump(body.bump if body is not None else "patch")
    release_version = svc.next_deploy_version(config.max_version or config.deploy_version, bump)
    deploy_port = store.get_or_allocate_deploy_port(session_id)
    deploy_service = svc.compose_deploy_service_name(config)
    try:
        release_dir = svc.snapshot_to_release(session_dir, session_id, release_version)
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc
    svc.write_deploy_compose_file(
        release_dir, session_id, release_version, session_dir,
        deploy_port, coding_template=config.coding_template, deploy_service=deploy_service,
    )
    try:
        store.create_deploy_record(
            session_id, release_version, str(release_dir),
            body.note.strip() if body and body.note is not None else None,
        )
        store.set_deploy_meta(session_id, max_version=release_version, deploy_service=deploy_service)
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    config = _get_config_or_404(session_id, "Failed to read vibe coding session config after deploy")
    return {
        "ok": True,
        "version": release_version,
        "deploy_port": deploy_port,
        "release_dir": str(release_dir),
        **svc.config_to_dict(config),
    }


@router.get("/sessions/{session_id}/deploy/versions")
def list_deploy_versions(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    items = store.list_deploy_records(session_id)
    return {
        "items": [
            {
                "version": item.version,
                "release_path": item.release_path,
                "note": item.note,
                "created_at": item.created_at,
            }
            for item in items
        ]
    }


@router.delete("/sessions/{session_id}/deploy/versions/{version}")
def delete_deploy_version(session_id: str, version: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id)

    try:
        status = svc.compose_status(session_dir, config)
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    if status["deploy_running"] and config.deploy_version == version:
        raise HTTPException(409, "该版本正在运行中，需先停止部署服务后再删除。")

    store = get_vibe_coding_store()
    release_path = store.delete_deploy_record(session_id, version)
    if release_path is None:
        raise HTTPException(404, f"Deploy version not found: {version}")

    release_dir = Path(release_path)
    if release_dir.exists():
        if release_dir.is_dir():
            shutil.rmtree(release_dir)
        else:
            release_dir.unlink(missing_ok=True)

    return {"ok": True}


@router.get("/sessions/{session_id}/deploy/status")
def get_deploy_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    config = _get_config_or_404(session_id, "No vibe coding session")
    return svc.compose_deploy_status(config)


@router.post("/sessions/{session_id}/deploy/start")
def start_deploy_service(
    session_id: str,
    version: str | None = None,
    user_id: str = Depends(get_current_user_id),
):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = _get_config_or_404(session_id, "No deploy version exists")
    try:
        target_version, release_dir = svc.resolve_deploy_version_and_dir(
            session_dir, session_id, config, store, version,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    compose_path = release_dir / svc.DEPLOY_COMPOSE_FILE
    if not compose_path.is_file():
        raise HTTPException(404, "Deploy compose file not found")
    try:
        result = svc.run_compose(release_dir, "up", "-d", compose_file=svc.DEPLOY_COMPOSE_FILE)
    except (FileNotFoundError, RuntimeError) as exc:
        raise HTTPException(500, str(exc)) from exc
    deploy_service = svc.compose_deploy_service_name(config)
    try:
        store.set_deploy_meta(session_id, deploy_version=target_version, deploy_service=deploy_service)
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    config = _get_config_or_404(session_id, "Session config missing")
    try:
        status = svc.compose_status(session_dir, config)
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    return {
        "ok": True,
        "details": result["stdout"],
        **{k: v for k, v in status.items() if k != "ports"},
        "deploy_version": config.deploy_version,
        "release_dir": str(release_dir),
        "ports": status["ports"],
    }


@router.post("/sessions/{session_id}/deploy/stop")
def stop_deploy_service(
    session_id: str,
    version: str | None = None,
    user_id: str = Depends(get_current_user_id),
):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = _get_config_or_404(session_id, "No deploy version exists")
    try:
        _target_version, release_dir = svc.resolve_deploy_version_and_dir(
            session_dir, session_id, config, store, version,
        )
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    compose_path = release_dir / svc.DEPLOY_COMPOSE_FILE
    if not compose_path.is_file():
        raise HTTPException(404, "Deploy compose file not found")
    try:
        result = svc.run_compose(release_dir, "down", compose_file=svc.DEPLOY_COMPOSE_FILE)
    except (FileNotFoundError, RuntimeError) as exc:
        raise HTTPException(500, str(exc)) from exc
    return {"ok": True, "details": result["stdout"]}
