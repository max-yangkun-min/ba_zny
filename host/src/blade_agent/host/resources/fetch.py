"""zip → 目录(安全解包)。外部代码即不可信输入:先算总量再落盘,拒绝穿越/链接。"""

from __future__ import annotations

import io
import posixpath
import zipfile
from pathlib import Path

from .limits import LIMITS


class PackageError(ValueError):
    pass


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
            if "\\" in norm or norm.startswith("/") or any(p in ("", ".", "..") for p in parts):
                raise PackageError(f"非法路径: {info.filename}")
            target = dest / norm
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info) as src, target.open("wb") as out:
                while True:
                    chunk = src.read(64 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > LIMITS.unpacked_bytes:
                        raise PackageError("解压后总大小超限")
                    out.write(chunk)
    except BaseException:
        import shutil

        shutil.rmtree(dest, ignore_errors=True)
        raise
