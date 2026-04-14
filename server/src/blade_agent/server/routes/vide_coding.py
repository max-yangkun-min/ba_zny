"""Vibe coding routes: create and manage vibe coding sessions."""

from __future__ import annotations

import logging
import time
import urllib.request
import zipfile
from functools import cache
from pathlib import Path
from typing import Any

from docker.client import DockerClient as _DockerSDKClient
from docker.errors import DockerException, ImageNotFound
from docker.models.containers import Container as _Container
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from python_on_whales import DockerClient
from python_on_whales.exceptions import DockerException as ComposeException

from blade_agent.host.sessions import TemplateId
from blade_agent.host.vibe_coding import VibeCodingConfig, VibeCodingSettings
from blade_agent.server.deps import get_current_user_id, get_engine, get_vibe_coding_store
from blade_agent.services.license import check_license, is_license_check_enabled

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/vibe-coding", tags=["vibe-coding"])

_COMPOSE_FILE = ".vibe_coding.docker-compose.yaml"

_DOCKER_COMPOSE_TEMPLATE = """\
services:
  svc-{session_id}:
    image: {sandbox_image}:{coding_template}
    volumes:
      - {volume_prefix}/vibe_coding_workspace:/vibe_coding_workspace
    working_dir: /vibe_coding_workspace
    ports:
      - "{test_port}:5173"
    command: >
      bash -c "
        cd /vibe_coding_workspace/backend && uv sync && uv run uvicorn app:app --port 80 --reload --host 0.0.0.0 &
        cd /vibe_coding_workspace/frontend && npm install && npm run dev -- --port 5173 --host 0.0.0.0 &
        wait
      "
"""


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


def _run_compose(session_dir: Path, *args: str, timeout: int = 60) -> dict[str, Any]:
    compose_file = session_dir / _COMPOSE_FILE
    compose_client = DockerClient(compose_files=[str(compose_file)])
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


def _compose_status(session_dir: Path, config: VibeCodingConfig) -> dict[str, Any]:
    compose_path = session_dir / _COMPOSE_FILE
    if not compose_path.is_file():
        return {
            "running": False,
            "test_running": False,
            "deploy_running": False,
            "ports": [],
        }
    test_running, ports = _container_running(config.test_service or f"svc-{config.session_id}")
    deploy_running = False
    if config.deploy_service:
        deploy_running, _ = _container_running(config.deploy_service)
    return {
        "running": test_running,
        "test_running": test_running,
        "deploy_running": deploy_running,
        "ports": ports,
    }


def _config_to_dict(config: VibeCodingConfig) -> dict[str, Any]:
    return {
        "session_id": config.session_id,
        "name": config.name,
        "coding_template": config.coding_template,
        "test_port": config.test_port,
        "deploy_port": config.deploy_port,
        "test_service": config.test_service,
        "deploy_service": config.deploy_service,
    }


class CreateVibeCodingSessionRequest(BaseModel):
    name: str = ""
    coding_template: str = "basic-app"
    test_port: int | None = None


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
    zip_path = templates_dir / f"{body.coding_template}.zip"
    print(zip_path)
    if not zip_path.is_file():
        raise HTTPException(404, f"找不到编码模版: {body.coding_template}")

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
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(workspace_dir)
    except Exception as exc:
        raise HTTPException(500, f"解压模版失败: {exc}") from exc

    store = get_vibe_coding_store()
    try:
        config = store.create(
            session_id=session_id,
            name=body.name.strip(),
            coding_template=body.coding_template,
            test_port=body.test_port,
            test_service=f"svc-{session_id}",
        )
    except RuntimeError as exc:
        raise HTTPException(503, str(exc)) from exc

    volume_prefix = "."
    if _settings().volume_prefix != ".":
        volume_prefix = _settings().volume_prefix + "/" + session_id
    compose_content = _DOCKER_COMPOSE_TEMPLATE.format(
        session_id=session_id,
        coding_template=body.coding_template,
        test_port=config.test_port,
        volume_prefix=volume_prefix,
        sandbox_image=_settings().sandbox_image,
    )
    compose_path = session_dir / ".vibe_coding.docker-compose.yaml"
    compose_path.write_text(compose_content, encoding="utf-8")

    return {"session_id": session_id, "test_port": config.test_port}


# -- 全部 session 服务状态（需在 /{session_id}/... 路由之前注册）--


@router.get("/sessions/status")
def get_all_sessions_status(user_id: str = Depends(get_current_user_id)):
    store = get_vibe_coding_store()
    engine = get_engine()
    configs = store.list_for_user(user_id)
    items = []
    for config in configs:
        session_dir = engine.get_session_sandbox(config.session_id)
        status = _compose_status(session_dir, config)
        items.append({**_config_to_dict(config), **status})
    return {"items": items}


# -- 单个 session 服务状态 --


@router.get("/sessions/{session_id}/status")
def get_session_status(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    status = _compose_status(session_dir, config)  # type: ignore[arg-type]
    return {**_config_to_dict(config), **status}  # type: ignore[arg-type]


# -- 启动测试服务 --


@router.post("/sessions/{session_id}/start")
def start_session_service(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    config = store.get(session_id)
    image = f"{_settings().sandbox_image}:{config.coding_template}"  # type: ignore[union-attr]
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


# -- 预览服务可达性探测（服务端代理，避免浏览器 CORS 限制）--


@router.get("/sessions/{session_id}/probe")
def probe_session_service(session_id: str, user_id: str = Depends(get_current_user_id)):
    session_dir = _require_owned_vibe_session(session_id, user_id)  # noqa: F841
    store = get_vibe_coding_store()
    config = store.get(session_id)
    if config is None or not config.test_port:
        return {"reachable": False}
    url = f"http://127.0.0.1:{config.test_port}/"
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=3) as resp:
            reachable = resp.status < 500
    except Exception:
        reachable = False
    return {"reachable": reachable}


# -- 删除 session --


@router.delete("/sessions/{session_id}")
def delete_vibe_coding_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    store.delete(session_id)
    engine = get_engine()
    engine.delete_session(session_id)
    return {"ok": True}
