"""Vibe coding routes: create and manage vibe coding sessions."""

from __future__ import annotations

import logging
import re
import subprocess
import time
import zipfile
from functools import cache
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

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
    image: vibe_coding_sandbox:{coding_template}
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
    cmd = ["docker-compose", "-f", _COMPOSE_FILE, *args]
    print(f"[vibe-coding] run: {' '.join(cmd)} (cwd={session_dir})")
    t0 = time.monotonic()
    try:
        result = subprocess.run(
            cmd,
            cwd=session_dir,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        elapsed = time.monotonic() - t0
        print(f"docker-compose {' '.join(args)} finished in {elapsed:.2f}s (rc={result.returncode})")
        logger.info(
            "docker-compose %s finished in %.2fs (rc=%d)",
            " ".join(args),
            elapsed,
            result.returncode,
        )
        return {
            "returncode": result.returncode,
            "stdout": result.stdout.strip(),
            "stderr": result.stderr.strip(),
            "elapsed": round(elapsed, 3),
        }
    except subprocess.TimeoutExpired:
        elapsed = time.monotonic() - t0
        logger.warning("docker-compose %s timed out after %.2fs", " ".join(args), elapsed)
        raise HTTPException(504, "Docker compose command timed out")
    except FileNotFoundError:
        raise HTTPException(500, "docker-compose not found")


# 匹配 docker ports 字符串，例如 "0.0.0.0:21000->5173/tcp, :::21000->5173/tcp"
_PORT_PATTERN = re.compile(r":(\d+)->(\d+)/")


def _parse_ports(ports_str: str) -> list[dict[str, int]]:
    """从 docker ps --format '{{.Ports}}' 输出中解析端口映射，去重。"""
    seen: set[tuple[int, int]] = set()
    result = []
    for host_str, container_str in _PORT_PATTERN.findall(ports_str):
        pair = (int(host_str), int(container_str))
        if pair not in seen:
            seen.add(pair)
            result.append({"host_port": pair[0], "container_port": pair[1]})
    return result


def _container_running(container_name: str) -> tuple[bool, list[dict[str, int]]]:
    """检查某个容器是否运行中，返回 (running, ports)。"""
    try:
        # 用 {{.Names}}\t{{.Ports}} 分两列输出，Names 非空即运行中
        result = subprocess.run(
            [
                "docker",
                "ps",
                "--filter",
                f"name={container_name}",
                "--format",
                "{{.Names}}\t{{.Ports}}",
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        output = result.stdout.strip()
        print(f"[vibe-coding] docker ps filter=name={container_name!r} rc={result.returncode} output={output!r}")
        if result.returncode != 0 or not output:
            return False, []
        # 每行一个容器，取所有 Ports 列合并解析
        ports_str = " ".join(line.split("\t", 1)[1] for line in output.splitlines() if "\t" in line)
        return True, _parse_ports(ports_str)
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "docker ps timed out")
    except FileNotFoundError:
        raise HTTPException(500, "docker not found")


def _image_exists(image: str) -> bool:
    """检查本地是否存在指定 docker 镜像。"""
    try:
        result = subprocess.run(
            ["docker", "image", "inspect", image],
            capture_output=True,
            timeout=10,
        )
        return result.returncode == 0
    except (subprocess.TimeoutExpired, FileNotFoundError):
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

    compose_content = _DOCKER_COMPOSE_TEMPLATE.format(
        session_id=session_id,
        coding_template=body.coding_template,
        test_port=config.test_port,
        volume_prefix=_settings().volume_prefix,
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
    image = f"vibe_coding_sandbox:{config.coding_template}"  # type: ignore[union-attr]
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


# -- 删除 session --


@router.delete("/sessions/{session_id}")
def delete_vibe_coding_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    _require_owned_vibe_session(session_id, user_id)
    store = get_vibe_coding_store()
    store.delete(session_id)
    engine = get_engine()
    engine.delete_session(session_id)
    return {"ok": True}
