"""Go 配置服务的激活适配；凭据只存网关数据库。"""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from .builtin_packages import selectable_builtin_packages
from .fetch import PackageError, read_package_json
from .limits import LIMITS

logger = logging.getLogger(__name__)


class PluginConfigError(ValueError):
    code = "plugin_config_error"


class PluginConfigUnavailable(PluginConfigError):
    code = "plugin_config_unavailable"


@dataclass(frozen=True, slots=True)
class PluginConfigState:
    state: str
    reason: str | None
    schema: dict[str, Any] | None
    values: dict[str, Any]
    write_only: list[str]
    revision: str | None
    errors: list[dict[str, str]]

    def as_dict(self) -> dict[str, Any]:
        return {key: getattr(self, key) for key in self.__dataclass_fields__}


_NOT_REQUIRED = PluginConfigState("not_required", None, None, {}, [], None, [])


class PluginConfigService:
    """Activation reads a redacted summary; all config operations belong to Go."""

    def __init__(self, *, store_for):
        self._store_for = store_for

    def declare(self, session_id: str, plugin: str) -> str:
        try:
            bundled = selectable_builtin_packages().get(plugin)
            package = bundled[1] if bundled else self._package_dir(session_id, plugin)
            manifest = read_package_json(package, "plugin.json", cap=LIMITS.workflow_manifest_bytes)
            extension = manifest.get("extensions", {}).get("cn.com.bladeai.agent", {})
            return "unchecked" if "config" in extension else "not_required"
        except (PackageError, OSError, PluginConfigError, AttributeError):
            return "error"

    def _package_dir(self, session_id: str, plugin: str) -> Path:
        store = self._store_for(session_id)
        store.validate_resource_name("plugins", plugin)
        if store.get("plugins", plugin) is None:
            raise PluginConfigUnavailable("插件尚未准备，请先激活")
        return store.dir("plugins", plugin)

    async def read(self, session_id: str, plugin: str) -> PluginConfigState:
        declaration = await asyncio.to_thread(self.declare, session_id, plugin)
        if declaration == "not_required":
            return _NOT_REQUIRED
        package = await asyncio.to_thread(self._package_dir, session_id, plugin)
        try:
            async with httpx.AsyncClient(timeout=5, trust_env=False) as client:
                response = await client.post(
                    "http://127.0.0.1:18021/api/internal/plugin-config/state",
                    json={"session_id": session_id, "plugin": plugin, "package": str(package)},
                )
            response.raise_for_status()
            raw = response.json()["config"]
            return PluginConfigState(**{key: raw[key] for key in (
                "state", "reason", "schema", "values", "write_only", "revision", "errors"
            )})
        except (httpx.HTTPError, ValueError, KeyError) as exc:
            raise PluginConfigUnavailable("插件配置暂时不可用，请稍后重试") from exc

    async def state_for_activation(self, session_id: str, plugin: str) -> str:
        try:
            return (await self.read(session_id, plugin)).state
        except PluginConfigError:
            return "error"
