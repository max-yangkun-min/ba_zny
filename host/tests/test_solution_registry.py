from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.solutions import SolutionNotFound, SolutionRegistry
from blade_agent.host.solutions.prompt_renderer import SolutionRenderContext, render


class FakeSkillRegistry:
    def __init__(self, names: set[str] | None = None) -> None:
        self._names = names or set()

    def has(self, name: str) -> bool:
        return name in self._names


def _write_solution(
    root: Path,
    solution_id: str,
    *,
    manifest_extra: str = "",
    prompt: str | None = "hello {{ solution.id }}",
) -> Path:
    solution_dir = root / solution_id
    solution_dir.mkdir(parents=True)
    solution_dir.joinpath("solution.yaml").write_text(
        "\n".join(
            [
                f"id: {solution_id}",
                f"name: {solution_id}",
                "version: 0.1.0",
                "layout_type: default",
                manifest_extra,
            ]
        ),
        encoding="utf-8",
    )
    if prompt is not None:
        solution_dir.joinpath("AGENTS.md.j2").write_text(prompt, encoding="utf-8")
    return solution_dir


def test_scan_builtin_registers_skill_editor_without_default() -> None:
    registry = SolutionRegistry.scan_builtin(skill_registry=FakeSkillRegistry())

    solution_ids = {solution.id for solution in registry.list_all()}
    assert "skill_editor" in solution_ids
    with pytest.raises(SolutionNotFound):
        registry.get("default")
    assert registry.get("skill_editor").layout_type == "skill-editor"
    assert registry.get("skill_editor").initial_message == "请开始引导我创建一个 skill。"
    assert registry.list_invalid() == {}


def test_builtin_skill_editor_prompt_guides_skill_creation() -> None:
    solution = SolutionRegistry.scan_builtin(skill_registry=FakeSkillRegistry()).get("skill_editor")

    prompt = render(
        solution.compiled_template,
        SolutionRenderContext(
            workspace_dir="/workspace",
            current_date="2026-05-06",
            session_id="sess-1",
            solution_id=solution.id,
            solution_name=solution.name,
            solution_version=solution.version,
            mode_id="executing",
            mode_name="执行",
        ),
    )

    assert "技能编辑助手" in prompt
    assert "GetSkillContent" in prompt
    assert "builtin/skill_editor_guide" in prompt
    assert "skill_data/SKILL.md" in prompt
    assert "`SKILL.md` 必须严格遵循格式规范" in prompt


def test_manifest_v2_roles_use_convention_based_setup_dirs(tmp_path: Path) -> None:
    solution_dir = _write_solution(
        tmp_path,
        "product_dev",
        manifest_extra=(
            "manifest_version: 2\n"
            "roles:\n"
            "  - id: frontend\n"
            "    name: 前端开发\n"
            "  - id: uiue\n"
            "    name: UI/UE"
        ),
    )
    for role_id in ("frontend", "uiue"):
        role_dir = solution_dir / "roles" / role_id
        role_dir.mkdir(parents=True)
        role_dir.joinpath("AGENTS.md.j2").write_text(f"role {role_id}", encoding="utf-8")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    solution = registry.get("product_dev")
    assert [role.id for role in solution.roles] == ["frontend", "uiue"]
    assert solution.role("frontend").setup_dir == solution_dir.joinpath("roles/frontend").resolve()


def test_manifest_rejects_role_path(tmp_path: Path) -> None:
    _write_solution(
        tmp_path,
        "broken",
        manifest_extra=(
            "manifest_version: 2\n"
            "roles:\n"
            "  - id: frontend\n"
            "    name: 前端开发\n"
            "    path: roles/frontend"
        ),
    )
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert "must not use path" in registry.list_invalid()["broken"]


def test_legacy_manifest_gets_default_role(tmp_path: Path) -> None:
    solution_dir = _write_solution(tmp_path, "legacy")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    role = registry.get("legacy").role(None)
    assert role.id == "default"
    assert role.setup_dir == solution_dir.resolve()


def test_missing_manifest_reports_path_and_filename(tmp_path: Path) -> None:
    solution_dir = tmp_path / "broken"
    solution_dir.mkdir()
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert "broken" in registry.list_invalid()
    assert "solution.yaml" in registry.list_invalid()["broken"]


def test_manifest_must_not_inline_system_prompt(tmp_path: Path) -> None:
    _write_solution(tmp_path, "broken", manifest_extra="system_prompt: no")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert "system_prompt" in registry.list_invalid()["broken"]
    with pytest.raises(SolutionNotFound):
        registry.get("broken")


def test_solution_compile_failure_is_recorded_as_invalid(tmp_path: Path) -> None:
    _write_solution(tmp_path, "default", prompt="{% if")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert "default" in registry.list_invalid()


def test_non_default_failure_is_recorded_as_invalid(tmp_path: Path) -> None:
    _write_solution(tmp_path, "broken", prompt="{% if")
    _write_solution(tmp_path, "custom")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert registry.get("custom").id == "custom"
    assert "broken" in registry.list_invalid()


def test_agents_prompt_file_is_optional(tmp_path: Path) -> None:
    _write_solution(tmp_path, "default", prompt=None)
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    solution = registry.get("default")
    prompt = render(
        solution.compiled_template,
        SolutionRenderContext(workspace_dir="/workspace", current_date="2026-05-06"),
    )
    assert prompt == ""


def test_imported_skills_must_exist(tmp_path: Path) -> None:
    _write_solution(tmp_path, "broken", manifest_extra="imported_skills:\n  - org/missing")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert "org/missing" in registry.list_invalid()["broken"]


def test_private_and_imported_skill_path_conflict_is_invalid(tmp_path: Path) -> None:
    solution_dir = _write_solution(
        tmp_path,
        "broken",
        manifest_extra="imported_skills:\n  - org/conflict",
    )
    private_skill = solution_dir / "skills" / "org" / "conflict"
    private_skill.mkdir(parents=True)
    private_skill.joinpath("SKILL.md").write_text("# Conflict\n", encoding="utf-8")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry({"org/conflict"}))

    assert "conflict" in registry.list_invalid()["broken"]
