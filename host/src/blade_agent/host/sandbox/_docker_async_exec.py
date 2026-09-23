"""Async Docker exec transport over the engine Unix socket."""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass

import aiohttp

from ._docker_stats import record_docker_client_call


_DOCKER_SOCKET_PATH = "/var/run/docker.sock"
_DOCKER_HTTP_BASE = "http://docker"


class AsyncDockerExecUnavailable(RuntimeError):
    """The async transport could not start an exec and may safely fall back."""


class DockerExecContainerStopped(AsyncDockerExecUnavailable):
    """Docker rejected exec creation because its container is stopped."""


class AsyncDockerExecError(RuntimeError):
    """An exec started but its stream or inspection failed."""


@dataclass(frozen=True, slots=True)
class DockerExecOutput:
    stream: str
    data: bytes


class AsyncDockerExec:
    def __init__(self, socket_path: str = _DOCKER_SOCKET_PATH) -> None:
        self._socket_path = socket_path
        self._session: aiohttp.ClientSession | None = None
        self._exec_id: str | None = None
        self._started = False
        self._start_may_have_succeeded = False

    @property
    def start_may_have_succeeded(self) -> bool:
        return self._start_may_have_succeeded

    async def __aenter__(self) -> AsyncDockerExec:
        connector = aiohttp.UnixConnector(path=self._socket_path)
        timeout = aiohttp.ClientTimeout(total=None, connect=5, sock_connect=5)
        self._session = aiohttp.ClientSession(connector=connector, timeout=timeout)
        return self

    async def __aexit__(self, *_args: object) -> None:
        if self._session is not None:
            await self._session.close()
            self._session = None

    async def create(
        self,
        container_id: str,
        *,
        command: Sequence[str],
        workdir: str,
        env: Mapping[str, str] | None,
    ) -> str:
        session = self._require_session()
        payload = {
            "AttachStdout": True,
            "AttachStderr": True,
            "Tty": False,
            "Cmd": list(command),
            "WorkingDir": workdir,
            "Env": [f"{key}={value}" for key, value in (env or {}).items()],
        }
        started = time.perf_counter()
        try:
            async with session.post(
                f"{_DOCKER_HTTP_BASE}/containers/{container_id}/exec", json=payload
            ) as response:
                body = await response.read()
                if response.status not in {200, 201}:
                    detail = body.decode("utf-8", errors="replace")
                    if response.status == 409 and "is not running" in detail.lower():
                        raise DockerExecContainerStopped(detail)
                    raise AsyncDockerExecUnavailable(
                        f"create exec returned HTTP {response.status}: "
                        f"{detail}"
                    )
                data = await _decode_json(response, body)
        except AsyncDockerExecUnavailable:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise AsyncDockerExecUnavailable(f"connect Docker socket failed: {exc}") from exc
        finally:
            record_docker_client_call(
                "async_exec.create",
                duration_ms=(time.perf_counter() - started) * 1000.0,
            )
        exec_id = str(data.get("Id") or "")
        if not exec_id:
            raise AsyncDockerExecUnavailable("create exec response has no Id")
        self._exec_id = exec_id
        return exec_id

    async def stream(self) -> AsyncIterator[DockerExecOutput]:
        session = self._require_session()
        exec_id = self._require_exec_id()
        started = time.perf_counter()
        try:
            self._start_may_have_succeeded = True
            response = await session.post(
                f"{_DOCKER_HTTP_BASE}/exec/{exec_id}/start",
                json={"Detach": False, "Tty": False},
            )
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise AsyncDockerExecUnavailable(f"start exec failed: {exc}") from exc
        try:
            if response.status not in {200, 101}:
                self._start_may_have_succeeded = False
                body = await response.read()
                raise AsyncDockerExecUnavailable(
                    f"start exec returned HTTP {response.status}: "
                    f"{body.decode('utf-8', errors='replace')}"
                )
            self._started = True
            buffer = bytearray()
            async for block in response.content.iter_any():
                buffer.extend(block)
                for item in decode_multiplexed_frames(buffer):
                    yield item
            if buffer:
                raise AsyncDockerExecError(
                    f"Docker stream ended with {len(buffer)} incomplete bytes"
                )
        except AsyncDockerExecUnavailable:
            raise
        except AsyncDockerExecError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            error_type = AsyncDockerExecError if self._started else AsyncDockerExecUnavailable
            raise error_type(f"read exec stream failed: {exc}") from exc
        finally:
            response.close()
            record_docker_client_call(
                "async_exec.stream",
                duration_ms=(time.perf_counter() - started) * 1000.0,
            )

    async def inspect_exit_code(self) -> int:
        session = self._require_session()
        exec_id = self._require_exec_id()
        started = time.perf_counter()
        try:
            async with session.get(f"{_DOCKER_HTTP_BASE}/exec/{exec_id}/json") as response:
                body = await response.read()
                if response.status != 200:
                    raise AsyncDockerExecError(
                        f"inspect exec returned HTTP {response.status}: "
                        f"{body.decode('utf-8', errors='replace')}"
                    )
                data = await _decode_json(response, body)
        except AsyncDockerExecError:
            raise
        except (aiohttp.ClientError, asyncio.TimeoutError, OSError) as exc:
            raise AsyncDockerExecError(f"inspect exec failed: {exc}") from exc
        finally:
            record_docker_client_call(
                "async_exec.inspect",
                duration_ms=(time.perf_counter() - started) * 1000.0,
            )
        exit_code = data.get("ExitCode")
        return int(exit_code) if exit_code is not None else -1

    def _require_session(self) -> aiohttp.ClientSession:
        if self._session is None:
            raise RuntimeError("AsyncDockerExec must be used as an async context manager")
        return self._session

    def _require_exec_id(self) -> str:
        if not self._exec_id:
            raise RuntimeError("Docker exec has not been created")
        return self._exec_id


async def _decode_json(
    response: aiohttp.ClientResponse, body: bytes
) -> dict[str, object]:
    try:
        decoded = await response.json(content_type=None)
    except Exception:
        import json

        decoded = json.loads(body.decode("utf-8"))
    return decoded if isinstance(decoded, dict) else {}


def decode_multiplexed_frames(buffer: bytearray) -> list[DockerExecOutput]:
    """Remove complete Docker stdcopy frames from ``buffer``."""

    outputs: list[DockerExecOutput] = []
    while len(buffer) >= 8:
        size = int.from_bytes(buffer[4:8], byteorder="big")
        frame_end = 8 + size
        if len(buffer) < frame_end:
            break
        stream_type = buffer[0]
        payload = bytes(buffer[8:frame_end])
        del buffer[:frame_end]
        stream = "stderr" if stream_type == 2 else "stdout"
        if payload:
            outputs.append(DockerExecOutput(stream=stream, data=payload))
    return outputs
