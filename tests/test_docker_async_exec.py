from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from blade_agent.host.sandbox import docker_exec as docker_exec_module

from blade_agent.host.sandbox._docker_async_exec import (
    DockerExecOutput,
    decode_multiplexed_frames,
)


def _frame(stream: int, data: bytes) -> bytes:
    return bytes([stream, 0, 0, 0]) + len(data).to_bytes(4, "big") + data


def test_decode_multiplexed_frames_keeps_partial_tail() -> None:
    first = _frame(1, b"hello")
    second = _frame(2, b"error")
    buffer = bytearray(first + second[:10])

    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stdout", data=b"hello")
    ]
    assert buffer == bytearray(second[:10])

    buffer.extend(second[10:])
    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stderr", data=b"error")
    ]
    assert buffer == bytearray()


def test_decode_multiplexed_frames_handles_empty_and_unknown_stream() -> None:
    buffer = bytearray(_frame(1, b"") + _frame(9, b"data"))

    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stdout", data=b"data")
    ]
    assert buffer == bytearray()


@pytest.mark.asyncio
async def test_async_exec_keeps_persisting_heartbeat(monkeypatch: pytest.MonkeyPatch) -> None:
    heartbeat_ready = asyncio.Event()
    heartbeat_count = 0

    class Provider(docker_exec_module.DockerExecMixin):
        async def _persist_heartbeat(self, _container: object) -> None:
            nonlocal heartbeat_count
            heartbeat_count += 1
            if heartbeat_count >= 2:
                heartbeat_ready.set()

    class FakeAsyncExec:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

        async def create(self, *_args: object, **_kwargs: object) -> None:
            return None

        async def stream(self):
            await asyncio.wait_for(heartbeat_ready.wait(), timeout=1)
            yield DockerExecOutput(stream="stdout", data=b"ok")

        async def inspect_exit_code(self) -> int:
            return 0

    monkeypatch.setattr(docker_exec_module, "AsyncDockerExec", FakeAsyncExec)
    monkeypatch.setattr(docker_exec_module, "_HEARTBEAT_DEBOUNCE_SECS", 0.001)
    provider = Provider()
    container = SimpleNamespace(id="container-1", short_id="short", client=SimpleNamespace(api=object()))

    chunks = [
        chunk
        async for chunk in provider._exec_stream_internal(
            container,
            "echo ok",
            workdir="/workspace",
            timeout=1,
        )
    ]

    assert heartbeat_count >= 2
    assert chunks[-1].kind == "end"
