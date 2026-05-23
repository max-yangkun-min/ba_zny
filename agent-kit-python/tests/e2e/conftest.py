from __future__ import annotations

import os
import socket
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest


def _unused_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@pytest.fixture(scope="session")
def server_url(tmp_path_factory: pytest.TempPathFactory) -> Iterator[str]:
    port = _unused_port()
    base_url = f"http://127.0.0.1:{port}"
    workspace = tmp_path_factory.mktemp("blade-agent-e2e-workspace")
    log_path = workspace / "server.log"

    env = {
        **os.environ,
        "WORKSPACE_PATH": str(workspace),
        "SERVER_LOG_PATH": str(log_path),
        "BLADE_AUTH_SESSION_SECRET": "blade-agent-kit-e2e-session-secret",
    }
    proc = subprocess.Popen(
        [
            "uv",
            "run",
            "uvicorn",
            "blade_agent.server.app:create_app",
            "--factory",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
        ],
        cwd=Path(__file__).resolve().parents[3],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    deadline = time.monotonic() + 60
    last_error: Exception | None = None
    try:
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                stdout, stderr = proc.communicate(timeout=1)
                raise RuntimeError(
                    "server exited before /api/health became ready\n"
                    f"stdout:\n{stdout}\n\nstderr:\n{stderr}"
                )
            try:
                response = httpx.get(f"{base_url}/api/health", timeout=2)
                if response.status_code == 200:
                    yield base_url
                    return
                last_error = RuntimeError(f"health returned {response.status_code}")
            except Exception as exc:  # noqa: BLE001
                last_error = exc
            time.sleep(0.5)
        raise RuntimeError(f"server did not become ready: {last_error!r}")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=10)


@pytest.fixture
def api_token(server_url: str) -> str:
    # 当前 server 没有测试鉴权 bypass；issue #747 解除阻塞后保留此真实 API 路径。
    response = httpx.post(
        f"{server_url}/api/user/api-keys/",
        json={"name": "agent-kit-python e2e"},
        timeout=10,
    )
    response.raise_for_status()
    payload = response.json()
    token = payload.get("plaintext")
    if not isinstance(token, str) or not token:
        raise AssertionError(f"missing plaintext token in response: {payload!r}")
    return token
