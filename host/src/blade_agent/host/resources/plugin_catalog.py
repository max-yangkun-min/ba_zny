"""账号级插件目录:不依赖会话激活即可读到名称、展示名与图标。

首页的连接器面板没有 session_id,但用户仍应看到「无论是否启用都显示名称和
图标」。这份目录因此只依赖用户身份:它不解析会话 store、不启动沙盒、不读用户
配置、不发现 MCP 工具,也绝不把 Hub token 或任意图片 URL 透传给浏览器。

展示字段是可选元数据,读不出来只降级这一个插件(``display_name``/``icon`` 为
``None``),不会让整份目录失败。
"""

from __future__ import annotations

import asyncio
import logging
import json

import httpx2
from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from pathlib import Path

from .builtin_packages import builtin_packages, selectable_builtin_packages
from .go_plugins import GoPluginPublisher
from .fetch import read_manifest_bytes
from .hub import HubClient, HubError, InstalledItem
from .limits import LIMITS
from .plugin_display import (
    PluginDisplay,
    PluginDisplayError,
    PluginIcon,
    icon_token,
    read_plugin_display,
    read_plugin_icon,
)
from .store import PackageError, ResourceStore

logger = logging.getLogger(__name__)

MAX_DOWNLOADS = 4


@dataclass(frozen=True, slots=True)
class CatalogPlugin:
    """One account-visible plugin, independent of any session."""

    name: str
    display_name: str | None
    icon: str | None
    installed: bool
    auth_required: bool = False

    connector: bool = False
    file_openers: tuple[dict[str, object], ...] = ()
    default_enabled: bool = False
    file_openers_known: bool = True

    def as_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "display_name": self.display_name,
            "icon": self.icon,
            "installed": self.installed,
            "auth_required": self.auth_required,
            "connector": self.connector,
            "file_openers": list(self.file_openers),
            **({} if self.file_openers_known else {"file_openers_known": False}),
            "default_enabled": self.default_enabled,
        }


def _auth_required(package: Path) -> bool:
    raw = read_manifest_bytes(package / "plugin.json", LIMITS.workflow_manifest_bytes)
    if raw is None:
        raise PackageError("插件 manifest 不可读")
    manifest = json.loads(raw)
    extensions = manifest.get("extensions", {})
    extension = extensions.get("cn.com.bladeai.agent", {}) if isinstance(extensions, dict) else {}
    config = extension.get("config", {}) if isinstance(extension, dict) else {}
    fields = config.get("fields", {}) if isinstance(config, dict) else {}
    if not isinstance(fields, dict):
        raise PackageError("配置字段声明无效")
    return any(isinstance(field, dict) and field.get("scope") == "personal" for field in fields.values())


def _is_connector(package: Path) -> bool:
    raw = read_manifest_bytes(package / "plugin.json", LIMITS.workflow_manifest_bytes)
    if raw is None:
        return False
    manifest = json.loads(raw)
    extensions = manifest.get("extensions") if isinstance(manifest, dict) else None
    extension = extensions.get("cn.com.bladeai.agent") if isinstance(extensions, dict) else None
    return isinstance(extension, dict) and isinstance(extension.get("connector"), dict)


def _read_display(package: Path) -> PluginDisplay:
    """Read optional display metadata from one cached package directory."""
    manifest = read_manifest_bytes(
        package / "plugin.json", LIMITS.workflow_manifest_bytes
    )
    if manifest is None:
        raise PackageError("插件 manifest 不可读")
    return read_plugin_display(manifest)


def _display_and_icon(package: Path) -> tuple[PluginDisplay, PluginIcon | None]:
    """Manifest plus its resolved icon.

    A broken icon only loses the icon: the declared display name stays usable and
    the shared placeholder covers the missing image.
    """
    display = _read_display(package)
    icon: PluginIcon | None = None
    if display.icon is not None:
        try:
            icon = read_plugin_icon(package, display.icon)
        except (PluginDisplayError, PackageError, OSError):
            logger.warning("plugin icon unusable", exc_info=True)
    return display, icon


def _catalog_entry(item: InstalledItem, package: Path) -> CatalogPlugin:
    display, icon = _display_and_icon(package)
    return CatalogPlugin(
        name=item.name, display_name=display.display_name,
        icon=icon_token(display, item.digest) if icon is not None else None,
        installed=True, auth_required=_auth_required(package), connector=_is_connector(package),
        file_openers=display.file_openers, default_enabled=display.default_enabled,
    )


# Module level on purpose: Cython binds a cached staticmethod to the instance,
# so calling it through ``self`` fails only in the compiled image.
@cache
def _builtin_entries() -> tuple[CatalogPlugin, ...]:
    return tuple(
        _catalog_entry(item, package)
        for item, package in selectable_builtin_packages().values()
    )


class PluginCatalog:
    """Read the plugin list and icons for one user, without any session.

    ``cache_root_for`` resolves the user-level package cache root. Packages are
    fetched lazily: an already cached package is never downloaded again, a
    missing one is downloaded once (bounded concurrency) and stored through the
    normal :class:`ResourceStore` cache write path.
    """

    def __init__(
        self,
        *,
        cache_root_for: Callable[[str], Path],
        client_factory: Callable[[str], HubClient] = HubClient,
        max_downloads: int = MAX_DOWNLOADS,
        publisher: GoPluginPublisher | None = None,
    ) -> None:
        self._publisher = publisher
        self._cache_root_for = cache_root_for
        self._client_factory = client_factory
        self._max_downloads = max(1, max_downloads)


    async def list_for_user(
        self, user_id: str, *, token: str | None
    ) -> list[CatalogPlugin]:
        entries, _ = await self.snapshot_for_user(user_id, token=token)
        return entries

    async def snapshot_for_user(
        self, user_id: str, *, token: str | None
    ) -> tuple[list[CatalogPlugin], bool]:
        """Combine image packages with this account's current store installations."""
        local = await asyncio.to_thread(_builtin_entries)
        if not token:
            return list(local), False
        try:
            items = await self._installed_items(token)
        except HubError:
            logger.warning("plugin store unavailable; showing bundled plugins")
            return list(local), False
        store = await asyncio.to_thread(self._store_for, user_id)
        identity = "user:" + user_id
        if self._publisher is not None:
            try:
                await self._publisher.installed(identity, items)
            except (ValueError, OSError, httpx2.HTTPError) as exc:
                raise HubError("plugin account publication unavailable") from exc
        semaphore = asyncio.Semaphore(self._max_downloads)
        entries = await asyncio.gather(
            *(self._entry(store, item, token, semaphore, identity) for item in items if item.name not in builtin_packages())
        )
        return sorted([*local, *entries], key=lambda entry: entry.name), True

    async def package_for_user(self, user_id: str, name: str, *, token: str | None) -> Path:
        """Authorize against the current installation and prepare only the package cache."""
        ResourceStore.validate_resource_name("plugins", name)
        bundled = await asyncio.to_thread(builtin_packages)
        if name in bundled:
            return bundled[name][1]
        items = await self._installed_items(token)
        item = next((item for item in items if item.name == name), None)
        if item is None:
            raise PackageError("插件不在安装列表中")
        package = await self._materialize(
            self._store_for(user_id), item, token, asyncio.Semaphore(self._max_downloads)
        )
        if self._publisher is not None:
            identity = "user:" + user_id
            await self._publisher.installed(identity, items)
            await self._publisher.package(identity, name, item.digest, package)
            self._publisher.schedule_catalog(identity, name)
        return package

    def icon_for_user(self, user_id: str, name: str) -> PluginIcon:
        """Serve one plugin's package-local icon from the user-level cache.

        No session, no Hub request and no user configuration: an icon request
        must not cost more than reading bytes this account already has. A name
        that is not a valid resource name raises :class:`PackageError`.
        """
        ResourceStore.validate_resource_name("plugins", name)
        store = self._store_for(user_id)
        local = builtin_packages().get(name)
        package = local[1] if local else self._cached_package(store, name)
        if package is None:
            raise PluginDisplayError("插件没有可用的图标")
        _, icon = _display_and_icon(package)
        if icon is None:
            raise PluginDisplayError("插件没有可用的图标")
        return icon


    def _store_for(self, user_id: str) -> ResourceStore:
        """A store whose plugin cache root is the user-level package cache.

        Its ``root`` is never read: this catalog only ever touches the cache
        side, so no session state, sandbox mount or user Home file is involved.
        """
        cache_root = self._cache_root_for(user_id)
        return ResourceStore(
            cache_root,
            cache_root,
            meta_root=cache_root / "meta",
            plugin_cache_root=cache_root,
        )

    async def _installed_items(self, token: str | None) -> list[InstalledItem]:
        by_name: dict[str, InstalledItem] = {}
        if token:
            installed = await self._client_factory(token).installed()
            for item in installed:
                if item.kind != "plugins":
                    continue
                try:
                    ResourceStore.validate_resource_name("plugins", item.name)
                except PackageError as exc:
                    raise HubError("installed 响应插件名称非法") from exc
                by_name[item.name] = item
        return list(by_name.values())

    async def _entry(
        self,
        store: ResourceStore,
        item: InstalledItem,
        token: str | None,
        semaphore: asyncio.Semaphore,
        identity: str,
    ) -> CatalogPlugin:
        try:
            package = await asyncio.to_thread(store.cached, "plugins", item.name, item.digest)
            installing = package is None
            if installing:
                package = await self._materialize(store, item, token, semaphore)
            if self._publisher is not None:
                try:
                    await self._publisher.package(identity, item.name, item.digest, package)
                    if installing:
                        self._publisher.schedule_catalog(identity, item.name)
                except (ValueError, OSError, httpx2.HTTPError):
                    logger.warning("plugin package publication unavailable", exc_info=True)
            return await asyncio.to_thread(_catalog_entry, item, package)
        except (HubError, PackageError, OSError, ValueError):
            logger.warning("plugin %s display metadata unavailable", item.name, exc_info=True)
            return CatalogPlugin(name=item.name, display_name=None, icon=None, installed=True, file_openers_known=False)

    async def _materialize(
        self,
        store: ResourceStore,
        item: InstalledItem,
        token: str | None,
        semaphore: asyncio.Semaphore,
    ) -> Path:
        """Download (bounded) and cache one missing package, then return it."""
        async with semaphore:
            cached = await asyncio.to_thread(store.cached, "plugins", item.name, item.digest)
            if cached is not None:
                return cached
            if not token:
                raise HubError("请先登录插件商店")
            raw = await self._client_factory(token).download("plugins", item.name)
            return await asyncio.to_thread(
                store.cache_put, "plugins", item.name, item.digest, raw
            )

    @staticmethod
    def _cached_package(store: ResourceStore, name: str) -> Path | None:
        """The freshest cached package for one plugin name.

        The catalog's icon token is the package digest, so the bytes may come
        from any cached digest; the newest one is what the list just advertised.
        """
        base = store.plugin_cache_root / "plugins" / name
        try:
            candidates = [
                path for path in base.iterdir() if path.is_dir() and not path.is_symlink()
            ]
        except OSError:
            return None
        if not candidates:
            return None

        def freshness(path: Path) -> tuple[float, str]:
            try:
                return (path.stat().st_mtime, path.name)
            except OSError:
                return (0.0, path.name)

        return max(candidates, key=freshness)


__all__ = ["CatalogPlugin", "MAX_DOWNLOADS", "PluginCatalog"]
