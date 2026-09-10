"""Shipped plugins use the normal package validation and activation pipeline.

Builtin plugins are always visible in the plugin list for every user, so their
packages must stay local: nothing here downloads from the network or depends on
a registry deployment.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import zipfile
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Callable

from .hub import InstalledItem

MOCK_CENTER = "mock-center"
DEMO_LOGIN = "demo-login"

#: Files renamed on the way into the zip so the package itself stays importable
#: source (``server.py`` inside the repository would shadow nothing useful).
_RENAMES = {"server.py.txt": "server.py"}


@dataclass(frozen=True, slots=True)
class BuiltinPlugin:
    name: str
    package: Callable[[], bytes]

    def item(self) -> InstalledItem:
        package = self.package()
        return InstalledItem(
            "plugins", self.name, hashlib.sha256(package).hexdigest(), {"source": "builtin"}
        )


def _build_package(name: str) -> bytes:
    """Zip one shipped package directory verbatim, with no symlinks."""
    root = Path(__file__).parent / "builtin" / name
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(root.rglob("*")):
            if not path.is_file() or path.is_symlink():
                continue
            relative = path.relative_to(root).as_posix()
            target = _RENAMES.get(relative, relative)
            info = zipfile.ZipInfo(target)
            info.external_attr = 0o100644 << 16
            archive.writestr(info, path.read_bytes())
    return buffer.getvalue()


@lru_cache(maxsize=8)
def _cached_package(name: str, variant: str) -> bytes:
    payload = _build_package(name)
    if name != MOCK_CENTER or not variant:
        return payload
    # The demo data center address is deployment configuration: inject it the
    # same way any other environment-dependent argument would be injected.
    buffer = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(payload)) as source, zipfile.ZipFile(
        buffer, "w", compression=zipfile.ZIP_DEFLATED
    ) as target:
        for info in source.infolist():
            content = source.read(info.filename)
            if info.filename == "mcp.json":
                config = json.loads(content)
                config["mcpServers"][MOCK_CENTER]["args"] += ["--url", variant]
                content = json.dumps(config).encode("utf-8")
            target.writestr(info, content)
    return buffer.getvalue()


def _variant(name: str) -> str:
    if name != MOCK_CENTER:
        return ""
    return os.environ.get("MOCK_CENTER_URL", "").strip()


def mock_center_package() -> bytes:
    return _cached_package(MOCK_CENTER, _variant(MOCK_CENTER))


def mock_center_item() -> InstalledItem:
    return BUILTIN_PLUGINS[MOCK_CENTER].item()


BUILTIN_PLUGINS: dict[str, BuiltinPlugin] = {
    MOCK_CENTER: BuiltinPlugin(MOCK_CENTER, mock_center_package),
    DEMO_LOGIN: BuiltinPlugin(DEMO_LOGIN, lambda: _cached_package(DEMO_LOGIN, "")),
}

BUILTIN_PLUGIN_NAMES = frozenset(BUILTIN_PLUGINS)


def builtin_item(name: str) -> InstalledItem | None:
    plugin = BUILTIN_PLUGINS.get(name)
    return plugin.item() if plugin is not None else None


def builtin_package(name: str) -> bytes | None:
    """Package bytes for a builtin plugin, or None when it is not builtin.

    The builder reads deployment configuration (such as the demo data center
    address) when it is called, so a rebuilt package always matches the
    environment that asked for it.
    """
    plugin = BUILTIN_PLUGINS.get(name)
    return plugin.package() if plugin is not None else None


__all__ = [
    "BUILTIN_PLUGINS",
    "BUILTIN_PLUGIN_NAMES",
    "BuiltinPlugin",
    "DEMO_LOGIN",
    "MOCK_CENTER",
    "builtin_item",
    "builtin_package",
    "mock_center_item",
    "mock_center_package",
]
