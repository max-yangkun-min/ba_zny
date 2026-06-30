from __future__ import annotations

import io
import zipfile
from pathlib import Path

from blade_agent.host.solutions import (
    pack_solution_archive,
    read_solution_id,
    validate_solution_dir,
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
        "\n".join(
            [
                "id: default",
                "name: 默认角色",
                "local_skills:",
                "  - demo_guide",
            ]
        ),
        encoding="utf-8",
    )
    (sol / "roles" / "default" / "AGENTS.md.j2").write_text(
        "你好 {{ current_date }}", encoding="utf-8"
    )
    (sol / "skills" / "demo_guide" / "SKILL.md").write_text(
        "---\nname: 演示技能\ndescription: 演示用\n---\n\n# 演示\n", encoding="utf-8"
    )
    return sol


def test_validate_passes_on_minimal_solution(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    assert validate_solution_dir(sol) == []


def test_validate_collects_missing_id_and_bad_layout(tmp_path: Path) -> None:
    sol = tmp_path / "broken"
    sol.mkdir()
    (sol / "solution.yaml").write_text(
        "name: 无 id 方案\nlayout_type: nope\n", encoding="utf-8"
    )
    problems = validate_solution_dir(sol)
    assert any("缺少非空的 id" in p for p in problems)
    assert any("layout_type 非法" in p for p in problems)


def test_validate_flags_missing_local_skill(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    # 删掉技能目录，制造 local_skills 引用悬空。
    (sol / "skills" / "demo_guide" / "SKILL.md").unlink()
    (sol / "skills" / "demo_guide").rmdir()
    problems = validate_solution_dir(sol)
    assert any("demo_guide" in p and "找不到" in p for p in problems)


def test_validate_flags_uncompilable_template(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    (sol / "roles" / "default" / "AGENTS.md.j2").write_text(
        "{% if %}坏模板", encoding="utf-8"
    )
    problems = validate_solution_dir(sol)
    assert any("AGENTS.md.j2 模板编译失败" in p for p in problems)


def test_read_solution_id(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    assert read_solution_id(sol) == "demo"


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


def test_collect_files_uses_posix_relative_paths(tmp_path: Path) -> None:
    sol = _write_minimal_solution(tmp_path)
    files = collect_solution_files(sol)
    assert "roles/default/role.yaml" in files
    assert all("\\" not in key for key in files)
