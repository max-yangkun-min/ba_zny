"""License validation service."""

from __future__ import annotations

import os
import platform
import sys
from pathlib import Path
from typing import Any
import json

# Dynamically load the correct blade_license .so for the current platform
blade_license = None


def _load_blade_license():
    """Load the appropriate blade_license .so file for the current platform."""
    global blade_license

    if blade_license is not None:
        return

    # Get platform information
    system = platform.system().lower()  # 'darwin', 'linux', 'windows'
    machine = platform.machine().lower()  # 'x86_64', 'aarch64', 'arm64', etc.

    # Normalize machine names
    if machine in ("amd64", "x86_64"):
        machine = "x86_64"
    elif machine in ("aarch64", "arm64"):
        machine = "aarch64" if system == "linux" else "arm64"

    # Map platform to .so filename
    platform_map = {
        ("darwin", "arm64"): "blade_license.abi3-darwin-arm64.so",
        ("linux", "x86_64"): "blade_license.abi3-linux-x86_64.so",
        ("linux", "aarch64"): "blade_license.abi3-linux-aarch64.so",
    }

    so_filename = platform_map.get((system, machine))
    if not so_filename:
        # Fallback: try generic blade_license.abi3.so
        so_filename = "blade_license.abi3.so"

    # Find the .so file in the same directory as this module
    services_dir = Path(__file__).parent
    so_path = services_dir / so_filename

    if not so_path.exists():
        # Try fallback
        so_path = services_dir / "blade_license.abi3.so"
        if not so_path.exists():
            raise ImportError(
                f"blade_license module not found for platform {system}-{machine}. "
                f"Expected: {so_filename} or blade_license.abi3.so in {services_dir}"
            )

    # Add services directory to sys.path temporarily to import the .so
    if str(services_dir) not in sys.path:
        sys.path.insert(0, str(services_dir))

    try:
        # Import the module (Python will find the .so file)
        import importlib.util

        spec = importlib.util.spec_from_file_location("blade_license", so_path)
        if spec and spec.loader:
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            blade_license = module
        else:
            raise ImportError(f"Failed to load blade_license from {so_path}")
    except Exception as e:
        raise ImportError(f"Failed to import blade_license from {so_path}: {e}") from e


# Try to load on module import
try:
    _load_blade_license()
except ImportError:
    pass  # Will raise error when functions are called


def is_license_check_enabled() -> bool:
    """Check if license validation is enabled via CHECK_LICENSE env var."""
    return os.environ.get("CHECK_LICENSE", "").lower() in ("1", "true", "yes")


def get_device_uuid() -> str:
    if blade_license is None:
        raise ImportError("blade_license module not available. Cannot get device UUID.")

    return blade_license.get_device_uuid()


def _default_license_path() -> Path:
    workspace = os.environ.get("WORKSPACE_PATH", "workspace")
    return Path(workspace) / "license.lic"


def check_license(
    license_path: str | Path | None = None,
) -> dict[str, Any]:
    if license_path is None:
        license_path = _default_license_path()
    if blade_license is None:
        raise ImportError(
            "blade_license module not available. Cannot validate license."
        )

    # Validate license using the compiled .so module
    result_str = blade_license.validate_license(license_path=str(license_path))

    result = json.loads(result_str)
    device_uuid = blade_license.get_device_uuid()
    result["device_uuid"] = device_uuid

    return result
