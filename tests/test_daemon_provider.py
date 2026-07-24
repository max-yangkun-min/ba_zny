from __future__ import annotations

import asyncio
from typing import Any

import pytest

from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider


@pytest.mark.asyncio
async def test_remote_daemon_prepares_execution_before_start() -> None:
    calls: list[tuple[str, dict[str, Any]]] = []

    class Registry:
        async def send_request(
            self,
            daemon_id: str,
            method: str,
            params: dict[str, Any] | None,
            *,
            timeout: float,
        ) -> dict[str, Any]:
            del timeout
            assert daemon_id == "daemon-1"
            calls.append((method, dict(params or {})))
            if method == "prepare_execution":
                return {"ok": True, "result": {"prepared": True}}
            assert method == "execute_command"
            return {
                "ok": True,
                "result": {
                    "output": "ok",
                    "exit_code": 0,
                    "timed_out": False,
                },
            }

    provider = DaemonSandboxProvider(
        Registry(),  # type: ignore[arg-type]
        "daemon-1",
        "/workspace",
        "session-1",
        "/root",
    )

    result = await provider.execute_command(
        "echo ok",
        cwd="/workspace",
        timeout=5,
    )

    assert result.output == "ok"
    assert [method for method, _params in calls] == [
        "prepare_execution",
        "execute_command",
    ]
    assert calls[0][1]["execution_id"] == calls[1][1]["execution_id"]


@pytest.mark.asyncio
async def test_remote_daemon_cancel_marks_preparation_as_pending() -> None:
    prepare_seen = asyncio.Event()
    cancel_seen = asyncio.Event()
    cancel_params: dict[str, Any] = {}

    class Registry:
        async def send_request(
            self,
            daemon_id: str,
            method: str,
            params: dict[str, Any] | None,
            *,
            timeout: float,
        ) -> dict[str, Any]:
            del daemon_id, timeout
            if method == "prepare_execution":
                prepare_seen.set()
                await asyncio.Event().wait()
            assert method == "cancel_execution"
            cancel_params.update(params or {})
            cancel_seen.set()
            return {"ok": True, "result": {"cancelled": True}}

    provider = DaemonSandboxProvider(
        Registry(),  # type: ignore[arg-type]
        "daemon-1",
        "/workspace",
        "session-1",
        "/root",
    )
    task = asyncio.create_task(
        provider.execute_command(
            "sleep 300",
            cwd="/workspace",
            timeout=300,
        )
    )

    await asyncio.wait_for(prepare_seen.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.wait_for(cancel_seen.wait(), timeout=1)

    assert cancel_params["prepare_pending"] is True
