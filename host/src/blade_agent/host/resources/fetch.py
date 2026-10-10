"""zip → 目录(安全解包)。外部代码即不可信输入:先算总量再落盘,拒绝穿越/链接。"""

from __future__ import annotations

import io
import errno
import json
import os
import posixpath
import stat as stat_mod
import zipfile
from pathlib import Path

from .limits import LIMITS


class PackageError(ValueError):
    pass


class _Missing:
    """Sentinel for ``read_package_json``: the package does not ship that file."""

    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return "MISSING"


MISSING = _Missing()


def read_package_json(package: Path, relative: str, *, cap: int) -> object:
    """Read one JSON file shipped inside a plugin/workflow package.

    The package tree is writable by the sandbox, so the path must not leave the
    package, must not be reached through a symlink, and must stay within ``cap``
    bytes. Returns ``MISSING`` when the file is absent; raises ``PackageError``
    with a located Chinese message for every other failure.
    """
    path = package / relative
    if not path.exists() and not path.is_symlink():
        return MISSING
    try:
        resolved = path.resolve(strict=True)
        resolved.relative_to(package.resolve(strict=True))
        if not resolved.is_file():
            raise ValueError("配置路径不是普通文件")
    except (OSError, ValueError, RuntimeError) as exc:
        raise PackageError("配置文件路径超出插件或不可访问") from exc
    try:
        payload = read_manifest_bytes(resolved, cap)
    except OSError as exc:
        raise PackageError("配置文件不可读") from exc
    if payload is None:
        raise PackageError("配置文件不可读或超过大小上限")
    try:
        return json.loads(payload)
    except (ValueError, UnicodeError, RecursionError) as exc:
        raise PackageError("配置文件不是合法 JSON") from exc


def read_manifest_bytes(path: Path | str, cap: int, *, dir_fd: int | None = None) -> bytes | None:
    """安全读沙盒可写树里的 manifest:O_NOFOLLOW(拒符号链接)+ 必须是普通文件
    + 读满 cap+1 判超限。沙盒代码若把 hook.json 换成 /dev/zero 的软链,普通
    open 会从 host 命名空间跟进去无 EOF 读爆内存——这里从源头堵死。
    None = 不存在/非普通文件/超限/是链接,调用方按缺失处理。"""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0), dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno in {errno.ENOENT, errno.ELOOP}:
            return None
        raise
    try:
        st = os.fstat(fd)
        if not stat_mod.S_ISREG(st.st_mode) or st.st_size > cap:
            return None
        data = os.read(fd, cap + 1)
        return data if len(data) <= cap else None
    finally:
        os.close(fd)



def read_manifest_nofollow(path: Path, cap: int) -> bytes | None:
    """同 read_manifest_bytes,但绝对路径逐级 O_NOFOLLOW 打开:沙盒把中间目录
    (如 flows/)换成软链也跟不出去。path 须是 resolve() 过的规范路径——规范路径
    本来不含链接,事后被换进来的链接才会被拒。"""
    flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    fd = os.open(path.anchor, flags)
    try:
        for part in path.parts[1:-1]:
            try:
                child = os.open(part, flags, dir_fd=fd)
            except OSError as exc:
                if exc.errno in {errno.ENOENT, errno.ELOOP, errno.ENOTDIR}:
                    return None
                raise
            os.close(fd)
            fd = child
        return read_manifest_bytes(path.name, cap, dir_fd=fd)
    finally:
        os.close(fd)

def extract_package(raw: bytes, dest: Path) -> None:
    """解包到 ``dest``(必须不存在)。任何不合法 → PackageError,dest 不留半成品。"""
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile as exc:
        raise PackageError(f"不是合法 zip: {exc}") from exc
    infos = [i for i in zf.infolist() if not i.is_dir()]
    if len(infos) > LIMITS.files_per_package:
        raise PackageError(f"文件数超过 {LIMITS.files_per_package}")
    if sum(i.file_size for i in infos) > LIMITS.unpacked_bytes:
        raise PackageError("解压后总大小超限")
    dest.mkdir(parents=True, exist_ok=False)
    try:
        written = 0
        for info in infos:
            if (info.external_attr >> 16) & 0o170000 == 0o120000:
                raise PackageError(f"不接受符号链接: {info.filename}")
            norm = posixpath.normpath(info.filename)
            parts = norm.split("/")
            if "\\" in norm or norm.startswith("/") or any(
                p in ("", ".", "..") or ":" in p for p in parts
            ):
                raise PackageError(f"非法路径: {info.filename}")
            target = dest / norm
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                with zf.open(info) as src, target.open("wb") as out:
                    while True:
                        chunk = src.read(64 * 1024)
                        if not chunk:
                            break
                        written += len(chunk)
                        if written > LIMITS.unpacked_bytes:
                            raise PackageError("解压后总大小超限")
                        out.write(chunk)
                # ZIP Unix attributes carry executable files (e.g. MCP entrypoints).
                # Restore only ordinary execute bits, never setuid/setgid/sticky.
                executable = (info.external_attr >> 16) & 0o111
                if executable:
                    target.chmod((target.stat().st_mode & 0o777) | executable)
            except (zipfile.BadZipFile, RuntimeError, NotImplementedError) as exc:
                # 中央目录合法但成员损坏(CRC 错/加密/不支持的压缩法):统一归成
                # PackageError——不在对账捕获集里的裸异常会杀死后台同步任务,
                # 强制同步还会把它抛进用户正在等的工具调用
                raise PackageError(f"包成员损坏或不受支持: {info.filename}: {exc}") from exc
    except BaseException:
        import shutil

        shutil.rmtree(dest, ignore_errors=True)
        raise
