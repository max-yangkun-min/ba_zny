from __future__ import annotations

import asyncio
import json
import struct
from pathlib import Path
import uuid

import pytest

from blade_agent.host.sandbox._daemon_client import (
    SandboxDaemonClient,
    SandboxDaemonPrepareFailed,
)


@pytest.mark.asyncio
async def test_prepare_connection_failure_marks_command_as_not_dispatched(tmp_path: Path) -> None:
    client = SandboxDaemonClient(socket_path=tmp_path / "missing-daemon.sock")

    with pytest.raises(SandboxDaemonPrepareFailed):
        await client.execute_command("echo once", cwd=".", timeout=5)


@pytest.mark.asyncio
@pytest.mark.parametrize("direct_argv", [False, True])
async def test_daemon_client_reads_framed_large_response(tmp_path: Path, direct_argv: bool) -> None:
    del tmp_path
    socket_path = Path("/tmp") / f"blade-daemon-{uuid.uuid4().hex}.sock"
    large_output = "x" * (70 * 1024)

    async def _handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            prepare = json.loads((await reader.readline()).decode("utf-8"))
            assert prepare["method"] == "prepare_execution"
            prepared = json.dumps(
                {"ok": True, "result": {"prepared": True}}
            ).encode("utf-8")
            writer.write(struct.pack(">I", len(prepared)))
            writer.write(prepared)
            await writer.drain()

            execute = json.loads((await reader.readline()).decode("utf-8"))
            assert execute["method"] == "execute_command"
            assert execute["params"]["agent_access"] is True
            if direct_argv:
                assert execute["params"]["argv"] == ["/bin/sh", "-c", "echo ok"]
                assert "command" not in execute["params"]
            else:
                assert execute["params"]["command"] == "echo ok"
                assert "argv" not in execute["params"]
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
        if direct_argv:
            result = await client.execute_command(argv=["/bin/sh", "-c", "echo ok"], cwd=".", timeout=5)
        else:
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


@pytest.mark.asyncio
@pytest.mark.parametrize("direct_argv", [False, True])
async def test_daemon_execute_cancellation_sends_control_request(
    tmp_path: Path, direct_argv: bool,
) -> None:
    del tmp_path
    socket_path = Path("/tmp") / f"blade-daemon-{uuid.uuid4().hex}.sock"
    execute_seen = asyncio.Event()
    cancel_seen = asyncio.Event()
    release_execute = asyncio.Event()
    execution_ids: list[str] = []

    async def _write_result(
        writer: asyncio.StreamWriter,
        result: dict[str, object],
    ) -> None:
        payload = json.dumps({"ok": True, "result": result}).encode("utf-8")
        writer.write(struct.pack(">I", len(payload)))
        writer.write(payload)
        await writer.drain()

    async def _handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            while raw := await reader.readline():
                request = json.loads(raw.decode("utf-8"))
                execution_ids.append(request["params"]["execution_id"])
                if request["method"] == "prepare_execution":
                    await _write_result(writer, {"prepared": True})
                elif request["method"] == "execute_command":
                    execute_seen.set()
                    await release_execute.wait()
                    return
                else:
                    assert request["method"] == "cancel_execution"
                    await _write_result(writer, {"cancelled": True})
                    cancel_seen.set()
                    return
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_unix_server(_handle_client, path=str(socket_path))
    client = SandboxDaemonClient(socket_path=socket_path)
    task = asyncio.create_task(
        client.execute_command(argv=["/bin/sh", "-c", "sleep 300"], cwd=".", timeout=300)
        if direct_argv else client.execute_command("sleep 300", cwd=".", timeout=300)
    )
    try:
        await asyncio.wait_for(execute_seen.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(cancel_seen.wait(), timeout=1)
    finally:
        release_execute.set()
        await client.close()
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)

    assert len(execution_ids) == 3
    assert len(set(execution_ids)) == 1


@pytest.mark.asyncio
async def test_daemon_cancel_marks_preparation_as_pending(
    tmp_path: Path,
) -> None:
    del tmp_path
    socket_path = Path("/tmp") / f"blade-daemon-{uuid.uuid4().hex}.sock"
    prepare_seen = asyncio.Event()
    cancel_seen = asyncio.Event()
    release_prepare = asyncio.Event()
    cancel_params: dict[str, object] = {}

    async def _handle_client(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            raw = await reader.readline()
            if not raw:
                return
            request = json.loads(raw.decode("utf-8"))
            if request["method"] == "prepare_execution":
                prepare_seen.set()
                await release_prepare.wait()
                return
            assert request["method"] == "cancel_execution"
            cancel_params.update(request["params"])
            payload = json.dumps(
                {"ok": True, "result": {"cancelled": True}}
            ).encode("utf-8")
            writer.write(struct.pack(">I", len(payload)))
            writer.write(payload)
            await writer.drain()
            cancel_seen.set()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_unix_server(_handle_client, path=str(socket_path))
    client = SandboxDaemonClient(socket_path=socket_path)
    task = asyncio.create_task(
        client.execute_command("sleep 300", cwd=".", timeout=300)
    )
    try:
        await asyncio.wait_for(prepare_seen.wait(), timeout=1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(cancel_seen.wait(), timeout=1)
    finally:
        release_prepare.set()
        await client.close()
        server.close()
        await server.wait_closed()
        socket_path.unlink(missing_ok=True)

    assert cancel_params["prepare_pending"] is True
