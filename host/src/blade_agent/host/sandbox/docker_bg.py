"""Background-process helpers for DockerSandboxProvider."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import time
import uuid
from collections.abc import Mapping, Sequence
from importlib import resources
from json import JSONDecodeError
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._background_ids import background_dir
from ..container_paths import WORKSPACE_PARENT_PATH
from .docker_runtime import CurrentContainerMount, remap_to_host_from_env, resolve_mount_source
from .docker_utils import unwrap_exec_id

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

SUPERVISOR_CONTAINER_PATH = "/var/blade/_supervisor.sh"
BACKGROUND_MOUNT_PATH = "/var/blade/bg"
BACKGROUND_LOG_PATH_PREFIX = WORKSPACE_PARENT_PATH
BACKGROUND_READY_TIMEOUT_SEC = 3.0
HEARTBEAT_FILE = "/tmp/.blade_last_active"


def _raise_create_error(message: str, exc: Exception | None = None) -> None:
    from .docker import SandboxCreateError

    if exc is None:
        raise SandboxCreateError(message)
    raise SandboxCreateError(message) from exc


def _raise_comm_error(message: str, exc: Exception | None = None) -> None:
    from .docker import SandboxCommError

    if exc is None:
        raise SandboxCommError(message)
    raise SandboxCommError(message) from exc


class DockerBackgroundMixin:
    _session_id: str
    _session_root: Path
    CONTAINER_SESSION_DIR: str

    def _remap_to_host(self, container_path: Path) -> Path | None:
        """若配置了 BLADE_AGENT_HOST_DIR，将容器内路径映射为宿主机路径。

        BLADE_AGENT_HOST_DIR 表示宿主机上的项目根目录（workspace 所在目录）。
        当服务运行在容器中、使用宿主机 dockerd 时，挂载路径必须从宿主机视角给出。
        """
        return remap_to_host_from_env(container_path)
    _bg_logs_root: Path
    _background_run_nonces: dict[str, str]
    _last_known_background_status: dict[str, dict[str, Any] | None]
    _containers: dict[str, docker.models.containers.Container]

    def _background_dir(self, bg_id: str) -> Path:
        return background_dir(self._bg_logs_root, bg_id)

    def _background_logical_path(self, bg_id: str) -> str:
        return f"{self.CONTAINER_SESSION_DIR}/.agent/bg_tasks/{bg_id}/combined.log"

    def _background_log_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / "combined.log"

    def _background_status_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / "status.json"

    def _background_pgid_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / "pgid"

    def _prepare_supervisor_script(self) -> Path:
        target = self._session_root / ".blade" / "supervisor" / "supervisor.sh"
        target.parent.mkdir(parents=True, exist_ok=True)

        source = Path(__file__).resolve().parent / "_bg_supervisor.sh"
        if source.is_file():
            payload = source.read_bytes()
        else:
            resource = resources.files("blade_agent.host.sandbox").joinpath("_bg_supervisor.sh")
            with resources.as_file(resource) as resolved:
                payload = Path(resolved).read_bytes()

        if not target.exists() or target.read_bytes() != payload:
            target.write_bytes(payload)
            target.chmod(0o755)
        return target

    def _resolve_background_mount_source(
        self,
        path: Path,
        *,
        label: str,
        current_mounts: Sequence[CurrentContainerMount],
        running_in_container: bool,
    ) -> Path:
        try:
            resolved = path.resolve(strict=True)
        except FileNotFoundError as exc:
            _raise_create_error(f"{label} 路径不存在: {path}", exc)

        # 优先使用 BLADE_AGENT_HOST_DIR 显式映射
        host_remapped = self._remap_to_host(resolved)
        if host_remapped is not None:
            return host_remapped

        source = resolve_mount_source(resolved, current_mounts)
        if running_in_container and source is None:
            _raise_create_error(
                f"{label} 路径未出现在当前容器挂载中，拒绝继续创建 sandbox: {resolved}"
            )
        return source or resolved

    def _supervisor_mount_source(
        self,
        *,
        current_mounts: Sequence[CurrentContainerMount],
        running_in_container: bool,
    ) -> Path:
        return self._resolve_background_mount_source(
            self._prepare_supervisor_script(),
            label="supervisor 脚本",
            current_mounts=current_mounts,
            running_in_container=running_in_container,
        )

    def _bg_logs_mount_source(
        self,
        *,
        current_mounts: Sequence[CurrentContainerMount],
        running_in_container: bool,
    ) -> Path:
        return self._resolve_background_mount_source(
            self._bg_logs_root,
            label="bg_tasks_dir",
            current_mounts=current_mounts,
            running_in_container=running_in_container,
        )

    async def _require_container(
        self,
        sandbox_type: str,
    ) -> docker.models.containers.Container:
        container = self._containers.get(sandbox_type)
        if container is None:
            _raise_create_error(f"未找到 sandbox 容器: sandbox_type={sandbox_type}")
        if not await self._is_healthy(container):
            _raise_comm_error(
                f"容器不可用: session={self._session_id}, sandbox_type={sandbox_type}"
            )
        return container

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        container = await self._ensure_container(sandbox_type)
        bg_dir = self._background_dir(bg_id)

        # 若同 bg_id 仍有活跃 supervisor（status.json 非终态），拒绝启动新任务。
        # 否则 rmtree + 新 supervisor 会让老进程组成为孤儿（老 pgid 丢失，
        # 后续 stop 只能杀新的）。caller 应先 stop 或等上次结束。
        existing = self._read_background_status_file(bg_id)
        if existing is not None and str(existing.get("status")) in {"starting", "running"}:
            _raise_comm_error(
                f"bg_id {bg_id!r} 已有活跃后台任务（status={existing.get('status')!r}）；"
                "请先 stop 或等其结束"
            )

        if bg_dir.exists():
            shutil.rmtree(bg_dir)
        bg_dir.mkdir(parents=True, exist_ok=True)

        run_nonce = uuid.uuid4().hex
        self._background_run_nonces[bg_id] = run_nonce
        self._last_known_background_status[bg_id] = None
        (bg_dir / "artifacts").mkdir(exist_ok=True)
        (bg_dir / "cmd.sh").write_text(command, encoding="utf-8")
        (bg_dir / "cmd.sh").chmod(0o700)
        (bg_dir / "meta.json").write_text(
            json.dumps(
                {
                    "id": bg_id,
                    "run_nonce": run_nonce,
                    "command": command,
                    "cwd": cwd,
                    "backend": "docker",
                    "log_path": self._background_logical_path(bg_id),
                    "created_at": time.time(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        assert container.client is not None, "Container has no Docker client"
        api = container.client.api
        try:
            resp = await asyncio.to_thread(
                api.exec_create,
                container.id,
                cmd=[
                    SUPERVISOR_CONTAINER_PATH,
                    "start",
                    bg_id,
                    run_nonce,
                    cwd,
                ],
                environment={
                    **(dict(env) if env else {}),
                    "BLADE_BG_LOG_PATH_PREFIX": f"{self.CONTAINER_SESSION_DIR}/.agent/bg_tasks",
                },
            )
            exec_id = unwrap_exec_id(resp)
            await asyncio.to_thread(api.exec_start, exec_id, detach=True)
        except Exception as exc:
            _raise_comm_error(f"启动后台任务失败: {exc}", exc)

        deadline = time.monotonic() + BACKGROUND_READY_TIMEOUT_SEC
        while time.monotonic() < deadline:
            status = self._read_background_status_file(bg_id)
            if (
                status is not None
                and status.get("run_nonce") == run_nonce
                and self._background_pgid_path(bg_id).exists()
            ):
                self._last_known_background_status[bg_id] = status
                return
            await asyncio.sleep(0.05)

        # 握手超时前做 best-effort 清理：supervisor 可能实际已启动用户命令但
        # status/pgid 文件延迟或不可读，如果直接抛错进程会一直跑到容器销毁
        try:
            cleanup_resp = await asyncio.to_thread(
                api.exec_create,
                container.id,
                cmd=[SUPERVISOR_CONTAINER_PATH, "stop", bg_id],
            )
            await asyncio.to_thread(
                api.exec_start, unwrap_exec_id(cleanup_resp), detach=False,
            )
        except Exception as cleanup_exc:
            logger.debug(
                "ready handshake cleanup failed for bg %s: %s",
                bg_id, cleanup_exc,
            )

        _raise_comm_error(
            f"supervisor 未在 3s 内就绪（bg_id={bg_id}, run_nonce={run_nonce}）"
        )

    async def stop_background(
        self,
        bg_id: str,
        *,
        sandbox_type: str = "default",
    ) -> None:
        container = await self._require_container(sandbox_type)
        assert container.client is not None, "Container has no Docker client"
        api = container.client.api
        try:
            resp = await asyncio.to_thread(
                api.exec_create,
                container.id,
                cmd=[SUPERVISOR_CONTAINER_PATH, "stop", bg_id],
            )
            exec_id = unwrap_exec_id(resp)
            await asyncio.to_thread(api.exec_start, exec_id, detach=False)
        except Exception as exc:
            _raise_comm_error(f"停止后台任务失败: {exc}", exc)

    def _read_background_status_file(self, bg_id: str) -> dict[str, Any] | None:
        """读 status.json。永远不返回 stale 数据：transient 失败 → None。

        上层 tracker 对 None 的处理带 liveness 兜底：超出 ready 窗口时先做
        liveness 探测而非直接 overlay failed，避免把瞬时读失败误判为终态。
        """
        path = self._background_status_path(bg_id)
        for attempt in range(3):
            try:
                status = json.loads(path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                return None
            except JSONDecodeError:
                if attempt == 2:
                    logger.debug("transient JSON decode failure for bg %s", bg_id)
                    return None
                time.sleep(0.05)
                continue
            except OSError as exc:
                logger.debug("transient status read OSError for bg %s: %s", bg_id, exc)
                return None
            self._last_known_background_status[bg_id] = status
            return status
        return None

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        return await asyncio.to_thread(self._read_background_status_file, bg_id)

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        def _read() -> str:
            try:
                content = self._background_log_path(bg_id).read_text(
                    encoding="utf-8",
                    errors="replace",
                )
            except FileNotFoundError:
                return ""
            normalized = content.replace("\r\n", "\n")
            if tail is None:
                return normalized
            return "\n".join(normalized.splitlines()[-max(tail, 0) :])

        return await asyncio.to_thread(_read)


async def read_last_active(
    container: Any,
    *,
    grace_period_sec: int = 300,
) -> float | None:
    """读取容器的最后活跃时间。"""
    import docker.errors

    now = time.time()
    if container.status == "running":
        try:
            exit_code, output = await asyncio.to_thread(
                container.exec_run,
                cmd=["cat", HEARTBEAT_FILE],
            )
            if exit_code == 0:
                return float(output.strip())
        except docker.errors.APIError:
            return None
        except Exception:
            pass

    label_ts: float | None = None
    label_str = container.labels.get("blade.last_active", "")
    try:
        label_ts = float(label_str)
    except (ValueError, TypeError):
        pass

    if container.status == "running" and label_ts is not None:
        age = now - label_ts
        if age < grace_period_sec:
            return now

    return label_ts if label_ts is not None else 0.0
