"""Startup checks for the required Docker sandbox runtime."""

from __future__ import annotations

from dataclasses import dataclass
import io
import logging
import tarfile

logger = logging.getLogger(__name__)
_manifests: dict[str, str] = {}

def cached_sandbox_manifest(image: str) -> str | None:
    return _manifests.get(image)

def _cache_manifest(client, image: str) -> None:
    # A stopped, unnamed image reader has no user mounts and is never started.
    # Cold preparation is outside chat/event-loop hot paths.
    container = client.containers.create(image, network_disabled=True)
    try:
        chunks, _ = container.get_archive("/opt/blade/sandbox-meta/AGENTS.md")
        data = io.BytesIO()
        for chunk in chunks:
            if data.tell() + len(chunk) > 1 << 20:
                raise ValueError("sandbox manifest archive is too large")
            data.write(chunk)
        data.seek(0)
        with tarfile.open(fileobj=data) as archive:
            members = archive.getmembers()
            if len(members) != 1 or not members[0].isfile() or members[0].size > 1 << 20:
                raise ValueError("sandbox manifest must be one regular file")
            file = archive.extractfile(members[0])
            if file is not None:
                _manifests[image] = file.read().decode("utf-8", errors="replace")
    finally:
        container.remove()


@dataclass(frozen=True, slots=True)
class SandboxPreflightResult:
    image: str
    docker_version: str


class SandboxPreflightError(RuntimeError):
    """Raised when the required Docker sandbox runtime is unavailable."""


def run_sandbox_preflight(image: str) -> SandboxPreflightResult:
    """Validate Docker access and sandbox image availability before serving traffic."""

    if not image:
        raise SandboxPreflightError("SANDBOX_IMAGE 未配置")
    try:
        import docker
        import docker.errors
    except ImportError as exc:
        raise SandboxPreflightError(
            "沙盒模式需要 docker SDK，请安装 blade-agent-host[sandbox] 或 docker 包"
        ) from exc

    try:
        client = docker.from_env()
        client.ping()
    except Exception as exc:
        raise SandboxPreflightError(
            f"无法连接 Docker daemon，请检查 Docker socket 和访问权限: {exc}"
        ) from exc

    try:
        try:
            client.images.get(image)
        except docker.errors.ImageNotFound as exc:
            raise SandboxPreflightError(
                f"沙盒镜像不存在: {image}。请先拉取或预置该镜像"
            ) from exc
        except Exception as exc:
            raise SandboxPreflightError(f"检查沙盒镜像失败: {exc}") from exc

        try:
            version_info = client.version()
            docker_version = str(version_info.get("Version") or "unknown")
        except Exception:
            docker_version = "unknown"
        try:
            _cache_manifest(client, image)
        except Exception:
            logger.warning("沙盒说明冷准备失败，聊天继续服务", exc_info=True)
        return SandboxPreflightResult(image=image, docker_version=docker_version)
    finally:
        client.close()
