from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from blade_agent.host.solutions import (
    SolutionLoadError,
    SolutionRegistry,
    load_manifest,
    remove_session_managed_skills,
    materialize_solution_skills,
    validate_session_solution_skills,
)
from blade_agent.host.solutions.manifest import load_role_manifest
from blade_agent.host.solutions.user_solution import load_user_solution_lenient


@pytest.mark.skipif(sys.platform == "win32", reason="requires directory symlinks")
def test_remove_session_managed_skills_rejects_symlinked_parent(
    tmp_path: Path,
) -> None:
    skill_root = tmp_path / "skills"
    external = tmp_path / "external"
    external_skill = external / "guide"
    external_skill.mkdir(parents=True)
    (external_skill / "SKILL.md").write_text("# external", encoding="utf-8")
    skill_root.mkdir()
    (skill_root / "builtin").symlink_to(external, target_is_directory=True)

    with pytest.raises(SolutionLoadError, match="符号链接上级目录"):
        remove_session_managed_skills(skill_root, {"builtin/guide"})

    assert (external_skill / "SKILL.md").is_file()


@pytest.mark.parametrize(
    "managed_path",
    [
        pytest.param(r"builtin\guide", id="backslash"),
        pytest.param(r"\rooted", id="windows-rooted"),
        pytest.param(r"C:\outside", id="windows-absolute"),
        pytest.param("C:/outside", id="windows-forward-slash-drive"),
        pytest.param("C:outside", id="windows-drive-relative"),
    ],
)
def test_remove_session_managed_skills_rejects_windows_path_forms(
    tmp_path: Path,
    managed_path: str,
) -> None:
    skill_root = tmp_path / "skills"
    skill_root.mkdir()
    sentinel = skill_root / "keep"
    sentinel.mkdir(parents=True)
    (sentinel / "SKILL.md").write_text("# keep", encoding="utf-8")

    with pytest.raises(SolutionLoadError, match="技能路径不合法"):
        remove_session_managed_skills(skill_root, {managed_path})

    assert (sentinel / "SKILL.md").is_file()


def _write_manifest(solution_dir: Path, extra: str = "") -> None:
    solution_dir.mkdir(parents=True)
    role_dir = solution_dir / "roles" / "default"
    role_dir.mkdir(parents=True)
    role_dir.joinpath("role.yaml").write_text(
        "id: default\nname: Default\nversion: 0.1.0\n",
        encoding="utf-8",
    )
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: demo",
                "name: 演示方案",
                *([] if "manifest_version:" in extra else ["manifest_version: 3"]),
                "version: 0.1.0",
                "layout_type: default",
                *([] if "roles:" in extra else ["roles:", "  - default"]),
                extra,
            ]
        ),
        encoding="utf-8",
    )


def test_solution_manifest_enables_skill_tools_by_default(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir)

    manifest = load_manifest(solution_dir)

    assert manifest.skill_tools_enabled is True


def test_solution_manifest_can_disable_skill_tools(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, "skill_tools_enabled: false")

    manifest = load_manifest(solution_dir)

    assert manifest.skill_tools_enabled is False


def test_solution_manifest_is_discoverable_by_default(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir)

    assert load_manifest(solution_dir).discoverable is True


def test_solution_manifest_can_be_hidden_from_discovery(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, "discoverable: false")

    assert load_manifest(solution_dir).discoverable is False


def test_solution_manifest_loads_preview(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(
        solution_dir,
        "\n".join(
            [
                "preview:",
                "  url: https://example.com/app",
                "  title: 业务看板",
            ]
        ),
    )

    manifest = load_manifest(solution_dir)

    assert manifest.preview == {"url": "https://example.com/app", "title": "业务看板"}


@pytest.mark.parametrize("removed", ["blade-coa", "chat-preview", "chat-only"])
def test_removed_layout_falls_back_to_default_with_warning(
    tmp_path: Path, removed: str, caplog: pytest.LogCaptureFixture
) -> None:
    # 已下线的布局不能让已有 Solution 打不开：Solution 与角色两级都回落 default 并记警告。
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, f"layout_type: {removed}")
    role_yaml = solution_dir / "roles" / "default" / "role.yaml"
    role_yaml.write_text(
        f"id: default\nname: Default\nversion: 0.1.0\nlayout_type: {removed}\n",
        encoding="utf-8",
    )

    with caplog.at_level("WARNING", logger="blade_agent.host.solutions.manifest"):
        manifest = load_manifest(solution_dir)
        role = load_role_manifest(solution_dir / "roles" / "default")

    assert manifest.layout_type == "default"
    assert role.layout_type == "default"
    assert sum(removed in record.getMessage() for record in caplog.records) == 2

    # 宽松读取（用户 Solution）走同一个回落
    lenient = load_user_solution_lenient(solution_dir)
    assert lenient is not None
    assert lenient.layout_type == "default"
    assert all(role.layout_type in (None, "default") for role in lenient.roles)


def test_solution_manifest_rejects_non_boolean_skill_tools_enabled(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, "skill_tools_enabled: disabled")

    with pytest.raises(SolutionLoadError, match="skill_tools_enabled 必须是布尔值"):
        load_manifest(solution_dir)


def test_solution_manifest_v3_requires_role_refs(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, "\n".join(["manifest_version: 3", "roles: []"]))

    with pytest.raises(SolutionLoadError, match="必须填写 roles"):
        load_manifest(solution_dir)


def test_solution_registry_loads_v3_role_yaml_and_local_skills(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    (solution_dir / "roles" / "writer").mkdir(parents=True)
    (solution_dir / "skills" / "draft").mkdir(parents=True)
    (solution_dir / "skills" / "draft" / "SKILL.md").write_text(
        "---\nname: draft\ndescription: 写草稿\n---\n",
        encoding="utf-8",
    )
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: demo",
                "name: 演示方案",
                "manifest_version: 3",
                "version: 0.1.0",
                "layout_type: default",
                "roles:",
                "  - writer",
            ]
        ),
        encoding="utf-8",
    )
    (solution_dir / "roles" / "writer" / "role.yaml").write_text(
        "\n".join(
            [
                "id: writer",
                "name: 写作者",
                "version: 0.2.0",
                "description: 负责写作",
                "layout_type: skill-editor",
                "initial_mode: planning",
                "initial_message: 请开始写作。",
                "preview:",
                "  url: /writer-preview",
                "  title: 写作预览",
                "local_skills:",
                "  - draft",
                "imported_skills: []",
                "prefill_skills:",
                "  - draft",
                "  - draft",
            ]
        ),
        encoding="utf-8",
    )

    registry = SolutionRegistry()
    registry.scan(tmp_path, skill_registry=None)

    solution = registry.get("demo")
    role = solution.role("writer")
    assert role.version == "0.2.0"
    assert role.layout_type == "skill-editor"
    assert role.initial_mode == "planning"
    assert role.initial_message == "请开始写作。"
    assert role.preview == {"url": "/writer-preview", "title": "写作预览"}
    assert role.local_skills == ("draft",)
    assert role.prefill_skills == ("draft",)
    assert solution.effective_layout_type("writer") == "skill-editor"
    assert solution.effective_preview("writer") == {"url": "/writer-preview", "title": "写作预览"}


def test_solution_rejects_prefill_skill_not_visible_to_role(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, "\n".join(["manifest_version: 3", "roles:", "  - writer"]))
    role_dir = solution_dir / "roles" / "writer"
    role_dir.mkdir(parents=True)
    (role_dir / "role.yaml").write_text(
        "\n".join(
            [
                "id: writer",
                "name: 写作者",
                "version: 0.1.0",
                "local_skills: []",
                "imported_skills: []",
                "prefill_skills:",
                "  - hidden",
            ]
        ),
        encoding="utf-8",
    )

    registry = SolutionRegistry()
    registry.scan(tmp_path, skill_registry=None)

    assert "demo" not in registry
    assert "该角色不可见" in registry.list_invalid()["demo"]


def test_lenient_solution_ignores_malformed_prefill_items(tmp_path: Path) -> None:
    solution_dir = tmp_path / "friendly-name"
    _write_manifest(solution_dir, "")
    role_path = solution_dir / "roles" / "default" / "role.yaml"
    role_path.write_text(
        "\n".join(
            [
                "id: default",
                "name: Default",
                "version: 0.1.0",
                "prefill_skills:",
                "  - valid",
                "  - [nested]",
                "  - valid",
            ]
        ),
        encoding="utf-8",
    )

    solution = load_user_solution_lenient(solution_dir)

    assert solution is not None
    assert solution.role("default").prefill_skills == ("valid",)


def test_lenient_solution_can_validate_prefill_visibility(tmp_path: Path) -> None:
    solution_dir = tmp_path / "friendly-name"
    _write_manifest(solution_dir, "")
    role_path = solution_dir / "roles" / "default" / "role.yaml"
    role_path.write_text(
        "id: default\nname: Default\nversion: 0.1.0\n"
        "prefill_skills:\n  - missing\n",
        encoding="utf-8",
    )

    with pytest.raises(SolutionLoadError, match="该角色不可见"):
        load_user_solution_lenient(solution_dir, validate_prefills=True)


def test_solution_rejects_too_many_prefill_skills(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir)
    role_path = solution_dir / "roles" / "default" / "role.yaml"
    role_path.write_text(
        "id: default\nname: Default\nversion: 0.1.0\nprefill_skills:\n"
        + "\n".join(f"  - skill-{index}" for index in range(17)),
        encoding="utf-8",
    )

    with pytest.raises(SolutionLoadError, match="最多包含 16 个技能"):
        load_role_manifest(solution_dir / "roles" / "default")


def test_solution_skill_sync_only_copies_role_declared_local_skills(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    (solution_dir / "roles" / "writer").mkdir(parents=True)
    for skill_id in ("draft", "review"):
        skill_dir = solution_dir / "skills" / skill_id
        skill_dir.mkdir(parents=True)
        (skill_dir / "SKILL.md").write_text(
            f"---\nname: {skill_id}\ndescription: {skill_id}\n---\n",
            encoding="utf-8",
        )
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: demo",
                "name: 演示方案",
                "manifest_version: 3",
                "version: 0.1.0",
                "layout_type: default",
                "roles:",
                "  - writer",
            ]
        ),
        encoding="utf-8",
    )
    (solution_dir / "roles" / "writer" / "role.yaml").write_text(
        "\n".join(
            [
                "id: writer",
                "name: 写作者",
                "version: 0.1.0",
                "local_skills:",
                "  - draft",
                "imported_skills: []",
            ]
        ),
        encoding="utf-8",
    )

    registry = SolutionRegistry()
    registry.scan(tmp_path, skill_registry=None)
    solution = registry.get("demo")
    workspace_root = tmp_path / "session"

    materialize_solution_skills(
        target_root=workspace_root / ".agents" / "skills",
        solution=solution,
        skill_registry=None,
        biz_role_id="writer",
    )

    session_skills = workspace_root / ".agents" / "skills"
    assert (session_skills / "draft" / "SKILL.md").is_file()
    assert not (session_skills / "review").exists()

    validate_session_solution_skills(
        target_root=session_skills,
        solution=solution,
        biz_role_id="writer",
    )
    (session_skills / "draft" / "SKILL.md").unlink()
    with pytest.raises(SolutionLoadError, match="draft"):
        validate_session_solution_skills(
            target_root=session_skills,
            solution=solution,
            biz_role_id="writer",
        )


def test_solution_skill_snapshot_validation_covers_private_skills(
    tmp_path: Path,
) -> None:
    solution_dir = tmp_path / "legacy"
    private_skill = solution_dir / "skills" / "private-draft"
    private_skill.mkdir(parents=True)
    (private_skill / "SKILL.md").write_text(
        "---\nname: private-draft\ndescription: 写草稿\n---\n",
        encoding="utf-8",
    )
    role = SimpleNamespace(
        setup_dir=solution_dir,
        private_skills_enabled=True,
        local_skills=(),
        imported_skills=(),
    )
    solution = SimpleNamespace(
        id="legacy",
        imported_skills=(),
        role=lambda _biz_role_id: role,
    )
    snapshot_root = tmp_path / "session-skills"
    snapshot_root.mkdir()

    with pytest.raises(SolutionLoadError, match="private-draft"):
        validate_session_solution_skills(
            target_root=snapshot_root,
            solution=solution,
            biz_role_id="default",
        )


def test_solution_registry_rejects_v3_role_private_skills(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    role_dir = solution_dir / "roles" / "writer"
    (role_dir / "skills" / "draft").mkdir(parents=True)
    (role_dir / "skills" / "draft" / "SKILL.md").write_text(
        "---\nname: draft\ndescription: 写草稿\n---\n",
        encoding="utf-8",
    )
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: demo",
                "name: 演示方案",
                "manifest_version: 3",
                "version: 0.1.0",
                "layout_type: default",
                "roles:",
                "  - writer",
            ]
        ),
        encoding="utf-8",
    )
    (role_dir / "role.yaml").write_text(
        "\n".join(
            [
                "id: writer",
                "name: 写作者",
                "version: 0.2.0",
                "local_skills: []",
                "imported_skills: []",
            ]
        ),
        encoding="utf-8",
    )

    registry = SolutionRegistry()
    registry.scan(tmp_path, skill_registry=None)

    with pytest.raises(KeyError, match="manifest_version 为 3 时不支持"):
        registry.get("demo")
