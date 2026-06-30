"""Lenient loader for user-edited ``solution_name/`` directories.

Strict registry loader (``SolutionRegistry._load_solution``) requires the
directory name to match the manifest id (``solution_dir.name == manifest.id``).
The user-facing layout produced by ``solution_generate`` puts
``solution.yaml`` directly under ``solution_name/``, with id such as
``my-solution`` — so strict loading fails and falls back to this lenient path.

Used by:
- ``server/routes/skill_data.py::_load_user_solution_lenient`` (legacy)
- ``host/solutions/registry.py::get_or_load_from_session`` (chat fallback)

The behaviour is: trust whatever the user wrote, build the Solution dataclass
directly without re-validating skill references, manifest layout, or directory
conventions. Built-in solutions still go through strict loading.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import yaml

from .model import BizRole, Solution
from .prompt_renderer import compile_template

logger = logging.getLogger(__name__)


def load_user_solution_lenient(solution_dir: Path) -> Solution | None:
    """不校验的 solution 加载：直接读 manifest + 各 role 的 AGENTS.md.j2。

    只用于编辑中的用户 solution;builtin 仍走 ``SolutionRegistry._load_solution``
    的严格路径。失败(目录不存在 / yaml 解析失败 / 不是 dict)返回 None。
    """
    manifest_path = solution_dir / "solution.yaml"
    if not manifest_path.is_file():
        return None
    try:
        raw = yaml.safe_load(manifest_path.read_text(encoding="utf-8")) or {}
    except Exception as exc:
        logger.warning(
            "user-solution: failed to parse %s: %s", manifest_path, exc
        )
        return None
    if not isinstance(raw, dict):
        return None

    solution_id = str(raw.get("id") or solution_dir.name or "user-solution")
    solution_name = str(raw.get("name") or solution_id)
    solution_version = str(raw.get("version") or "0.1.0")
    layout_type = str(raw.get("layout_type") or "default")
    description = str(raw.get("description") or "")
    initial_mode = (
        raw.get("initial_mode") if isinstance(raw.get("initial_mode"), str) else None
    )
    # initial_message: 用户在 solution.yaml 写什么就是什么,绝不自动塞。
    initial_message = (
        raw.get("initial_message")
        if isinstance(raw.get("initial_message"), str)
        else None
    )
    imported_skills = tuple(raw.get("imported_skills") or ())
    skill_tools_enabled = bool(raw.get("skill_tools_enabled", True))
    data = raw.get("data") if isinstance(raw.get("data"), dict) else None

    # 顶层 AGENTS.md.j2 兜底（用户可能没建 role）
    top_prompt_path = solution_dir / "AGENTS.md.j2"
    top_prompt_source = (
        top_prompt_path.read_text(encoding="utf-8")
        if top_prompt_path.is_file()
        else ""
    )

    # 角色
    role_manifests = raw.get("roles") or []
    if not isinstance(role_manifests, (list, tuple)):
        role_manifests = []
    roles: list[BizRole] = []
    for role_manifest in role_manifests:
        # 兼容两种写法：roles: [default, foo] 或 roles: [{id: default, ...}, ...]
        if isinstance(role_manifest, str):
            role_id = role_manifest.strip()
            role_dict: dict[str, Any] = {}
        elif isinstance(role_manifest, dict):
            role_id = str(role_manifest.get("id") or "").strip()
            role_dict = role_manifest
        else:
            continue
        if not role_id:
            continue
        setup_dir = (solution_dir / "roles" / role_id).resolve()
        prompt_path = setup_dir / "AGENTS.md.j2"
        if prompt_path.is_file():
            prompt_source = prompt_path.read_text(encoding="utf-8")
        elif top_prompt_source:
            prompt_source = top_prompt_source
        else:
            prompt_source = ""
        role_initial_message = (
            role_dict.get("initial_message")
            if isinstance(role_dict.get("initial_message"), str)
            else initial_message
        )
        roles.append(
            BizRole(
                id=role_id,
                name=str(role_dict.get("name") or role_id),
                version=str(role_dict.get("version") or ""),
                description=str(role_dict.get("description") or ""),
                layout_type=(
                    role_dict.get("layout_type")
                    if isinstance(role_dict.get("layout_type"), str)
                    else None
                ),
                initial_mode=(
                    role_dict.get("initial_mode")
                    if isinstance(role_dict.get("initial_mode"), str)
                    else None
                ),
                initial_message=role_initial_message,
                local_skills=tuple(role_dict.get("local_skills") or ()),
                imported_skills=tuple(role_dict.get("imported_skills") or ()),
                private_skills_enabled=bool(
                    role_dict.get("private_skills_enabled", True)
                ),
                setup_dir=setup_dir,
                compiled_template=compile_template(
                    prompt_source,
                    name=str(prompt_path if prompt_path.is_file() else top_prompt_path),
                ),
            )
        )

    if not roles:
        # 完全没有 roles 条目 / 解析失败，给一个 default 兜底让测试会话至少能跑
        prompt_source = top_prompt_source or (
            f"# {solution_name}\n\n当前 Solution 还未填写角色 system prompt。"
            f"请用户在编辑会话中为该 Solution 编辑 roles 目录下的 AGENTS.md.j2 后重新测试。"
        )
        roles.append(
            BizRole(
                id="default",
                name="默认角色",
                setup_dir=solution_dir.resolve(),
                compiled_template=compile_template(
                    prompt_source,
                    name=str(top_prompt_path if top_prompt_source else "user-solution-default"),
                ),
            )
        )

    return Solution(
        id=solution_id,
        name=solution_name,
        version=solution_version,
        layout_type=layout_type,
        description=description,
        initial_mode=initial_mode,
        initial_message=initial_message,
        imported_skills=imported_skills,
        skill_tools_enabled=skill_tools_enabled,
        roles=tuple(roles),
        data=data,
        source_dir=solution_dir.resolve(),
        compiled_template=compile_template(top_prompt_source, name=str(top_prompt_path)),
    )
