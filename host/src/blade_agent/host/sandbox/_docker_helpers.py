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


def daemon_run_root_for_session(session_id: str) -> Path:
    session_hash = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:12]
    uid = getattr(os, "getuid", lambda: 0)()
    return Path(tempfile.gettempdir()) / DAEMON_HOST_TMP_DIRNAME / str(uid) / session_hash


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


def build_default_blade_cli_binary(cli_dir: Path, output_path: Path) -> Path | None:
    arch = platform.machine().lower()
    goarch = "arm64" if arch in {"aarch64", "arm64"} else "amd64"
    go_binary = resolve_go_binary()
    if go_binary is None:
        return None
    try:
        output_path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [str(go_binary), "build", "-trimpath", "-ldflags", "-s -w", "-o", str(output_path), "."],
            cwd=cli_dir,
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
