from __future__ import annotations

import asyncio
from typing import Any

import pytest

from blade_agent.host.sandbox.daemon_provider import DaemonSandboxProvider
from blade_agent.host.sandbox.protocol import BackgroundProvider
from blade_agent.host.sandbox.sandbox import Sandbox


@pytest.mark.asyncio
@pytest.mark.parametrize("workspace", ["/Users/alice/work", r"C:\Users\alice\work"])
async def test_remote_daemon_has_no_background_provider_contract(workspace: str) -> None:
    class Registry:
        async def send_request(self, *_args, **_kwargs):
            pytest.fail("unsupported background launch must not issue a daemon RPC")

    provider = DaemonSandboxProvider(
        Registry(),  # type: ignore[arg-type]
        "daemon-1", workspace, "session-1", workspace,
    )
    # This is the pre-cutover Sandbox capability gate too: the desktop
    # provider is different from the daemon inside a Linux Docker sandbox.
    assert not isinstance(provider, BackgroundProvider)
    with pytest.raises(NotImplementedError, match="does not support background execution"):
        await Sandbox(provider).start_background(
            "bg-contract", "echo test", cwd=workspace, run_nonce="nonce",
        )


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


class _ErrorRegistry:
    """让 send_request 按 daemon 的 errorResponse 形状回一个失败。"""

    def __init__(self, *, error: str, code: str) -> None:
        self._error = error
        self._code = code

    async def send_request(
        self,
        daemon_id: str,
        method: str,
        params: dict[str, Any] | None,
        *,
        timeout: float,
    ) -> dict[str, Any]:
        del daemon_id, params, timeout
        if method == "session_runtime_fence":
            return {"ok": True, "result": {"state": "open"}}
        return {"ok": False, "error": self._error, "code": self._code}


def _error_provider(*, error: str, code: str) -> DaemonSandboxProvider:
    return DaemonSandboxProvider(
        _ErrorRegistry(error=error, code=code),  # type: ignore[arg-type]
        "daemon-1",
        "/workspace",
        "session-1",
        "/root",
    )


@pytest.mark.asyncio
async def test_daemon_read_file_reports_missing_file_as_file_not_found() -> None:
    provider = _error_provider(error="open /w/PLAN.yaml: no such file", code="not_found")

    with pytest.raises(FileNotFoundError):
        await provider.read_file("/workspace/PLAN.yaml")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "code",
    ["permission_denied", "internal", "bad_params", ""],
    ids=["permission", "internal", "bad-params", "no-code"],
)
async def test_daemon_read_file_keeps_other_failures_distinct(code: str) -> None:
    """只有 daemon 明确报 not_found 才是"文件不存在"。

    原来所有 RPC 失败都翻成 FileNotFoundError，上层只能把 daemon 掉线、权限不足
    当成"文件没有"，本该重试的故障被静默成正常结果。
    """
    provider = _error_provider(error="daemon says no", code=code)

    with pytest.raises(OSError) as excinfo:
        await provider.read_file("/workspace/PLAN.yaml")

    assert not isinstance(excinfo.value, FileNotFoundError)
    assert "daemon says no" in str(excinfo.value)
