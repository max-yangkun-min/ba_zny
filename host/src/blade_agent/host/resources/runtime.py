"""ResourceRuntime:引擎持有的唯一入口,把 store / sync / hooks / workflow 装配在一起。

引擎只暴露这个对象;路由、orchestrator、工具提供者都通过它,不再有散落在 mixin 上的方法。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import shlex
import shutil
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.hooks import HookRunner, LlmRequestHook
from blade_agent.core.protocols.execution import CommandRunner, FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult

from .hooks import SandboxHookExecutor, discover_hook_files
from .limits import LIMITS
from .store import PackageError, ResourceStore, validate_plugin_manifest
from .sync import AccountSync
from .workflow import (
    HARNESS_FILENAME,
    HARNESS_SOURCE,
    WorkflowRun,
    WorkflowRuns,
    discover_workflows,
    parse_workflow_log_line,
    read_flow_inputs,
)

logger = logging.getLogger(__name__)

SpawnFork = Callable[..., Awaitable[ToolResult]]

class _NoopAsyncContext:
    async def __aenter__(self):
        return self
    async def __aexit__(self, *args):
        return False


async def _drain(fut: "asyncio.Future") -> bool:
    """等一个 future 真正结束,吞掉结果/异常;取消风暴中反复被打断也收敛。

    返回等待期间是否有取消打进来——调用方在收尾完成后必须把取消重新抛出去,
    不能吞掉它让上层(如正在 stop_and_wait 的会话删除)当成正常完成。
    """
    interrupted = False
    while not fut.done():
        try:
            await asyncio.wait({fut})
        except asyncio.CancelledError:
            interrupted = True
    with contextlib.suppress(BaseException):
        fut.result()
    return interrupted


class ResourceRuntime:
    def __init__(
        self,
        *,
        runtime_state_dir: Callable[[str], Path],
        runtime_state_display_path: Callable[[str], Path],
        execution_runtime: Any,
        token_for: Callable[[str], Awaitable[str | None]],
        env_for: Callable[[str], dict[str, str]],
        spawn_fork: Callable[[Any], Awaitable[ToolResult]],
        invalidate_skills: Callable[[Path], None] | None = None,
        on_change: Callable[[str, str, str, str], Awaitable[None]] | None = None,
        is_daemon_session: Callable[[str], bool] | None = None,
        session_skill_mutation: Callable[[str, Callable[[], Any]], Any] | None = None,
    ) -> None:
        self._runtime_state_dir = runtime_state_dir
        self._display_path = runtime_state_display_path
        self._execution_runtime = execution_runtime
        self._is_daemon_session = is_daemon_session or (lambda session_id: False)
        self._session_skill_mutation = session_skill_mutation
        self._token_for = token_for
        self._env_for = env_for
        self._spawn_fork = spawn_fork
        self._invalidate_skills = invalidate_skills
        self._on_change = on_change
        self.runs = WorkflowRuns()
        # 激活是会话态，不进入账号安装账本；首次观察会话时保留既有插件的旧行为。
        self._activated_plugins: dict[str, set[str]] = {}
        self._closing_sessions: set[str] = set()
        self._closing_counts: dict[str, int] = {}
        self._activation_locks: dict[str, asyncio.Lock] = {}
        self._activation_tasks: dict[str, set[asyncio.Task]] = {}

        async def _changed(session_id: str, kind: str, name: str, action: str) -> None:
            guard = self._activation_locks.setdefault(session_id, asyncio.Lock()) if action in {"installed", "installed-new", "removed"} else _NoopAsyncContext()
            async with guard:
                if kind == "plugins" and action == "installed-new":
                    self._active_plugins(session_id).add(name)
                    meta = self._activation_meta(session_id)
                    meta.parent.mkdir(parents=True, exist_ok=True)
                    meta.write_text(json.dumps(sorted(self._active_plugins(session_id))), "utf-8")
                elif kind == "plugins" and action == "installed":
                    active = self._active_plugins(session_id)
                    if name not in active:
                        def unproject() -> None:
                            self.store_for(session_id).unproject_plugin(name)
                        def unproject_locked() -> None:
                            if self._session_skill_mutation is not None:
                                self._session_skill_mutation(session_id, unproject)
                            else:
                                unproject()
                        await self.sync._store_io(self.sync.state(session_id), unproject_locked)
                if self._invalidate_skills is not None:
                    self._invalidate_skills(self.store_for(session_id).skill_root())
                if self._on_change is not None:
                    await self._on_change(session_id, kind, name, action)

        self.sync = AccountSync(
            self.store_for, token_for, on_change=_changed,
            pre_reconcile=self.reap_orphan_snapshots,
        )
        self.sync._on_session_ready = self._restore_active_plugins

    def set_on_change(self, cb: Callable[[str, str, str, str], Awaitable[None]] | None) -> None:
        """组合层追加变更回调(如 Server 把插件投影同步到 daemon 会话的技能树)。"""
        self._on_change = cb

    # ------------------------------------------------------------ 存储

    def store_for(self, session_id: str) -> ResourceStore:
        root = self._runtime_state_dir(session_id)
        # 用户会话:<home>/.blade/runtime/<sid> → 缓存放 <home>/.blade/registry-cache
        blade_dir = root.parent.parent if root.parent.name == "runtime" else root.parent
        return ResourceStore(root, blade_dir / "registry-cache")

    def _active_plugins(self, session_id: str) -> set[str]:
        return self._activated_plugins.setdefault(session_id, set())

    def _activation_meta(self, session_id: str) -> Path:
        return self.store_for(session_id).meta_root / "session-activation.json"

    async def _restore_active_plugins(self, session_id: str) -> None:
        if session_id in self._closing_sessions:
            raise asyncio.CancelledError
        store = self.store_for(session_id)
        task = asyncio.current_task()
        owns_task = task is not None and task not in self._activation_tasks.setdefault(session_id, set())
        if owns_task:
            self._activation_tasks.setdefault(session_id, set()).add(task)
        if session_id in self._activated_plugins:
            if owns_task:
                self._activation_tasks[session_id].discard(task)
            return

        def restore() -> list[tuple[str, str]]:
            changes: list[tuple[str, str]] = []
            invalid = {item.name for item in store.plugin_statuses() if item.status in {"invalid", "error", "missing"}}
            # status 记录可能属于被拒绝的新候选；保留仍可验证的 last-good 安装。
            for name in list(invalid):
                installed = store.get("plugins", name)
                if installed is not None:
                    try:
                        validate_plugin_manifest(installed.path, expected_name=name)
                    except (PackageError, OSError):
                        continue
                    invalid.discard(name)
            active = {item.name for item in store.list("plugins")} - invalid
            meta = self._activation_meta(session_id)
            try:
                saved = json.loads(meta.read_text("utf-8"))
                if isinstance(saved, list):
                    active &= {name for name in saved if isinstance(name, str)}
            except (OSError, ValueError, TypeError):
                pass
            for name in invalid:
                store.unproject_plugin(name)
                changes.append((name, "deactivated"))
            for name in active:
                if not (store.skill_root() / name).is_dir():
                    store.project_plugin(name)
                    changes.append((name, "activated"))
                else:
                    # 首次恢复也要让 daemon 重建远端技能树；通知失败会持久留在本轮 dirty 队列，后续重试。
                    changes.append((name, "activated"))
            self._activated_plugins[session_id] = active
            return changes
        def restore_locked() -> list[tuple[str, str]]:
            if self._session_skill_mutation is not None:
                return self._session_skill_mutation(session_id, restore)
            return restore()
        sync_state = self.sync.state(session_id)
        changes = await self.sync._store_io(sync_state, restore_locked)
        if changes or session_id in self._activated_plugins:
            if sync_state.cancelled or session_id in self._closing_sessions:
                raise asyncio.CancelledError
            if asyncio.current_task() in self._activation_tasks.get(session_id, set()):
                await self.sync._notify(session_id, "plugins", "__session__", "session-reconciled", sync_state)
            else:
                async with self._activation_locks.setdefault(session_id, asyncio.Lock()):
                    await self.sync._notify(session_id, "plugins", "__session__", "session-reconciled", sync_state)
        if owns_task:
            self._activation_tasks[session_id].discard(task)

    async def list_plugins(self, session_id: str) -> list[dict[str, Any]]:
        await self._restore_active_plugins(session_id)
        store = self.store_for(session_id)
        active = self._active_plugins(session_id)
        statuses = {item.name: item for item in store.plugin_statuses()}
        installed = {item.name: item for item in store.list("plugins")}
        names = sorted(set(installed) | set(statuses))
        return [
            {
                "name": name,
                "installed": name in installed,
                "active": name in active and name in installed,
                "projected": (store.skill_root() / name).is_dir(),
                "projection_source": "session_activation"
                if name in active and name in installed and (store.skill_root() / name).is_dir()
                else None,
                "status": statuses.get(name).status if name in statuses else "unknown",
                "reason": statuses.get(name).reason if name in statuses else None,
            }
            for name in names
        ]

    async def set_plugin_active(self, session_id: str, name: str, active: bool) -> dict[str, Any]:
        await self._restore_active_plugins(session_id)
        task = asyncio.current_task()
        tasks = self._activation_tasks.setdefault(session_id, set())
        if task is not None:
            tasks.add(task)
        try:
            async with self._activation_locks.setdefault(session_id, asyncio.Lock()):
                return await self._set_plugin_active_unlocked(session_id, name, active)
        finally:
            if task is not None:
                tasks.discard(task)

    async def _set_plugin_active_unlocked(self, session_id: str, name: str, active: bool) -> dict[str, Any]:
        if session_id in self._closing_sessions:
            raise asyncio.CancelledError
        sync_state = self.sync.state(session_id)
        store = self.store_for(session_id)
        def toggle() -> None:
            plugin = store.get("plugins", name)
            status = next((item for item in store.plugin_statuses() if item.name == name), None)
            retained_valid = False
            if active and plugin is not None and status is not None and status.status in {"invalid", "error"}:
                with contextlib.suppress(PackageError, OSError):
                    validate_plugin_manifest(plugin.path, expected_name=name)
                    retained_valid = True
            if plugin is None or (active and status is not None and status.status in {"invalid", "error", "missing"} and not retained_valid):
                raise ValueError("插件未安装或清单无效,无法激活")
            activated = self._active_plugins(session_id)
            meta = self._activation_meta(session_id)
            previous_meta = None
            with contextlib.suppress(OSError):
                previous_meta = meta.read_bytes()
            meta.parent.mkdir(parents=True, exist_ok=True)
            payload = json.dumps(sorted((activated | {name}) if active else (activated - {name})), ensure_ascii=False)
            tmp_meta = meta.with_name(f".{meta.name}.tmp")
            try:
                tmp_meta.write_text(payload, "utf-8")
                tmp_meta.replace(meta)
            except BaseException:
                tmp_meta.unlink(missing_ok=True)
                raise
            def mutate() -> None:
                if active:
                    store.project_plugin(name)
                    activated.add(name)
                else:
                    store.unproject_plugin(name)
                    activated.discard(name)
            try:
                if self._session_skill_mutation is not None:
                    self._session_skill_mutation(session_id, mutate)
                else:
                    mutate()
            except BaseException:
                if previous_meta is None:
                    meta.unlink(missing_ok=True)
                else:
                    meta.write_bytes(previous_meta)
                raise
        await self.sync._store_io(sync_state, toggle)
        if self._invalidate_skills is not None:
            self._invalidate_skills(store.skill_root())
        action = "activated" if active else "deactivated"
        if self._on_change is not None:
            sync_state.dirty_notify[("plugins", name)] = action
            try:
                await self._on_change(session_id, "plugins", name, action)
            except BaseException:
                raise
            else:
                sync_state.dirty_notify.pop(("plugins", name), None)
        return next(item for item in await self.list_plugins(session_id) if item["name"] == name)

    async def reap_orphan_snapshots(self, session_id: str) -> None:
        """回收崩溃遗留的 .run-* 运行快照(可达 200MiB/个),放过仍在册的 run。

        由每轮对账在 Hub 请求前调用——仅"被查看/保留"从不再跑工作流的会话,
        崩一次的残留也会在下一次同步时清掉,不必等下一次运行。
        """
        store = self.store_for(session_id)
        base = store.root / "workflows"
        if not base.is_dir():
            return
        async with self.sync.state(session_id).store_lock:
            # 活跃集必须在锁内取:锁外快照的话,一个刚拿锁建完快照又放锁的新 run
            # 不在集合里,会被本次清扫误删,工作流跑到一半 cd/import 全断
            active = {f".run-{r.run_id}" for r in self.runs.for_session(session_id)}

            def _reap() -> None:
                for p in base.iterdir():
                    if p.is_dir() and p.name.startswith(".run-") and p.name not in active:
                        shutil.rmtree(p, ignore_errors=True)

            await asyncio.to_thread(_reap)

    def list_workflows(self, session_id: str) -> list[dict[str, Any]]:
        if self._is_daemon_session(session_id):
            # run_workflow 对 daemon 会话一律拒绝(§3.6):/ 菜单不能把一个
            # 发出去必失败的能力摆给用户选
            return []
        return [
            {
                "name": w.name,
                "display_name": w.display_name,
                "description": w.description,
                "kind": w.kind,
                # 声明的输入参数:/ 菜单靠它生成带参插入文本,用户才有机会填参
                "inputs": read_flow_inputs(w.path),
            }
            for w in discover_workflows(self.store_for(session_id))
        ]

    # ------------------------------------------------------------ hooks

    def hook_runner_for(
        self,
        session_id: str,
        cwd: "str | Callable[[], str]",
        llm_request_hooks: list[LlmRequestHook] | None = None,
    ) -> HookRunner | None:
        """已安装 hook + 会话运行时执行器;拿不到运行时 → 只保留 llm hooks(不回退本地进程)。"""
        configs = discover_hook_files(self.store_for(session_id))
        executor = None
        if configs and isinstance(self._execution_runtime, CommandRunner):
            executor = SandboxHookExecutor(self._execution_runtime, cwd, self._env_for(session_id))
        elif configs:
            logger.warning("会话 %s 无可用运行时,%d 个 hook 本轮不执行", session_id, len(configs))
            configs = []
        if not configs and not llm_request_hooks:
            return None
        return HookRunner(
            [],
            settings_payloads=configs,  # 已验证快照直传,不给 TOCTOU 二次读窗口
            llm_request_hooks=llm_request_hooks,
            command_executor=executor,
            event_budget_seconds=LIMITS.hook_event_budget_seconds,
            # 安装包是外部内容:只放行 command(在会话运行时里执行);python 类型
            # 会在本进程 import 执行,对外部内容开放等于任意代码执行。
            allowed_entry_types=frozenset({"command"}),
        )

    # ------------------------------------------------------------ workflow

    async def run_workflow(
        self, name: str, context: ToolCallContext, inputs: dict | None = None
    ) -> ToolResult:
        session_id = context.session_id
        if self._is_daemon_session(session_id):
            # harness 的 cd 目标是沙盒容器约定路径(见 _display_path/CONTAINER_AGENT_HOME),
            # daemon 会话跑在用户自己电脑上没有这个挂载——物化到 daemon 是后续工作(设计 §3.6),
            # 现在明确拒绝好过留一个 "cd: No such file or directory" 的内部路径泄漏。
            return ToolResult(output="工作流暂不支持在本地电脑(daemon)会话里运行,请在沙盒会话里使用", is_error=True)
        store = self.store_for(session_id)
        info = next((w for w in discover_workflows(store) if w.name == name), None)
        if info is None:
            # 可能刚在 Hub 装上还没同步:给后台同步一个有界的机会(≤5s),
            # 不把 Hub 的完整超时(20s+逐包下载)搬进用户等待路径——超时/失败
            # 都返回可重试提示,同步继续在后台走。
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(asyncio.shield(self._ensure_synced(session_id)), timeout=5)
            info = next((w for w in discover_workflows(store) if w.name == name), None)
        if info is None:
            names = ", ".join(w.name for w in discover_workflows(store)) or "(无)"
            return ToolResult(
                output=f"工作流「{name}」尚未同步到本地。已安装: {names}。若刚在 Hub 安装,请稍候几秒重试。",
                is_error=True,
            )
        runtime = self._execution_runtime
        if not isinstance(runtime, CommandRunner):
            return ToolResult(output="当前运行时不支持执行工作流", is_error=True)

        # 声明的输入参数:必填缺失在起跑前就报清楚(带说明),模型按提示补参重试;
        # 值统一转字符串经 env(JSON 一坨)进沙盒,编译后的 main.py 起跑时灌进 ctx。
        declared = read_flow_inputs(info.path)
        provided: dict[str, str] = {}
        for key, value in (inputs or {}).items():
            if not isinstance(key, str) or value is None:
                continue  # null 语义就是"没提供",不能灌进去变成字面 "None"
            provided[key] = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        # 有没有 default 看字段在不在,不看真值:默认值合法地可以是 0/false/""
        missing = [
            item
            for item in declared
            if item.get("required")
            and item.get("default") is None
            and item["name"] not in provided
        ]
        if missing:
            listing = "、".join(
                f"{item['name']}({item.get('description') or '无说明'})" for item in missing
            )
            return ToolResult(
                output=f"工作流「{name}」缺少必填输入: {listing}。请通过 inputs 参数提供后重试。",
                is_error=True,
            )
        inputs_blob = json.dumps(provided, ensure_ascii=False) if (declared or provided) else ""
        if len(inputs_blob.encode("utf-8")) > LIMITS.workflow_env_value_bytes:
            return ToolResult(
                output=f"工作流「{name}」输入过大(上限 {LIMITS.workflow_env_value_bytes} 字节)",
                is_error=True,
            )

        run = self.runs.start(session_id, name, context.tool_call_id)
        run.context = context  # fork 回调复用同一工具调用上下文
        run.task = asyncio.current_task()  # 会话删除先取消并等本任务走完取消收尾
        # 每次运行从不可变快照执行:后台对账可能在长工作流运行中途对
        # workflows/<name> 做换目录/删除,main.py 跑到一半 import/读文件就断了。
        snapshot = info.path.parent / f".run-{run.run_id}"

        def _make_snapshot() -> None:
            # symlinks=False 会在 host 进程里跟随链接——沙盒代码在可写包里放一条
            # 指向 /etc/shadow 的绝对链,host 就把宿主文件拷进快照再挂回沙盒。
            # 忽略所有符号链接:快照只收普通文件/目录。
            def _no_symlinks(src: str, names: list[str]) -> list[str]:
                return [n for n in names if (Path(src) / n).is_symlink()]

            shutil.copytree(info.path, snapshot, symlinks=False, ignore=_no_symlinks)
            (snapshot / HARNESS_FILENAME).write_text(HARNESS_SOURCE, "utf-8")

        # 大包(上限 200MiB/500 文件)的复制/清理都下线程,不卡共享事件循环。
        # 复制期间持磁盘变更窄锁(store_lock):对账不能在 copytree 走到一半时换目录/
        # 删除;但不能用横跨整轮对账(含 Hub 网络 IO)的会话锁,否则本地工作流要陪
        # Hub 慢请求白等 20s+。
        def _reap_orphan_snapshots() -> None:
            # 进程崩溃/重启会留下没人认领的 .run-*(可达 200MiB):起跑前顺手回收,
            # 只放过仍在注册表里的活跃 run
            active = {f".run-{r.run_id}" for r in self.runs.for_session(session_id)}
            base = info.path.parent
            for p in base.iterdir():
                if p.is_dir() and p.name.startswith(".run-") and p.name not in active:
                    shutil.rmtree(p, ignore_errors=True)

        async def _copy_under_sync_lock() -> None:
            async with self.sync.state(session_id).store_lock:
                await asyncio.to_thread(_reap_orphan_snapshots)
                await asyncio.to_thread(_make_snapshot)

        snap_fut = asyncio.ensure_future(_copy_under_sync_lock())
        try:
            await asyncio.shield(snap_fut)
        except asyncio.CancelledError:
            # 复制中被取消:线程掐不断,必须等它跑完再清目录、结账 run,
            # 否则 .run-* 会在会话删除之后才"长出来",run 也永远留在运行表里
            await _drain(snap_fut)
            await run.finalize("cancelled")
            self.runs.finish(run)
            await _drain(asyncio.ensure_future(asyncio.to_thread(shutil.rmtree, snapshot, True)))
            raise
        except OSError as exc:
            self.runs.finish(run)
            await asyncio.to_thread(shutil.rmtree, snapshot, True)
            return ToolResult(output=f"工作流「{name}」快照失败: {exc}", is_error=True)
        display_dir = self._display_path(session_id) / "workflows" / snapshot.name
        env = {**self._env_for(session_id), "BLADE_WORKFLOW_RUN_ID": run.run_id}
        if inputs_blob:
            env["BLADE_WORKFLOW_INPUTS"] = inputs_blob
        # 快照目录进 PYTHONPATH 是为了 import harness;管理员/用户配置的 PYTHONPATH
        # 不能被顶掉——前置拼接(沙盒是 POSIX,分隔符固定 ":")
        configured = env.get("PYTHONPATH")
        env["PYTHONPATH"] = str(display_dir) + (f":{configured}" if configured else "")
        command = f"cd {shlex.quote(str(display_dir))} && python3 main.py"

        # 前端「工作流运行块」的活体来源:run.context.event_handler 就是本会话的
        # SocketBridge,run 全程活着。起跑先发 run:start(前端立刻建块占位),流式读
        # stdout 逐步发 step/log,收尾发 run:end。事件只作展示,沙盒 stdout 不可信——
        # 条数(events_per_run)与文本(event_text_bytes)都封顶,防刷屏。
        handler = context.event_handler

        def _emit_safe(event_type: str, **payload: Any) -> None:
            # 事件只作展示:handler 侧抛错不能把 run/快照晾成孤儿(收尾必须走到 finalize)
            with contextlib.suppress(Exception):
                emit(handler, event_type, session_id, workflow_run_id=run.run_id, **payload)

        _emit_safe("workflow:run:start", tool_call_id=run.tool_call_id, name=name)

        async def _settle(status: str) -> None:
            """收尾四件套(run:end+finalize+注销+删快照)整体防取消:run_command 返回之后
            任何一步被 CancelledError 打断,run 都会以 running 状态永远留在注册表里,
            run_id 还能继续接受 agents:run 回调。"""
            _emit_safe("workflow:run:end", status=status)
            await run.finalize(status)
            self.runs.finish(run)
            await asyncio.to_thread(shutil.rmtree, snapshot, True)

        # [workflow] 行留档放在 _execute_streamed 外层:流式中途抛异常(沙盒断连等)
        # 时 live 端已经看过这些步骤,错误结果里也得带上,刷新后时间线才不清零
        wf_lines: list[str] = []
        wf_bytes = 0

        async def _execute_streamed() -> tuple[str, int | None]:
            # 尾巴(给 ToolResult)有界保存,整段 stdout 不驻留内存;stdout/stderr 各自
            # 按行缓冲后解析(chunk 可能切在半行上)。
            tail_parts: list[str] = []
            tail_len = 0
            line_bufs = {"stdout": "", "stderr": ""}
            exit_code: int | None = None
            emitted = 0
            text_cap = LIMITS.workflow_event_text_bytes

            def _keep_tail(text: str) -> None:
                nonlocal tail_len
                tail_parts.append(text)
                tail_len += len(text)
                while tail_len > 8192 and len(tail_parts) > 1:
                    tail_len -= len(tail_parts.pop(0))

            def _emit_line(line: str) -> None:
                nonlocal emitted, wf_bytes
                if emitted >= LIMITS.workflow_events_per_run:
                    return
                parsed = parse_workflow_log_line(line)
                if parsed is None:
                    return
                # [workflow] 行独立有界留档:8KiB 输出尾窗留不住早期步骤行,而刷新
                # 后前端全靠这些行重建时间线与卡标题,不能被普通 stdout 挤出去。
                # 超界弃尾保头——时间线缺尾可见(卡数少了),缺头是静默错排。
                # live 事件与历史留档共享同一 16KiB 预算:界不对等会让直播时
                # 可见的后段步骤在刷新后消失(ToolResult 止于历史界)。超界后
                # 两边一起停,直播与刷新看到的时间线始终一致。
                if wf_bytes > 16 * 1024:
                    return
                # 与 live 事件精确同宽:live 截的是解析后的字段(desc/text)到
                # text_cap,历史行按「行长 - 字段超出部分」截,前缀/步骤头按实际
                # 长度保留,刷新重解析出的文本与直播完全一致。step 行超长 desc
                # 会连尾部后缀一起截掉(kind 退化)——desc 是编辑器里的步骤描述,
                # 超 4096 属对抗性输入,不为它重构行格式。
                field = parsed.get("desc") if parsed["event"] == "step" else parsed.get("text")
                over = max(len(field or "") - text_cap, 0)
                snippet = line[: len(line) - over] if over else line
                wf_lines.append(snippet)
                wf_bytes += len(snippet) + 1
                emitted += 1
                if parsed["event"] == "step":
                    _emit_safe(
                        "workflow:step",
                        step_id=parsed["step_id"][:200],
                        desc=parsed["desc"][:text_cap],
                        kind=parsed["kind"],
                    )
                else:
                    _emit_safe("workflow:log", text=parsed["text"][:text_cap])

            async for chunk in runtime.run_command_stream(
                command, cwd=context.cwd, timeout=LIMITS.workflow_timeout_seconds, env=env
            ):
                if chunk.kind == "end":
                    exit_code = chunk.exit_code
                    continue
                data = chunk.data or ""
                if not data:
                    continue
                _keep_tail(data)
                buf = line_bufs.get(chunk.kind)
                if buf is None:
                    continue
                buf += data
                while "\n" in buf:
                    line, buf = buf.split("\n", 1)
                    _emit_line(line)
                # 行缓冲封顶:合法 [workflow] 行远小于此,无换行的超长行(不可信 stdout)
                # 直接丢弃——否则 buf 无界增长,绕过上面所有封顶把 host 打到 OOM
                line_bufs[chunk.kind] = buf if len(buf) <= 16 * 1024 else ""
            for leftover in line_bufs.values():
                if leftover.strip():
                    _emit_line(leftover)
            return "".join(tail_parts), exit_code

        try:
            output_raw, exit_code = await _execute_streamed()
        except asyncio.CancelledError:
            await _drain(asyncio.ensure_future(_settle("cancelled")))
            raise
        except Exception as exc:  # noqa: BLE001 — 运行时异常也要走 finalize
            if await _drain(asyncio.ensure_future(_settle("error"))):
                raise asyncio.CancelledError  # 收尾期间到达的取消不能被吞成正常返回
            # 已收到的步骤行随错误结果留档:live 看过的时间线刷新后不能清零
            seen = ("\n".join(wf_lines) + "\n") if wf_lines else ""
            return ToolResult(output=f"{seen}工作流「{name}」执行异常: {exc}", is_error=True)
        status = "done" if exit_code == 0 else "error"
        if await _drain(asyncio.ensure_future(_settle(status))):
            # 收尾期间会话删除已发起取消:不能返回"已完成"让 agent loop 继续发工具,
            # 把 stop_and_wait 里的删除流程晾着
            raise asyncio.CancelledError
        output = output_raw.strip()
        tail = output[-4000:]
        if wf_lines:
            # [workflow] 行用流式全程收集的有界副本(见 _emit_line),不依赖输出
            # 尾窗——早期步骤行被 8KiB tail 挤掉后,刷新重建的时间线才不缺头。
            # tail 里再滤掉 wf 行避免重复(半行截断的首行不带前缀,天然无碍)。
            body = "\n".join(
                line for line in tail.splitlines() if not line.startswith("[workflow] ")
            ).strip()
            tail = "\n".join(wf_lines) + (f"\n{body}" if body else "")
        if exit_code != 0:
            return ToolResult(output=f"工作流「{name}」失败 (exit {exit_code})。\n{tail}", is_error=True)
        # 有声明但没传的(非必填)参数:在结果里点名——用户口头提了要求而模型没映射
        # 进 inputs 时,这行让模型意识到该带参重跑,也让用户明白为什么没生效
        unprovided = [item for item in declared if item["name"] not in provided]
        note = (
            "提示: 本次未提供参数 "
            + "、".join(f"{item['name']}({item.get('description') or '无说明'})" for item in unprovided)
            + ",已按默认/空值执行,结果有效。仅当用户确实提出过对应要求而没传入时,"
            "才带上 inputs 重新调用;否则不要重跑。\n"
            if unprovided
            else ""
        )
        return ToolResult(
            output=f"工作流「{name}」已完成。\n{note}{tail}", metadata={"workflow_run_id": run.run_id}
        )

    async def _ensure_synced(self, session_id: str) -> None:
        await self.sync.run_now(session_id)

    async def run_workflow_agent(
        self,
        run_id: str,
        *,
        session_id: str,
        prompt: str,
        description: str,
        skill: str | None,
        max_turns: int,
    ) -> ToolResult:
        """``blade agent run`` 回调:以本次工作流的工具调用为锚点派一个子智能体。

        run_id 只有 48 位随机性,但不能只靠猜不中当防线:调用方的 session_id(路由已
        验证过 owner)必须与 run 归属的 session 一致,否则一个用户名下的另一个会话
        (或任何拿到别处 run_id 的会话)就能借这个回调在别的会话上下文里派子智能体。
        """
        from blade_agent.host.tool_host.fork import ForkRequest

        run = self.runs.get(run_id)
        if run is None or run.session_id != session_id:
            return ToolResult(output="工作流运行不存在或已结束", is_error=True)
        if run.forks_started >= LIMITS.workflow_forks_total:
            return ToolResult(output=f"工作流子智能体累计超过 {LIMITS.workflow_forks_total}", is_error=True)
        context = run.context
        assert context is not None  # run_workflow 起跑时已回填,走到这里必有
        # 排除必须落在真正交给子智能体的注册表上——ForkRequest.exclude_tools 只是
        # 暂停恢复用的元数据,spawn_fork_agent 直接用 tool_registry 列/调工具。
        excluded = frozenset({"fork:Agent", "workflow:run", "builtin:AskUserQuestion"})
        registry = context.tool_registry
        child_registry = registry
        if registry is not None and hasattr(registry, "subset"):
            include = set(registry.provider_names()) - {"fork", "workflow"}
            child_registry = registry.subset(include_providers=include, exclude_tools=set(excluded))
        request = ForkRequest(
            description=description or "工作流步骤",
            prompt=prompt,
            context=context,
            tool_registry=child_registry,
            max_turns=max(1, min(max_turns, 300)),
            parent_tool_call_id=run.tool_call_id,
            # 工作流步骤是无人值守的:AskUserQuestion 会把子智能体挂成 paused,
            # 而 harness 只认"完成/失败",暂停会被当成功继续跑——直接不给这个工具。
            exclude_tools=excluded,
            skill_id=skill or None,
        )
        run.forks_started += 1
        async with run.semaphore:
            # 取号期间 run 可能已被 finalize(取消/超时):cancel 够不着还在等号的
            # 回调,靠这里复查终态退出,不然它们会在 run 结束后继续派子智能体。
            if run.status != "running":
                return ToolResult(output="工作流已结束,步骤取消", is_error=True)
            task = asyncio.create_task(self._spawn_fork(request), name=f"workflow-fork:{run_id}")
            run.register_fork(task)
            result = await task
        if result.pause:
            # 兜底:即便有别的暂停途径,也不能把 paused 当成功回给 harness
            return ToolResult(output="工作流步骤不支持交互暂停,已按失败处理", is_error=True)
        return result

    async def cancel_session(self, session_id: str) -> None:
        self._closing_sessions.add(session_id)
        self._closing_counts[session_id] = self._closing_counts.get(session_id, 0) + 1
        self.sync.block(session_id)
        try:
            await self.runs.cancel_session(session_id)
            await self.sync.cancel(session_id)
            for task in list(self._activation_tasks.get(session_id, ())):
                if task is not asyncio.current_task() and not task.done():
                    task.cancel()
            await asyncio.gather(*self._activation_tasks.get(session_id, ()), return_exceptions=True)
        except BaseException:
            self.uncancel_session(session_id)
            raise
        # 保留会话激活选择，删除回滚时可原样恢复；成功删除后会话已不可再访问。

    def uncancel_session(self, session_id: str) -> None:
        """删除后续步骤失败时恢复仍可用会话的资源屏障。"""
        count = self._closing_counts.get(session_id, 1) - 1
        if count <= 0:
            self._closing_counts.pop(session_id, None)
            self._closing_sessions.discard(session_id)
            self.sync.unblock(session_id)
        else:
            self._closing_counts[session_id] = count

    async def purge_session_meta(self, session_id: str) -> None:
        """会话删除时清掉 host-only 账本目录——它在挂载 root 的兄弟位置,
        SessionManager 只删 root,不清的话账本随会话生灭无界累积。"""
        meta_root = self.store_for(session_id).meta_root
        await asyncio.to_thread(shutil.rmtree, meta_root, True)

    def forget_session(self, session_id: str) -> None:
        self._closing_sessions.discard(session_id)
        self._closing_counts.pop(session_id, None)
        self.sync.forget(session_id)
        self.sync.unblock(session_id)
        self._activated_plugins.pop(session_id, None)
        self._activation_locks.pop(session_id, None)
        self._activation_tasks.pop(session_id, None)


def workflow_dir_display(display_root: Path, name: str) -> str:
    return str(display_root / "workflows" / name)


__all__ = ["ResourceRuntime", "WorkflowRun", "json", "FileSystem"]
