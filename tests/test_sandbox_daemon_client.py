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
    try:
        client = SandboxDaemonClient(socket_path=socket_path)
        result = await client.execute_command("echo ok", cwd=".", timeout=5)
    finally:
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)

    assert result["output"] == large_output
    assert result["exit_code"] == 0
    assert result["timed_out"] is False
