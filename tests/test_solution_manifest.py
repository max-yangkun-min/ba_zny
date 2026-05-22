from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.solutions import SolutionLoadError, load_manifest


def _write_manifest(solution_dir: Path, extra: str = "") -> None:
    solution_dir.mkdir(parents=True)
    (solution_dir / "solution.yaml").write_text(
        "\n".join(
            [
                "id: demo",
                "name: 演示方案",
                "version: 0.1.0",
                "layout_type: default",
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


def test_solution_manifest_rejects_non_boolean_skill_tools_enabled(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    _write_manifest(solution_dir, "skill_tools_enabled: disabled")

    with pytest.raises(SolutionLoadError, match="skill_tools_enabled must be a boolean"):
        load_manifest(solution_dir)
