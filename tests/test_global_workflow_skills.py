from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import blade_agent.host.skills.builtin_source as builtin_source
from blade_agent.host._engine_helpers import prepare_builtin_skill_mount
from blade_agent.host.skills.builtin_source import (
    builtin_skills_root,
    generate_blade_cli_skill,
    iter_builtin_skill_dirs,
)
from blade_agent.host.skills.frontmatter import extract_skill_attrs_from_content


def test_global_workflow_skills_are_discoverable_and_concise() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}

    assert set(by_id) - {"blade-cli"} == {
        "develop-skill",
        "develop-solution",
        "mcp2cli",
        "资源调度入口",
    }

    assert builtin_skills_root() == Path("builtin-skills").resolve()

    for skill_id in ("develop-skill", "develop-solution", "mcp2cli", "资源调度入口"):
        path = by_id[skill_id] / "SKILL.md"
        content = path.read_text(encoding="utf-8")
        name, description, *_ = extract_skill_attrs_from_content(
            content, fallback_name=skill_id
        )

        assert name
        assert description
        assert "blade_builtin: true" in content.split("---", 2)[1]

    for skill_id in ("develop-skill", "develop-solution"):
        content = (by_id[skill_id] / "SKILL.md").read_text(encoding="utf-8")
        assert len(content.splitlines()) < 100


def test_browser_skill_follows_browser_mirror_config() -> None:
    disabled = {path.name for path in iter_builtin_skill_dirs()}
    enabled = {
        path.name
        for path in iter_builtin_skill_dirs(
            SimpleNamespace(sandbox_browser_mirror_enabled=True)
        )
    }

    assert "browser" not in disabled
    assert "browser" in enabled


def test_server_startup_generator_writes_blade_cli_into_builtin_tree(
    tmp_path: Path,
    monkeypatch,
) -> None:
    root = tmp_path / "builtin-skills"
    root.mkdir()
    blade = tmp_path / "blade"
    blade.write_text("binary", encoding="utf-8")
    calls = 0

    def run(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        return type(
            "Result",
            (),
            {
                "stdout": "---\nname: blade-cli\ndescription: CLI\n"
                "blade_builtin: true\n---\n# Blade CLI\n"
            },
        )()

    monkeypatch.setattr(builtin_source, "builtin_skills_root", lambda: root)
    monkeypatch.setattr(builtin_source.subprocess, "run", run)
    monkeypatch.setattr(builtin_source, "_generated_blade_cli_key", None)

    target = generate_blade_cli_skill(blade)
    assert target == root / "blade-cli" / "SKILL.md"
    assert "# Blade CLI" in target.read_text(encoding="utf-8")
    assert generate_blade_cli_skill(blade) == target
    assert calls == 1


def test_builtin_skills_are_materialized_once_under_workspace(tmp_path: Path) -> None:
    source = tmp_path / "source"
    first = source / "first"
    first.mkdir(parents=True)
    (first / "SKILL.md").write_text("first", encoding="utf-8")
    workspace = tmp_path / "workspace"

    mount = prepare_builtin_skill_mount(workspace, [first])
    assert (mount / "first" / "SKILL.md").read_text(encoding="utf-8") == "first"

    (source / "first" / "SKILL.md").write_text("updated", encoding="utf-8")
    second = source / "second"
    second.mkdir()
    (second / "SKILL.md").write_text("second", encoding="utf-8")
    prepare_builtin_skill_mount(workspace, [first, second])

    assert (mount / "first" / "SKILL.md").read_text(encoding="utf-8") == "updated"
    assert (mount / "second" / "SKILL.md").is_file()


def test_product_design_belongs_to_app_dev_solution() -> None:
    root = Path("host/src/blade_agent/host/solutions/builtin/app-dev")
    skill = root / "skills" / "product-design" / "SKILL.md"

    assert skill.is_file()
    assert "product-design" in (root / "roles/default/role.yaml").read_text(
        encoding="utf-8"
    )


def test_solution_development_skill_preserves_platform_prompt_boundary() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}
    content = (by_id["develop-solution"] / "SKILL.md").read_text(encoding="utf-8")

    assert "System Prompt 会始终保留" in content
    assert "不要重复" in content
    assert "blade --help" in content
