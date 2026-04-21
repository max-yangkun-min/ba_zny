"""Vibe coding routes: create and manage vibe coding sessions."""

from __future__ import annotations

import io
import logging
import re
import shutil
import time
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from functools import cache
from typing import Any, Literal
from urllib.parse import urlparse

from docker.client import DockerClient as _DockerSDKClient
from docker.errors import DockerException, ImageNotFound
from docker.models.containers import Container as _Container
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from python_on_whales import DockerClient
from python_on_whales.exceptions import DockerException as ComposeException

from blade_agent.host.sessions import TemplateId
from blade_agent.host.vibe_coding import VibeCodingConfig, VibeCodingSettings
from blade_agent.host.vibe_coding.store import VibeCodingConfigStore
from blade_agent.server.deps import get_current_user_id, get_engine, get_vibe_coding_store
from blade_agent.services.license import check_license, is_license_check_enabled

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/vibe-coding", tags=["vibe-coding"])

_COMPOSE_FILE = ".vibe_coding.docker-compose.yaml"
_DEPLOY_COMPOSE_FILE = "docker-compose.yaml"
_DEBUG_SERVICE_PREFIX = "debug"
_DEPLOY_SERVICE_PREFIX = "deploy"
_VERSION_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")

_CODING_TEMPLATE_CONFIGS: dict[str, dict[str, str]] = {
    "basic-app": {
        "debug_command": (
            'bash -c "'
            "cd /vibe_coding_workspace/backend && python -m pip install -r requirements.txt && python -m uvicorn app:app --port 80 --reload --host 0.0.0.0 &\n"
            "        cd /vibe_coding_workspace/frontend && npm install && npm run dev -- --port 5173 --host 0.0.0.0 &\n"
            "        wait\n"
            '      "'
        ),
        "deploy_command": (
            'bash -c "'
            "cd /vibe_coding_workspace/backend && python -m pip install -r requirements.txt && python -m uvicorn app:app --port 80 --reload --host 0.0.0.0 &\n"
            "        cd /vibe_coding_workspace/frontend && npm install && npm run dev -- --port 5173 --host 0.0.0.0 &\n"
            "        wait\n"
            '      "'
        ),
    },
    "electron-app": {
        "debug_command": (
            'bash -c "'
            "cd /vibe_coding_workspace && npm install && npm run dev -- --port 5173 --host 0.0.0.0\n"
            '      "'
        ),
        "deploy_command": (
            'bash -c "'
            "cd /vibe_coding_workspace && npm install && npm run dev -- --port 5173 --host 0.0.0.0\n"
            '      "'
        ),
    },
}


def _get_template_config(coding_template: str) -> dict[str, str]:
    """Return the template config for a coding_template, falling back to basic-app."""
    cfg = _CODING_TEMPLATE_CONFIGS.get(coding_template, _CODING_TEMPLATE_CONFIGS["basic-app"])
    if "image" not in cfg:
        cfg = {**cfg, "image": _settings().sandbox_image}
    return cfg


_DOCKER_COMPOSE_TEMPLATE = """\
services:
  {debug_service_name}:
    image: {sandbox_image}
    volumes:
      - {volume_prefix}/vibe_coding_workspace:/vibe_coding_workspace
    restart: always
    working_dir: /vibe_coding_workspace
    ports:
      - "{test_port}:5173"
    command: >
      {debug_command}
{environment}"""


_DOCKER_COMPOSE_DEPLOY_TEMPLATE = """\
services:
  {service_name}:
    image: {sandbox_image}
    volumes:
      - {volume_mount}/vibe_coding_workspace:/vibe_coding_workspace
    restart: always
    working_dir: /vibe_coding_workspace
    ports:
      - "{deploy_port}:5173"
    command: >
      {deploy_command}
{environment}"""


def _build_sandbox_environment_block() -> str:
    """Build the docker-compose ``environment:`` block for package registry mirrors."""
    settings = _settings()
    env_vars: list[str] = []
    if settings.sandbox_pip_index_url:
        env_vars.append(f"      - PIP_INDEX_URL={settings.sandbox_pip_index_url}")
        host = urlparse(settings.sandbox_pip_index_url).hostname
        if host:
            env_vars.append(f"      - PIP_TRUSTED_HOST={host}")
    if settings.sandbox_npm_config_registry:
        env_vars.append(f"      - NPM_CONFIG_REGISTRY={settings.sandbox_npm_config_registry}")
    if not env_vars:
        return ""
    return "    environment:\n" + "\n".join(env_vars) + "\n"


@cache
def _settings() -> VibeCodingSettings:
    return VibeCodingSettings()


def _resolve_templates_dir() -> Path:
    configured = _settings().templates_dir
    if configured:
        path = Path(configured).expanduser()
        if path.is_absolute():
            return path.resolve()
        repo_root = Path(__file__).resolve().parents[5]
        return (repo_root / path).resolve()
    repo_root = Path(__file__).resolve().parents[5]
    return repo_root / "coding_templates"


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


def _run_compose(
    session_dir: Path,
    *args: str,
    compose_file: str = _COMPOSE_FILE,
    timeout: int = 60,
) -> dict[str, Any]:
    compose_path = session_dir / compose_file
    if not compose_path.is_file():
        raise HTTPException(404, f"Compose file not found: {compose_path}")
    compose_client = DockerClient(compose_files=[str(compose_path)])
    t0 = time.monotonic()
    try:
        if args and args[0] == "up":
            compose_client.compose.up(detach="-d" in args)
        elif args and args[0] == "down":
            compose_client.compose.down()
        else:
            raise HTTPException(500, f"Unsupported compose command: {args[0] if args else '(none)'}")
        elapsed = time.monotonic() - t0
        logger.info("compose %s finished in %.2fs", " ".join(args), elapsed)
        return {"returncode": 0, "stdout": "", "stderr": "", "elapsed": round(elapsed, 3)}
    except ComposeException as exc:
        elapsed = time.monotonic() - t0
        logger.warning("compose %s failed after %.2fs: %s", " ".join(args), elapsed, exc)
        raise HTTPException(500, str(exc))


def _container_running(container_name: str) -> tuple[bool, list[dict[str, int]]]:
    """检查某个容器是否运行中，返回 (running, ports)。"""
    try:
        client = _DockerSDKClient.from_env()
        raw = client.containers.list(filters={"name": container_name})
        containers: list[_Container] = list(raw)  # type: ignore[assignment]
        # docker name filter 是子串匹配，确保容器名包含目标名称
        matched = [c for c in containers if container_name in (c.name or "")]
        if not matched:
            return False, []
        seen: set[tuple[int, int]] = set()
        ports: list[dict[str, int]] = []
        for container in matched:
            for port_proto, bindings in (container.ports or {}).items():
                if not bindings:
                    continue
                container_port = int(port_proto.split("/")[0])
                for binding in bindings:
                    host_port = int(binding["HostPort"])
                    pair = (host_port, container_port)
                    if pair not in seen:
                        seen.add(pair)
                        ports.append({"host_port": host_port, "container_port": container_port})
        return True, ports
    except DockerException as exc:
        raise HTTPException(500, f"Docker error: {exc}")


def _image_exists(image: str) -> bool:
    """检查本地是否存在指定 docker 镜像。"""
    try:
        _DockerSDKClient.from_env().images.get(image)
        return True
    except ImageNotFound:
        return False
    except DockerException:
        return False


def _next_deploy_version(
    current_version: str | None,
    bump: Literal["major", "minor", "patch"] = "patch",
) -> str:
    if not current_version:
        major, minor, patch = 0, 0, 0
    else:
        match = _VERSION_RE.fullmatch(current_version)
        if not match:
            major, minor, patch = 0, 0, 0
        else:
            major, minor, patch = map(int, match.groups())
    if bump == "major":
        return f"v{major + 1}.0.0"
    if bump == "minor":
        return f"v{major}.{minor + 1}.0"
    return f"v{major}.{minor}.{patch + 1}"


def _normalize_bump(value: str | None) -> Literal["major", "minor", "patch"]:
    if value == "major":
        return "major"
    if value == "minor":
        return "minor"
    return "patch"


def _release_dir(session_dir: Path, session_id: str, version: str) -> Path:
    return session_dir.parent.parent / "vibe_coding_release" / f"{session_id}@{version}"


def _snapshot_to_release(session_dir: Path, session_id: str, version: str) -> Path:
    workspace_dir = session_dir / "vibe_coding_workspace"
    if not workspace_dir.is_dir():
        raise HTTPException(404, "Workspace directory missing")

    target = _release_dir(session_dir, session_id, version)
    workspace_target = target / "vibe_coding_workspace"

    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True, exist_ok=True)
    shutil.copytree(
        workspace_dir,
        workspace_target,
        ignore=_ignore_release_entries,
        ignore_dangling_symlinks=False,
    )
    return target


def _deploy_workspace_mount(session_dir: Path, session_id: str, version: str) -> str:
    volume_prefix = _settings().volume_prefix
    if volume_prefix == ".":
        volume_prefix = str(session_dir.parent.parent)
    return f"{volume_prefix}/vibe_coding_release/{session_id}@{version}"


def _ignore_release_entries(path: str, names: list[str]) -> list[str]:
    ignored = set(
        shutil.ignore_patterns("node_modules", ".venv", "__pycache__")(path, names),
    )
    ignored.update(name for name in names if name.endswith(".pyc"))
    return list(ignored)


def _template_source_path(templates_dir: Path, code_template: str) -> Path:
    source_dir = templates_dir / code_template
    if source_dir.is_dir():
        return source_dir
    zip_path = templates_dir / f"{code_template}.zip"
    if zip_path.is_file():
        return zip_path
    raise HTTPException(404, f"找不到编码模版: {code_template}")


def _copy_template_into_workspace(source_path: Path, workspace_dir: Path) -> None:
    if source_path.is_dir():
        for entry in source_path.iterdir():
            target = workspace_dir / entry.name
            if entry.is_dir():
                shutil.copytree(entry, target)
            else:
                shutil.copy2(entry, target)
        return
    # 兼容旧的 zip 模板源
    import zipfile

    with zipfile.ZipFile(source_path, "r") as zf:
        zf.extractall(workspace_dir)


def _write_deploy_compose_file(
    release_dir: Path,
    session_id: str,
    version: str,
    session_dir: Path,
    deploy_port: int,
    coding_template: str,
    deploy_service: str | None = None,
) -> None:
    tmpl_cfg = _get_template_config(coding_template)
    service_name = _resolve_service_name(deploy_service, session_id, "deploy")
    compose_content = _DOCKER_COMPOSE_DEPLOY_TEMPLATE.format(
        service_name=service_name,
        deploy_port=deploy_port,
        sandbox_image=tmpl_cfg["image"],
        deploy_command=tmpl_cfg["deploy_command"],
        volume_mount=_deploy_workspace_mount(session_dir, session_id, version),
        environment=_build_sandbox_environment_block(),
    )
    compose_path = release_dir / _DEPLOY_COMPOSE_FILE
    compose_path.write_text(compose_content, encoding="utf-8")


def _resolve_service_name(
    service_name: str | None,
    session_id: str,
    kind: Literal["debug", "deploy"],
) -> str:
    if service_name:
        return service_name
    if kind == "debug":
        return f"{_DEBUG_SERVICE_PREFIX}-{session_id}"
    return f"{_DEPLOY_SERVICE_PREFIX}-{session_id}"


def _compose_debug_service_name(config: VibeCodingConfig) -> str:
    return _resolve_service_name(config.test_service, config.session_id, "debug")


def _compose_deploy_service_name(config: VibeCodingConfig) -> str:
    return _resolve_service_name(config.deploy_service, config.session_id, "deploy")


def _compose_status(session_dir: Path, config: VibeCodingConfig) -> dict[str, Any]:
    compose_path = session_dir / _COMPOSE_FILE
    if not compose_path.is_file():
        return {
            "running": False,
            "test_running": False,
            "deploy_running": False,
            "ports": [],
        }
    test_running, ports = _container_running(_compose_debug_service_name(config))
    deploy_running, _ = _container_running(_compose_deploy_service_name(config))
    return {
        "running": test_running,
        "test_running": test_running,
        "deploy_running": deploy_running,
        "ports": ports,
    }


def _compose_debug_status(config: VibeCodingConfig) -> dict[str, Any]:
    test_running, ports = _container_running(_compose_debug_service_name(config))
    return {
        "running": test_running,
        "test_running": test_running,
        "ports": ports,
    }


def _compose_deploy_status(config: VibeCodingConfig) -> dict[str, Any]:
    deploy_running, _ = _container_running(_compose_deploy_service_name(config))
    return {
        "deploy_running": deploy_running,
        "deploy_version": config.deploy_version,
        "deploy_port": config.deploy_port,
    }


def _resolve_deploy_version_and_dir(
    session_dir: Path,
    session_id: str,
    config: VibeCodingConfig,
    store: VibeCodingConfigStore,
    version: str | None,
) -> tuple[str, Path]:
    if version:
        record = store.get_deploy_record(session_id, version)
        if record is None:
            raise HTTPException(404, f"Deploy version not found: {version}")
        return version, Path(record.release_path)

    if not config.deploy_version:
        raise HTTPException(404, "No deploy version exists")
    return config.deploy_version, _release_dir(session_dir, session_id, config.deploy_version)


def _config_to_dict(config: VibeCodingConfig) -> dict[str, Any]:
    return {
        "session_id": config.session_id,
        "name": config.name,
        "coding_template": config.coding_template,
        "test_port": config.test_port,
        "deploy_port": config.deploy_port,
        "test_service": config.test_service,
        "deploy_service": config.deploy_service,
        "deploy_version": config.deploy_version,
        "max_version": config.max_version,
    }


class CreateVibeCodingSessionRequest(BaseModel):
    name: str = ""
    coding_template: str = "basic-app"
    test_port: int | None = None


class DeploySessionRequest(BaseModel):
    note: str = ""
    bump: str = "patch"


# -- 创建 session --


@router.post("/sessions")
def create_vibe_coding_session(
    body: CreateVibeCodingSessionRequest,
    user_id: str = Depends(get_current_user_id),
):
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    templates_dir = _resolve_templates_dir()
    source_path = _template_source_path(templates_dir, body.coding_template)

    engine = get_engine()
    session_id = engine.create_session(
        "",
        user_id=user_id,
        template_id=TemplateId.VIBE_CODING,
    )

    session_dir = engine.get_session_sandbox(session_id)
    workspace_dir = session_dir / "vibe_coding_workspace"
    workspace_dir.mkdir(parents=True, exist_ok=True)

    try:
        _copy_template_into_workspace(source_path, workspace_dir)
    except Exception as exc:
        raise HTTPException(500, f"拷贝模版失败: {exc}") from exc

    store = get_vibe_coding_store()
    debug_service = f"{_DEBUG_SERVICE_PREFIX}-{session_id}"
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

    volume_prefix = "."
    if _settings().volume_prefix != ".":
        volume_prefix = _settings().volume_prefix + "/" + session_id + "/workspace"
    tmpl_cfg = _get_template_config(body.coding_template)
    compose_content = _DOCKER_COMPOSE_TEMPLATE.format(
        debug_service_name=debug_service,
        test_port=config.test_port,
        volume_prefix=volume_prefix,
        sandbox_image=tmpl_cfg["image"],
        debug_command=tmpl_cfg["debug_command"],
        environment=_build_sandbox_environment_block(),
    )
    compose_path = session_dir / ".vibe_coding.docker-compose.yaml"
    compose_path.write_text(compose_content, encoding="utf-8")

    return {"session_id": session_id, "test_port": config.test_port}


# -- 全部 session 服务信息（仅数据库字段）--


@router.get("/sessions/status")
def get_all_sessions_status(user_id: str = Depends(get_current_user_id)):
    store = get_vibe_coding_store()
    configs = store.list_for_user(user_id)
    return {"items": [_config_to_dict(config) for config in configs]}


# -- 全部 session 测试服务状态 --


@router.get("/sessions/debug/status")
def get_all_debug_sessions_status(user_id: str = Depends(get_current_user_id)):
    store = get_vibe_coding_store()
    configs = store.list_for_user(user_id)
    items = []
    for config in configs:
        try:
            status = _compose_debug_status(config)
        except HTTPException:
            logger.exception("读取调试服务状态失败: %s", config.session_id)
            status = {"running": False, "test_running": False, "ports": []}
        items.append({"session_id": config.session_id, **status})
    return {"items": items}


@router.get("/sessions/{session_id}/debug/status")
def get_session_debug_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    config = get_vibe_coding_store().get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session config")
    try:
        status = _compose_debug_status(config)
    except HTTPException:
        logger.exception("读取调试服务状态失败: %s", session_id)
        status = {"running": False, "test_running": False, "ports": []}
    return {"session_id": session_id, **status}


# -- 更新调试服务 docker-compose 配置 --


@router.post("/sessions/{session_id}/update_debug_service")
def update_debug_service(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    """根据当前配置重新生成调试服务的 docker-compose 文件。"""
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session config")

    debug_service = config.test_service or f"{_DEBUG_SERVICE_PREFIX}-{session_id}"
    tmpl_cfg = _get_template_config(config.coding_template)

    volume_prefix = "."
    if _settings().volume_prefix != ".":
        volume_prefix = _settings().volume_prefix + "/" + session_id + "/workspace"

    compose_content = _DOCKER_COMPOSE_TEMPLATE.format(
        debug_service_name=debug_service,
        test_port=config.test_port,
        volume_prefix=volume_prefix,
        sandbox_image=tmpl_cfg["image"],
        debug_command=tmpl_cfg["debug_command"],
        environment=_build_sandbox_environment_block(),
    )
    compose_path = session_dir / _COMPOSE_FILE
    compose_path.write_text(compose_content, encoding="utf-8")

    return {"ok": True, "session_id": session_id}


@router.post("/sessions/{session_id}/deploy")
def deploy_session_service(
    session_id: str,
    body: DeploySessionRequest | None = None,
    user_id: str = Depends(get_current_user_id),
):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "Not a vibe coding session")

    bump = _normalize_bump(body.bump if body is not None else "patch")
    release_version = _next_deploy_version(config.max_version or config.deploy_version, bump)
    deploy_port = store.get_or_allocate_deploy_port(session_id)
    deploy_service = _compose_deploy_service_name(config)
    release_dir = _snapshot_to_release(session_dir, session_id, release_version)
    _write_deploy_compose_file(
        release_dir,
        session_id,
        release_version,
        session_dir,
        deploy_port,
        coding_template=config.coding_template,
        deploy_service=deploy_service,
    )
    try:
        store.create_deploy_record(
            session_id,
            release_version,
            str(release_dir),
            body.note.strip() if body and body.note is not None else None,
        )
        store.set_deploy_meta(
            session_id,
            max_version=release_version,
            deploy_service=deploy_service,
        )
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    config = store.get(session_id)
    if config is None:
        raise HTTPException(500, "Failed to read vibe coding session config after deploy")
    return {
        "ok": True,
        "version": release_version,
        "deploy_port": deploy_port,
        "release_dir": str(release_dir),
        **_config_to_dict(config),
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
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session config")

    status = _compose_status(session_dir, config)
    if status["deploy_running"] and config.deploy_version == version:
        raise HTTPException(
            409,
            "该版本正在运行中，需先停止部署服务后再删除。",
        )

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


# -- 单个 session 服务状态 --


@router.get("/sessions/{session_id}/status")
def get_session_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session config")
    return _config_to_dict(config)


@router.get("/sessions/{session_id}/deploy/status")
def get_deploy_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session")
    return _compose_deploy_status(config)


# -- 启动测试服务 --


@router.post("/sessions/{session_id}/start")
def start_session_service(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    config = get_vibe_coding_store().get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session config")
    tmpl_cfg = _get_template_config(config.coding_template)
    image = tmpl_cfg["image"]
    if not _image_exists(image):
        raise HTTPException(500, f"测试沙盒 {image} 不存在")
    result = _run_compose(session_dir, "up", "-d")
    if result["returncode"] != 0:
        raise HTTPException(500, result["stderr"] or "docker-compose up failed")
    return {"ok": True, "details": result["stdout"]}


# -- 关闭测试服务 --


@router.post("/sessions/{session_id}/stop")
def stop_session_service(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    result = _run_compose(session_dir, "down")
    if result["returncode"] != 0:
        raise HTTPException(500, result["stderr"] or "docker-compose down failed")
    return {"ok": True, "details": result["stdout"]}


@router.post("/sessions/{session_id}/deploy/start")
def start_deploy_service(
    session_id: str,
    version: str | None = None,
    user_id: str = Depends(get_current_user_id),
):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No deploy version exists")
    target_version, release_dir = _resolve_deploy_version_and_dir(session_dir, session_id, config, store, version)
    deploy_service = _compose_deploy_service_name(config)
    compose_path = release_dir / _DEPLOY_COMPOSE_FILE
    if not compose_path.is_file():
        raise HTTPException(404, "Deploy compose file not found")
    result = _run_compose(
        release_dir,
        "up",
        "-d",
        compose_file=_DEPLOY_COMPOSE_FILE,
    )
    if result["returncode"] != 0:
        raise HTTPException(500, result["stderr"] or "deploy compose up failed")
    try:
        store.set_deploy_meta(
            session_id,
            deploy_version=target_version,
            deploy_service=deploy_service,
        )
    except RuntimeError as exc:
        raise HTTPException(500, str(exc)) from exc
    config = store.get(session_id)
    if config is None:
        raise HTTPException(500, "Session config missing")
    status = _compose_status(session_dir, config)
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
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No deploy version exists")
    _target_version, release_dir = _resolve_deploy_version_and_dir(session_dir, session_id, config, store, version)
    compose_path = release_dir / _DEPLOY_COMPOSE_FILE
    if not compose_path.is_file():
        raise HTTPException(404, "Deploy compose file not found")
    result = _run_compose(
        release_dir,
        "down",
        compose_file=_DEPLOY_COMPOSE_FILE,
    )
    if result["returncode"] != 0:
        raise HTTPException(500, result["stderr"] or "deploy compose down failed")
    return {"ok": True, "details": result["stdout"]}


# -- 预览服务可达性探测（服务端代理，避免浏览器 CORS 限制）--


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


# -- 导出 session workspace --


@router.get("/sessions/{session_id}/export")
def export_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    """将 workspace 目录打包为 zip 导出，过滤 node_modules 等无用文件。"""
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None:
        raise HTTPException(404, "No vibe coding session config")

    engine = get_engine()
    session_root = engine.get_session_sandbox(session_id).parent

    _IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}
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


# -- 导入 session workspace --


@router.post("/sessions/import")
def import_session(
    file: UploadFile = File(...),
    name: str = Form(""),
    coding_template: str = Form("basic-app"),
    user_id: str = Depends(get_current_user_id),
):
    """从导出的 zip 创建新 session，重新分配端口。"""
    if is_license_check_enabled():
        result = check_license()
        if not result["validate"]:
            raise HTTPException(500, "License无效  " + result.get("message", ""))

    content = file.file.read()
    try:
        zf = zipfile.ZipFile(io.BytesIO(content))
    except zipfile.BadZipFile as exc:
        raise HTTPException(400, f"无效的 zip 文件: {exc}") from exc

    engine = get_engine()
    session_id = engine.create_session(
        "",
        user_id=user_id,
        template_id=TemplateId.VIBE_CODING,
    )

    _IGNORED_DIRS = {"node_modules", ".venv", "__pycache__"}

    session_root = engine.get_session_sandbox(session_id).parent
    session_root.mkdir(parents=True, exist_ok=True)

    try:
        # 找到 zip 内的根目录名（第一层），解压时去掉这层
        all_names = zf.namelist()
        top_dirs = {Path(n).parts[0] for n in all_names if len(Path(n).parts) > 1}
        strip_prefix = ""
        if len(top_dirs) == 1:
            strip_prefix = top_dirs.pop() + "/"

        for member in all_names:
            rel = member[len(strip_prefix) :] if strip_prefix and member.startswith(strip_prefix) else member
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
    debug_service = f"{_DEBUG_SERVICE_PREFIX}-{session_id}"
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

    volume_prefix = "."
    if _settings().volume_prefix != ".":
        volume_prefix = _settings().volume_prefix + "/" + session_id + "/workspace"
    tmpl_cfg = _get_template_config(coding_template)
    compose_content = _DOCKER_COMPOSE_TEMPLATE.format(
        debug_service_name=debug_service,
        test_port=config.test_port,
        volume_prefix=volume_prefix,
        sandbox_image=tmpl_cfg["image"],
        debug_command=tmpl_cfg["debug_command"],
        environment=_build_sandbox_environment_block(),
    )
    sandbox_dir = engine.get_session_sandbox(session_id)
    compose_path = sandbox_dir / _COMPOSE_FILE
    compose_path.write_text(compose_content, encoding="utf-8")

    return {"session_id": session_id, "test_port": config.test_port}


# -- 删除 session --


@router.delete("/sessions/{session_id}")
def delete_vibe_coding_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    store.delete(session_id)
    engine = get_engine()
    engine.delete_session(session_id)
    return {"ok": True}
