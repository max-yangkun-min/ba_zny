from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path

from blade_agent.core.protocols.execution import ExecuteResult
from blade_agent.host.sandbox import LocalSandboxProvider
from blade_agent.host.execution.bg_state import Probe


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
        if (
            len(parts) >= 3
            and parts[0].startswith("python")
            and parts[-1].endswith(".json")
        ):
            request_path = Path(parts[-1])
            if request_path.is_file():
                payload = json.loads(request_path.read_text(encoding="utf-8"))
                tool_path = payload.get("tool_path")
                if isinstance(tool_path, str) and tool_path.startswith(
                    "/opt/blade/skills/"
                ):
                    payload["tool_path"] = str(
                        self.root / tool_path.removeprefix("/opt/blade/skills/")
                    )
                    request_path.write_text(
                        json.dumps(payload, ensure_ascii=False), encoding="utf-8"
                    )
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

    async def probe_background_identities(
        self, specs: Mapping[int, str], *, sandbox_type: str = "default"
    ) -> dict[int, Probe]:
        # CI checkout paths can exceed ps's default output width. This test
        # adapter must inspect the real nonce, rather than mistake truncation
        # for a different process. Signalling and completion stay real.
        del sandbox_type
        if not specs:
            return {}

        def probe() -> dict[int, Probe]:
            try:
                result = subprocess.run(
                    [
                        "ps",
                        "-ww",
                        "-o",
                        "pid=,command=",
                        "-p",
                        ",".join(map(str, specs)),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10,
                    check=False,
                )
            except (OSError, subprocess.SubprocessError):
                return dict.fromkeys(specs, Probe.UNKNOWN)
            commands: dict[int, str] = {}
            for line in result.stdout.splitlines():
                pid, _, command = line.strip().partition(" ")
                if pid.isdigit():
                    commands[int(pid)] = command.strip()
            return {
                pid: Probe.MATCH
                if pattern and pattern in commands.get(pid, "")
                else Probe.MISMATCH
                for pid, pattern in specs.items()
            }

        return await asyncio.to_thread(probe)

    # Background execution and signalling are inherited from LocalSandboxProvider.
    #
    # This fake deliberately does NOT shortcut the lifecycle: signalling a task
    # does not mark it terminal, and status always comes from the control
    # directory. The previous fake moved tasks to a terminal state on stop,
    # which hid every real split-brain between "we asked it to stop" and "it
    # actually stopped".


def fake_runtime_provider(root: Path) -> FakeSandboxRuntimeProvider:
    return FakeSandboxRuntimeProvider(root)
