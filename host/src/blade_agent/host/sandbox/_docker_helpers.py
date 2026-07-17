from __future__ import annotations

import hashlib
import os
import platform
import shutil
import subprocess
import tempfile
import uuid
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from ._docker_persistent import _sanitize_container_name_part

DAEMON_HOST_TMP_DIRNAME = "blade-agent-daemon"


def build_container_name(session_id: str, sandbox_type: str) -> str:
    """生成 docker ps 一眼能定位的容器名：blade-{session}-{type}-{short}。"""
    short = uuid.uuid4().hex[:6]
    sanitized_session = _sanitize_container_name_part(session_id, "anon")
    sanitized_type = _sanitize_container_name_part(sandbox_type, "default")
    name = f"blade-{sanitized_session}-{sanitized_type}-{short}"
    if not name[:1].isalnum():
        name = f"b-{name}"
    return name[:253]


def normalize_port_bindings(
    port_bindings: Sequence[Any] | Mapping[int, int] | None,
) -> tuple[tuple[int, int], ...]:
    """Normalize ``(host_port, container_port)`` pairs for docker-py ports."""
    if not port_bindings:
        return ()
    items = port_bindings.items() if isinstance(port_bindings, Mapping) else port_bindings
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


def default_blade_cli_binary_path(*, build_if_missing: bool = False) -> Path | None:
    for parent in Path(__file__).resolve().parents:
        cli_dir = parent / "cli"
        dist_dir = cli_dir / "dist"
        candidate = dist_dir / "blade"
        if candidate.is_file() and is_linux_elf_for_current_arch(candidate):
            if build_if_missing and blade_cli_binary_is_stale(candidate, cli_dir):
                return build_default_blade_cli_binary(cli_dir, candidate)
            return candidate
        if build_if_missing and (cli_dir / "go.mod").is_file():
            return build_default_blade_cli_binary(cli_dir, candidate)
    return None


def default_host_blade_cli_binary_path(*, build_if_missing: bool = False) -> Path | None:
    """Locate a Blade CLI binary executable by the backend host."""
    for parent in Path(__file__).resolve().parents:
        cli_dir = parent / "cli"
        dist_dir = cli_dir / "dist"
        candidate = dist_dir / ("blade-host.exe" if os.name == "nt" else "blade-host")
        if candidate.is_file():
            if build_if_missing and blade_cli_binary_is_stale(candidate, cli_dir):
                return build_host_go_binary(cli_dir, candidate)
            return candidate
        linux_candidate = dist_dir / "blade"
        if platform.system() == "Linux" and is_linux_elf_for_current_arch(linux_candidate):
            if build_if_missing and blade_cli_binary_is_stale(linux_candidate, cli_dir):
                return build_host_go_binary(cli_dir, candidate)
            return linux_candidate
        if build_if_missing and (cli_dir / "go.mod").is_file():
            return build_host_go_binary(cli_dir, candidate)
    return None


def default_browserd_binary_path(*, build_if_missing: bool = False) -> Path | None:
    """定位 browserd 沙盒二进制（browserd/dist/blade-browserd），过期或缺失时按需构建。

    与 blade CLI 同机制：源码在仓库 browserd/，产物随后端注入沙盒。
    """
    for parent in Path(__file__).resolve().parents:
        browserd_dir = parent / "browserd"
        candidate = browserd_dir / "dist" / "blade-browserd"
        if candidate.is_file() and is_linux_elf_for_current_arch(candidate):
            if build_if_missing and blade_cli_binary_is_stale(candidate, browserd_dir):
                return build_default_go_binary(browserd_dir, candidate)
            return candidate
        if build_if_missing and (browserd_dir / "go.mod").is_file():
            return build_default_go_binary(browserd_dir, candidate)
    return None


def default_chrome_cli_script_path() -> Path | None:
    """定位 chrome CLI 脚本（chrome-cli/chrome，Python 单文件，无需构建）。

    与 browserd 同机制注入沙盒，是 LLM 操作共享 Chrome 的手（WP5）。
    """
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "chrome-cli" / "chrome"
        if candidate.is_file():
            return candidate
    return None


def daemon_run_root_for_user(user_id: str) -> Path:
    user_hash = hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:12]
    uid = getattr(os, "getuid", lambda: 0)()
    return Path(tempfile.gettempdir()) / DAEMON_HOST_TMP_DIRNAME / str(uid) / user_hash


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
    """交叉编译 module_dir 下的 Go 模块为 Linux 沙盒二进制（CLI / browserd 共用）。"""
    arch = platform.machine().lower()
    goarch = "arm64" if arch in {"aarch64", "arm64"} else "amd64"
    go_binary = resolve_go_binary()
    if go_binary is None:
        return None
    try:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [str(go_binary), "build", "-trimpath", "-ldflags", "-s -w", "-o", str(output_path), "."],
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


def build_host_go_binary(module_dir: Path, output_path: Path) -> Path | None:
    """Build a Go module for the backend host rather than the Linux sandbox."""
    go_binary = resolve_go_binary()
    if go_binary is None:
        return None
    env = {**os.environ, "CGO_ENABLED": "0"}
    env.pop("GOOS", None)
    env.pop("GOARCH", None)
    try:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [str(go_binary), "build", "-trimpath", "-ldflags", "-s -w", "-o", str(output_path), "."],
            cwd=module_dir,
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    return output_path if output_path.is_file() else None


# 兼容旧名（blade CLI 构建）——现为通用 Go 构建的薄封装。
def build_default_blade_cli_binary(cli_dir: Path, output_path: Path) -> Path | None:
    return build_default_go_binary(cli_dir, output_path)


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
