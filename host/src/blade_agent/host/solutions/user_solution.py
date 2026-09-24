"""Lenient loader for user-edited ``solution_name/`` directories.

Strict registry loader (``SolutionRegistry._load_solution``) requires the
directory name to match the manifest id (``solution_dir.name == manifest.id``).
The user-facing layout produced by ``solution_generate`` puts
``solution.yaml`` directly under ``solution_name/``, with id such as
``my-solution`` — so strict loading fails and falls back to this lenient path.

Used by the Solution editor preview and session-local Solution fallback.

The behaviour is: trust whatever the user wrote, build the Solution dataclass
directly without re-validating skill references, manifest layout, or directory
conventions. Built-in solutions still go through strict loading.
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import yaml

from .manifest import fallback_removed_layout_type
from .model import MAX_PREFILL_SKILLS, BizRole, Solution
from .prompt_renderer import compile_template
from .registry import validate_prefill_skills

logger = logging.getLogger(__name__)


def load_user_solution_lenient(
    solution_dir: Path, *, validate_prefills: bool = False
) -> Solution | None:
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
    if raw.get("manifest_version") != 3:
        logger.warning("user-solution: %s must use manifest_version 3", manifest_path)
        return None

    solution_id = str(raw.get("id") or solution_dir.name or "user-solution")
    solution_name = str(raw.get("name") or solution_id)
    solution_version = str(raw.get("version") or "0.1.0")
    layout_type = fallback_removed_layout_type(str(raw.get("layout_type") or "default"), manifest_path)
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
    imported_skills = _lenient_string_tuple(raw.get("imported_skills"))
    skill_tools_enabled = bool(raw.get("skill_tools_enabled", True))
    discoverable = bool(raw.get("discoverable", True))
    data = raw.get("data") if isinstance(raw.get("data"), dict) else None

    # 顶层 AGENTS.md.j2 兜底（用户可能没建 role）
    top_prompt_path = solution_dir / "AGENTS.md.j2"
    # 跟 role prompt 同主题:跳过 symlink,防止用户塞 solution_name/AGENTS.md.j2
    # -> /workspace/.../.env 把 host 敏感文件读成 prompt 走 LLM。
    # 同时校验解析后路径在 solution_dir 内(防止 mounted bind 等边缘场景)。
    top_prompt_source = ""
    if top_prompt_path.is_file() and not top_prompt_path.is_symlink():
        try:
            top_prompt_path.resolve(strict=True).relative_to(solution_dir.resolve())
        except (OSError, ValueError):
            top_prompt_source = ""
        else:
            try:
                top_prompt_source = top_prompt_path.read_text(encoding="utf-8")
            except OSError:
                top_prompt_source = ""

    # 角色
    role_manifests = raw.get("roles") or []
    if not isinstance(role_manifests, (list, tuple)):
        role_manifests = []
    roles: list[BizRole] = []
    for role_manifest in role_manifests:
        if isinstance(role_manifest, str):
            role_id = role_manifest.strip()
            role_dict: dict[str, Any] = {}
            # v3 默认布局:roles/<id>/role.yaml 由 solution_generate_guide 生成,
            # 字符串列表写法时也要把 role.yaml 读出来,否则 role 级别的
            # name/description/initial_message/local_skills 等配置全丢。
            # 注意:跳过 symlink 的 role.yaml 防止恶意把 server 端任意文件
            # 读成 role 配置(跟 prompt symlink 防护同主题)。
            role_yaml_path = solution_dir / "roles" / role_id / "role.yaml"
            if role_yaml_path.is_file() and not role_yaml_path.is_symlink():
                try:
                    role_yaml_raw = yaml.safe_load(
                        role_yaml_path.read_text(encoding="utf-8")
                    )
                    if isinstance(role_yaml_raw, dict):
                        role_dict = role_yaml_raw
                        role_id = (
                            str(role_yaml_raw.get("id") or role_id).strip() or role_id
                        )
                except Exception:
                    # 解析失败不阻塞 lenient load,跟主 manifest 的策略一致
                    pass
        else:
            continue
        if not role_id:
            continue
        # 拒绝路径穿越和绝对路径：role_id 不能含 ".." 或 "/"
        role_path = Path(role_id)
        if role_path.is_absolute() or ".." in role_path.parts:
            continue
        setup_dir = (solution_dir / "roles" / role_id).resolve()
        prompt_path = setup_dir / "AGENTS.md.j2"
        # 拒绝 symlink 路径:draft 用户塞个 AGENTS.md.j2 -> /workspace/.env
        # 这种,is_file() 会跟随,把 host 敏感文件读进 compiled prompt 走 chat。
        # 跟 _solution_graph / _build_solution_zip_bytes 的 symlink 防护同主题。
        if prompt_path.is_file() and not prompt_path.is_symlink():
            try:
                prompt_path.resolve(strict=True).relative_to(solution_dir.resolve())
            except (OSError, ValueError):
                prompt_source = ""
            else:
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
                    fallback_removed_layout_type(role_dict["layout_type"], manifest_path)
                    if isinstance(role_dict.get("layout_type"), str)
                    else None
                ),
                initial_mode=(
                    role_dict.get("initial_mode")
                    if isinstance(role_dict.get("initial_mode"), str)
                    else None
                ),
                initial_message=role_initial_message,
                local_skills=_lenient_string_tuple(role_dict.get("local_skills")),
                imported_skills=_lenient_string_tuple(role_dict.get("imported_skills")),
                prefill_skills=_lenient_string_tuple(role_dict.get("prefill_skills"))[
                    :MAX_PREFILL_SKILLS
                ],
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

    if validate_prefills:
        validate_prefill_skills(imported_skills, tuple(roles))

    return Solution(
        manifest_id=solution_id,
        name=solution_name,
        version=solution_version,
        layout_type=layout_type,
        description=description,
        initial_mode=initial_mode,
        initial_message=initial_message,
        imported_skills=imported_skills,
        skill_tools_enabled=skill_tools_enabled,
        discoverable=discoverable,
        roles=tuple(roles),
        data=data,
        source_dir=solution_dir.resolve(),
        compiled_template=compile_template(top_prompt_source, name=str(top_prompt_path)),
    )


def _lenient_string_tuple(value: object) -> tuple[str, ...]:
    if not isinstance(value, (list, tuple)):
        return ()
    return tuple(
        dict.fromkeys(item.strip() for item in value if isinstance(item, str) and item.strip())
    )
