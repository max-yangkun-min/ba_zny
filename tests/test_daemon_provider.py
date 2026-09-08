from __future__ import annotations

import asyncio
from typing import Any

import pytest

from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider
from blade_agent.host.sandbox.sandbox import Sandbox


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
            if method == "session_runtime_fence":
                return {"ok": True, "result": {"state": "open"}}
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
        "session_runtime_fence",
        "prepare_execution",
        "execute_command",
    ]
    assert calls[1][1]["execution_id"] == calls[2][1]["execution_id"]
    assert all(params["runtime_session_id"] == "session-1" and params["runtime_generation"] == 1 for _, params in calls)


@pytest.mark.asyncio
async def test_remote_daemon_uses_its_connected_api_url() -> None:
    execute_params: dict[str, Any] = {}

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
            if method == "session_runtime_fence":
                return {"ok": True, "result": {"state": "open"}}
            if method == "prepare_execution":
                return {"ok": True, "result": {"prepared": True}}
            assert method == "execute_command"
            execute_params.update(params or {})
            return {
                "ok": True,
                "result": {"output": "ok", "exit_code": 0, "timed_out": False},
            }

    provider = DaemonSandboxProvider(
        Registry(),  # type: ignore[arg-type]
        "daemon-1",
        "/workspace",
        "session-1",
        "/root",
        api_url="http://192.168.122.1:8020",
    )

    await provider.execute_command(
        "blade hub template list",
        cwd="/workspace",
        timeout=5,
        env={
            "BLADE_API_URL": "http://host.docker.internal:8020",
            "KEEP_ME": "yes",
        },
    )

    assert execute_params["env"]["BLADE_API_URL"] == "http://192.168.122.1:8020"
    assert execute_params["env"]["KEEP_ME"] == "yes"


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
            if method == "session_runtime_fence":
                return {"ok": True, "result": {"state": "open"}}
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


@pytest.mark.asyncio
async def test_daemon_sandbox_mutations_return_native_home_path() -> None:
    content_by_path = {"/opt/blade-workspace/共享/note.txt": "before"}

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
            payload = dict(params or {})
            path = str(payload.get("path") or "")
            if method == "session_runtime_fence":
                return {"ok": True, "result": {"state": "open"}}
            if method == "read_file":
                return {
                    "ok": True,
                    "result": {"content": content_by_path[path]},
                }
            if method == "write_file":
                import base64

                content_by_path[path] = base64.b64decode(
                    str(payload["content_base64"])
                ).decode()
                return {"ok": True, "result": {}}
            raise AssertionError(method)

    sandbox = Sandbox(
        DaemonSandboxProvider(
            Registry(),  # type: ignore[arg-type]
            "daemon-1",
            "/opt/blade-workspace/project",
            "session-1",
            "/opt/blade-workspace",
        )
    )
    path = "/opt/blade-workspace/共享/note.txt"

    written = await sandbox.write(path, "before")
    edited = await sandbox.edit(path, "before", "after")

    assert written.path == path
    assert edited.path == path
    assert content_by_path[path] == "after"


@pytest.mark.asyncio
async def test_agent_daemon_file_ops_do_not_send_project_root() -> None:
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
            del daemon_id, timeout
            calls.append((method, dict(params or {})))
            if method == "session_runtime_fence":
                return {"ok": True, "result": {"state": "open"}}
            if method == "read_file":
                return {"ok": True, "result": {"content": "hello"}}
            if method == "list_dir":
                return {"ok": True, "result": {"entries": []}}
            return {"ok": True, "result": {}}

    provider = DaemonSandboxProvider(
        Registry(),  # type: ignore[arg-type]
        "daemon-1",
        "/opt/blade-workspace/project",
        "session-1",
        "/opt/blade-workspace",
    )

    await provider.write_file(
        "/opt/blade-workspace/project/PLAN.yaml",
        "title: test",
    )
    await provider.read_file("/opt/blade-workspace/project/PLAN.yaml")
    await provider.list_directory("/opt/blade-workspace/project")
    await provider.write_file_confined(
        "/opt/blade-workspace/project/PLAN.yaml",
        "title: confined",
        root="/opt/blade-workspace/project",
    )

    calls = [(method, params) for method, params in calls if method != "session_runtime_fence"]
    assert all("root" not in params for _method, params in calls[:3])
    assert all(params["agent_access"] is True for _method, params in calls[:3])
    assert calls[3][1]["root"] == "/opt/blade-workspace/project"
    assert "agent_access" not in calls[3][1]


@pytest.mark.asyncio
async def test_daemon_home_write_does_not_apply_project_root() -> None:
    captured: dict[str, Any] = {}

    class Registry:
        async def send_request(
            self,
            daemon_id: str,
            method: str,
            params: dict[str, Any] | None,
            *,
            timeout: float,
        ) -> dict[str, Any]:
            del daemon_id, method, timeout
            captured.update(params or {})
            return {"ok": True, "result": {}}

    provider = DaemonSandboxProvider(
        Registry(),  # type: ignore[arg-type]
        "daemon-1",
        "/opt/blade-workspace/project",
        "session-1",
        "/opt/blade-workspace",
    )

    await provider.write_file("/opt/blade-workspace/.blade/note.txt", "hello")

    assert "root" not in captured
