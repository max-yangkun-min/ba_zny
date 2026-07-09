from __future__ import annotations

import asyncio
import json
import struct
from pathlib import Path
import uuid

import pytest

from blade_agent.host.sandbox._daemon_client import SandboxDaemonClient


@pytest.mark.asyncio
async def test_daemon_client_reads_framed_large_response(tmp_path: Path) -> None:
    del tmp_path
    socket_path = Path("/tmp") / f"blade-daemon-{uuid.uuid4().hex}.sock"
    large_output = "x" * (70 * 1024)

    async def _handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            await reader.readline()
            payload = json.dumps(
                {
                    "ok": True,
                    "result": {
                        "output": large_output,
                        "exit_code": 0,
                        "timed_out": False,
                    },
                },
                ensure_ascii=False,
            ).encode("utf-8")
            writer.write(struct.pack(">I", len(payload)))
            writer.write(payload)
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_unix_server(_handle_client, path=str(socket_path))
    client = SandboxDaemonClient(socket_path=socket_path)
    try:
        result = await client.execute_command("echo ok", cwd=".", timeout=5)
    finally:
        await client.close()
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)

    assert result["output"] == large_output
    assert result["exit_code"] == 0
    assert result["timed_out"] is False


@pytest.mark.asyncio
async def test_daemon_client_reuses_connection_for_serial_calls(tmp_path: Path) -> None:
    del tmp_path
    socket_path = Path("/tmp") / f"blade-daemon-{uuid.uuid4().hex}.sock"
    accepted = 0
    methods: list[str] = []

    async def _handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        nonlocal accepted
        accepted += 1
        try:
            for _ in range(2):
                raw = await reader.readline()
                request = json.loads(raw.decode("utf-8"))
                methods.append(request["method"])
                payload = json.dumps(
                    {"ok": True, "result": {"status": "ok"}},
                    ensure_ascii=False,
                ).encode("utf-8")
                writer.write(struct.pack(">I", len(payload)))
                writer.write(payload)
                await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_unix_server(_handle_client, path=str(socket_path))
    client = SandboxDaemonClient(socket_path=socket_path)
    try:
        await client.ping()
        await client.ping()
    finally:
        await client.close()
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)

    assert accepted == 1
    assert methods == ["ping", "ping"]


@pytest.mark.asyncio
async def test_daemon_client_closes_connection_when_call_is_cancelled(
    tmp_path: Path,
) -> None:
    del tmp_path
    socket_path = Path("/tmp") / f"blade-daemon-{uuid.uuid4().hex}.sock"
    request_seen = asyncio.Event()
    release_response = asyncio.Event()

    async def _handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            await reader.readline()
            request_seen.set()
            await release_response.wait()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_unix_server(_handle_client, path=str(socket_path))
    client = SandboxDaemonClient(socket_path=socket_path)
    task = asyncio.create_task(client.ping())
    try:
        await asyncio.wait_for(request_seen.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert client.is_closed is True
    finally:
        release_response.set()
        await client.close()
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)
