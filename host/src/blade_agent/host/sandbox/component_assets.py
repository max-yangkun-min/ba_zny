"""Phone component discovery/build and shared development tool discovery."""

from __future__ import annotations
import os
import platform
import shutil
import subprocess
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any


def normalize_port_bindings(
    port_bindings: Sequence[Any] | Mapping[int, int] | None,
) -> tuple[tuple[int, int], ...]:
    """Normalize ``(host_port, container_port)`` pairs supplied to BSS."""
    if not port_bindings:
        return ()
    items = (
        port_bindings.items() if isinstance(port_bindings, Mapping) else port_bindings
    )
    normalized: list[tuple[int, int]] = []
    for item in items:
        if isinstance(item, tuple | list) and len(item) == 2:
            host_port, container_port = item
        else:
            host_port = getattr(item, "host_port")
            container_port = getattr(item, "container_port")
        host = int(host_port)
        container = int(container_port)
        if host <= 0 or container <= 0:
            raise ValueError("port bindings must use positive ports")
        normalized.append((host, container))
    return tuple(sorted(normalized, key=lambda item: (item[1], item[0])))


def default_mobiled_binary_path(*, build_if_missing: bool = False) -> Path | None:
    """定位手机隧道服务二进制（mobiled/dist/blade-mobiled），过期或缺失时按需构建。

    源码在仓库 mobiled/，产物通过 BSS 文件接口发布到沙盒。
    """
    for parent in Path(__file__).resolve().parents:
        mobiled_dir = parent / "mobiled"
        candidate = mobiled_dir / "dist" / "blade-mobiled"
        if candidate.is_file() and is_linux_elf_for_current_arch(candidate):
            if build_if_missing and blade_cli_binary_is_stale(candidate, mobiled_dir):
                return build_default_go_binary(mobiled_dir, candidate) or candidate
            return candidate
        if build_if_missing and (mobiled_dir / "go.mod").is_file():
            return build_default_go_binary(mobiled_dir, candidate)
    return None


def default_chrome_cli_script_path() -> Path | None:
    """定位 chrome CLI 脚本（builtin/clis/chrome-cli/chrome，Python 单文件，无需构建）。

    与 browserd 同机制注入沙盒，是 LLM 操作共享 Chrome 的手（WP5）。
    """
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "builtin" / "clis" / "chrome-cli" / "chrome"
        if candidate.is_file():
            return candidate
    return None


def default_phone_cli_script_path() -> Path | None:
    """定位手机设备清单脚本（builtin/clis/phone-cli/phone-devices，纯 shell）。

    它是给智能体的平台自述：哪台手机属于用户、序列号是多少。真正的操作仍由
    智能体直接 `adb -s <序列号>` 完成，这个脚本不包装 adb。
    """
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "builtin" / "clis" / "phone-cli" / "phone-devices"
        if candidate.is_file():
            return candidate
    return None


def blade_cli_binary_is_stale(binary_path: Path, cli_dir: Path) -> bool:
    try:
        binary_mtime = binary_path.stat().st_mtime
    except OSError:
        return True

    source_paths = list(cli_dir.rglob("*.go"))
    source_paths.extend(cli_dir.rglob("*.md"))
    for metadata_name in ("go.mod", "go.sum"):
        metadata_path = cli_dir / metadata_name
        if metadata_path.is_file():
            source_paths.append(metadata_path)

    for source_path in source_paths:
        try:
            if source_path.stat().st_mtime > binary_mtime:
                return True
        except OSError:
            continue
    return False


def build_default_go_binary(module_dir: Path, output_path: Path) -> Path | None:
    """交叉编译 module_dir 下的 Go 模块为 Linux 沙盒二进制（用于手机组件）。"""
    arch = platform.machine().lower()
    goarch = "arm64" if arch in {"aarch64", "arm64"} else "amd64"
    go_binary = resolve_go_binary()
    if go_binary is None:
        return None
    try:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [
                str(go_binary),
                "build",
                "-trimpath",
                "-ldflags",
                "-s -w",
                "-o",
                str(output_path),
                ".",
            ],
            cwd=module_dir,
            env={**os.environ, "GOOS": "linux", "GOARCH": goarch, "CGO_ENABLED": "0"},
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    if output_path.is_file() and is_linux_elf_for_current_arch(output_path):
        return output_path
    return None


def resolve_go_binary() -> Path | None:
    """Find a usable Go binary even when services start with a narrow PATH."""
    env_value = os.environ.get("BLADE_GO_BINARY", "").strip()
    if env_value:
        candidate = Path(env_value).expanduser()
        if candidate.is_file():
            return candidate

    path_value = shutil.which("go")
    if path_value:
        return Path(path_value)

    home = Path.home()
    candidates = [
        home / ".local" / "go" / "bin" / "go",
        home / "go" / "bin" / "go",
        *sorted((home / ".local").glob("go*/bin/go"), reverse=True),
        Path("/usr/local/go/bin/go"),
        Path("/opt/homebrew/bin/go"),
        Path("/usr/bin/go"),
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def is_linux_elf_for_current_arch(path: Path) -> bool:
    try:
        header = path.read_bytes()[:20]
    except OSError:
        return False
    if len(header) < 20 or header[:4] != b"\x7fELF":
        return False

    ei_data = header[5]
    if ei_data == 1:
        byteorder = "little"
    elif ei_data == 2:
        byteorder = "big"
    else:
        return False

    machine = int.from_bytes(header[18:20], byteorder)
    arch = platform.machine().lower()
    expected_machine = 183 if arch in {"aarch64", "arm64"} else 62
    return machine == expected_machine


def resolve_mobiled_binary() -> Path | None:
    return default_mobiled_binary_path(build_if_missing=True)


def resolve_phone_cli_script() -> Path | None:
    return default_phone_cli_script_path()
