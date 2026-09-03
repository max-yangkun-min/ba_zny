"""Roam release selection for daemon-side installation.

This module deliberately supports only native macOS and Windows assets. WSL is
not inferred or enabled implicitly: it has different process and filesystem
semantics and must be added as an explicit runtime later.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class RoamAsset:
    os: str
    arch: str
    filename: str


def select_roam_asset(os_name: str, arch: str) -> RoamAsset | None:
    """Return the native release filename for a daemon platform."""

    normalized_os = os_name.strip().lower()
    normalized_arch = arch.strip().lower()
    if normalized_os in {"macos", "darwin", "mac"}:
        normalized_os = "darwin"
    elif normalized_os in {"windows", "win"}:
        normalized_os = "windows"
    else:
        return None

    if normalized_arch in {"x86_64", "x64", "amd64"}:
        normalized_arch = "amd64"
    elif normalized_arch in {"aarch64", "arm64"}:
        normalized_arch = "arm64"
    else:
        return None

    # Windows arm64 is intentionally not advertised until Roam publishes a
    # tested native build. Never silently fall back to WSL or emulation.
    if normalized_os == "windows" and normalized_arch != "amd64":
        return None

    suffix = ".exe" if normalized_os == "windows" else ""
    return RoamAsset(normalized_os, normalized_arch, f"roam-{normalized_os}-{normalized_arch}{suffix}")

