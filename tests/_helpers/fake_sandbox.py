from __future__ import annotations

import json
import os
import shlex
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.sandbox import LocalSandboxProvider


class FakeSandboxRuntimeProvider(LocalSandboxProvider):
    CONTAINER_SESSION_DIR: str

    def __init__(self, root: Path) -> None:
        super().__init__(root)
        self.CONTAINER_SESSION_DIR = str(self.root)
        self._skills_root = self.root

    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> ExecuteResult:
        parts = shlex.split(command)
        if len(parts) >= 3 and parts[0].startswith("python") and parts[-1].endswith(".json"):
            request_path = Path(parts[-1])
            if request_path.is_file():
                payload = json.loads(request_path.read_text(encoding="utf-8"))
                tool_path = payload.get("tool_path")
                if isinstance(tool_path, str) and tool_path.startswith("/opt/blade/skills/"):
                    payload["tool_path"] = str(
                        self.root / tool_path.removeprefix("/opt/blade/skills/")
                    )
                    request_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
                proc = subprocess.run(
                    [sys.executable, parts[1], str(request_path)],
                    capture_output=True,
                    cwd=str(self.root),
                    env={**dict(os.environ), **dict(env or {})},
                    timeout=timeout,
                )
                return ExecuteResult(
                    output=proc.stdout.decode("utf-8", errors="replace"),
                    exit_code=proc.returncode,
                )
        return await super().execute_command(
            command,
            cwd=cwd,
            timeout=timeout,
            env=env,
            sandbox_type=sandbox_type,
        )

    async def install_requirements(self, **kwargs: object) -> None:
        del kwargs

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str,
        env: dict[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        await super().start_background(bg_id, command, cwd=cwd, env=env, sandbox_type=sandbox_type)

    async def stop_background(self, bg_id: str, *, sandbox_type: str = "default") -> None:
        await super().stop_background(bg_id, sandbox_type=sandbox_type)

    async def read_background_status(self, bg_id: str) -> dict[str, Any] | None:
        return await super().read_background_status(bg_id)

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        return await super().read_background_log(bg_id, tail=tail)


def fake_runtime_provider(root: Path) -> FakeSandboxRuntimeProvider:
    return FakeSandboxRuntimeProvider(root)
