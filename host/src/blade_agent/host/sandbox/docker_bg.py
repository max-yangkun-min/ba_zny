"""Background-process helpers for DockerSandboxProvider.

The provider starts a detached wrapper and then gets out of the way. It holds
no stream, no reader thread and no in-memory status: the control directory in
the sandbox is the single source of truth and the host only reads it.

The provider owns the container execution boundary (resident daemon first):

* launching the wrapper under ``setsid`` so it becomes the process-group leader
* verifying that a recorded pgid is still *our* wrapper before signalling it
* delivering signals to a verified process group

See docs/specs/260803-background-task-redesign/design.md sections A1-A3.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import sys
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._docker_threads import docker_to_thread, sandbox_support_to_thread
from ._background_ids import background_dir
from ._daemon_client import SandboxDaemonError
from ._docker_stats import record_docker_client_call, timed_call
from ..container_paths import WORKSPACE_PARENT_PATH
from ..execution import bg_state as bg
from ..execution.bg_state import Probe
from .docker_runtime import CurrentContainerMount, resolve_host_path
from .docker_utils import merge_package_registry_env

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)

# Foreground and background execution used to share one script by coincidence.
# Their contracts are opposites — foreground streams stdout back through the
# exec stream and emits a control line, background redirects into a log file and
# reports via result.json — so they are now two scripts with two mounts.
FG_WRAPPER_CONTAINER_PATH = "/var/blade/_fg_wrapper.sh"
BG_WRAPPER_CONTAINER_PATH = "/var/blade/_bg_wrapper.sh"
BACKGROUND_MOUNT_PATH = "/var/blade/bg"
BACKGROUND_LOG_PATH_PREFIX = WORKSPACE_PARENT_PATH
HEARTBEAT_FILE = "/tmp/.blade_last_active"

# Old names kept for the foreground path and existing mount wiring.
WRAPPER_CONTAINER_PATH = FG_WRAPPER_CONTAINER_PATH
SUPERVISOR_CONTAINER_PATH = FG_WRAPPER_CONTAINER_PATH

#: Shell that reports the cmdline of each candidate pgid leader, one per line.
#: `/proc` is always present in the Linux sandbox; a missing entry yields an
#: empty cmdline, which the host reads as "this process is gone".
_PROBE_SCRIPT = r"""
for p in "$@"; do
  if [ -r "/proc/$p/cmdline" ]; then
    printf '%s\t' "$p"
    tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null
    printf '\n'
  else
    printf '%s\t\n' "$p"
  fi
done
"""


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


def parse_probe_output(output: str, expected: Sequence[int]) -> dict[int, str]:
    """Parse the probe script's ``<pid>\\t<cmdline>`` lines.

    Missing pids map to an empty string, which callers treat as MISMATCH.
    """
    seen: dict[int, str] = {pid: "" for pid in expected}
    for line in output.splitlines():
        pid_text, _, cmdline = line.partition("\t")
        try:
            pid = int(pid_text.strip())
        except ValueError:
            continue
        if pid in seen:
            seen[pid] = cmdline.strip()
    return seen


class DockerBackgroundMixin:
    _session_id: str
    _session_root: Path
    _user_home_host_path: Path | None
    CONTAINER_SESSION_DIR: str

    _bg_logs_root: Path
    _containers: dict[str, docker.models.containers.Container]

    async def _adopt_container(
        self,
        sandbox_type: str,
    ) -> docker.models.containers.Container | Probe:
        """Resolve the sandbox for probing and signalling, never creating one.

        ``_containers`` is a per-process cache. After a restart it is empty
        until some command happens to build a sandbox, so probes that read it
        directly answered UNKNOWN forever and left tasks stuck at `running`.
        Looking the persistent container up by name recovers it.

        Returns the container when usable, otherwise the verdict its absence
        justifies:

        - ``MISMATCH`` when the container exists but is not running. Every
          process group inside it is then definitively gone, so answering
          UNKNOWN would strand those tasks at `running` forever.
        - ``UNKNOWN`` when the lookup itself failed, which cannot tell a
          deleted container from an unreachable daemon.

        Creating is deliberately not an option here: a fresh container cannot
        hold the process group being asked about, so its emptiness would read
        as MISMATCH and turn a live task into a bogus `lost`.
        """
        cached = self._containers.get(sandbox_type)
        if cached is not None:
            return cached
        build_name = getattr(self, "_build_container_name", None)
        get_client = getattr(self, "_get_client", None)
        if build_name is None or get_client is None or getattr(self, "_user_id", None) is None:
            return Probe.UNKNOWN
        try:
            container = await docker_to_thread(
                get_client().containers.get, build_name(sandbox_type)
            )
        except Exception as exc:
            import docker.errors

            if isinstance(exc, docker.errors.NotFound):
                return Probe.MISMATCH
            return Probe.UNKNOWN
        if container.status != "running":
            return Probe.MISMATCH
        self._containers[sandbox_type] = container
        return container

    async def _probe_after_exec_failure(
        self, container: docker.models.containers.Container, sandbox_type: str
    ) -> Probe:
        """A failed exec is final only when Docker confirms the container stopped."""
        import docker.errors

        try:
            await docker_to_thread(container.reload)
        except docker.errors.NotFound:
            self._containers.pop(sandbox_type, None)
            return Probe.MISMATCH
        except Exception:
            logger.warning("无法确认后台任务容器状态，稍后重试", exc_info=True)
            return Probe.UNKNOWN
        if container.status != "running":
            self._containers.pop(sandbox_type, None)
            return Probe.MISMATCH
        logger.warning("后台任务身份探测失败，但容器仍在运行，稍后重试")
        return Probe.UNKNOWN

    # --- paths ---------------------------------------------------------------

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
        return self._background_dir(bg_id) / bg.PGID_FILE

    def background_host_root(self) -> Path:
        """Host-visible root of the control directories."""
        return self._bg_logs_root

    def _stage_wrapper(self, script_name: str, target_name: str) -> Path:
        target = self._session_root / ".blade" / "supervisor" / target_name
        target.parent.mkdir(parents=True, exist_ok=True)

        source = Path(__file__).resolve().parent / script_name
        if source.is_file():
            payload = source.read_bytes()
        else:
            from importlib import resources

            resource = resources.files("blade_agent.host.sandbox").joinpath(script_name)
            with resources.as_file(resource) as resolved:
                payload = Path(resolved).read_bytes()

        if not target.exists() or target.read_bytes() != payload:
            target.write_bytes(payload)
            target.chmod(0o755)
        return target

    def _prepare_wrapper_script(self) -> Path:
        """Foreground wrapper. Target name kept for mount stability."""
        return self._stage_wrapper("_fg_wrapper.sh", "supervisor.sh")

    def _prepare_bg_wrapper_script(self) -> Path:
        return self._stage_wrapper("_bg_wrapper.sh", "bg_wrapper.sh")

    # Keep old name as alias for callers that reference it
    _prepare_supervisor_script = _prepare_wrapper_script

    def _bg_wrapper_mount_source(
        self,
        *,
        current_mounts: Sequence[CurrentContainerMount],
        running_in_container: bool,
    ) -> Path:
        return self._resolve_background_mount_source(
            self._prepare_bg_wrapper_script(),
            label="bg wrapper 脚本",
            current_mounts=current_mounts,
            running_in_container=running_in_container,
        )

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

        try:
            return resolve_host_path(
                resolved,
                current_mounts,
                running_in_container=running_in_container,
                label=label,
            )
        except ValueError as exc:
            _raise_create_error(str(exc), exc)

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

    async def _background_daemon_command(
        self,
        container: Any,
        sandbox_type: str,
        command: Sequence[str],
        *,
        operation: str,
        env: dict[str, str] | None = None,
    ) -> tuple[int, str] | None:
        """Use a short connection to an existing default-container daemon only.

        None means no command was dispatched and Docker fallback is safe. Once
        execute_command starts, errors propagate: replay could start/kill twice.
        Never acquire the shared client's lock or start/adopt another container.
        """
        reason = None
        if sandbox_type != "default":
            reason = "non_default"
        elif sys.platform != "linux":
            reason = "non_linux"
        elif not getattr(getattr(self, "_config", None), "daemon_enabled", False):
            reason = "disabled"
        container_id = getattr(container, "id", None)
        factory = getattr(self, "_new_daemon_client", None)
        if reason is None and (not container_id or not callable(factory)):
            reason = "unavailable"
        if reason is not None:
            record_docker_client_call(f"background.{operation}.fallback.{reason}")
            return None

        client = factory(container_id)
        try:
            try:
                await asyncio.wait_for(client.ping(), timeout=1.0)
            except Exception:
                record_docker_client_call(f"background.{operation}.fallback.unavailable")
                return None
            started = time.perf_counter()
            try:
                result = await asyncio.wait_for(
                    client.execute_command(
                        argv=list(command),
                        cwd=self.CONTAINER_SESSION_DIR,
                        timeout=5.0,
                        env=env,
                    ),
                    timeout=6.0,
                )
                if result.get("timed_out") or result.get("exit_code") is None:
                    raise SandboxDaemonError("background control returned no completed result")
                return int(result["exit_code"]), str(result.get("output") or "")
            finally:
                record_docker_client_call(
                    f"background.{operation}.daemon",
                    duration_ms=(time.perf_counter() - started) * 1000.0,
                )
        finally:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(client.close(), timeout=1.0)

    # --- lifecycle -----------------------------------------------------------

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        run_nonce: str,
        description: str = "",
        owner: str | None = None,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        container = await self._ensure_container(sandbox_type)
        refresher = getattr(self, "_refresh_appmirrord_session_token_env", None)
        if callable(refresher):
            env = await refresher(env, sandbox_type)

        bg_dir = self._background_dir(bg_id)
        await sandbox_support_to_thread(
            bg.prepare_task_dir,
            bg_dir,
            command=command,
            meta={
                "id": bg_id,
                "command": command,
                "description": description,
                "cwd": cwd,
                "run_nonce": run_nonce,
                "owner": owner,
                "backend": "docker-detached",
                "log_path": self._background_logical_path(bg_id),
                "created_at": time.time(),
            },
        )

        exec_env = {
            **merge_package_registry_env(
                getattr(self, "_config", None), dict(env) if env else None,
            ),
            "BLADE_BG_ROOT": self._background_container_root(),
        }
        try:
            # Preflight belongs in the launching shell so a missing wrapper or
            # setsid is reported; detached child I/O must not retain RPC pipes.
            result = await self._background_daemon_command(
                container, sandbox_type,
                [
                    "/bin/sh", "-c",
                    'command -v setsid >/dev/null && test -f "$1" && test -x "$1" '
                    '|| exit 1; setsid "$@" </dev/null >/dev/null 2>&1 &',
                    "blade-bg-launch", BG_WRAPPER_CONTAINER_PATH, bg_id, run_nonce, cwd,
                ],
                operation="start", env=exec_env,
            )
            if result is not None:
                if result[0] != 0:
                    raise SandboxDaemonError(
                        f"background launch exited {result[0]}: {result[1]}"
                    )
                return
            assert container.client is not None, "Container has no Docker client"
            api = container.client.api
            resp = await docker_to_thread(
                timed_call, "background.start.docker.exec_create", api.exec_create,
                container.id,
                # setsid makes the wrapper the process-group leader, so the pid
                # we verify is exactly the pgid we later signal.
                cmd=["setsid", BG_WRAPPER_CONTAINER_PATH, bg_id, run_nonce, cwd],
                environment=exec_env,
                workdir=self.CONTAINER_SESSION_DIR,
            )
            exec_id = resp["Id"] if isinstance(resp, dict) else resp
            # Detached: nothing to read, nothing to keep alive. The wrapper
            # redirects its own output into the bind-mounted log file.
            await docker_to_thread(
                timed_call, "background.start.docker.exec_start", api.exec_start,
                exec_id, detach=True,
            )
        except Exception as exc:
            _raise_comm_error(f"启动后台任务失败: {exc}", exc)

    # --- identity ------------------------------------------------------------

    async def probe_background_identities(
        self,
        specs: Mapping[int, str],
        *,
        sandbox_type: str = "default",
    ) -> dict[int, Probe]:
        """Check whether each pgid is still the wrapper we started.

        ``specs`` maps pgid to the substring that must appear in that process's
        cmdline (``"<bg_id> <run_nonce>"``). One exec covers every candidate.

        Any failure to run the probe yields ``UNKNOWN`` for everything, never
        ``MISMATCH``: treating a Docker hiccup as "the process is gone" would
        turn transient noise into a permanent ``lost`` verdict.
        """
        if not specs:
            return {}

        adopted = await self._adopt_container(sandbox_type)
        if isinstance(adopted, Probe):
            return dict.fromkeys(specs, adopted)
        container = adopted

        pids = list(specs)
        try:
            command = ["sh", "-c", _PROBE_SCRIPT, "probe", *[str(p) for p in pids]]
            result = await self._background_daemon_command(
                container, sandbox_type, ["/bin/sh", *command[1:]], operation="probe",
            )
            if result is None:
                result = await docker_to_thread(
                    timed_call, "background.probe.docker", container.exec_run,
                    cmd=command, workdir=self.CONTAINER_SESSION_DIR,
                )
            exit_code, output = result
        except Exception as exc:
            logger.warning("后台任务身份探测失败: %s", exc)
            verdict = await self._probe_after_exec_failure(container, sandbox_type)
            return dict.fromkeys(specs, verdict)

        if exit_code != 0:
            verdict = await self._probe_after_exec_failure(container, sandbox_type)
            return dict.fromkeys(specs, verdict)

        text = output.decode("utf-8", errors="replace") if isinstance(output, bytes) else str(output)
        cmdlines = parse_probe_output(text, pids)
        return {
            pid: (Probe.MATCH if pattern and pattern in cmdlines.get(pid, "") else Probe.MISMATCH)
            for pid, pattern in specs.items()
        }

    async def signal_background_group(
        self,
        pgid: int,
        *,
        sig: str = "TERM",
        sandbox_type: str = "default",
    ) -> bool:
        """Signal a whole process group. Callers must verify identity first."""
        if pgid <= 0:
            return False
        adopted = await self._adopt_container(sandbox_type)
        if isinstance(adopted, Probe):
            return False
        container = adopted
        try:
            command = ["kill", f"-{sig}", "--", f"-{pgid}"]
            result = await self._background_daemon_command(
                container, sandbox_type,
                ["/bin/sh", "-c", 'kill -s "$1" -- "-$2"', "blade-bg-signal", sig, str(pgid)],
                operation="signal",
            )
            if result is None:
                result = await docker_to_thread(
                    timed_call, "background.signal.docker", container.exec_run,
                    cmd=command, workdir=self.CONTAINER_SESSION_DIR,
                )
            exit_code, _ = result
        except Exception as exc:
            logger.debug("向进程组 %d 发送 %s 失败: %s", pgid, sig, exc)
            return False
        return exit_code == 0

    async def container_is_alive(self, sandbox_type: str = "default") -> bool:
        container = self._containers.get(sandbox_type)
        if container is None:
            return False
        try:
            import docker.errors
        except ImportError:
            return True
        try:
            await docker_to_thread(container.reload)
        except Exception as exc:
            try:
                if isinstance(exc, docker.errors.NotFound):
                    return False
            except Exception:
                pass
            return True
        return getattr(container, "status", None) == "running"

    # Legacy name retained for the sandbox capability probe.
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

    # --- reads ---------------------------------------------------------------

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        task_dir = self._background_dir(bg_id)
        meta = bg.read_meta(task_dir)
        if meta is None:
            return None
        return {
            "id": meta.id,
            "command": meta.command,
            "description": meta.description,
            "log_path": self._background_logical_path(bg_id),
        }

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        def _read() -> str:
            try:
                content = self._background_log_path(bg_id).read_text(
                    encoding="utf-8",
                    errors="replace",
                )
            except (FileNotFoundError, NotADirectoryError):
                return ""
            normalized = content.replace("\r\n", "\n")
            if tail is None:
                return normalized
            return "\n".join(normalized.splitlines()[-max(tail, 0) :])

        # 宿主文件读取，不是 Docker 调用，而且日志可以涨到 2 GiB 的容器预算。
        # 放 Docker 池会占满槽位、把容器创建/exec/恢复排在后面；放默认 executor
        # 会去挤聊天热路径那八个线程。两边都不能放，走 support 池。
        return await sandbox_support_to_thread(_read)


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
            exit_code, output = await docker_to_thread(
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


__all__ = [
    "BACKGROUND_LOG_PATH_PREFIX",
    "BG_WRAPPER_CONTAINER_PATH",
    "FG_WRAPPER_CONTAINER_PATH",
    "BACKGROUND_MOUNT_PATH",
    "HEARTBEAT_FILE",
    "SUPERVISOR_CONTAINER_PATH",
    "WRAPPER_CONTAINER_PATH",
    "DockerBackgroundMixin",
    "parse_probe_output",
    "read_last_active",
]
