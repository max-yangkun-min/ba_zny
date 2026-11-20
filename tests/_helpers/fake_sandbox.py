from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import sys
import time
import uuid
from collections.abc import Mapping
from pathlib import Path

from blade_agent.core.protocols.execution import ExecuteResult, LsEntry
from blade_agent.host.execution import bg_state
from blade_agent.host.execution.bg_state import Probe
from blade_agent.host.sandbox._background_ids import background_dir
from blade_agent.host import sandbox


class FakeSandboxRuntimeProvider:
    CONTAINER_SESSION_DIR: str

    def __init__(self, root: Path) -> None:
        self._root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.id = f"fixture-{uuid.uuid4().hex}"
        self.CONTAINER_SESSION_DIR = str(self.root)
        self._skills_root = self.root

    @property
    def root(self) -> Path:
        return self._root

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
        try:
            process = await asyncio.to_thread(
                subprocess.run, ["sh", "-c", command], cwd=self.root / cwd,
                env={**os.environ, **dict(env or {})}, timeout=timeout,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False,
            )
        except subprocess.TimeoutExpired as error:
            return ExecuteResult(
                output=(error.output or b"").decode("utf-8", errors="replace"),
                exit_code=-1, timed_out=True,
            )
        return ExecuteResult(output=process.stdout.decode("utf-8", errors="replace"), exit_code=process.returncode)

    async def read_file(self, path: str) -> str:
        return await asyncio.to_thread((self.root / path).read_text, encoding="utf-8", errors="replace")

    async def read_file_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        data = await asyncio.to_thread((self.root / path).read_bytes)
        if max_bytes is not None and len(data) > max_bytes:
            raise ValueError("文件超过读取大小上限")
        return data

    async def write_file(self, path: str, content: str) -> None:
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        return sorted(
            (LsEntry(name=file.name, is_dir=file.is_dir(), size=0 if file.is_dir() else file.stat().st_size)
             for file in (self.root / path).iterdir()),
            key=lambda item: (not item.is_dir, item.name),
        )

    async def read_baked_agents_md(self) -> str | None:
        return None

    def cached_agents_md(self) -> str | None:
        return None

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    def background_host_root(self) -> Path:
        return self.root / ".agent" / "bg_tasks"

    def _background_dir(self, bg_id: str) -> Path:
        return background_dir(self.background_host_root(), bg_id)

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        try:
            text = (self._background_dir(bg_id) / bg_state.LOG_FILE).read_text(encoding="utf-8")
        except FileNotFoundError:
            return ""
        return text if tail is None else "\n".join(text.splitlines()[-tail:])

    async def start_background(
        self, bg_id: str, command: str, *, cwd: str, run_nonce: str,
        description: str = "", owner: str | None = None,
        env: Mapping[str, str] | None = None, sandbox_type: str = "default",
    ) -> None:
        del sandbox_type
        root = self.background_host_root()
        root.mkdir(parents=True, exist_ok=True)
        task = self._background_dir(bg_id)
        await asyncio.to_thread(
            bg_state.prepare_task_dir, task, command=command,
            meta={"id": bg_id, "command": command, "description": description, "cwd": cwd,
                  "run_nonce": run_nonce, "owner": owner, "backend": "local",
                  "log_path": str(task / bg_state.LOG_FILE), "created_at": time.time()},
        )
        wrapper = Path(sandbox.__file__).with_name("_bg_wrapper.sh")
        await asyncio.to_thread(
            subprocess.Popen, ["sh", str(wrapper), bg_id, run_nonce, str(self.root / cwd), "-lc"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            env={**os.environ, **dict(env or {}), "BLADE_BG_ROOT": str(root)}, start_new_session=True,
        )

    async def install_requirements(self, **kwargs: object) -> None:
        del kwargs

    async def probe_background_identities(
        self, specs: Mapping[int, str], *, sandbox_type: str = "default"
    ) -> dict[int, Probe]:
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


def fake_runtime_provider(root: Path) -> FakeSandboxRuntimeProvider:
    return FakeSandboxRuntimeProvider(root)
