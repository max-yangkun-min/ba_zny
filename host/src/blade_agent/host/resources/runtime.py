"""ResourceRuntime:引擎持有的唯一入口,把 store / sync / hooks / workflow 装配在一起。

引擎只暴露这个对象;路由、orchestrator、工具提供者都通过它,不再有散落在 mixin 上的方法。
"""

from __future__ import annotations

import asyncio
import codecs
import contextlib
import json
import logging
import os
import shutil
import stat
import time
from dataclasses import dataclass
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from blade_agent.core.hooks import HookRunner, LlmRequestHook
from blade_agent.core.protocols.execution import CommandRunner, FileSystem

from ..session_skill_mutation import SessionSkillMutationLockError
from ..sandbox import SandboxCreateError
from .hooks import SandboxHookExecutor, discover_hook_files
from .hub import HubClient, HubError, InstalledItem
from .limits import LIMITS
from .store import PackageError, ResourceStore, validate_plugin_manifest_bytes
from .sync import AccountSync
from .flow import FLOW_NAME_RE, Flow, FlowError, FlowStep, load_flow
from .plugin_errors import (
    PLUGIN_MCP_UNSUPPORTED_RUNTIME,
    PluginMCPUnsupportedRuntimeError,
)
from .plugin_catalog import PluginCatalog
from .plugin_config import (
    PluginConfigService,
)
from .plugin_display import (
    PluginDisplay,
    PluginDisplayError,
    PluginIcon,
    icon_token,
    read_plugin_display,
    read_plugin_icon,
)

logger = logging.getLogger(__name__)

# (session_id, skill_id) → (宿主上的技能目录, 沙盒里的技能目录);None = 未安装/无权访问
ResolveSkillDir = Callable[[str, str], Awaitable[tuple[Path, str] | None]]

@dataclass(frozen=True, slots=True)
class FlowPlan:
    """一次固定流程运行的全部输入:Go runner 经 ``/internal/runner/workflow-prepare`` 取用。"""

    flow: Flow
    label: str  # 「技能「org/x」」或「技能「org/x」 · 流程 y」
    ctx: dict[str, str]  # 输入参数的初值(传入的或默认值)
    note: str  # 未提供的可选参数提示,附在结果里
    env: dict[str, str]




def _bound_skills(steps: tuple[FlowStep, ...]) -> set[str]:
    """流程里 agent 步骤绑定的全部技能 id(含分支里的)。"""
    out: set[str] = set()
    for step in steps:
        if step.type == "agent" and step.skill:
            out.add(step.skill)
        for branch in step.branches:
            out |= _bound_skills(branch)
        out |= _bound_skills(step.then) | _bound_skills(step.else_)
    return out


# Internal result used when an activation finishes after a newer deselection
# (or re-selection) committed.  It must never be exposed as a successful
# readiness transition or resurrect a plugin in the prompt projection.
_PLUGIN_ACTIVATION_STALE = "plugin_activation_stale"

# Internal result used when a plugin declares configuration the user has not
# provided yet.  The package and its Skills are prepared and the choice stays
# committed. Only configuration-independent schema discovery is allowed here.
_PLUGIN_ACTIVATION_NEEDS_CONFIG = "plugin_activation_needs_config"
_PLUGIN_CONFIG_REQUIRED_STATUS = "config-required"
_PLUGIN_CONFIG_REQUIRED_REASON = "插件需要先填写配置"
#: Public status vocabulary. The stored marker stays internal so a future
#: readiness concept can reuse the slot without leaking into the SDK.
_PUBLIC_PLUGIN_STATUS = {_PLUGIN_CONFIG_REQUIRED_STATUS: "required"}
_GO_SNAPSHOT_MAX_AGE = 24 * 60 * 60


def _public_plugin_status(stored: str) -> str:
    return _PUBLIC_PLUGIN_STATUS.get(stored, stored)


def _orphan_snapshot(path: Path, active: set[str], now: float) -> bool:
    if not path.is_dir() or not path.name.startswith(".run-") or path.name in active:
        return False
    # Go runs live in another process, so this worker's WorkflowRuns cannot see them.
    if not path.name.startswith(".run-go-"):
        return True
    try:
        # copytree preserves the source mtime, but ctime starts at snapshot creation.
        return now - path.stat().st_ctime > _GO_SNAPSHOT_MAX_AGE
    except OSError:
        return False


class InvalidPluginListError(HubError):
    """An invalid remote identity is not a recoverable Hub outage."""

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
        resource_meta_dir: Callable[[str], Path] | None = None,
        resource_cache_dir: Callable[[str], Path] | None = None,
        execution_runtime: Any,
        token_for: Callable[[str], Awaitable[str | None]],
        env_for: Callable[[str], dict[str, str]],
        resolve_skill_dir: ResolveSkillDir | None = None,
        invalidate_skills: Callable[[Path], None] | None = None,
        on_change: Callable[[str, str, str, str], Awaitable[None]] | None = None,
        is_daemon_session: Callable[[str], bool] | None = None,
        session_skill_mutation: Callable[[str, Callable[[], Any]], Any] | None = None,
        plugin_selection: Callable[[str], set[str]] | None = None,
        select_plugin: Callable[[str, str, bool], set[str]] | None = None,
        plugin_mutation: Callable[[str, Callable[[], Any]], Any] | None = None,
        prepare_session: Callable[[str], Awaitable[None]] | None = None,
        prepare_mcp: Callable[[str, str, Path], Awaitable[Any]] | None = None,
        forget_mcp: Callable[[str], None] | None = None,
        plugin_catalog: PluginCatalog | None = None,
        go_plugins: Any = None,
    ) -> None:
        self._go_plugins = go_plugins
        self._runtime_state_dir = runtime_state_dir
        self._display_path = runtime_state_display_path
        self._resource_meta_dir = resource_meta_dir
        self._resource_cache_dir = resource_cache_dir
        self._execution_runtime = execution_runtime
        self._is_daemon_session = is_daemon_session or (lambda session_id: False)
        self._session_skill_mutation = session_skill_mutation
        self._token_for = token_for
        self._env_for = env_for
        self._resolve_skill_dir = resolve_skill_dir
        self._invalidate_skills = invalidate_skills
        self._on_change = on_change
        self._plugin_selection = plugin_selection
        self._select_plugin = select_plugin
        self._plugin_mutation = plugin_mutation
        self._prepare_session = prepare_session
        self._prepare_mcp = prepare_mcp
        self._forget_mcp = forget_mcp
        # 账号级插件目录:只依赖用户身份,不依赖会话激活(首页连接器面板要用)。
        # 未注入时为 None:Host 单独使用时没有 server 组合层的用户缓存根。
        self.plugin_catalog = plugin_catalog
        self._closing_sessions: set[str] = set()
        self._closing_counts: dict[str, int] = {}
        self._activation_locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._activation_epochs: dict[tuple[str, str], int] = {}
        self._activation_tasks: dict[str, set[asyncio.Task]] = {}
        # 展示元数据只随包 digest 变化，进程内按 "最后一个包" 缓存即可。
        self._display_cache: dict[tuple[str, str, str], tuple[PluginDisplay, PluginIcon | None]] = {}
        # 凭据由 Go 网关保存；Python 激活仅查询脱敏的配置摘要。
        self.config = PluginConfigService(
            store_for=lambda session_id: self.store_for(session_id),
        )

        async def _changed(session_id: str, kind: str, name: str, action: str) -> None:
            if self._invalidate_skills is not None:
                self._invalidate_skills(self.store_for(session_id).skill_root())
            if self._on_change is not None:
                await self._on_change(session_id, kind, name, action)

        self.sync = AccountSync(
            self.store_for, token_for, on_change=_changed,
            pre_reconcile=self.reap_orphan_snapshots,
            on_snapshot=self._publish_plugin_snapshot,
        )

    async def _publish_plugin_snapshot(self, session_id: str, items: list[InstalledItem], client: HubClient) -> None:
        """Restore current authorization in the existing background sync, without rebuilding user projections."""
        if self._go_plugins is None:
            return
        store = self.store_for(session_id)
        for item in items:
            ResourceStore.validate_resource_name("plugins", item.name)
        await self._go_plugins.installed(session_id, items)
        selected = await asyncio.to_thread(self.selected_plugins, session_id)
        failed = False
        for item in items:
            if item.name not in selected:
                continue
            try:
                package = await asyncio.to_thread(store.cached, "plugins", item.name, item.digest)
                installing = package is None
                if installing:
                    raw = await client.download("plugins", item.name)
                    package = await self._plugin_store_io(
                        session_id, lambda: store.cache_put("plugins", item.name, item.digest, raw),
                    )
                await self._go_plugins.package(session_id, item.name, item.digest, package)
                if installing:
                    self._go_plugins.schedule_catalog(session_id, item.name)
            except (HubError, PackageError, OSError, ValueError, SessionSkillMutationLockError):
                failed = True
                logger.warning("插件包授权准备失败：%s", item.name)
        if failed:
            raise HubError("插件包授权准备失败，下轮重试")

    def set_on_change(self, cb: Callable[[str, str, str, str], Awaitable[None]] | None) -> None:
        """追加非插件资源变更回调(例如工作流/Hook 的运行时投影同步)。"""
        self._on_change = cb

    # ------------------------------------------------------------ 存储

    def store_for(self, session_id: str) -> ResourceStore:
        root = self._runtime_state_dir(session_id)
        meta_root = self._resource_meta_dir(session_id) if self._resource_meta_dir is not None else None
        cache_root = (
            self._resource_cache_dir(session_id)
            if self._resource_cache_dir is not None
            else ResourceStore.default_server_cache_root(root)
        )
        plugin_cache_root = meta_root / "registry-cache" if meta_root is not None else cache_root
        return ResourceStore(
            root,
            cache_root,
            meta_root=meta_root,
            plugin_cache_root=plugin_cache_root,
        )

    def selected_plugins(self, session_id: str) -> set[str]:
        """The database is authoritative, including an empty new session."""
        if self._plugin_selection is None:
            raise RuntimeError("会话插件存储未配置")
        return self._plugin_selection(session_id)

    def plugin_skill_names(self, session_id: str) -> set[str]:
        """Return trusted plugin projection namespaces for a session.

        Ownership comes from the server-only publication inventory, never from
        files under the sandbox-visible ``skills`` tree. Readiness is separate
        from ownership so native runtimes still exclude all plugin projections.
        """
        store = self.store_for(session_id)
        return store.plugin_skill_names()

    def pending_plugin_config(self, session_id: str) -> set[str]:
        """Projection namespaces hidden from prompts until configuration is ready."""
        return {
            status.name
            for status in self.store_for(session_id).plugin_statuses()
            if status.status == _PLUGIN_CONFIG_REQUIRED_STATUS
        }

    async def _plugin_store_io(self, session_id: str, fn, /, *args):
        if self._plugin_mutation is None:
            raise RuntimeError("会话插件存储未配置")
        return await self.sync._store_io(self.sync.state(session_id),
            self._plugin_mutation, session_id, lambda: fn(*args))

    async def _installed_plugins(self, session_id: str, registry_token_for: Callable[[], Awaitable[str | None]] | None = None) -> list[InstalledItem]:
        token = await registry_token_for() if registry_token_for else await self._token_for(session_id)
        if not token:
            raise HubError("请先登录插件商店")
        items = [item for item in await self.sync._client_factory(token).installed()
                 if item.kind == "plugins"]
        store = self.store_for(session_id)
        try:
            for item in items:
                store.dir("plugins", item.name)
        except PackageError as exc:
            raise InvalidPluginListError("installed 响应插件名称非法") from exc
        if self._go_plugins is not None:
            await self._go_plugins.installed(session_id, items)
        return items

    def _plugin_status(
        self,
        session_id: str,
        name: str,
        *,
        installed: bool | None,
        store: ResourceStore | None = None,
        statuses: dict[str, Any] | None = None,
        selected: set[str] | None = None,
    ) -> dict[str, Any]:
        store = store or self.store_for(session_id)
        store.dir("plugins", name)  # Validate before constructing any status/projection path.
        publication = store.get("plugins", name)
        # A published Host record can outlive a user-deleted package. Probe it
        # through the same no-follow descriptor chain used by readiness.
        package_state = "missing"
        try:
            fd = os.open(store.root, store._directory_flags())
            try:
                plugins_fd = os.open("plugins", store._directory_flags(), dir_fd=fd)
                os.close(fd)
                fd = plugins_fd
                package_fd = os.open(name, store._directory_flags(), dir_fd=fd)
                os.close(fd)
                fd = package_fd
                leaf = os.open("plugin.json", os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), dir_fd=fd)
                try:
                    package_state = "present" if stat.S_ISREG(os.fstat(leaf).st_mode) else "unsafe"
                finally:
                    os.close(leaf)
            finally:
                os.close(fd)
        except FileNotFoundError:
            package_state = "missing"
        except (PackageError, OSError, NotImplementedError):
            package_state = "unsafe"
        prepared = publication is not None and package_state != "missing"
        status = statuses.get(name) if statuses is not None else next(
            (item for item in store.plugin_statuses() if item.name == name), None
        )
        projected = self._projected_plugin_namespace(store, name)
        readiness_error = None
        if prepared:
            try:
                self._validate_plugin_readiness(store, name)
            except (PackageError, OSError):
                # Listing is read-only. It must report a broken projection so
                # the selector can offer retry, but never restore or overwrite
                # sandbox edits behind the user's back.
                readiness_error = "插件暂不可用，请重试"
        display, icon = self._plugin_display(store, name) if prepared else (PluginDisplay(), None)
        digest = str(getattr(publication, "digest", "") or "")
        return {
            "name": name,
            # 列表只报本地已知事实：没有读过用户文件时是 unchecked，绝不用旧
            # 缓存伪报 configured，也不为它启动沙盒或下载整包。
            "config": self.config.declare(session_id, name),
            # 展示字段与技术 ID 分开：ID 仍然用于路径、授权、缓存与调用。
            "display_name": display.display_name,
            # 只有图标真的可读才给 token：缺图/坏图直接回退通用图标，不让前端
            # 为一个注定 404 的请求白跑一趟。
            "icon": icon_token(display, digest) if icon is not None else None,
            "installed": installed,
            "active": name in (selected if selected is not None else self.selected_plugins(session_id)),
            # The runtime tree is writable by the sandbox. Do not follow a
            # replacement symlink while assembling picker state.
            "projected": projected,
            "projection_source": "session_activation" if prepared else None,
            "status": "error" if readiness_error else (
                _public_plugin_status(status.status) if prepared and status else (
                    "error" if status is not None and status.status == "error" else "not_prepared"
                )
            ),
            "reason": readiness_error or (
                status.reason if prepared and status else (
                    status.reason if status is not None and status.status == "error" else None
                )
            ),
        }

    async def list_plugins(self, session_id: str, *, registry_token_for: Callable[[], Awaitable[str | None]] | None = None) -> list[dict[str, Any]]:
        # Opening the picker reads BH only. It never starts account sync or
        # downloads packages, even when the selected package is missing locally.
        selected = self.selected_plugins(session_id)
        if self._prepare_session is not None:
            try:
                await self._prepare_session(session_id)
            except (OSError, SandboxCreateError) as exc:
                if selected:
                    return self._unavailable_selected(selected)
                raise HubError("插件列表暂不可用，请重试") from exc
        store = self.store_for(session_id)
        statuses = {item.name: item for item in store.plugin_statuses()}
        try:
            installed = {item.name for item in await self._installed_plugins(session_id, registry_token_for)}
        except InvalidPluginListError:
            raise
        except HubError:
            # Keep the persisted choices operable while BH is down. An active
            # local entry remains enabled in the selector, so it can still be
            # deselected without waiting for network recovery.
            return await asyncio.to_thread(lambda: [
                {
                    **self._plugin_status(session_id, name, installed=None, store=store, statuses=statuses, selected=selected),
                    "status": "error",
                    "reason": "插件列表暂不可用，请重试",
                }
                for name in sorted(selected)
            ])
        return await asyncio.to_thread(lambda: [
            self._plugin_status(session_id, name, installed=name in installed, store=store, statuses=statuses, selected=selected)
            for name in sorted(installed | selected)
        ])

    def _plugin_display(
        self, store: ResourceStore, name: str
    ) -> tuple[PluginDisplay, PluginIcon | None]:
        """Optional display metadata plus the resolved icon, cached by digest.

        Both are optional: a missing or broken declaration degrades to the
        technical ID and the shared placeholder without touching the plugin's
        configuration or readiness.
        """
        record = store._plugin_record(name)
        digest = str((record or {}).get("digest") or "")
        key = (str(store.dir("plugins", name)), name, digest)
        cached = self._display_cache.get(key)
        if cached is not None:
            return cached
        display = PluginDisplay()
        icon: PluginIcon | None = None
        try:
            display = read_plugin_display(self._read_plugin_manifest(store, name))
        except (PackageError, OSError, NotImplementedError):
            logger.warning("plugin %s display metadata unreadable", name, exc_info=True)
        if display.icon is not None:
            try:
                icon = read_plugin_icon(store.dir("plugins", name), display.icon)
            except (PluginDisplayError, PackageError, OSError):
                logger.warning("plugin %s icon unusable", name, exc_info=True)
        if len(self._display_cache) > 256:
            self._display_cache.clear()
        self._display_cache[key] = (display, icon)
        return display, icon

    def plugin_icon(self, session_id: str, name: str) -> PluginIcon:
        """Serve one prepared plugin's package-local icon to the caller."""
        store = self.store_for(session_id)
        store.validate_resource_name("plugins", name)
        if store.get("plugins", name) is None:
            raise PluginDisplayError("插件尚未准备")
        _, icon = self._plugin_display(store, name)
        if icon is None:
            raise PluginDisplayError("插件没有可用的图标")
        return icon

    @staticmethod
    def _projected_plugin_namespace(store: ResourceStore, name: str) -> bool:
        """Check the projection root without resolving any writable symlink."""
        no_follow = getattr(os, "O_NOFOLLOW", 0)
        if not no_follow:
            return False
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | no_follow
        descriptors: list[int] = []
        try:
            root_fd = os.open(store.skill_root(), flags)
            descriptors.append(root_fd)
            namespace_fd = os.open(name, flags, dir_fd=root_fd)
            descriptors.append(namespace_fd)
            return stat.S_ISDIR(os.fstat(namespace_fd).st_mode)
        except (NotImplementedError, OSError):
            return False
        finally:
            for descriptor in reversed(descriptors):
                os.close(descriptor)

    @staticmethod
    def _unavailable_selected(selected: set[str]) -> list[dict[str, Any]]:
        """Keep database choices cancellable when authoritative HOME is unavailable."""
        return [
            {"name": name, "display_name": None, "icon": None, "config": "unchecked",
             "installed": None, "active": True,
             "projected": False, "projection_source": None,
             "status": "error", "reason": "插件列表暂不可用，请重试"}
            for name in sorted(selected)
        ]

    async def set_plugin_active(self, session_id: str, name: str, active: bool, *, registry_token_for: Callable[[], Awaitable[str | None]] | None = None) -> dict[str, Any]:
        if session_id in self._closing_sessions:
            raise asyncio.CancelledError
        # Persist no external name unless it is a safe, single path segment.
        # This is deliberately independent of a session Store: a cold worker
        # must establish the authoritative user HOME only after this commit.
        ResourceStore.validate_resource_name("plugins", name)
        task = asyncio.current_task()
        tasks = self._activation_tasks.setdefault(session_id, set())
        if task is not None:
            tasks.add(task)
        try:
            if self._select_plugin is None:
                raise RuntimeError("会话插件存储未配置")
            # Commit intent before every network await. Even a slow BH list
            # must not overwrite a newer deselection when it finally returns.
            selection_write = asyncio.create_task(
                asyncio.to_thread(self._select_plugin, session_id, name, active)
            )
            try:
                await asyncio.shield(selection_write)
            except asyncio.CancelledError:
                await _drain(selection_write)
                raise
            epoch_key = (session_id, name)
            epoch = self._activation_epochs.get(epoch_key, 0) + 1
            self._activation_epochs[epoch_key] = epoch
            failure = None
            if active:
                home_prepared = self._prepare_session is None
                try:
                    if self._prepare_session is not None:
                        await self._prepare_session(session_id)
                        home_prepared = True
                    item = next(
                        (item for item in await self._installed_plugins(session_id, registry_token_for) if item.name == name), None
                    )
                    if item is None:
                        raise HubError("插件已不在用户的安装列表中")
                    async with self._activation_locks.setdefault((session_id, name), asyncio.Lock()):
                        failure = await self._prepare_plugin(
                            session_id, item, registry_token_for, activation_epoch=epoch
                        )
                except (HubError, OSError, SandboxCreateError):
                    # Home preparation can fail before a Store exists. The
                    # committed choice remains visible; a later retry starts
                    # preparation again from the authoritative HOME.
                    failure = "插件暂不可用，请重试"
                    if home_prepared:
                        with contextlib.suppress(OSError):
                            failure = await self._record_plugin_error(session_id, name, failure)
                current = name in self.selected_plugins(session_id)
                if failure == _PLUGIN_ACTIVATION_STALE:
                    return {"name": name, "active": current, "status": "not_prepared", "reason": None}
                if failure == _PLUGIN_ACTIVATION_NEEDS_CONFIG:
                    return {
                        "name": name, "active": current,
                        "status": "required", "reason": _PLUGIN_CONFIG_REQUIRED_REASON,
                    }
                return {
                    "name": name, "active": current,
                    "status": (PLUGIN_MCP_UNSUPPORTED_RUNTIME if failure == PLUGIN_MCP_UNSUPPORTED_RUNTIME
                               else "error" if failure is not None else "valid"), "reason": failure,
                }
            # A deselection is database-only: it must not resurrect a cold
            # worker's local HOME or query BH. The picker refresh supplies
            # current readiness details separately.
            return {"name": name, "active": False, "status": "not_prepared", "reason": None}
        finally:
            if task is not None:
                tasks.discard(task)

    async def _record_plugin_error(self, session_id: str, name: str, reason: str) -> str:
        # Readiness reporting must survive an unwritable/full status volume.
        # A missing session still propagates: deletion must never be undone.
        with contextlib.suppress(OSError, SessionSkillMutationLockError):
            status = PLUGIN_MCP_UNSUPPORTED_RUNTIME if reason == PLUGIN_MCP_UNSUPPORTED_RUNTIME else "error"
            await self._plugin_store_io(
                session_id, self.store_for(session_id).set_plugin_status,
                name, status, reason
            )
        return reason

    def _activation_is_current(self, session_id: str, name: str, epoch: int | None) -> bool:
        if epoch is None:
            return name in self.selected_plugins(session_id) and session_id not in self._closing_sessions
        return (
            self._activation_epochs.get((session_id, name)) == epoch
            and name in self.selected_plugins(session_id)
            and session_id not in self._closing_sessions
        )

    async def _prepare_plugin_package(
        self,
        session_id: str,
        item: InstalledItem,
        registry_token_for: Callable[[], Awaitable[str | None]] | None = None,
    ) -> str | None:
        """下载(或复用缓存)、安装包并校验 readiness,返回失败原因或 None。

        只准备包本身:不提交选择、不写 plugin status、不连接 MCP。失败原因由
        调用方决定是记进会话状态(激活)还是回报给用户(配置准备)。
        """
        store = self.store_for(session_id)
        limit_reason = "此会话的插件准备数量已达上限，请新建会话使用其他插件"
        if store.get("plugins", item.name) is None:
            staging_digest = store.plugin_staging_digest(item.name)
            if (
                staging_digest is None
                and store.plugin_preparation_count() >= LIMITS.account_resources_per_kind
            ):
                return limit_reason
            prepared_digest = staging_digest if staging_digest is not None else item.digest
            package = store.cached("plugins", item.name, prepared_digest)
            raw = None
            if package is None:
                if staging_digest is not None:
                    # The Host staging record binds the trusted source. A
                    # cache miss may not refill its missing targets, even
                    # if Hub currently reports the same digest.
                    raise PackageError("插件暂存包不可用")
                token = await registry_token_for() if registry_token_for else await self._token_for(session_id)
                if not token:
                    raise HubError("请先登录插件商店")
                raw = await self.sync._client_factory(token).download("plugins", item.name)
            def install() -> bool:
                # Check quota and existence under the shared session lock
                # before persisting either the cache or prepared content.
                if store.get("plugins", item.name) is not None:
                    return True
                retry_staging = store.plugin_staging_digest(item.name) is not None
                if (
                    not retry_staging
                    and store.plugin_preparation_count() >= LIMITS.account_resources_per_kind
                ):
                    return False
                prepared_package = package
                if prepared_package is None:
                    assert raw is not None
                    prepared_package = store.cache_put("plugins", item.name, prepared_digest, raw)
                def mutate() -> None:
                    store.install("plugins", item.name, prepared_digest, prepared_package)
                if self._session_skill_mutation is not None:
                    self._session_skill_mutation(session_id, mutate)
                else:
                    mutate()
                return True
            if not await self._plugin_store_io(session_id, install):
                return limit_reason
        await self._plugin_store_io(
            session_id,
            lambda: self._validate_plugin_readiness(store, item.name),
        )
        if self._go_plugins is not None:
            package = await asyncio.to_thread(store.cached, "plugins", item.name, item.digest)
            if package is None:
                token = await registry_token_for() if registry_token_for else await self._token_for(session_id)
                if not token:
                    raise HubError("请先登录插件商店")
                raw = await self.sync._client_factory(token).download("plugins", item.name)
                package = await self._plugin_store_io(
                    session_id, lambda: store.cache_put("plugins", item.name, item.digest, raw),
                )
            await self._go_plugins.package(session_id, item.name, item.digest, package)
            self._go_plugins.schedule_catalog(session_id, item.name)
        if self._invalidate_skills is not None:
            self._invalidate_skills(store.skill_root())
        return None

    async def _prepare_plugin(
        self,
        session_id: str,
        item: InstalledItem,
        registry_token_for: Callable[[], Awaitable[str | None]] | None = None,
        *,
        activation_epoch: int | None = None,
    ) -> str | None:
        store = self.store_for(session_id)
        if session_id in self._closing_sessions:
            raise asyncio.CancelledError
        try:
            failure = await self._prepare_plugin_package(session_id, item, registry_token_for)
            if failure is not None:
                return await self._record_plugin_error(session_id, item.name, failure)
            # 配置闸门在 MCP 之前、Skill 投影之后：包与 Skill 已经准备好，选择也
            # 已经提交，但缺配置的插件不建立 MCP 连接，也不把 Skill 当作可用能力
            # 广播出去（见 pending_plugin_config）。
            config_state = await self.config.state_for_activation(session_id, item.name)
            if not self._activation_is_current(session_id, item.name, activation_epoch):
                return _PLUGIN_ACTIVATION_STALE
            if config_state not in {"not_required", "configured"}:
                await self._plugin_store_io(
                    session_id,
                    store.set_plugin_status,
                    item.name,
                    _PLUGIN_CONFIG_REQUIRED_STATUS,
                    _PLUGIN_CONFIG_REQUIRED_REASON if config_state == "required" else "插件配置暂不可用，请检查后重试",
                )
                return _PLUGIN_ACTIVATION_NEEDS_CONFIG
            if self._prepare_mcp is not None:
                # MCP readiness is durable per-server state. A failed server
                # remains visible and retryable without reversing DB selection
                # or invalidating the plugin's independent Skills.
                await self._prepare_mcp(session_id, item.name, store.dir("plugins", item.name))
                if not self._activation_is_current(session_id, item.name, activation_epoch):
                    return _PLUGIN_ACTIVATION_STALE
            elif not self._activation_is_current(session_id, item.name, activation_epoch):
                return _PLUGIN_ACTIVATION_STALE
            await self._plugin_store_io(session_id, store.set_plugin_status, item.name, "valid")
        except PluginMCPUnsupportedRuntimeError:
            return await self._record_plugin_error(
                session_id, item.name, PLUGIN_MCP_UNSUPPORTED_RUNTIME
            )
        except (HubError, PackageError, OSError, ValueError, SessionSkillMutationLockError):
            if not self._activation_is_current(session_id, item.name, activation_epoch):
                return _PLUGIN_ACTIVATION_STALE
            # Package errors may contain untrusted URLs or runtime details.
            # Keep user intent and return a stable, non-secret failure message.
            logger.warning("plugin %s preparation failed", item.name, exc_info=True)
            return await self._record_plugin_error(session_id, item.name, "插件暂不可用，请重试")
        return None

    @staticmethod
    def _validate_plugin_readiness(store: ResourceStore, name: str) -> None:
        """Check plugin readiness without rebuilding its user-writable projection.

        A plugin may contain only MCP configuration. For packages that do
        contain direct ``skills/<name>/SKILL.md`` entries, the corresponding
        runtime files must still be ordinary UTF-8 files. Their contents are
        deliberately opaque: a user can edit a Skill without frontmatter and
        an explicit retry must never replace that edit with the package copy.
        """
        package = store.dir("plugins", name)
        if package.is_symlink():
            raise PackageError("插件安装根目录不允许符号链接")
        try:
            manifest = ResourceRuntime._read_plugin_manifest(store, name)
        except (NotImplementedError, OSError) as exc:
            raise PackageError("插件安装根目录不可读") from exc
        validate_plugin_manifest_bytes(manifest, expected_name=name)
        record = store._plugin_record(name)
        if record is None or not store._package_files_present(name, tuple(record["package_files"])):
            raise PackageError("插件包不完整")
        remaining = LIMITS.skill_read_bytes
        for skill_name in store.plugin_skill_inventory(name):
            try:
                remaining -= ResourceRuntime._read_projected_skill_utf8(store, name, skill_name, max_bytes=remaining)
            except (NotImplementedError, OSError, UnicodeDecodeError) as exc:
                raise PackageError("插件技能投影不可用") from exc
        if not store._projection_files_present(name, store.plugin_projection_files(name)):
            raise PackageError("插件技能投影不完整")

    @staticmethod
    def _read_plugin_manifest(store: ResourceStore, plugin: str) -> bytes:
        """Read plugin.json through no-follow runtime directory descriptors."""
        flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
        descriptors: list[int] = []
        try:
            root_fd = os.open(store.root, flags)
            descriptors.append(root_fd)
            plugins_fd = os.open("plugins", flags, dir_fd=root_fd)
            descriptors.append(plugins_fd)
            package_fd = os.open(plugin, flags, dir_fd=plugins_fd)
            descriptors.append(package_fd)
            manifest_fd = os.open(
                "plugin.json", os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0), dir_fd=package_fd
            )
            descriptors.append(manifest_fd)
            manifest_stat = os.fstat(manifest_fd)
            if not stat.S_ISREG(manifest_stat.st_mode) or manifest_stat.st_size > LIMITS.workflow_manifest_bytes:
                raise OSError("plugin.json 不可读")
            manifest = os.read(manifest_fd, LIMITS.workflow_manifest_bytes + 1)
            if len(manifest) > LIMITS.workflow_manifest_bytes:
                raise OSError("plugin.json 超出读取上限")
            return manifest
        finally:
            for descriptor in reversed(descriptors):
                os.close(descriptor)

    @staticmethod
    def _read_projected_skill_utf8(
        store: ResourceStore, plugin: str, skill: str, *, max_bytes: int
    ) -> int:
        """Decode a projected Skill without ever resolving a writable symlink."""
        no_follow = getattr(os, "O_NOFOLLOW", 0)
        directory_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | no_follow
        nonblock = getattr(os, "O_NONBLOCK", 0)
        descriptors: list[int] = []
        try:
            root_fd = os.open(store.skill_root(), directory_flags)
            descriptors.append(root_fd)
            plugin_fd = os.open(plugin, directory_flags, dir_fd=root_fd)
            descriptors.append(plugin_fd)
            skill_fd = os.open(skill, directory_flags, dir_fd=plugin_fd)
            descriptors.append(skill_fd)
            file_fd = os.open("SKILL.md", os.O_RDONLY | no_follow | nonblock, dir_fd=skill_fd)
            descriptors.append(file_fd)
            file_stat = os.fstat(file_fd)
            if not stat.S_ISREG(file_stat.st_mode) or file_stat.st_size > max_bytes:
                raise OSError("SKILL.md 不是普通文件")
            decoder = codecs.getincrementaldecoder("utf-8")()
            total = 0
            while chunk := os.read(file_fd, 64 * 1024):
                total += len(chunk)
                if total > max_bytes:
                    raise OSError("SKILL.md 超出读取上限")
                decoder.decode(chunk)
            decoder.decode(b"", final=True)
            return total
        finally:
            for descriptor in reversed(descriptors):
                os.close(descriptor)

    async def reap_orphan_snapshots(self, session_id: str) -> None:
        """回收崩溃遗留的 .run-* 快照；Go 快照满 24 小时后才回收。

        由每轮对账在 Hub 请求前调用——仅"被查看/保留"从不再跑工作流的会话,
        崩一次的残留也会在下一次同步时清掉,不必等下一次运行。
        """
        async with self.sync.state(session_id).store_lock:
            # 旧版工作流快照只剩回收:固定流程不再建快照,没有活跃的 run
            active: set[str] = set()

            def _reap() -> None:
                base = self.store_for(session_id).root / "workflows"
                if not base.is_dir():
                    return
                now = time.time()
                for p in base.iterdir():
                    if _orphan_snapshot(p, active, now):
                        shutil.rmtree(p, ignore_errors=True)

            await asyncio.to_thread(_reap)

    def list_workflows(self, session_id: str) -> list[dict[str, Any]]:
        # 独立的工作流资源已并入 skill(flows/*.yaml):/ 菜单不再有「工作流」一组。
        # 路由与前端分组随后一并拆除,这里先按空列表兼容。
        return []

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

    # ------------------------------------------------------------ workflow(skill 固定流程)

    async def prepare_flow(
        self,
        session_id: str,
        skill_id: str,
        flow_name: str,
        inputs: dict | None = None,
    ) -> "FlowPlan | str":
        """跑固定流程前的全部准备(两种运行时共用):定位技能 → 读并校验流程 → 让步骤绑定的
        技能就位 → 校验输入 → 组环境变量。返回 str = 给模型的失败原因。"""
        if self._is_daemon_session(session_id):
            return "固定流程需要沙盒运行时,暂不支持在本地电脑(daemon)会话里运行"
        skill_id = (skill_id or "").strip()
        flow_name = (flow_name or "main").strip() or "main"
        if not skill_id:
            return "skill_id 必填:要运行哪个技能的固定流程"
        if not FLOW_NAME_RE.match(flow_name):
            return f"流程名不合法: {flow_name!r}"
        if self._resolve_skill_dir is None:
            return "当前环境没有接入技能目录,无法运行固定流程"
        try:
            located = await self._resolve_skill_dir(session_id, skill_id)
        except Exception as exc:  # noqa: BLE001 — Hub 不可达/会话技能锁等:给模型一句能重试的话
            return f"定位技能「{skill_id}」失败: {exc}"
        if located is None:
            return f"技能「{skill_id}」未安装或无权访问,无法运行它的固定流程"
        host_dir, sandbox_dir = located
        try:
            flow = await asyncio.to_thread(load_flow, host_dir / "flows" / f"{flow_name}.yaml")
        except FlowError as exc:
            return f"技能「{skill_id}」的流程 {flow_name} 不合法: {exc}"
        if flow is None:
            return f"技能「{skill_id}」没有名为 {flow_name} 的流程(flows/{flow_name}.yaml)"
        label = f"技能「{skill_id}」" + ("" if flow_name == "main" else f" · 流程 {flow_name}")

        # 步骤绑定的技能先就位:调用者没装/看不到的在起跑前报清楚,而不是跑到一半让
        # 子智能体拿着空的技能上下文瞎干。分享一个流程技能不连带分享它引用的技能。
        for bound in sorted(_bound_skills(flow.steps) - {skill_id}):
            try:
                ready = await self._resolve_skill_dir(session_id, bound)
            except Exception as exc:  # noqa: BLE001
                return f"定位技能「{bound}」失败: {exc}"
            if ready is None:
                return f"{label}的流程用到的技能「{bound}」未安装或无权访问"

        # 声明的输入参数:必填缺失在起跑前就报清楚(带说明),模型按提示补参重试。
        provided: dict[str, str] = {}
        for key, value in (inputs or {}).items():
            if not isinstance(key, str) or value is None:
                continue  # null 语义就是"没提供",不能灌进去变成字面 "None"
            provided[key] = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        declared = {item["name"] for item in flow.inputs}
        unknown = sorted(set(provided) - declared)
        if unknown:
            # 拼错的参数名不能悄悄丢掉、带着默认值把有副作用的步骤跑完
            listing = "、".join(f"{item['name']}({item.get('description') or '无说明'})" for item in flow.inputs)
            return f"{label}的流程没有输入参数 {'、'.join(unknown)}。" + (
                f"它声明的参数: {listing}。请改正参数名后重试。" if listing else "它没有声明输入参数,不要传 inputs。"
            )
        missing = [
            item for item in flow.inputs
            if item.get("required") and "default" not in item and item["name"] not in provided
        ]
        if missing:
            listing = "、".join(f"{item['name']}({item.get('description') or '无说明'})" for item in missing)
            return f"{label}的流程缺少必填输入: {listing}。请通过 inputs 参数提供后重试。"
        for key, value in provided.items():
            if len(value.encode("utf-8")) > LIMITS.workflow_env_value_bytes:
                return f"输入 {key} 过大(上限 {LIMITS.workflow_env_value_bytes} 字节)"
        ctx = {
            item["name"]: provided.get(item["name"], item.get("default") or "") for item in flow.inputs
        }
        unprovided = [item for item in flow.inputs if item["name"] not in provided]
        note = (
            "提示: 本次未提供参数 "
            + "、".join(f"{item['name']}({item.get('description') or '无说明'})" for item in unprovided)
            + ",已按默认/空值执行,结果有效。仅当用户确实提出过对应要求而没传入时,"
            "才带上 inputs 重新调用;否则不要重跑。\n"
            if unprovided
            else ""
        )
        env = {
            **await asyncio.to_thread(self._env_for, session_id),
            # 命令步骤在会话工作区里跑;技能自己的 scripts/ 等靠这个变量定位
            "BLADE_SKILL_DIR": sandbox_dir,
        }
        return FlowPlan(flow=flow, label=label, ctx=ctx, note=note, env=env)

    async def cancel_session(self, session_id: str) -> None:
        self._closing_sessions.add(session_id)
        self._closing_counts[session_id] = self._closing_counts.get(session_id, 0) + 1
        self.sync.block(session_id)
        async def cleanup() -> None:
            try:
                await self.sync.cancel(session_id)
            finally:
                tasks = list(self._activation_tasks.get(session_id, ()))
                for task in tasks:
                    if task is not asyncio.current_task() and not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

        # Do not reopen the session until file IO and activation tasks have
        # drained, including cancellation of the deletion request itself.
        pending = asyncio.create_task(cleanup())
        try:
            await asyncio.shield(pending)
        except BaseException:
            interrupted = await _drain(pending)
            self.uncancel_session(session_id)
            if interrupted:
                raise asyncio.CancelledError
            raise
        # 保留会话激活选择，删除回滚时可原样恢复；成功删除后会话已不可再访问。

    def uncancel_session(self, session_id: str) -> None:
        """删除后续步骤失败时恢复仍可用会话的资源屏障。"""
        count = self._closing_counts.get(session_id, 1) - 1
        if count <= 0:
            self.sync.resume(session_id)
            self._closing_counts.pop(session_id, None)
            self._closing_sessions.discard(session_id)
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
        for key in list(self._activation_locks):
            if key[0] == session_id:
                self._activation_locks.pop(key, None)
        for key in list(self._activation_epochs):
            if key[0] == session_id:
                self._activation_epochs.pop(key, None)
        self._activation_tasks.pop(session_id, None)
        if self._forget_mcp is not None:
            self._forget_mcp(session_id)


__all__ = ["ResourceRuntime", "json", "FileSystem"]
