"""zip → 目录(安全解包)。外部代码即不可信输入:先算总量再落盘,拒绝穿越/链接。"""

from __future__ import annotations

import io
import errno
import os
import posixpath
import stat as stat_mod
import zipfile
from pathlib import Path

from .limits import LIMITS


class PackageError(ValueError):
    pass


def read_manifest_bytes(path: Path, cap: int) -> bytes | None:
    """安全读沙盒可写树里的 manifest:O_NOFOLLOW(拒符号链接)+ 必须是普通文件
    + 读满 cap+1 判超限。沙盒代码若把 hook.json 换成 /dev/zero 的软链,普通
    open 会从 host 命名空间跟进去无 EOF 读爆内存——这里从源头堵死。
    None = 不存在/非普通文件/超限/是链接,调用方按缺失处理。"""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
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
