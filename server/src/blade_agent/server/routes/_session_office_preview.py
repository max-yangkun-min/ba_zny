"""Office 文件 → PDF 转换预览（委托沙盒内 LibreOffice 执行）。

将 Visio / ODF 等文件在沙盒容器内用 soffice 转为 PDF，
供前端 PdfPreview 组件直接渲染。转换结果缓存在 .blade/preview-cache/ 下，
以源文件 mtime+size 为失效依据，避免重复转换。
"""

from __future__ import annotations

import hashlib
import logging
from pathlib import Path
from typing import TYPE_CHECKING

from fastapi import HTTPException

if TYPE_CHECKING:
    from blade_agent.host.sandbox.sandbox import Sandbox

log = logging.getLogger(__name__)

# soffice 支持转 PDF 的扩展名（不含已有前端原生预览的 docx/xlsx/pptx 等）
OFFICE_PREVIEW_EXTENSIONS = {
    # Visio
    ".vsdx", ".vsd",
    # ODF（前端 docx-preview/xlsx-js-style 不支持的格式）
    ".odt", ".ods", ".odp", ".odg",
    # RTF
    ".rtf",
    # 其他 LibreOffice 支持的格式
    ".wps", ".wpd",
}

_CACHE_REL = ".blade/preview-cache"


def can_convert_to_pdf(path: Path) -> bool:
    return path.suffix.lower() in OFFICE_PREVIEW_EXTENSIONS


def _cache_key(source: Path) -> str:
    """基于文件路径 + mtime + size 生成缓存 key。"""
    stat = source.stat()
    raw = f"{source}:{stat.st_mtime}:{stat.st_size}"
    return hashlib.md5(raw.encode()).hexdigest()


def _cache_pdf_path(workspace: Path, source: Path) -> Path:
    return workspace / _CACHE_REL / f"{_cache_key(source)}.pdf"


def get_cached_pdf(source: Path, workspace: Path) -> Path | None:
    """返回已缓存的 PDF 路径，未命中返回 None。"""
    cached = _cache_pdf_path(workspace, source)
    if not cached.exists():
        return None
    if cached.is_symlink() or not cached.resolve().is_relative_to(workspace):
        log.warning("缓存 PDF 被替换为符号链接或指向 workspace 外: %s", cached)
        cached.unlink(missing_ok=True)
        return None
    return cached


async def convert_to_pdf_in_sandbox(
    source: Path,
    workspace: Path,
    sandbox: Sandbox,
) -> Path:
    """在沙盒容器内调用 soffice 将 Office 文件转为 PDF。

    source:    宿主机上的源文件绝对路径（在 session workspace 内）
    workspace: session workspace 目录（容器挂载卷的宿主机侧路径）
    sandbox:   当前 session 的 Sandbox 实例

    转换产物缓存到 workspace/.blade/preview-cache/，下次直接返回。
    工作原理：
    - session workspace 在容器内挂载为 CONTAINER_SESSION_DIR
    - 在容器内执行 soffice，输出到 workspace 下的 .blade/preview-cache/
    - 宿主机通过挂载卷直接读取 PDF
    """
    cached = get_cached_pdf(source, workspace)
    if cached is not None:
        return cached

    key = _cache_key(source)
    cached_pdf = _cache_pdf_path(workspace, source)

    # 计算源文件相对于 workspace 的路径
    try:
        rel_source = source.relative_to(workspace)
    except ValueError:
        raise HTTPException(422, "文件不在会话工作区内，无法转换")

    # 在 key 专属临时目录执行 soffice，避免同名文件并发转换时中间产物冲突
    cache_dir_rel = _CACHE_REL
    tmp_dir_rel = f"{_CACHE_REL}/{key}.tmp"
    stem = source.stem
    sq = _shell_quote

    cmd = (
        f"mkdir -p {sq(tmp_dir_rel)} && "
        f"soffice --headless --norestore --convert-to pdf "
        f"--outdir {sq(tmp_dir_rel)} {sq(str(rel_source))} && "
        f"mv {sq(tmp_dir_rel)}/{sq(stem)}.pdf {sq(cache_dir_rel)}/{key}.pdf && "
        f"rmdir {sq(tmp_dir_rel)}"
    )

    result = await sandbox.execute(cmd, timeout=120)

    if result.exit_code != 0:
        output = (result.output or "").strip()
        log.warning("soffice 转换失败 (exit=%s): %s", result.exit_code, output[:500])
        raise HTTPException(422, "无法将此文件转换为 PDF 预览")

    if not cached_pdf.exists():
        raise HTTPException(422, "PDF 转换完成但产物未能写入缓存")

    return cached_pdf


def _shell_quote(s: str) -> str:
    """简单的 shell 引用，用单引号包裹并转义内部单引号。"""
    return "'" + s.replace("'", "'\\''") + "'"
