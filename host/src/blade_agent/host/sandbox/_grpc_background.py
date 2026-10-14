"""Background task control for BSS-backed user sandboxes."""

from __future__ import annotations

import logging
import shlex
import time
from collections.abc import Mapping
from importlib import resources
from pathlib import Path
from typing import TYPE_CHECKING

from blade_agent.host.execution import bg_state as bg
from blade_agent.host.execution.bg_state import Probe

from ._background_ids import background_dir
from ._docker_threads import sandbox_support_to_thread
from .docker_bg import _PROBE_SCRIPT, parse_probe_output

if TYPE_CHECKING:
    from .sandbox_service_provider import SandboxServiceProvider

logger = logging.getLogger(__name__)


class GrpcBackgroundController:
    def __init__(self, provider: SandboxServiceProvider) -> None:
        self._provider = provider

    def host_root(self) -> Path:
        skill_root = self._provider._session_skill_root
        if skill_root is None or not self._provider._session_id:
            raise RuntimeError("后台任务需要已初始化的会话目录")
        return skill_root.parent / "bg_logs"

    def container_root(self) -> str:
        return f"/root/.blade/runtime/{self._provider._session_id}/bg_logs"

    def logical_path(self, bg_id: str) -> str:
        return f"{self.container_root()}/{bg_id}/combined.log"

    def _wrapper_path(self) -> str:
        return f"/root/.blade/runtime/{self._provider._session_id}/supervisor/bg_wrapper.sh"

    def _container_ref(self, sandbox_type: str) -> str:
        target_type = sandbox_type or self._provider._sandbox_type or "default"
        # BA 重启后本地 ID 缓存为空，BSS 创建的容器名称仍然稳定。
        # 只做探测和发信号，不调用 EnsureRunning，以免状态查询启动已停止的容器。
        return self._provider._container_ids.get(target_type) or (
            f"blade-user-{self._provider._user_id}-{target_type}"
        )

    async def _stage_wrapper(self) -> None:
        await sandbox_support_to_thread(self.stage_wrapper)

    async def stage_wrapper_for_sandbox(self) -> None:
        """Publish the wrapper at the path the remote container executes."""
        container_id = await self._provider._ensure_container()
        source = resources.files("blade_agent.host.sandbox").joinpath("_bg_wrapper.sh")
        payload = await sandbox_support_to_thread(source.read_bytes)
        target = self._wrapper_path()
        await self._provider._client.file_write(container_id, target, payload)
        result = await self._provider._exec_on(
            container_id, f"chmod 0755 {shlex.quote(target)}", cwd="/root", timeout=10
        )
        if result.exit_code != 0:
            raise RuntimeError("无法发布 BSS 后台任务包装脚本")

    def stage_wrapper(self) -> str:
        """Make the wrapper visible through the user's shared home for Go runs."""
        target = self.host_root().parent / "supervisor" / "bg_wrapper.sh"
        source = resources.files("blade_agent.host.sandbox").joinpath("_bg_wrapper.sh")
        payload = source.read_bytes()
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists() or target.read_bytes() != payload:
            target.write_bytes(payload)
            target.chmod(0o755)
        return self._wrapper_path()

    async def start(
        self, bg_id: str, command: str, *, cwd: str, run_nonce: str,
        description: str, owner: str | None, env: Mapping[str, str] | None,
        sandbox_type: str,
    ) -> None:
        container_id = await self._provider._ensure_container(sandbox_type)
        task_dir = background_dir(self.host_root(), bg_id)
        await sandbox_support_to_thread(
            bg.prepare_task_dir, task_dir, command=command,
            meta={
                "id": bg_id, "command": command, "description": description,
                "cwd": cwd, "run_nonce": run_nonce, "owner": owner,
                "backend": "bss-detached", "log_path": self.logical_path(bg_id),
                "created_at": time.time(),
            },
        )
        await self._stage_wrapper()
        wrapper = self._wrapper_path()
        launch = (
            "command -v setsid >/dev/null 2>&1 || "
            "{ printf '%s\\n' '后台任务启动失败：沙盒缺少 setsid'; exit 127; }; "
            f"test -x {shlex.quote(wrapper)} || "
            f"{{ printf '后台任务启动失败：包装脚本不可执行: %s\\n' {shlex.quote(wrapper)}; exit 126; }}; "
            f"test -d {shlex.quote(cwd)} || "
            f"{{ printf '后台任务启动失败：工作目录不存在: %s\\n' {shlex.quote(cwd)}; exit 125; }}; "
            f"setsid {shlex.quote(wrapper)} {shlex.quote(bg_id)} "
            f"{shlex.quote(run_nonce)} {shlex.quote(cwd)} "
            "</dev/null >/dev/null 2>&1 &"
        )
        result = await self._provider._exec_on(
            container_id, launch, cwd="/root", timeout=10,
            env={**dict(env or {}), "BLADE_BG_ROOT": self.container_root()},
        )
        if result.timed_out or result.exit_code != 0:
            detail = result.output.strip()[-300:] or "沙盒没有返回错误详情"
            raise RuntimeError(
                "启动后台任务失败 "
                f"(exit_code={result.exit_code}, timed_out={result.timed_out}): {detail}"
            )

    async def probe(self, specs: Mapping[int, str], *, sandbox_type: str) -> dict[int, Probe]:
        if not specs:
            return {}
        container_id = self._container_ref(sandbox_type)
        command = f"sh -c {shlex.quote(_PROBE_SCRIPT)} probe " + " ".join(str(pid) for pid in specs)
        try:
            result = await self._provider._exec_on(container_id, command, cwd="/root", timeout=5)
        except Exception as exc:
            logger.warning("BSS 后台任务身份探测失败: %s", exc)
            return dict.fromkeys(specs, Probe.UNKNOWN)
        if result.exit_code != 0:
            return dict.fromkeys(specs, Probe.UNKNOWN)
        cmdlines = parse_probe_output(result.output, list(specs))
        return {
            pid: (Probe.MATCH if pattern and pattern in cmdlines.get(pid, "") else Probe.MISMATCH)
            for pid, pattern in specs.items()
        }

    async def signal(self, pgid: int, *, sig: str, sandbox_type: str) -> bool:
        if pgid <= 0 or sig not in {"TERM", "KILL", "INT"}:
            return False
        container_id = self._container_ref(sandbox_type)
        try:
            result = await self._provider._exec_on(
                container_id, f"kill -s {sig} -- -{pgid}", cwd="/root", timeout=5,
            )
        except Exception:
            logger.debug("BSS 后台任务信号发送失败", exc_info=True)
            return False
        return result.exit_code == 0

    async def read_log(self, bg_id: str, *, tail: int | None) -> str:
        path = background_dir(self.host_root(), bg_id) / "combined.log"

        def read() -> str:
            try:
                content = path.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
            except (FileNotFoundError, NotADirectoryError):
                return ""
            return content if tail is None else "\n".join(content.splitlines()[-max(tail, 0):])

        return await sandbox_support_to_thread(read)
