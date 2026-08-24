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


def default_blade_cli_binary_path(*, build_if_missing: bool = False) -> Path | None:
    for parent in Path(__file__).resolve().parents:
        cli_dir = parent / "builtin" / "clis" / "blade-cli"
        dist_dir = cli_dir / "dist"
        candidate = dist_dir / "blade"
        if candidate.is_file() and is_linux_elf_for_current_arch(candidate):
            if build_if_missing and blade_cli_binary_is_stale(candidate, cli_dir):
                # 编不出来（镜像里没有 Go、源码只读等）时保留已有的二进制：
                # 返回 None 会让沙盒直接没有 blade，比用一个可能偏旧的还糟。
                return build_default_blade_cli_binary(cli_dir, candidate) or candidate
            return candidate
        if build_if_missing and (cli_dir / "go.mod").is_file():
            return build_default_blade_cli_binary(cli_dir, candidate)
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
                # 同上：编不出来时保留已有二进制，别让浏览器镜像整个失效
                return build_default_go_binary(browserd_dir, candidate) or candidate
            return candidate
        if build_if_missing and (browserd_dir / "go.mod").is_file():
            return build_default_go_binary(browserd_dir, candidate)
    return None


_PCI_VENDOR_INTEL = "0x8086"
_PCI_VENDOR_NVIDIA = "0x10de"


def _render_node_pci_vendor(node: Path) -> str | None:
    """读 render node 对应 PCI 设备的厂商 ID（sysfs），读不到就返回 None（未知厂商，
    后续判断一律按"不排除、不优先"的保守方式处理，不会因为探测失败误伤这块卡）。"""
    try:
        return Path(f"/sys/class/drm/{node.name}/device/vendor").read_text(encoding="utf-8").strip()
    except OSError:
        return None


def _nvidia_proprietary_driver_loaded() -> bool:
    """宿主机是否加载了 NVIDIA 专有内核模块——加载了就说明容器里 Mesa 自带的开源
    nouveau 驱动必然拿不到这块卡的控制权（专有/开源驱动互斥，容器没有匹配版本的
    专有 userspace 库），透传进去也只会退化成软件光栅化，比直接用核显更慢（实测
    CPU 占用反而更高，见 docs/specs/260721-generic-gui-app-mirror/deployment.html）。
    """
    try:
        modules = Path("/proc/modules").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False
    return any(line.split(" ", 1)[0] == "nvidia" for line in modules.splitlines())


def _render_node_usable(node: Path) -> bool:
    vendor = _render_node_pci_vendor(node)
    if vendor == _PCI_VENDOR_NVIDIA and _nvidia_proprietary_driver_loaded():
        return False
    return True


def _render_node_sort_key(node: Path) -> tuple[int, str]:
    """独显优先于核显：Intel 核显（vendor 0x8086）几乎总是集成显卡，性能弱于同代
    独立显卡。只用"是不是 Intel"这一个粗粒度信号做启发式排序，不识别具体型号/
    跑分——够覆盖"笔记本核显+独显"这种最常见的组合，不追求穷举所有厂商配置。"""
    return (1 if _render_node_pci_vendor(node) == _PCI_VENDOR_INTEL else 0, str(node))


def detect_dri_render_node() -> str | None:
    """探测宿主机可用的 DRI render node（/dev/dri/renderD1xx），用于把 GPU 渲染能力
    直通进沙盒容器（appmirrord 跑 GUI 软件时，软渲染 CPU 占用比硬件渲染高一个数量级，
    见 docs/specs/260721-generic-gui-app-mirror/ 的实测数据）。

    只探测 render node，不用 card 控制节点——render node 只能提交渲染任务，不能做
    显示模式设置这类更宽的控制能力，多个沙盒容器共享同一块物理 GPU 时暴露面更小。
    宿主机没有 GPU（/dev/dri 不存在或没有 render node）时返回 None，调用方据此静默
    跳过，不阻断沙盒创建、不需要任何配置开关。

    多块 GPU 时优先选独显、跳过容器里驱动不了的卡（见 _render_node_usable/
    _render_node_sort_key）；排除后一个能用的都没有时退回原始候选列表（即使
    渲染表现不理想也比彻底不给 GPU 强，跟"探测不到就静默跳过"是同一个保底思路）。
    """
    dri_dir = Path("/dev/dri")
    if not dri_dir.is_dir():
        return None
    try:
        candidates = sorted(
            p for p in dri_dir.glob("renderD*") if p.is_char_device()
        )
    except OSError:
        return None
    if not candidates:
        return None
    usable = [p for p in candidates if _render_node_usable(p)]
    ranked = sorted(usable or candidates, key=_render_node_sort_key)
    return str(ranked[0])


def default_chrome_cli_script_path() -> Path | None:
    """定位 chrome CLI 脚本（builtin/clis/chrome-cli/chrome，Python 单文件，无需构建）。

    与 browserd 同机制注入沙盒，是 LLM 操作共享 Chrome 的手（WP5）。
    """
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "builtin" / "clis" / "chrome-cli" / "chrome"
        if candidate.is_file():
            return candidate
    return None


def default_appmirrord_binary_path(*, build_if_missing: bool = False) -> Path | None:
    """定位 appmirrord 沙盒二进制（appmirrord/dist/blade-appmirrord），过期或缺失时按需构建。

    与 browserd 同机制：源码在仓库 appmirrord/，产物随后端注入沙盒。
    """
    for parent in Path(__file__).resolve().parents:
        appmirrord_dir = parent / "appmirrord"
        candidate = appmirrord_dir / "dist" / "blade-appmirrord"
        if candidate.is_file() and is_linux_elf_for_current_arch(candidate):
            if build_if_missing and blade_cli_binary_is_stale(
                candidate, appmirrord_dir
            ):
                # 编不出来（竞态/工具链缺失/源码只读）时保留已有二进制：同
                # default_blade_cli_binary_path/default_browserd_binary_path
                # 的既有做法，返回 None 会让 appmirrord 直接从沙盒里消失，
                # 比用一个可能偏旧的二进制更糟。
                return build_default_go_binary(appmirrord_dir, candidate) or candidate
            return candidate
        if build_if_missing and (appmirrord_dir / "go.mod").is_file():
            return build_default_go_binary(appmirrord_dir, candidate)
    return None


def default_computer_cli_binary_path(*, build_if_missing: bool = False) -> Path | None:
    """定位 computer CLI 二进制（appmirrord/dist/computer），过期或缺失时按需构建。

    computer 是 appmirrord/cmd/computer 子包，与 appmirrord 本体共用同一个 Go module，
    staleness 判断沿用同一份 appmirrord_dir 源码树（含子包），跟 build_default_go_binary
    的既有精度一致，不做更细粒度的按子包依赖跟踪。
    """
    for parent in Path(__file__).resolve().parents:
        appmirrord_dir = parent / "appmirrord"
        computer_dir = appmirrord_dir / "cmd" / "computer"
        candidate = appmirrord_dir / "dist" / "computer"
        if candidate.is_file() and is_linux_elf_for_current_arch(candidate):
            if build_if_missing and blade_cli_binary_is_stale(
                candidate, appmirrord_dir
            ):
                # 编不出来（竞态/工具链缺失/源码只读）时保留已有二进制：同
                # default_appmirrord_binary_path/default_blade_cli_binary_path/
                # default_browserd_binary_path 的既有做法，返回 None 会让
                # computer CLI 直接从沙盒里消失，比用一个可能偏旧的二进制更糟。
                return build_default_go_binary(computer_dir, candidate) or candidate
            return candidate
        if build_if_missing and (computer_dir / "main.go").is_file():
            return build_default_go_binary(computer_dir, candidate)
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
