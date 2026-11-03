"""插件展示元数据:显示名称与随包交付的本地图标。

声明位置是 ``plugin.json`` 的 ``extensions["cn.com.bladeai.agent"]``：官方
plugin schema 顶层保持不变，命名空间内容由实现方解释（与 ``mcp-auth.json``、
``config.schema.json`` 同一约定）。

展示字段与技术 ID（``name``）严格分开：ID 始终用于路径、授权、缓存、激活与工具
归属，显示名称只影响界面文案。两者都是可选元数据——缺失或无效时回退到技术 ID
与共享通用图标，绝不阻塞插件的配置与使用。
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from .fetch import read_manifest_bytes
from .limits import LIMITS
from .plugin_namespace import AUTH_NAMESPACE

logger = logging.getLogger(__name__)

METADATA_NAMESPACE = AUTH_NAMESPACE
DISPLAY_NAME_KEY = "display_name"
ICON_KEY = "icon"

_ICON_TYPES: tuple[tuple[bytes, str], ...] = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
)


class PluginDisplayError(ValueError):
    """The declared icon cannot be served as an image."""


@dataclass(frozen=True, slots=True)
class PluginDisplay:
    display_name: str | None = None
    icon: str | None = None
    file_openers: tuple[dict[str, object], ...] = ()
    default_enabled: bool = False


@dataclass(frozen=True, slots=True)
class PluginIcon:
    content: bytes
    content_type: str


def read_plugin_display(manifest: bytes) -> PluginDisplay:
    """Extract optional display metadata from a validated ``plugin.json``."""
    try:
        data = json.loads(manifest.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError):
        return PluginDisplay()
    if not isinstance(data, dict):
        return PluginDisplay()
    extensions = data.get("extensions")
    if not isinstance(extensions, dict):
        return PluginDisplay()
    namespace = extensions.get(METADATA_NAMESPACE)
    if not isinstance(namespace, dict):
        return PluginDisplay()
    return PluginDisplay(
        display_name=_display_name(namespace.get(DISPLAY_NAME_KEY)),
        icon=_icon_path(namespace.get(ICON_KEY)),
        file_openers=_file_openers(namespace.get("file_openers")),
        default_enabled=namespace.get("default_enabled") is True,
    )


def _file_openers(value: object) -> tuple[dict[str, object], ...]:
    """Parse optional declarations without any additional package IO.

    The Go package loader also checks server membership against mcp.json.
    """
    if not isinstance(value, list):
        return ()
    result: list[dict[str, object]] = []
    seen: set[str] = set()
    for entry in value:
        if not isinstance(entry, dict):
            continue
        key, label = entry.get("id"), entry.get("label")
        extensions = entry.get("extensions")
        server, resource = entry.get("server"), entry.get("resource")
        if (
            not isinstance(key, str) or re.fullmatch(r"[a-z0-9-]{1,32}", key) is None
            or key in seen
            or ("default" in entry and not isinstance(entry["default"], bool))
            or not isinstance(label, str) or not label.strip() or len(label) > 20
            or not isinstance(server, str) or not server
            or not isinstance(resource, str) or not resource.startswith("ui://")
            or not isinstance(extensions, list) or not 1 <= len(extensions) <= 16
            or any(not isinstance(ext, str) or not ext.startswith(".") or ext != ext.lower() for ext in extensions)
        ):
            continue
        result.append({
            "id": key, "label": label, "extensions": extensions, "server": server, "resource": resource,
            **({"default": entry["default"]} if "default" in entry else {}),
        })
        seen.add(key)
        if len(result) == 8:
            break
    return tuple(result)


def _display_name(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    name = " ".join(value.split())
    if not name or len(name) > LIMITS.plugin_display_name_chars:
        logger.warning("plugin display_name 被忽略: 长度或内容不合要求")
        return None
    return name


def _icon_path(value: object) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    raw = value.strip()
    if "\\" in raw or "://" in raw or raw.startswith("/") or ":" in raw:
        logger.warning("plugin icon 被忽略: 必须是包内相对路径")
        return None
    path = PurePosixPath(raw)
    if path.is_absolute() or any(part in ("", ".", "..") for part in path.parts):
        logger.warning("plugin icon 被忽略: 路径不合法")
        return None
    return path.as_posix()


def read_plugin_icon(package: Path, relative: str) -> PluginIcon:
    """Read one package-local bitmap, refusing escapes, links and unknown types."""
    candidate = package / relative
    if candidate.is_symlink():
        raise PluginDisplayError("插件图标不允许符号链接")
    try:
        resolved = candidate.resolve(strict=True)
        resolved.relative_to(package.resolve(strict=True))
    except (OSError, ValueError, RuntimeError) as exc:
        raise PluginDisplayError("插件图标不在插件目录内") from exc
    if resolved.name != candidate.name:
        raise PluginDisplayError("插件图标路径不允许重定向")
    payload = read_manifest_bytes(resolved, LIMITS.plugin_icon_bytes)
    if payload is None:
        raise PluginDisplayError("插件图标不可读、超过上限或不是普通文件")
    content_type = _sniff(payload)
    if content_type is None:
        raise PluginDisplayError("插件图标不是支持的图片格式")
    return PluginIcon(content=payload, content_type=content_type)


def _sniff(payload: bytes) -> str | None:
    for magic, content_type in _ICON_TYPES:
        if payload.startswith(magic):
            return content_type
    if len(payload) >= 12 and payload.startswith(b"RIFF") and payload[8:12] == b"WEBP":
        return "image/webp"
    return None


def icon_token(display: PluginDisplay, digest: str) -> str | None:
    """Opaque cache key for an icon; ``None`` when the package ships none.

    The token is the published package digest, so a package update yields a new
    token and clients never show a stale icon.
    """
    if display.icon is None:
        return None
    return digest or display.icon


__all__ = [
    "METADATA_NAMESPACE",
    "PluginDisplay",
    "PluginDisplayError",
    "PluginIcon",
    "icon_token",
    "read_plugin_display",
    "read_plugin_icon",
]
