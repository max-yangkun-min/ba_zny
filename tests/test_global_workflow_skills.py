from __future__ import annotations

from blade_agent.host.skills.builtin_source import iter_builtin_skill_dirs
from blade_agent.host.skills.frontmatter import extract_skill_attrs_from_content


def test_global_workflow_skills_are_discoverable_and_concise() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}

    for skill_id in ("product-design", "develop-skill", "develop-solution"):
        path = by_id[skill_id] / "SKILL.md"
        content = path.read_text(encoding="utf-8")
        name, description, *_ = extract_skill_attrs_from_content(
            content, fallback_name=skill_id
        )

        assert name
        assert description
        assert "blade_builtin: true" in content.split("---", 2)[1]
        assert len(content.splitlines()) < 100


def test_solution_development_skill_preserves_platform_prompt_boundary() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}
    content = (by_id["develop-solution"] / "SKILL.md").read_text(encoding="utf-8")

    assert "System Prompt 会始终保留" in content
    assert "不要重复" in content
    assert "blade --help" in content
