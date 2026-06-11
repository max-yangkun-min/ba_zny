"""Vibe coding service: core business logic for vibe coding sessions."""

from __future__ import annotations

import logging
import re
import shutil
import time
import zipfile
from functools import cache
from pathlib import Path
from collections.abc import Callable
from typing import Any, Literal
from urllib.parse import urlparse

from docker.client import DockerClient as _DockerSDKClient
from docker.errors import DockerException, ImageNotFound
from docker.models.containers import Container as _Container

from blade_agent.host.container_paths import container_workspace_path
from blade_agent.host.network_env import NetworkEnv, resolve_registry
from blade_agent.host.vibe_coding import VibeCodingConfig, VibeCodingSettings
from blade_agent.host.vibe_coding.store import VibeCodingConfigStore

logger = logging.getLogger(__name__)

_network_env_getter: Callable[[], NetworkEnv] | None = None


def set_network_env_getter(getter: Callable[[], NetworkEnv]) -> None:
    global _network_env_getter  # noqa: PLW0603
    _network_env_getter = getter


# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

COMPOSE_FILE = ".vibe_coding.docker-compose.yaml"
DEPLOY_COMPOSE_FILE = "docker-compose.yaml"
DEBUG_SERVICE_PREFIX = "debug"
DEPLOY_SERVICE_PREFIX = "deploy"
_VERSION_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
_TEMPLATE_COPY_IGNORES = {
    ".git",
    ".venv",
    "__pycache__",
    "dist",
    "node_modules",
}

CODING_TEMPLATE_CONFIGS: dict[str, dict[str, str]] = {
    "basic-app": {
        "debug_command": (
            'bash -c "'
            "        mkdir -p {workspace_dir}/backend/logs {workspace_dir}/frontend/logs;\n"
            "        cd {workspace_dir}/frontend && npm install 2>{workspace_dir}/frontend/logs/startup.error.log && npm run dev -- --port 5173 --host 0.0.0.0 &\n"
            "        cd {workspace_dir}/backend && python -m pip install -r requirements.txt 2>{workspace_dir}/backend/logs/startup.error.log && python -m uvicorn app:app --port 80 --host 0.0.0.0 &\n"
            "        wait\n"
            '      "'
        ),
        "deploy_command": (
            'bash -c "'
            "        mkdir -p {workspace_dir}/backend/logs {workspace_dir}/frontend/logs;\n"
            "        cd {workspace_dir}/frontend && npm install 2>{workspace_dir}/frontend/logs/startup.error.log && npm run dev -- --port 5173 --host 0.0.0.0 &\n"
            "        cd {workspace_dir}/backend && python -m pip install -r requirements.txt 2>{workspace_dir}/backend/logs/startup.error.log && python -m uvicorn app:app --port 80 --host 0.0.0.0 &\n"
            "        wait\n"
            '      "'
        ),
    },
    "electron-app": {
        "debug_command": (
            'bash -c "'
            "mkdir -p {workspace_dir}/logs;\n"
            "cd {workspace_dir} && npm install 2>{workspace_dir}/logs/startup.error.log && npm run dev -- --port 5173 --host 0.0.0.0\n"
            '      "'
        ),
        "deploy_command": (
            'bash -c "'
            "mkdir -p {workspace_dir}/logs;\n"
            "cd {workspace_dir} && npm install 2>{workspace_dir}/logs/startup.error.log && npm run dev -- --port 5173 --host 0.0.0.0\n"
            '      "'
        ),
    },
}

_DOCKER_COMPOSE_TEMPLATE = """\
services:
  {debug_service_name}:
    image: {sandbox_image}
    volumes:
      - {volume_prefix}:{workspace_dir}
    restart: always
    working_dir: {workspace_dir}
    ports:
      - "{test_port}:5173"
    extra_hosts:
      # Linux 原生 docker 上 host.docker.internal 不会自动可用,
      # 这一条让 sandbox 内能访问宿主机服务(LLM gateway / blade-agent /
      # skill-registry 等)。Docker Desktop (mac/win) 默认就有,加这条无副作用。
      - "host.docker.internal:host-gateway"
    command: >
      {debug_command}
{environment}"""

_DOCKER_COMPOSE_DEPLOY_TEMPLATE = """\
services:
  {service_name}:
    image: {sandbox_image}
    volumes:
      - {volume_mount}:{workspace_dir}
    restart: always
    working_dir: {workspace_dir}
    ports:
      - "{deploy_port}:5173"
    extra_hosts:
      - "host.docker.internal:host-gateway"
    command: >
      {deploy_command}
{environment}"""


# ---------------------------------------------------------------------------
# Settings helpers
# ---------------------------------------------------------------------------


@cache
def settings() -> VibeCodingSettings:
    return VibeCodingSettings()


def resolve_templates_dir() -> Path:
    configured = settings().templates_dir
    repo_root = Path(__file__).resolve().parents[4]
    if configured:
        path = Path(configured).expanduser()
        if path.is_absolute():
            return path.resolve()
        return (repo_root / path).resolve()
    return repo_root / "coding_templates"


# ---------------------------------------------------------------------------
# Template helpers
# ---------------------------------------------------------------------------


def get_template_config(coding_template: str) -> dict[str, str]:
    """Return the template config for a coding_template, falling back to basic-app."""
    cfg = CODING_TEMPLATE_CONFIGS.get(coding_template, CODING_TEMPLATE_CONFIGS["basic-app"])
    if "image" not in cfg:
        cfg = {**cfg, "image": settings().sandbox_image}
    return cfg


def template_source_path(templates_dir: Path, code_template: str) -> Path:
    source_dir = templates_dir / code_template
    if source_dir.is_dir():
        return source_dir
    zip_path = templates_dir / f"{code_template}.zip"
    if zip_path.is_file():
        return zip_path
    raise FileNotFoundError(f"找不到编码模版: {code_template}")


def copy_template_into_workspace(source_path: Path, workspace_dir: Path) -> None:
    if source_path.is_dir():
        for entry in source_path.iterdir():
            if entry.name in _TEMPLATE_COPY_IGNORES:
                continue
            target = workspace_dir / entry.name
            if entry.is_dir():
                shutil.copytree(
                    entry,
                    target,
                    ignore=shutil.ignore_patterns(*_TEMPLATE_COPY_IGNORES, "*.pyc"),
                )
            else:
                shutil.copy2(entry, target)
        return
    with zipfile.ZipFile(source_path, "r") as zf:
        zf.extractall(workspace_dir)


# ---------------------------------------------------------------------------
# Environment / compose helpers
# ---------------------------------------------------------------------------


def build_sandbox_environment_block(
    network_env: NetworkEnv | None = None,
) -> str:
    """Build the docker-compose ``environment:`` block for package registry mirrors."""
    s = settings()
    pip_url = s.sandbox_pip_index_url
    npm_url = s.sandbox_npm_config_registry
    if network_env is not None:
        pip_url, npm_url = resolve_registry(
            configured_pip=pip_url, configured_npm=npm_url, network_env=network_env,
        )
    env_vars: list[str] = []
    if pip_url:
        env_vars.append(f"      - PIP_INDEX_URL={pip_url}")
        host = urlparse(pip_url).hostname
        if host:
            env_vars.append(f"      - PIP_TRUSTED_HOST={host}")
    if npm_url:
        env_vars.append(f"      - NPM_CONFIG_REGISTRY={npm_url}")
    if not env_vars:
        return ""
    return "    environment:\n" + "\n".join(env_vars) + "\n"


def generate_debug_compose_content(
    debug_service_name: str,
    test_port: int,
    session_id: str,
    coding_template: str,
) -> str:
    """Generate docker-compose YAML content for the debug service."""
    volume_prefix = "."
    if settings().volume_prefix != ".":
        volume_prefix = settings().volume_prefix + "/" + session_id + "/workspace"
    tmpl_cfg = get_template_config(coding_template)
    workspace_dir = container_workspace_path(session_id)
    return _DOCKER_COMPOSE_TEMPLATE.format(
        debug_service_name=debug_service_name,
        test_port=test_port,
        volume_prefix=volume_prefix,
        workspace_dir=workspace_dir,
        sandbox_image=tmpl_cfg["image"],
        debug_command=tmpl_cfg["debug_command"].format(workspace_dir=workspace_dir),
        environment=build_sandbox_environment_block(_network_env_getter() if _network_env_getter else None),
    )


def run_compose(
    session_dir: Path,
    *args: str,
    compose_file: str = COMPOSE_FILE,
    timeout: int = 60,
) -> dict[str, Any]:
    import subprocess

    compose_path = session_dir / compose_file
    if not compose_path.is_file():
        raise FileNotFoundError(f"Compose file not found: {compose_path}")
    if not args:
        raise ValueError("Unsupported compose command: (none)")
    sub: str = args[0]
    if sub == "up":
        cmd = ["docker", "compose", "--file", str(compose_path), "up", "--detach"]
    elif sub == "down":
        cmd = ["docker", "compose", "--file", str(compose_path), "down"]
    else:
        raise ValueError(f"Unsupported compose command: {sub}")
    t0 = time.monotonic()
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    elapsed = time.monotonic() - t0
    if proc.returncode != 0:
        stderr = (proc.stderr or "").strip()
        stdout = (proc.stdout or "").strip()
        logger.warning(
            "compose %s failed after %.2fs (exit=%s): %s",
            " ".join(args),
            elapsed,
            proc.returncode,
            stderr or stdout,
        )
        detail = stderr or stdout or "未捕获到输出"
        if "manifest unknown" in detail or "not found" in detail.lower():
            raise RuntimeError(f"Docker 镜像拉取失败，请确认镜像存在并已配置好仓库凭证：{detail}")
        if "Cannot connect to the Docker daemon" in detail:
            raise RuntimeError(_friendly_docker_error(Exception(detail)))
        raise RuntimeError(f"docker compose {sub} 执行失败：{detail}")
    logger.info("compose %s finished in %.2fs", " ".join(args), elapsed)
    return {
        "returncode": 0,
        "stdout": proc.stdout or "",
        "stderr": proc.stderr or "",
        "elapsed": round(elapsed, 3),
    }


# ---------------------------------------------------------------------------
# Docker helpers
# ---------------------------------------------------------------------------


def _friendly_docker_error(exc: Exception) -> str:
    """将 Docker 连接失败等错误翻译为面向用户的中文提示。"""
    msg = str(exc)
    if (
        "FileNotFoundError" in msg
        or "Cannot connect to the Docker daemon" in msg
        or "Connection aborted" in msg
        or "ConnectionRefusedError" in msg
    ):
        return "无法连接到 Docker，请确认 Docker（如 OrbStack / Docker Desktop）已启动后重试。"
    return f"Docker 调用失败：{msg}"


def container_running(container_name: str) -> tuple[bool, list[dict[str, int]]]:
    """Check whether a container is running; return (running, ports)."""
    try:
        client = _DockerSDKClient.from_env()
        raw = client.containers.list(filters={"name": container_name})
        containers: list[_Container] = list(raw)  # type: ignore[assignment]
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
        raise RuntimeError(_friendly_docker_error(exc)) from exc


def image_exists(image: str) -> bool:
    """Check whether a docker image exists locally."""
    try:
        _DockerSDKClient.from_env().images.get(image)
        return True
    except ImageNotFound:
        return False
    except DockerException as exc:
        raise RuntimeError(_friendly_docker_error(exc)) from exc


# ---------------------------------------------------------------------------
# Version helpers
# ---------------------------------------------------------------------------


def next_deploy_version(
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


def normalize_bump(value: str | None) -> Literal["major", "minor", "patch"]:
    if value == "major":
        return "major"
    if value == "minor":
        return "minor"
    return "patch"


# ---------------------------------------------------------------------------
# Release / deploy helpers
# ---------------------------------------------------------------------------


def release_dir(session_dir: Path, session_id: str, version: str) -> Path:
    return session_dir.parent.parent / "vibe_coding_release" / f"{session_id}@{version}"


def _ignore_release_entries(path: str, names: list[str]) -> list[str]:
    ignored = set(
        shutil.ignore_patterns("node_modules", ".venv", "__pycache__")(path, names),
    )
    ignored.update(name for name in names if name.endswith(".pyc"))
    return list(ignored)


def snapshot_to_release(session_dir: Path, session_id: str, version: str) -> Path:
    workspace_dir = session_dir
    if not workspace_dir.is_dir():
        raise FileNotFoundError("Workspace directory missing")

    target = release_dir(session_dir, session_id, version)

    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(
        workspace_dir,
        target,
        ignore=_ignore_release_entries,
        ignore_dangling_symlinks=False,
    )
    return target


def deploy_workspace_mount(session_dir: Path, session_id: str, version: str) -> str:
    volume_prefix = settings().volume_prefix
    if volume_prefix == ".":
        volume_prefix = str(session_dir.parent.parent)
    return f"{volume_prefix}/vibe_coding_release/{session_id}@{version}"


def write_deploy_compose_file(
    release_dir_path: Path,
    session_id: str,
    version: str,
    session_dir: Path,
    deploy_port: int,
    coding_template: str,
    deploy_service: str | None = None,
) -> None:
    tmpl_cfg = get_template_config(coding_template)
    service_name = resolve_service_name(deploy_service, session_id, "deploy")
    workspace_dir = container_workspace_path(session_id)
    compose_content = _DOCKER_COMPOSE_DEPLOY_TEMPLATE.format(
        service_name=service_name,
        deploy_port=deploy_port,
        sandbox_image=tmpl_cfg["image"],
        deploy_command=tmpl_cfg["deploy_command"].format(workspace_dir=workspace_dir),
        volume_mount=deploy_workspace_mount(session_dir, session_id, version),
        workspace_dir=workspace_dir,
        environment=build_sandbox_environment_block(_network_env_getter() if _network_env_getter else None),
    )
    compose_path = release_dir_path / DEPLOY_COMPOSE_FILE
    compose_path.write_text(compose_content, encoding="utf-8")


# ---------------------------------------------------------------------------
# Service name helpers
# ---------------------------------------------------------------------------


def resolve_service_name(
    service_name: str | None,
    session_id: str,
    kind: Literal["debug", "deploy"],
) -> str:
    if service_name:
        return service_name
    if kind == "debug":
        return f"{DEBUG_SERVICE_PREFIX}-{session_id}"
    return f"{DEPLOY_SERVICE_PREFIX}-{session_id}"


def compose_debug_service_name(config: VibeCodingConfig) -> str:
    return resolve_service_name(config.test_service, config.session_id, "debug")


def compose_deploy_service_name(config: VibeCodingConfig) -> str:
    return resolve_service_name(config.deploy_service, config.session_id, "deploy")


# ---------------------------------------------------------------------------
# Status helpers
# ---------------------------------------------------------------------------


def compose_status(session_dir: Path, config: VibeCodingConfig) -> dict[str, Any]:
    compose_path = session_dir / COMPOSE_FILE
    if not compose_path.is_file():
        return {
            "running": False,
            "test_running": False,
            "deploy_running": False,
            "ports": [],
        }
    test_running, ports = container_running(compose_debug_service_name(config))
    deploy_running, _ = container_running(compose_deploy_service_name(config))
    return {
        "running": test_running,
        "test_running": test_running,
        "deploy_running": deploy_running,
        "ports": ports,
    }


def compose_debug_status(config: VibeCodingConfig) -> dict[str, Any]:
    test_running, ports = container_running(compose_debug_service_name(config))
    return {
        "running": test_running,
        "test_running": test_running,
        "ports": ports,
    }


def compose_deploy_status(config: VibeCodingConfig) -> dict[str, Any]:
    deploy_running, _ = container_running(compose_deploy_service_name(config))
    return {
        "deploy_running": deploy_running,
        "deploy_version": config.deploy_version,
        "deploy_port": config.deploy_port,
    }


def resolve_deploy_version_and_dir(
    session_dir: Path,
    session_id: str,
    config: VibeCodingConfig,
    store: VibeCodingConfigStore,
    version: str | None,
) -> tuple[str, Path]:
    if version:
        record = store.get_deploy_record(session_id, version)
        if record is None:
            raise LookupError(f"Deploy version not found: {version}")
        return version, Path(record.release_path)

    if not config.deploy_version:
        raise LookupError("No deploy version exists")
    return config.deploy_version, release_dir(session_dir, session_id, config.deploy_version)


def config_to_dict(config: VibeCodingConfig) -> dict[str, Any]:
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
