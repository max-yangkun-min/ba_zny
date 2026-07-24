"""Background-process helpers for DockerSandboxProvider.

Uses exec stream (not supervisor) to manage background tasks:
- Wrapper script creates a process group (setsid) and writes pgid
- Host reads exec stream in a background thread for output
- Status is tracked in memory, not via status.json polling
"""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, TextIO

from ._background_ids import background_dir
from ..container_paths import WORKSPACE_PARENT_PATH
from .docker_runtime import CurrentContainerMount, remap_to_host_from_env, resolve_mount_source
from .docker_utils import close_docker_stream, unwrap_exec_id

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

WRAPPER_CONTAINER_PATH = "/var/blade/_bg_wrapper.sh"
BACKGROUND_MOUNT_PATH = "/var/blade/bg"
BACKGROUND_LOG_PATH_PREFIX = WORKSPACE_PARENT_PATH
HEARTBEAT_FILE = "/tmp/.blade_last_active"

# Keep old name as alias for imports that reference it
SUPERVISOR_CONTAINER_PATH = WRAPPER_CONTAINER_PATH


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


@dataclass
class BgStreamState:
    """In-memory state for a background task managed via exec stream."""

    bg_id: str
    command: str
    status: str = "starting"
    exit_code: int | None = None
    started_at: float = field(default_factory=time.time)
    started_monotonic: float = field(default_factory=time.monotonic)
    finished_at: float | None = None
    exec_id: str | None = None
    output_lines: list[str] = field(default_factory=list)
    _stream: Any = field(default=None, repr=False)
    _reader_thread: threading.Thread | None = field(default=None, repr=False)
    _log_handle: TextIO | None = field(default=None, repr=False)
    _cancelled: bool = field(default=False, repr=False)


def _start_exec_poller(api: Any, exec_id: str, state: BgStreamState) -> None:
    """Poll exec_inspect until the exec exits, then update state."""

    def _poll() -> None:
        while not state._cancelled:
            time.sleep(2.0)
            try:
                inspect = api.exec_inspect(exec_id)
                if not inspect.get("Running", False):
                    state.exit_code = inspect.get("ExitCode")
                    state.finished_at = time.time()
                    state.status = "done" if state.exit_code == 0 else "failed"
                    return
            except Exception:
                logger.debug("exec poller inspect failed for %s", state.bg_id)
                state.finished_at = time.time()
                state.status = "failed"
                return

    threading.Thread(
        target=_poll, name=f"bg-poll:{state.bg_id}", daemon=True,
    ).start()


class DockerBackgroundMixin:
    _session_id: str
    _session_root: Path
    _user_home_host_path: Path | None
    CONTAINER_SESSION_DIR: str

    def _remap_to_host(self, container_path: Path) -> Path | None:
        return remap_to_host_from_env(container_path)

    _bg_logs_root: Path
    _background_run_nonces: dict[str, str]
    _last_known_background_status: dict[str, dict[str, Any] | None]
    _containers: dict[str, docker.models.containers.Container]
    _bg_streams: dict[str, BgStreamState]
    _max_bg_output_lines: int

    def _background_container_root(self) -> str:
        if self._user_home_host_path is not None:
            try:
                relative = self._bg_logs_root.relative_to(
                    self._user_home_host_path.resolve()
                )
            except ValueError:
                pass
            else:
                return str(Path("/root") / relative)
        return BACKGROUND_MOUNT_PATH

    def _needs_background_bind_mount(self) -> bool:
        return self._background_container_root() == BACKGROUND_MOUNT_PATH

    def _background_dir(self, bg_id: str) -> Path:
        return background_dir(self._bg_logs_root, bg_id)

    def _background_logical_path(self, bg_id: str) -> str:
        return f"{self._background_container_root()}/{bg_id}/combined.log"

    def _background_log_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / "combined.log"

    def _background_pgid_path(self, bg_id: str) -> Path:
        return self._background_dir(bg_id) / "pgid"

    def _prepare_wrapper_script(self) -> Path:
        target = self._session_root / ".blade" / "supervisor" / "supervisor.sh"
        target.parent.mkdir(parents=True, exist_ok=True)

        source = Path(__file__).resolve().parent / "_bg_wrapper.sh"
        if source.is_file():
            payload = source.read_bytes()
        else:
            from importlib import resources

            resource = resources.files("blade_agent.host.sandbox").joinpath("_bg_wrapper.sh")
            with resources.as_file(resource) as resolved:
                payload = Path(resolved).read_bytes()

        if not target.exists() or target.read_bytes() != payload:
            target.write_bytes(payload)
            target.chmod(0o755)
        return target

    # Keep old name as alias for callers that reference it
    _prepare_supervisor_script = _prepare_wrapper_script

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
            self._prepare_wrapper_script(),
            label="wrapper 脚本",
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

        existing = self._bg_streams.get(bg_id)
        if existing is not None and existing.status not in ("done", "failed"):
            _raise_comm_error(
                f"bg_id {bg_id!r} 已有活跃后台任务（status={existing.status!r}）。"
                f"请先执行 `blade bg stop {bg_id}` 停止旧任务后重试。"
            )

        bg_dir = self._background_dir(bg_id)
        if bg_dir.exists():
            shutil.rmtree(bg_dir)
        bg_dir.mkdir(parents=True, exist_ok=True)

        (bg_dir / "artifacts").mkdir(exist_ok=True)
        (bg_dir / "cmd.sh").write_text(command, encoding="utf-8")
        (bg_dir / "cmd.sh").chmod(0o700)
        (bg_dir / "meta.json").write_text(
            json.dumps(
                {
                    "id": bg_id,
                    "command": command,
                    "cwd": cwd,
                    "backend": "docker-stream",
                    "log_path": self._background_logical_path(bg_id),
                    "created_at": time.time(),
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

        log_path = self._background_log_path(bg_id)
        log_handle = log_path.open("w", encoding="utf-8", buffering=1)

        assert container.client is not None, "Container has no Docker client"
        api = container.client.api
        try:
            resp = await asyncio.to_thread(
                api.exec_create,
                container.id,
                cmd=[WRAPPER_CONTAINER_PATH, bg_id, cwd],
                environment={
                    **(dict(env) if env else {}),
                    "BLADE_BG_ROOT": self._background_container_root(),
                },
                workdir=self.CONTAINER_SESSION_DIR,
            )
            exec_id = unwrap_exec_id(resp)
            output_gen = await asyncio.to_thread(
                api.exec_start, exec_id, stream=True, demux=True,
            )
        except Exception as exc:
            log_handle.close()
            _raise_comm_error(f"启动后台任务失败: {exc}", exc)

        state = BgStreamState(
            bg_id=bg_id,
            command=command,
            status="running",
            exec_id=exec_id,
            _stream=output_gen,
            _log_handle=log_handle,
        )

        max_lines = getattr(self, "_max_bg_output_lines", 500)

        def _read_stream() -> None:
            try:
                for stdout_bytes, stderr_bytes in output_gen:
                    if state._cancelled:
                        break
                    for data in (stdout_bytes, stderr_bytes):
                        if not data:
                            continue
                        text = data.decode("utf-8", errors="replace")
                        if log_handle is not None:
                            log_handle.write(text)
                        for line in text.splitlines():
                            if len(state.output_lines) < max_lines:
                                state.output_lines.append(line)
                            elif len(state.output_lines) == max_lines:
                                state.output_lines.append("... (output truncated)")
            except Exception as exc:
                if not state._cancelled:
                    logger.warning("读取后台任务 %s 输出流失败: %s", bg_id, exc)
                    state.output_lines.append(f"[STREAM ERROR] {exc}")
            finally:
                if log_handle is not None:
                    log_handle.close()
                    state._log_handle = None
                close_docker_stream(output_gen)
                state._stream = None

                # Read exit code from exec_inspect
                try:
                    inspect = api.exec_inspect(exec_id)
                    running = inspect.get("Running", False)
                    state.exit_code = inspect.get("ExitCode")
                except Exception:
                    logger.debug("读取后台任务 %s 退出码失败", bg_id)
                    running = False

                if running or (state.exit_code is None and not state._cancelled):
                    # Stream disconnected but exec is still running (e.g.
                    # Docker read timeout on a quiet process). Start a
                    # fallback poller so the task eventually reaches a
                    # terminal state when the exec finally exits.
                    state.status = "running"
                    _start_exec_poller(api, exec_id, state)
                else:
                    state.finished_at = time.time()
                    state.status = "done" if state.exit_code == 0 else "failed"

        reader = threading.Thread(
            target=_read_stream, name=f"bg-stream:{bg_id}", daemon=True,
        )
        state._reader_thread = reader
        self._bg_streams[bg_id] = state
        reader.start()

    async def stop_background(
        self,
        bg_id: str,
        *,
        sandbox_type: str = "default",
    ) -> None:
        container = await self._require_container(sandbox_type)

        # Read pgid; poll briefly if wrapper hasn't written it yet
        pgid_path = self._background_pgid_path(bg_id)
        pgid: int | None = None
        for _ in range(10):
            try:
                pgid = int(pgid_path.read_text(encoding="utf-8").strip())
                break
            except (FileNotFoundError, ValueError, OSError):
                await asyncio.sleep(0.3)

        if pgid is not None and pgid > 0:
            try:
                await asyncio.to_thread(
                    container.exec_run,
                    cmd=["kill", "-TERM", "--", f"-{pgid}"],
                    workdir=self.CONTAINER_SESSION_DIR,
                )
            except Exception as exc:
                logger.debug("发送 SIGTERM 到进程组 %d 失败: %s", pgid, exc)

            await asyncio.sleep(1.0)

            try:
                exit_code, _ = await asyncio.to_thread(
                    container.exec_run,
                    cmd=["kill", "-0", "--", f"-{pgid}"],
                    workdir=self.CONTAINER_SESSION_DIR,
                )
                if exit_code == 0:
                    await asyncio.to_thread(
                        container.exec_run,
                        cmd=["kill", "-9", "--", f"-{pgid}"],
                        workdir=self.CONTAINER_SESSION_DIR,
                    )
            except Exception:
                pass

        # Cancel stream reader if still running
        stream_state = self._bg_streams.get(bg_id)
        if stream_state is not None:
            stream_state._cancelled = True

    def _tracker_read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        """Return in-memory status for SandboxBgTracker compatibility."""
        state = self._bg_streams.get(bg_id)
        if state is None:
            return None
        elapsed = time.monotonic() - state.started_monotonic
        return {
            "id": bg_id,
            "command": state.command,
            "status": state.status,
            "exit_code": state.exit_code,
            "started_at": state.started_at,
            "ended_at": state.finished_at,
            "elapsed_seconds": round(elapsed, 1),
            "output_preview": state.output_lines[-5:],
            "output_lines_count": len(state.output_lines),
            "log_path": self._background_logical_path(bg_id),
        }

    # Keep old name as alias for callers
    _read_background_status_file = _tracker_read_background_status

    def _tracker_check_background_liveness(
        self, bg_id: str, raw_status: dict[str, Any],
    ) -> tuple[bool, str | None]:
        state = self._bg_streams.get(bg_id)
        if state is None:
            return False, "no_stream"
        if state.status in {"done", "failed"}:
            return False, None
        return True, None

    def _tracker_check_container_alive(self) -> bool:
        container = self._containers.get("default")
        if container is None:
            return False
        try:
            import docker.errors
        except ImportError:
            return True
        try:
            container.reload()
        except Exception as exc:
            try:
                if isinstance(exc, docker.errors.NotFound):
                    return False
            except Exception:
                pass
            return True
        return getattr(container, "status", None) == "running"

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        return self._tracker_read_background_status(bg_id)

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
                workdir=WORKSPACE_PARENT_PATH,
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
