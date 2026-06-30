"""把会话工作区里的一个 solution 目录打包，供发布到 skill_registry。

与 ``remote_sync.py``（下载）对称：``remote_sync`` 从 registry 拉 zip 解包，本模块把本地
solution 目录打成 zip。**校验由 registry 权威负责**——上传接口
``POST /api/solutions/{org}/{name}`` 会解包后跑 ``validate_solution_files`` 并在失败时整批
返回中文问题清单，所以这里不做任何 schema 校验，只负责「找目录 + 打包」，避免与 registry
的校验规则重复实现、各自漂移。
"""

from __future__ import annotations

import io
import zipfile
from pathlib import Path

import yaml

# 打包时跳过的目录与文件（凭证 / 版本控制 / 缓存 / 会话内部状态）。
_EXCLUDE_DIRS = frozenset({".git", "__pycache__", ".agent", "node_modules", ".venv"})
_EXCLUDE_FILES = frozenset({".env"})


class SolutionPackError(RuntimeError):
    """solution 目录定位 / 打包失败。"""


def _is_excluded(rel: Path) -> bool:
    if any(part in _EXCLUDE_DIRS for part in rel.parts):
        return True
    return rel.name in _EXCLUDE_FILES


def collect_solution_files(solution_dir: Path) -> dict[str, bytes]:
    """读出 solution 目录下的全部文件为 ``相对路径 -> bytes``（已剔除敏感/缓存文件）。"""
    files: dict[str, bytes] = {}
    for path in sorted(solution_dir.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(solution_dir)
        if _is_excluded(rel):
            continue
        files[rel.as_posix()] = path.read_bytes()
    return files


def read_solution_id(solution_dir: Path) -> str | None:
    """读 ``solution.yaml`` 的 ``id``（用作默认发布名）。仅取一个字段，不做校验。"""
    manifest = solution_dir / "solution.yaml"
    if not manifest.is_file():
        return None
    try:
        raw = yaml.safe_load(manifest.read_text(encoding="utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError):
        return None
    if isinstance(raw, dict):
        sid = raw.get("id")
        if isinstance(sid, str) and sid.strip():
            return sid.strip()
    return None


def pack_solution_archive(solution_dir: Path) -> bytes:
    """把 solution 目录打成 zip（顶层即 ``solution.yaml`` 所在层，剔敏感文件）。"""
    if not solution_dir.is_dir():
        raise SolutionPackError(f"目录不存在：{solution_dir}")
    files = collect_solution_files(solution_dir)
    if "solution.yaml" not in files:
        raise SolutionPackError(f"{solution_dir} 下没有 solution.yaml，不是合法的 solution 目录")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel, data in files.items():
            zf.writestr(rel, data)
    buf.seek(0)
    return buf.getvalue()
