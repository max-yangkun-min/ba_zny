from __future__ import annotations
from pathlib import Path

import pytest

from blade_agent.host.solutions import SolutionLoadError, SolutionNotFound, SolutionRegistry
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
                "manifest_version: 3",
                "version: 0.1.0",
                "layout_type: default",
                *([] if "roles:" in manifest_extra else ["roles:", "  - default"]),
                manifest_extra,
            ]
        ),
        encoding="utf-8",
    )
    if "roles:" not in manifest_extra:
        role_dir = solution_dir / "roles" / "default"
        role_dir.mkdir(parents=True)
        role_dir.joinpath("role.yaml").write_text(
            "id: default\nname: Default\nversion: 0.1.0\n",
            encoding="utf-8",
        )
        if prompt is not None:
            role_dir.joinpath("AGENTS.md.j2").write_text(prompt, encoding="utf-8")
    return solution_dir


def test_scan_builtin_registers_skill_editor_without_default() -> None:
    registry = SolutionRegistry.scan_builtin(skill_registry=FakeSkillRegistry())

    solution_ids = {solution.id for solution in registry.list_all()}
    assert "skill_editor" in solution_ids
    assert "app-dev" in solution_ids
    assert "general_chat" in solution_ids
    with pytest.raises(SolutionNotFound):
        registry.get("default")
    assert registry.get("skill_editor").layout_type == "skill-editor"
    assert registry.get("skill_editor").initial_message == "请开始引导我创建一个 skill。"
    assert registry.get("general_chat").discoverable is False
    assert registry.get("general_chat").skill_tools_enabled is True
    assert registry.list_invalid() == {}


def test_required_builtin_solution_cannot_be_overridden_by_extra_root(tmp_path: Path) -> None:
    _write_solution(tmp_path, "general_chat", prompt="overridden")

    registry = SolutionRegistry.scan_builtin(
        skill_registry=FakeSkillRegistry(),
        extra_roots=(tmp_path,),
    )

    solution = registry.get("general_chat")
    assert "builtin/general_chat" in solution.source_dir.as_posix()


def test_missing_required_builtin_solution_fails_startup(monkeypatch) -> None:
    monkeypatch.setattr(SolutionRegistry, "scan", lambda *args, **kwargs: None)

    with pytest.raises(SolutionLoadError, match="required builtin solution 'general_chat'"):
        SolutionRegistry.scan_builtin(skill_registry=FakeSkillRegistry())


def test_builtin_app_dev_templates_are_real_solution_assets() -> None:
    app_dev = SolutionRegistry.scan_builtin(skill_registry=FakeSkillRegistry()).get("app-dev")
    templates = app_dev.source_dir / "_templates"

    assert (templates / "react-fastapi").is_dir()
    assert (templates / "agent-native-app").is_dir()
    assert not templates.is_symlink()
    assert not any(path.is_symlink() for path in templates.rglob("*"))



def test_builtin_skill_editor_prompt_guides_skill_creation() -> None:
    solution = SolutionRegistry.scan_builtin(skill_registry=FakeSkillRegistry()).get("skill_editor")

    prompt = render(
        solution.compiled_template,
        SolutionRenderContext(
            workspace_dir="/root/智能助手工作空间/sess-1",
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
    assert "blade skill use" in prompt
    assert "skill_editor_guide" in prompt
    assert "skill_data/SKILL.md" in prompt
    assert "`SKILL.md` 必须严格遵循格式规范" in prompt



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
        SolutionRenderContext(
            workspace_dir="/root/智能助手工作空间/test-session",
            current_date="2026-05-06",
        ),
    )
    assert prompt == ""


def test_imported_skills_must_exist(tmp_path: Path) -> None:
    _write_solution(tmp_path, "broken", manifest_extra="imported_skills:\n  - org/missing")
    registry = SolutionRegistry()

    registry.scan(tmp_path, skill_registry=FakeSkillRegistry())

    assert "org/missing" in registry.list_invalid()["broken"]
