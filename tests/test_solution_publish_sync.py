from __future__ import annotations

import io
import zipfile
from pathlib import Path

import pytest

from blade_agent.host.solutions import (
    SolutionPackError,
    pack_solution_archive,
    read_solution_id,
)
from blade_agent.host.solutions.publish_sync import collect_solution_files


def _write_minimal_solution(root: Path) -> Path:
    sol = root / "demo"
    (sol / "roles" / "default").mkdir(parents=True)
    (sol / "skills" / "demo_guide").mkdir(parents=True)
    (sol / "solution.yaml").write_text(
        "\n".join(
            [
                "id: demo",
                "name: 演示方案",
                "manifest_version: 3",
                "layout_type: default",
                "roles:",
                "  - default",
            ]
        ),
        encoding="utf-8",
    )
    (sol / "roles" / "default" / "role.yaml").write_text(
        "id: default\nname: 默认角色\nlocal_skills:\n  - demo_guide\n", encoding="utf-8"
    )
    (sol / "skills" / "demo_guide" / "SKILL.md").write_text(
        "---\nname: 演示技能\ndescription: 演示用\n---\n\n# 演示\n", encoding="utf-8"
    )
    return sol


def test_read_solution_id(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    assert read_solution_id(sol) == "demo"


def test_read_solution_id_missing_manifest(tmp_path: Path) -> None:
    assert read_solution_id(tmp_path) is None


def test_pack_excludes_sensitive_and_keeps_structure(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    (sol / ".env").write_text("SECRET=1", encoding="utf-8")
    (sol / ".git").mkdir()
    (sol / ".git" / "config").write_text("x", encoding="utf-8")

    data = pack_solution_archive(sol)
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = set(zf.namelist())

    assert "solution.yaml" in names
    assert "roles/default/role.yaml" in names
    assert "skills/demo_guide/SKILL.md" in names
    assert ".env" not in names
    assert not any(n.startswith(".git/") for n in names)


def test_pack_rejects_non_solution_dir(tmp_path: Path) -> None:
    (tmp_path / "not_a_solution").mkdir()
    with pytest.raises(SolutionPackError):
        pack_solution_archive(tmp_path / "not_a_solution")


def test_collect_files_uses_posix_relative_paths(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    files = collect_solution_files(sol)
    assert "roles/default/role.yaml" in files
    assert all("\\" not in key for key in files)
