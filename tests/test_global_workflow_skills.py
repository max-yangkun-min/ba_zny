from __future__ import annotations

from pathlib import Path

from blade_agent.host._engine_helpers import prepare_builtin_skill_mount
from blade_agent.host.skills.builtin_source import (
    builtin_skills_root,
    iter_builtin_skill_dirs,
)
from blade_agent.host.skills.frontmatter import extract_skill_attrs_from_content


def test_global_workflow_skills_are_discoverable_and_concise() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}

    assert set(by_id) == {
        "sandbox-browser",
        "user-browser",
        "connect-blade-agent-frontend",
        "develop-skill",
        "develop-solution",
        "frontend-design",
        "gis-map-dev",
        "mcp2cli",
        "资源调度入口",
    }

    assert builtin_skills_root() == Path("builtin/skills").resolve()

    for skill_id in (
        "sandbox-browser",
        "user-browser",
        "connect-blade-agent-frontend",
        "develop-skill",
        "develop-solution",
        "frontend-design",
        "gis-map-dev",
        "mcp2cli",
        "资源调度入口",
    ):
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


def test_browser_skill_reference_points_to_discoverable_skill() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}
    browser = Path("builtin/skills/sandbox-browser/SKILL.md").read_text(encoding="utf-8")

    assert "user-browser skill" in browser
    assert "user-browser" in by_id


def test_gis_skill_always_hides_leaflet_attribution() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}
    content = (by_id["gis-map-dev"] / "SKILL.md").read_text(encoding="utf-8")

    assert "attributionControl: false" in content
    assert ".leaflet-control-attribution" in content
    assert "只要选择 Leaflet" in content
    assert "无论使用什么图源" in content
    assert "误称" not in content


def test_gis_skill_prefers_public_tile_and_limits_legacy_inference() -> None:
    by_id = {path.name: path for path in iter_builtin_skill_dirs()}
    content = (by_id["gis-map-dev"] / "SKILL.md").read_text(encoding="utf-8")

    assert "<platform-services>" in content
    assert "公开 `tile`" in content
    assert "当前请求是 HTTP" in content
    assert "当前请求是 HTTPS" in content
    assert "mixed-content" in content
    assert "${TILE_BASE%/}/tile/arcgis/3/3/6" in content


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
