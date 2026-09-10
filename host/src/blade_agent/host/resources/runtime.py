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
import shlex
import shutil
import stat
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from blade_agent.core.events import emit
from blade_agent.core.hooks import HookRunner, LlmRequestHook
from blade_agent.core.protocols.execution import CommandRunner, FileSystem
from blade_agent.core.runtime.types import ToolCallContext, ToolResult

from ..session_skill_mutation import SessionSkillMutationLockError
from ..sandbox import SandboxCreateError
from .hooks import SandboxHookExecutor, discover_hook_files
from .hub import HubError, InstalledItem
from .limits import LIMITS
from .builtin_plugins import BUILTIN_PLUGIN_NAMES
from .store import PackageError, ResourceStore, validate_plugin_manifest_bytes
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
from .plugin_mcp_runtime import (
    PLUGIN_MCP_UNSUPPORTED_RUNTIME,
    PluginMCPUnsupportedRuntimeError,
)
from .plugin_catalog import PluginCatalog
from .plugin_config import (
    PluginConfigChannel,
    PluginConfigService,
    PluginConfigState,
    PluginConfigUnavailable,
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

SpawnFork = Callable[..., Awaitable[ToolResult]]

# Internal result used when an activation finishes after a newer deselection
# (or re-selection) committed.  It must never be exposed as a successful
# readiness transition or resurrect a plugin in the prompt projection.
_PLUGIN_ACTIVATION_STALE = "plugin_activation_stale"

# Internal result used when a plugin declares configuration the user has not
# provided yet.  The package and its Skills are prepared and the choice stays
# committed, but no MCP connection is opened: the user fills the form first.
_PLUGIN_ACTIVATION_NEEDS_CONFIG = "plugin_activation_needs_config"
_PLUGIN_CONFIG_REQUIRED_STATUS = "config-required"
_PLUGIN_CONFIG_REQUIRED_REASON = "插件需要先填写配置"
#: Public status vocabulary. The stored marker stays internal so a future
#: readiness concept can reuse the slot without leaking into the SDK.
_PUBLIC_PLUGIN_STATUS = {_PLUGIN_CONFIG_REQUIRED_STATUS: "required"}


def _public_plugin_status(stored: str) -> str:
    return _PUBLIC_PLUGIN_STATUS.get(stored, stored)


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
        spawn_fork: Callable[[Any], Awaitable[ToolResult]],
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
        plugin_config_channel: Callable[[str], PluginConfigChannel | None] | None = None,
        plugin_config_lock_root: Callable[[str], Path | None] | None = None,
        plugin_catalog: PluginCatalog | None = None,
    ) -> None:
        self._runtime_state_dir = runtime_state_dir
        self._display_path = runtime_state_display_path
        self._resource_meta_dir = resource_meta_dir
        self._resource_cache_dir = resource_cache_dir
        self._execution_runtime = execution_runtime
        self._is_daemon_session = is_daemon_session or (lambda session_id: False)
        self._session_skill_mutation = session_skill_mutation
        self._token_for = token_for
        self._env_for = env_for
        self._spawn_fork = spawn_fork
        self._invalidate_skills = invalidate_skills
        self._on_change = on_change
        self.runs = WorkflowRuns()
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
        # 插件配置的唯一权威位置是用户 Home，与"哪个会话在跑"无关：服务只拿
        # store_for（读包内声明）和 Engine 注入的文件通道与用户级互斥。
        self.config = PluginConfigService(
            store_for=lambda session_id: self.store_for(session_id),
            channel_for=plugin_config_channel or (lambda session_id: None),
            lock_root_for=plugin_config_lock_root or (lambda session_id: None),
        )

        async def _changed(session_id: str, kind: str, name: str, action: str) -> None:
            if self._invalidate_skills is not None:
                self._invalidate_skills(self.store_for(session_id).skill_root())
            if self._on_change is not None:
                await self._on_change(session_id, kind, name, action)

        self.sync = AccountSync(
            self.store_for, token_for, on_change=_changed,
            pre_reconcile=self.reap_orphan_snapshots,
        )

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
                for name in sorted(selected - BUILTIN_PLUGIN_NAMES)
            ] + [
                self._plugin_status(session_id, name, installed=True, store=store, statuses=statuses, selected=selected)
                for name in sorted(BUILTIN_PLUGIN_NAMES)
            ])
        installed.update(BUILTIN_PLUGIN_NAMES)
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
                    from .builtin_plugins import builtin_item

                    item = builtin_item(name) or next(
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
                from .builtin_plugins import builtin_package

                if item.extras.get("source") == "builtin":
                    raw = builtin_package(item.name)
                if raw is None:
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
        if self._invalidate_skills is not None:
            self._invalidate_skills(store.skill_root())
        return None

    async def prepare_plugin_config(
        self,
        session_id: str,
        name: str,
        *,
        registry_token_for: Callable[[], Awaitable[str | None]] | None = None,
    ) -> PluginConfigState:
        """准备一个插件的包与配置,但绝不激活它。

        用户的启用意图仍然只在 ``set_plugin_active`` 提交:这里不改 selected
        plugins、不写 plugin status、不连接 MCP,只把包(含 Skill 投影)准备好,
        并只读地返回现有配置状态,供前端在开关打开前决定是否弹配置表单。
        """
        try:
            ResourceStore.validate_resource_name("plugins", name)
        except PackageError as exc:
            # 不回声原始输入,也不与"插件不存在"区分为不同的外部语义。
            raise PluginConfigUnavailable("插件暂不可用，请重试") from exc
        from .builtin_plugins import builtin_item

        item = builtin_item(name) or next(
            (
                candidate
                for candidate in await self._installed_plugins(session_id, registry_token_for)
                if candidate.name == name
            ),
            None,
        )
        if item is None:
            raise PluginConfigUnavailable("插件不在安装列表中")
        # 与 set_plugin_active 同一条前置:包和配置都落在用户 HOME 下的会话目录里,
        # 首页新会话在首条消息前走到这里时 HOME 可能还没建,先按权威 HOME 准备好,
        # 否则第一次启用会在一个还不存在的目录上失败。
        if self._prepare_session is not None:
            try:
                await self._prepare_session(session_id)
            except (OSError, SandboxCreateError) as exc:
                logger.warning("plugin %s prepare-config home unavailable", name, exc_info=True)
                raise PluginConfigUnavailable("插件暂不可用，请重试") from exc
        try:
            failure = await self._prepare_plugin_package(session_id, item, registry_token_for)
        except HubError:
            raise
        except (PackageError, OSError, ValueError, SessionSkillMutationLockError) as exc:
            # 包准备失败的原因可能带 URL 或运行时细节,对外只给稳定文案。
            logger.warning("plugin %s prepare-config failed", name, exc_info=True)
            raise PluginConfigUnavailable("插件暂不可用，请重试") from exc
        if failure is not None:
            raise PluginConfigUnavailable("插件暂不可用，请重试")
        state = await self.config.read(session_id, name)
        # 准备会把包和 Skill 投影落进会话运行目录，而「这次会话的已加载技能」只看这
        # 棵树。缺配置的插件此刻没有也不该有 MCP 连接，所以必须用与激活路径同一个
        # config-required 标记把它的投影挡住；否则用户一旦取消配置，那些技能就留在
        # 模型的能力清单里，而插件其实没有被启用。
        #
        # 反过来，准备之后配置是完整的（含"不需要配置"）就把这个标记清掉：同一个包
        # 可能因为之前的失败留下过标记，留着它会让一个本来可用的插件一直被隐藏。
        await self._plugin_store_io(
            session_id,
            self.store_for(session_id).set_plugin_status,
            name,
            _PLUGIN_CONFIG_REQUIRED_STATUS if state.state == "required" else "not_prepared",
            _PLUGIN_CONFIG_REQUIRED_REASON if state.state == "required" else None,
        )
        return state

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
        env = {
            **await asyncio.to_thread(self._env_for, session_id),
            "BLADE_WORKFLOW_RUN_ID": run.run_id,
        }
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
        async def cleanup() -> None:
            try:
                await self.runs.cancel_session(session_id)
            finally:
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


def workflow_dir_display(display_root: Path, name: str) -> str:
    return str(display_root / "workflows" / name)


__all__ = ["ResourceRuntime", "WorkflowRun", "json", "FileSystem"]
