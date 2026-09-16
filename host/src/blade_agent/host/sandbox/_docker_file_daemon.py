"""Docker sandbox file operations and container-side daemon helpers."""

from __future__ import annotations

import asyncio
import importlib
import io
import json
import logging
import sys
import tarfile
import time
from pathlib import Path
from typing import TYPE_CHECKING

from blade_agent.core.protocols.execution import LsEntry

from ._docker_threads import docker_to_thread
from ._daemon_client import SandboxDaemonClient, SandboxDaemonError
from ._docker_stats import (
    docker_operation_source,
    record_docker_client_call,
)
from .container_spec import CONTAINER_AGENT_HOME
from .docker_utils import shell_quote

if TYPE_CHECKING:
    import docker.models.containers

logger = logging.getLogger(__name__)
# Docker 调用一律走专用线程池，不占默认 executor（聊天热路径也在那上面）。
# 名字保留为 _to_thread：测试按这个名字 monkeypatch。见 _docker_threads。
_to_thread = docker_to_thread

# 沙盒环境描述烘焙在不被遮蔽的 /opt/blade（见 Dockerfile）。
# 不能放 /root/.blade，因为持久化 user-home 卷会整体遮蔽 /root，文档读不到。
BAKED_AGENTS_MD_PATH = "/opt/blade/sandbox-meta/AGENTS.md"
DAEMON_MOUNT_PATH = "/var/blade/daemon"
DAEMON_SOCKET_FILENAME = "blade-daemon.sock"
DAEMON_LOG_FILENAME = "blade-daemon.log"
DAEMON_PID_FILENAME = "blade-daemon.pid"
DAEMON_LOCK_DIRNAME = "blade-daemon.lock"
DAEMON_READY_TTL_SECONDS = 30.0


class DockerFileDaemonMixin:
    """File API plus the optional sandbox daemon fast path."""

    async def read_file(self, path: str) -> str:
        container = await self._ensure_container("default")
        data = await self.read_file_bytes(path, container=container)
        return data.decode("utf-8", errors="replace")

    async def read_baked_agents_md(self) -> str | None:
        if self._cached_agents_md is not None:
            return self._cached_agents_md
        if self._agents_md_missing:
            return None
        async with self._agents_md_lock:
            if self._cached_agents_md is not None:
                return self._cached_agents_md
            if self._agents_md_missing:
                return None
            try:
                content = await self._cat_container_file(BAKED_AGENTS_MD_PATH)
            except FileNotFoundError:
                logger.error(
                    "沙盒环境描述缺失: %s 不存在，沙盒镜像可能与后端版本不一致",
                    BAKED_AGENTS_MD_PATH,
                )
                self._agents_md_missing = True
                return None
            except Exception:
                logger.warning(
                    "failed to read baked AGENTS.md from sandbox", exc_info=True
                )
                return None
            self._cached_agents_md = content
            return self._cached_agents_md

    async def _cat_container_file(self, path: str) -> str:
        daemon = await self._maybe_get_daemon_client()
        if daemon is not None:
            try:
                return (await daemon.read_file(path)).decode("utf-8", errors="replace")
            except Exception:
                logger.debug(
                    "sandbox daemon read failed for path=%s, fallback to docker exec",
                    path,
                    exc_info=True,
                )
        result = await self.execute_command(
            f"cat {shell_quote(path)}",
            cwd=self.CONTAINER_SESSION_DIR,
            timeout=5,
        )
        if result.exit_code == 0:
            return result.output
        logger.warning(
            "failed to read file from sandbox: path=%s exit_code=%s output=%s",
            path,
            result.exit_code,
            result.output.strip(),
        )
        if result.exit_code == 1:
            raise FileNotFoundError(path)
        raise OSError(f"cat exit_code={result.exit_code} for {path}")

    async def read_file_bytes(
        self,
        path: str,
        *,
        container: docker.models.containers.Container | None = None,
        max_bytes: int | None = None,
    ) -> bytes:
        if max_bytes is not None and max_bytes <= 0:
            raise ValueError("文件读取上限必须为正数")
        container = container or await self._ensure_container("default")
        daemon = await self._maybe_get_daemon_client(container=container)
        if daemon is not None:
            try:
                if max_bytes is None:
                    return await daemon.read_file(path)
                return await daemon.read_file(path, max_bytes=max_bytes)
            except ValueError:
                raise
            except Exception:
                logger.debug(
                    "sandbox daemon read bytes failed for path=%s, fallback to get_archive",
                    path,
                    exc_info=True,
                )
        try:
            bits, _stat = await _to_thread(container.get_archive, path)

            def read_archive() -> bytes:
                chunks = []
                total = 0
                try:
                    for chunk in bits:
                        total += len(chunk)
                        # Bound archive overhead too, including PAX metadata.
                        if max_bytes is not None and total > max_bytes + 1024 * 1024:
                            raise ValueError("文件超过读取大小上限")
                        chunks.append(chunk)
                finally:
                    close = getattr(bits, "close", None)
                    if callable(close):
                        close()
                with tarfile.open(fileobj=io.BytesIO(b"".join(chunks)), mode="r:*") as tar:
                    members = tar.getmembers()
                    if not members or not members[0].isfile():
                        raise IsADirectoryError(path)
                    if max_bytes is not None and members[0].size > max_bytes:
                        raise ValueError("文件超过读取大小上限")
                    file_obj = tar.extractfile(members[0])
                    if file_obj is None:
                        raise FileNotFoundError(path)
                    content = file_obj.read() if max_bytes is None else file_obj.read(max_bytes + 1)
                    if max_bytes is not None and len(content) > max_bytes:
                        raise ValueError("文件超过读取大小上限")
                    return content

            return await _to_thread(read_archive)
        except (FileNotFoundError, IsADirectoryError, ValueError):
            raise
        except Exception as exc:
            message = str(exc)
            if "404" in message or "Could not find the file" in message:
                raise FileNotFoundError(path) from exc
            raise OSError(f"failed to read sandbox file {path}: {exc}") from exc

    def cached_agents_md(self) -> str | None:
        return self._cached_agents_md

    def baked_agents_md_cache_key(self) -> str | None:
        digest = self._image_digests.get("default", "")
        container_id = self._container_ids.get("default", "")
        if digest or container_id:
            return f"image={self._image}|digest={digest}|container={container_id}"
        return f"image={self._image}" if self._image else None

    async def write_file(self, path: str, content: str) -> None:
        container = await self._ensure_container("default")
        normalized_path = path.rstrip("/")
        if normalized_path in {"", self.CONTAINER_SESSION_DIR, "/root"}:
            raise IsADirectoryError(path)
        parent, _, filename = normalized_path.rpartition("/")
        if not filename:
            raise IsADirectoryError(path)
        if not parent:
            parent = self.CONTAINER_SESSION_DIR
        daemon = await self._maybe_get_daemon_client(container=container)
        if daemon is not None:
            try:
                await daemon.write_file(normalized_path, content.encode("utf-8"))
                record_docker_client_call("daemon.write_file.session.ok")
                return
            except Exception:
                record_docker_client_call("daemon.write_file.session.failed")
                logger.debug(
                    "sandbox daemon write failed, fallback to put_archive",
                    exc_info=True,
                )
        mkdir = await self.execute_command(
            f"mkdir -p {shell_quote(parent)}",
            cwd=self.CONTAINER_SESSION_DIR,
            timeout=10,
        )
        if mkdir.exit_code not in (0, None):
            raise OSError(
                mkdir.output.strip() or f"failed to create directory {parent}"
            )
        buf = io.BytesIO()
        data = content.encode("utf-8")
        with tarfile.open(fileobj=buf, mode="w") as tar:
            info = tarfile.TarInfo(name=filename)
            info.size = len(data)
            info.mtime = int(time.time())
            tar.addfile(info, io.BytesIO(data))
        buf.seek(0)
        with docker_operation_source("containers.put_archive", "write_file_fallback"):
            await _to_thread(container.put_archive, parent, buf)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        daemon = await self._maybe_get_daemon_client()
        if daemon is not None:
            try:
                return await daemon.list_dir(path)
            except Exception:
                logger.debug(
                    "sandbox daemon list failed, fallback to docker exec", exc_info=True
                )
        command = (
            "python3 - <<'PY'\n"
            "import json, os, sys\n"
            f"path = {path!r}\n"
            "try:\n"
            "    names = sorted(os.listdir(path))\n"
            "except FileNotFoundError:\n"
            "    raise SystemExit(2)\n"
            "rows = []\n"
            "for name in names:\n"
            "    full = os.path.join(path, name)\n"
            "    try:\n"
            "        st = os.stat(full)\n"
            "    except OSError:\n"
            "        continue\n"
            "    rows.append({'name': name, 'is_dir': os.path.isdir(full), 'size': st.st_size})\n"
            "print(json.dumps(rows, ensure_ascii=False))\n"
            "PY"
        )
        result = await self.execute_command(
            command, cwd=self.CONTAINER_SESSION_DIR, timeout=10
        )
        if result.exit_code == 2:
            raise FileNotFoundError(path)
        if result.exit_code not in (0, None):
            raise OSError(result.output.strip() or f"failed to list {path}")
        rows = json.loads(result.output or "[]")
        return [
            LsEntry(
                name=str(row["name"]),
                is_dir=bool(row["is_dir"]),
                size=int(row["size"]),
            )
            for row in rows
        ]

    def _daemon_file_suffix(self, container_id: str | None) -> str:
        del container_id
        return ""

    def _host_daemon_socket_path(self, container_id: str | None = None) -> Path:
        del container_id
        return self._daemon_run_root / DAEMON_SOCKET_FILENAME

    def _container_daemon_socket_path(self, container_id: str | None = None) -> str:
        del container_id
        return f"{self._container_daemon_run_root}/{DAEMON_SOCKET_FILENAME}"

    def _container_daemon_log_path(self, container_id: str | None = None) -> str:
        del container_id
        return f"{self._container_daemon_run_root}/{DAEMON_LOG_FILENAME}"

    def _container_daemon_pid_path(self, container_id: str | None = None) -> str:
        del container_id
        return f"{self._container_daemon_run_root}/{DAEMON_PID_FILENAME}"

    def _container_daemon_lock_path(self, container_id: str | None = None) -> str:
        del container_id
        return f"{self._container_daemon_run_root}/{DAEMON_LOCK_DIRNAME}"

    async def _maybe_get_daemon_client(
        self,
        *,
        container: docker.models.containers.Container | None = None,
    ) -> SandboxDaemonClient | None:
        if sys.platform != "linux":
            record_docker_client_call("daemon.client.skipped_non_linux")
            return None
        if not self._config.daemon_enabled:
            record_docker_client_call("daemon.client.disabled")
            return None
        try:
            container = container or await self._ensure_container("default")
            container_id = container.id or container.short_id or ""
            client = self._daemon_clients.get(container_id)
            if client is not None and not client.is_closed and client.is_busy:
                # One client owns one ordered request/response stream.  Reuse it
                # and let SandboxDaemonClient serialize on its lock instead of
                # switching a concurrent command to Docker exec.  Mixing the
                # two execution paths makes latency unpredictable and can
                # expose a stale Docker workdir while the daemon path is valid.
                record_docker_client_call("daemon.client.busy_wait")
                return client
            client = await self._ensure_daemon(container=container)
            record_docker_client_call("daemon.client.ready")
            return client
        except Exception:
            record_docker_client_call("daemon.client.unavailable")
            logger.debug(
                "sandbox daemon unavailable, use docker fallback", exc_info=True
            )
            return None

    async def _ensure_daemon(
        self,
        *,
        container: docker.models.containers.Container | None = None,
    ) -> SandboxDaemonClient:
        container = container or await self._ensure_container("default")
        container_id = container.id or container.short_id or ""
        client = self._daemon_clients.get(container_id)
        if client is None:
            client = self._new_daemon_client(container_id)
            self._daemon_clients[container_id] = client
        now = time.monotonic()
        ready_until = self._daemon_ready_until.get(container_id, 0.0)
        if (
            container_id in self._daemon_ready_containers
            and ready_until > now
            and not client.is_closed
        ):
            record_docker_client_call("daemon.ping.cached_ready_skipped")
            return client
        if container_id in self._daemon_ready_containers and not client.is_closed:
            if client.is_busy:
                record_docker_client_call("daemon.ping.busy_skipped")
                self._daemon_ready_until[container_id] = (
                    time.monotonic() + DAEMON_READY_TTL_SECONDS
                )
                return client
            try:
                await asyncio.wait_for(client.ping(), timeout=1.0)
                record_docker_client_call("daemon.ping.cached_ready")
                self._daemon_ready_until[container_id] = (
                    time.monotonic() + DAEMON_READY_TTL_SECONDS
                )
                return client
            except Exception:
                record_docker_client_call("daemon.ping.cached_failed")
                await self._drop_daemon_client(container_id)
        else:
            self._daemon_ready_containers.discard(container_id)
            self._daemon_ready_until.pop(container_id, None)
        client = self._daemon_clients.get(container_id)
        if client is None or client.is_closed:
            client = self._new_daemon_client(container_id)
            self._daemon_clients[container_id] = client
        if self._host_daemon_socket_path(container_id).exists():
            try:
                return await self._ping_daemon_until_ready(
                    container_id,
                    client,
                    success_operation="daemon.ping.ready_existing_socket",
                )
            except Exception:
                record_docker_client_call("daemon.ping.existing_socket_failed")
                await self._drop_daemon_client(container_id)
        await self._ensure_daemon_started(container)
        try:
            client = self._daemon_clients.get(container_id)
            if client is None:
                client = self._new_daemon_client(container_id)
                self._daemon_clients[container_id] = client
            return await self._ping_daemon_until_ready(
                container_id,
                client,
                success_operation="daemon.ping.ready_after_start",
            )
        except Exception as exc:
            record_docker_client_call("daemon.ping.start_failed")
            await self._drop_daemon_client(container_id)
            raise SandboxDaemonError(
                "sandbox daemon did not become ready after start"
            ) from exc

    async def _ping_daemon_until_ready(
        self,
        container_id: str,
        client: SandboxDaemonClient,
        *,
        success_operation: str,
        attempts: int = 3,
        delay_seconds: float = 0.1,
    ) -> SandboxDaemonClient:
        last_exc: Exception | None = None
        for attempt in range(attempts):
            try:
                await asyncio.wait_for(client.ping(), timeout=1.0)
                self._daemon_ready_containers.add(container_id)
                self._daemon_ready_until[container_id] = (
                    time.monotonic() + DAEMON_READY_TTL_SECONDS
                )
                record_docker_client_call(success_operation)
                return client
            except Exception as exc:
                last_exc = exc
                if attempt + 1 < attempts:
                    await asyncio.sleep(delay_seconds)
        assert last_exc is not None
        raise last_exc

    def _new_daemon_client(self, container_id: str) -> SandboxDaemonClient:
        docker_module = importlib.import_module("blade_agent.host.sandbox.docker")
        return docker_module.SandboxDaemonClient(
            socket_path=self._host_daemon_socket_path(container_id)
        )

    async def _drop_daemon_client(self, container_id: str) -> None:
        self._daemon_ready_containers.discard(container_id)
        self._daemon_ready_until.pop(container_id, None)
        client = self._daemon_clients.pop(container_id, None)
        if client is not None:
            await client.close()

    async def _close_daemon_clients(self) -> None:
        clients = list(self._daemon_clients.items())
        self._daemon_clients.clear()
        self._daemon_ready_containers.clear()
        self._daemon_ready_until.clear()
        for _container_id, client in clients:
            try:
                await client.close()
            except Exception:
                pass

    async def _start_daemon_process(
        self, container: docker.models.containers.Container
    ) -> None:
        record_docker_client_call("daemon.start.attempt")
        container_id = container.id or container.short_id or ""
        sock_path = self._container_daemon_socket_path(container_id)
        log_path = self._container_daemon_log_path(container_id)
        pid_path = self._container_daemon_pid_path(container_id)
        lock_path = self._container_daemon_lock_path(container_id)
        command = (
            f"mkdir -p {shell_quote(self._container_daemon_run_root)} && "
            "locked= && "
            "for i in 1 2 3 4 5; do "
            f"if mkdir {shell_quote(lock_path)} 2>/dev/null; then locked=1; break; fi; "
            f"if [ -S {shell_quote(sock_path)} ]; then exit 0; fi; "
            "sleep 0.1; "
            "done && "
            "if [ -z \"$locked\" ]; then "
            f"rmdir {shell_quote(lock_path)} 2>/dev/null || exit 0; "
            f"mkdir {shell_quote(lock_path)} 2>/dev/null || exit 0; "
            "locked=1; "
            "fi && "
            f"trap 'rmdir {shell_quote(lock_path)} 2>/dev/null || true' EXIT; "
            "if [ -s "
            f"{shell_quote(pid_path)}"
            " ]; then "
            f"old_pid=$(cat {shell_quote(pid_path)} 2>/dev/null || true); "
            "if [ -n \"$old_pid\" ] && kill -0 \"$old_pid\" 2>/dev/null; then "
            "kill \"$old_pid\" 2>/dev/null || true; "
            "sleep 0.2; "
            "kill -9 \"$old_pid\" 2>/dev/null || true; "
            "fi; "
            "fi && "
            f"rm -f {shell_quote(sock_path)} {shell_quote(pid_path)} && "
            "(nohup /usr/local/bin/blade daemon "
            f"--sock {shell_quote(sock_path)} "
            f"--workspace {shell_quote(CONTAINER_AGENT_HOME)} "
            f"--home {shell_quote(CONTAINER_AGENT_HOME)} "
            f">{shell_quote(log_path)} 2>&1 </dev/null & "
            f"echo $! > {shell_quote(pid_path)})"
        )
        result = await _to_thread(
            container.exec_run,
            cmd=["sh", "-lc", command],
            workdir=CONTAINER_AGENT_HOME,
        )
        exit_code = getattr(result, "exit_code", None)
        if exit_code not in (0, None):
            output = getattr(result, "output", b"")
            record_docker_client_call("daemon.start.exit_nonzero")
            raise SandboxDaemonError(
                f"start sandbox daemon failed: exit_code={exit_code} output={output!r}"
            )
        record_docker_client_call("daemon.start.ok")

    async def _ensure_daemon_started(
        self, container: docker.models.containers.Container
    ) -> None:
        if not self._config.daemon_enabled:
            return
        container_id = container.id or container.short_id or ""
        if container_id in self._daemon_ready_containers:
            record_docker_client_call("daemon.start.skipped_already_ready")
            return
        try:
            await self._start_daemon_process(container)
        except Exception:
            record_docker_client_call("daemon.start.failed")
            logger.debug(
                "failed to start sandbox daemon; keep docker fallback", exc_info=True
            )
