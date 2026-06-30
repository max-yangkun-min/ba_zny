"""把会话工作区里的一个 solution 目录打包，发布到 skill_registry。

与 ``remote_sync.py``（下载）对称：``remote_sync`` 从 registry 拉 zip 解包，本模块把本地
solution 目录打成 zip 供上传。registry 上传接口 ``POST /api/solutions/{org}/{name}`` 会再做
一次权威校验，但发布前先在本地跑一遍同款校验（``validate_solution_dir``），让智能体一次拿到
全部要改的问题，而不是等上传被拒。

校验逻辑刻意与 registry ``skill_registry/solutions/validate.py`` 的 ``validate_solution_files``
保持一致（同样的字段、枚举、中文措辞），避免本地通过、上传却被拒的割裂。
"""

from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path
from typing import Any

import yaml

ALLOWED_LAYOUT_TYPES = frozenset(
    {"default", "skill-editor", "blade-coa", "chat-preview", "chat-only", "solution-app"}
)
SOLUTION_TYPES = frozenset({"embedded", "custom"})
_IMG_EXT = (".svg", ".png", ".webp", ".jpg", ".jpeg")
_FRONTMATTER_RE = re.compile(r"\A---[ \t]*\n(.*?\n)---[ \t]*\n", re.DOTALL)

# 打包时跳过的目录与文件（凭证 / 版本控制 / 缓存 / 会话内部状态）。
_EXCLUDE_DIRS = frozenset({".git", "__pycache__", ".agent", "node_modules", ".venv"})
_EXCLUDE_FILES = frozenset({".env"})

_INVALID = object()  # _load_yaml 解析失败的哨兵（区别于「文件不存在」的 None）


class SolutionPackError(RuntimeError):
    """solution 目录定位 / 打包失败。"""


def _load_yaml(files: dict[str, bytes], path: str) -> Any:
    raw = files.get(path)
    if raw is None:
        return None
    try:
        return yaml.safe_load(raw.decode("utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError):
        return _INVALID


def _skill_exists(files: dict[str, bytes], skill_id: str) -> bool:
    # local skill 两种布局：skills/<id>/ 或 skills/builtin/<id>/。
    return (
        f"skills/{skill_id}/SKILL.md" in files
        or f"skills/builtin/{skill_id}/SKILL.md" in files
    )


def validate_solution_files(files: dict[str, bytes]) -> list[str]:
    """校验解包后的 solution 包，返回中文错误清单（空=通过）。

    与 registry ``validate_solution_files`` 同款：一次性收集所有问题。
    """
    if "solution.yaml" not in files:
        return ["缺少顶层 solution.yaml（解决方案清单，必需）"]
    raw = _load_yaml(files, "solution.yaml")
    if raw is _INVALID:
        return ["solution.yaml 不是合法的 YAML，无法解析"]
    if not isinstance(raw, dict) or not raw:
        return ["solution.yaml 内容为空或不是键值结构（应是顶层清单字段）"]

    errors: list[str] = []

    if not (isinstance(raw.get("id"), str) and raw["id"].strip()):
        errors.append("solution.yaml 缺少非空的 id 字段")
    mv = raw.get("manifest_version")
    if mv is not None and mv != 3:
        errors.append(f"manifest_version 当前仅支持 3，你写的是 {mv!r}")
    layout = raw.get("layout_type")
    if layout is not None and layout not in ALLOWED_LAYOUT_TYPES:
        errors.append(
            f"layout_type 非法：{layout!r}（可选：{', '.join(sorted(ALLOWED_LAYOUT_TYPES))}）"
        )
    sol_type = raw.get("type")
    if sol_type is not None and sol_type not in SOLUTION_TYPES:
        errors.append(f"type 非法：{sol_type!r}（只能是 embedded 或 custom）")
    logo = raw.get("logo")
    if isinstance(logo, str) and logo.strip():
        lp = logo.strip().lstrip("/")
        if not lp.lower().endswith(_IMG_EXT):
            errors.append(f"logo 必须是图片文件（{'/'.join(_IMG_EXT)}），你写的是 {logo!r}")
        elif lp not in files:
            errors.append(f"logo 指向的文件 {logo!r} 不在包里")

    roles = raw.get("roles")
    if roles is not None and not isinstance(roles, list):
        errors.append("roles 应是角色 id 列表")
        roles = []
    roles = roles or []

    for rid_raw in roles:
        rid = str(rid_raw)
        role_yaml_path = f"roles/{rid}/role.yaml"
        if role_yaml_path not in files:
            errors.append(f"角色 {rid!r} 缺少 roles/{rid}/role.yaml")
            continue
        role = _load_yaml(files, role_yaml_path)
        if role is _INVALID:
            errors.append(f"角色 {rid!r} 的 role.yaml 不是合法的 YAML")
            continue
        if not isinstance(role, dict):
            errors.append(f"角色 {rid!r} 的 role.yaml 应是键值结构")
            continue
        tpl = files.get(f"roles/{rid}/AGENTS.md.j2") or files.get("AGENTS.md.j2")
        if tpl is not None:
            try:
                import jinja2
            except ImportError:
                jinja2 = None  # 没装 jinja2 就跳过模板编译检查，不误报
            if jinja2 is not None:
                try:
                    jinja2.Environment(loader=jinja2.BaseLoader()).from_string(
                        tpl.decode("utf-8", "replace")
                    )
                except Exception as exc:  # noqa: BLE001
                    errors.append(f"角色 {rid!r} 的 AGENTS.md.j2 模板编译失败：{exc}")
        for sk in role.get("local_skills") or []:
            if not _skill_exists(files, str(sk)):
                errors.append(
                    f"角色 {rid!r} 引用的本地技能 {sk!r} 找不到"
                    f"（应有 skills/{sk}/SKILL.md 或 skills/builtin/{sk}/SKILL.md）"
                )

    for path in sorted(files):
        if path != "SKILL.md" and not path.endswith("/SKILL.md"):
            continue
        sid = path[: -len("/SKILL.md")] or path
        text = files[path].decode("utf-8", "replace")
        m = _FRONTMATTER_RE.match(text)
        if not m:
            errors.append(f"技能 {sid} 的 SKILL.md 缺少 frontmatter（--- name/description ---）")
            continue
        try:
            fm = yaml.safe_load(m.group(1)) or {}
        except yaml.YAMLError:
            errors.append(f"技能 {sid} 的 SKILL.md frontmatter 不是合法 YAML")
            continue
        if not isinstance(fm, dict):
            errors.append(f"技能 {sid} 的 SKILL.md frontmatter 应是键值结构")
            continue
        for key in ("name", "description"):
            v = fm.get(key)
            if not (isinstance(v, str) and v.strip()):
                errors.append(f"技能 {sid} 的 SKILL.md frontmatter 缺少非空 {key}")

    meta = _load_yaml(files, "deploy/meta.yaml")
    if meta is _INVALID:
        errors.append("deploy/meta.yaml 不是合法的 YAML")
        meta = None
    elif meta is not None and not isinstance(meta, dict):
        errors.append("deploy/meta.yaml 应是键值结构")
        meta = None
    install_required = bool(isinstance(meta, dict) and meta.get("install_required"))
    effective = sol_type if sol_type in SOLUTION_TYPES else ("custom" if install_required else "embedded")
    if effective == "custom":
        if "deploy/meta.yaml" not in files:
            errors.append("type 为 custom（自定义，自带前端/服务）但缺少 deploy/meta.yaml，无法部署上线")
        elif not install_required:
            errors.append("custom 方案的 deploy/meta.yaml 需设 install_required: true 才能真正部署")
        elif isinstance(meta, dict):
            compose = str(meta.get("compose_file") or "docker-compose.yaml")
            if f"deploy/{compose}" not in files:
                errors.append(f"deploy/ 缺少编排文件 {compose}")
            elif _load_yaml(files, f"deploy/{compose}") is _INVALID:
                errors.append(f"deploy/{compose} 不是合法的 YAML")

    return errors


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


def validate_solution_dir(solution_dir: Path) -> list[str]:
    """对一个本地 solution 目录跑发布前校验（与 registry 同款）。"""
    if not solution_dir.is_dir():
        return [f"目录不存在：{solution_dir}"]
    return validate_solution_files(collect_solution_files(solution_dir))


def read_solution_id(solution_dir: Path) -> str | None:
    """读 ``solution.yaml`` 的 ``id``（用作默认发布名）。"""
    files = {"solution.yaml": (solution_dir / "solution.yaml").read_bytes()} if (
        solution_dir / "solution.yaml"
    ).is_file() else {}
    raw = _load_yaml(files, "solution.yaml")
    if isinstance(raw, dict):
        sid = raw.get("id")
        if isinstance(sid, str) and sid.strip():
            return sid.strip()
    return None


def pack_solution_archive(solution_dir: Path) -> bytes:
    """把 solution 目录打成 zip（顶层即 ``solution.yaml`` 所在层，剔敏感文件）。"""
    files = collect_solution_files(solution_dir)
    if "solution.yaml" not in files:
        raise SolutionPackError(f"{solution_dir} 下没有 solution.yaml，不是合法的 solution 目录")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for rel, data in files.items():
            zf.writestr(rel, data)
    buf.seek(0)
    return buf.getvalue()
