"""Immutable package identities shipped in the BA image."""

import json
from functools import cache
from pathlib import Path

from .hub import InstalledItem


@cache
def builtin_packages() -> dict[str, tuple[InstalledItem, Path]]:
    root = Path(__file__).resolve().parents[5] / "builtin" / "plugins"
    declarations = json.loads((root / "packages.json").read_bytes())
    return {
        name: (InstalledItem("plugins", name, digest, {}), root / name)
        for name, digest in declarations.items()
    }


@cache
def selectable_builtin_packages() -> dict[str, tuple[InstalledItem, Path]]:
    # Knowledge is always available via its dedicated bridge and management UI.
    return {name: package for name, package in builtin_packages().items() if name != "knowledge-library"}
