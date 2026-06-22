"""Startup checks for the required Docker sandbox runtime."""

from __future__ import annotations

from dataclasses import dataclass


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
        return SandboxPreflightResult(image=image, docker_version=docker_version)
    finally:
        client.close()
