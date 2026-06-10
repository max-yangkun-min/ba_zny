from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.skills.registry import SkillMeta, SkillRegistry
from blade_agent.host.solutions import SolutionLoadError, compile_template
from blade_agent.host.solutions.model import Solution
from blade_agent.host.solutions.skill_sync import sync_solution_skills


class FakeSkillRegistry:
    def __init__(self, metas: dict[str, SkillMeta]) -> None:
        self._metas = metas

    def get(self, name: str) -> SkillMeta:
        try:
            return self._metas[name]
        except KeyError:
            raise KeyError(name) from None


def _solution(source_dir: Path, imported_skills: tuple[str, ...] = ()) -> Solution:
    return Solution(
        id="demo",
        name="Demo",
        version="0.1.0",
        layout_type="default",
        source_dir=source_dir,
        compiled_template=compile_template("hello", name="demo"),
        imported_skills=imported_skills,
    )


def test_sync_solution_skills_copies_private_and_imported_skills(tmp_path: Path) -> None:
    solution_dir = tmp_path / "solution"
    private_skill = solution_dir / "skills" / "private"
    private_skill.mkdir(parents=True)
    private_skill.joinpath("SKILL.md").write_text("# Private\n", encoding="utf-8")

    imported_skill = tmp_path / "registry" / "org" / "imported"
    imported_skill.mkdir(parents=True)
    imported_skill.joinpath("SKILL.md").write_text("# Imported\n", encoding="utf-8")
    registry = FakeSkillRegistry(
        {
            "org/imported": SkillMeta(
                skill_id="org/imported",
                dir_name="org/imported",
                source_dir=imported_skill,
            )
        }
    )
    workspace = tmp_path / "workspace"

    sync_solution_skills(
        workspace_root=workspace,
        solution=_solution(solution_dir, ("org/imported",)),
        skill_registry=registry,
    )

    target_root = workspace / ".agents" / "skills"
    assert target_root.joinpath("private", "SKILL.md").read_text(encoding="utf-8") == "# Private\n"
    assert target_root.joinpath("org", "imported", "SKILL.md").read_text(encoding="utf-8") == "# Imported\n"


def test_synced_solution_private_skill_is_discoverable(tmp_path: Path) -> None:
    solution_dir = tmp_path / "solution"
    private_skill = solution_dir / "skills" / "builtin" / "skill_editor_guide"
    private_skill.mkdir(parents=True)
    private_skill.joinpath("SKILL.md").write_text(
        "---\nname: skill editor guide\ndescription: guide\n---\nbody\n",
        encoding="utf-8",
    )
    workspace = tmp_path / "workspace"
    registry = SkillRegistry([], registry_url=None, download_cache_path=tmp_path / "cache")

    sync_solution_skills(
        workspace_root=workspace,
        solution=_solution(solution_dir),
        skill_registry=FakeSkillRegistry({}),
    )

    metas = registry.get_session_skills(workspace)

    assert [meta.skill_id for meta in metas] == ["builtin/skill_editor_guide"]
    assert metas[0].dir_name == "builtin/skill_editor_guide"


def test_sync_solution_skills_detects_private_import_collision(tmp_path: Path) -> None:
    solution_dir = tmp_path / "solution"
    private_skill = solution_dir / "skills" / "org" / "same"
    private_skill.mkdir(parents=True)
    private_skill.joinpath("SKILL.md").write_text("# Private\n", encoding="utf-8")

    imported_skill = tmp_path / "registry" / "org" / "same"
    imported_skill.mkdir(parents=True)
    imported_skill.joinpath("SKILL.md").write_text("# Imported\n", encoding="utf-8")
    registry = FakeSkillRegistry(
        {
            "org/same": SkillMeta(
                skill_id="org/same",
                dir_name="org/same",
                source_dir=imported_skill,
            )
        }
    )

    with pytest.raises(SolutionLoadError, match="same"):
        sync_solution_skills(
            workspace_root=tmp_path / "workspace",
            solution=_solution(solution_dir, ("org/same",)),
            skill_registry=registry,
        )


def test_sync_solution_skills_rejects_missing_import(tmp_path: Path) -> None:
    with pytest.raises(SolutionLoadError, match="missing"):
        sync_solution_skills(
            workspace_root=tmp_path / "workspace",
            solution=_solution(tmp_path / "solution", ("org/missing",)),
            skill_registry=FakeSkillRegistry({}),
        )
