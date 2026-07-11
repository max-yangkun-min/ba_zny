from __future__ import annotations

from pathlib import Path

from blade_agent.host.solutions import SolutionRegistry


def test_solution_manifest_accepts_blade_coa_layout_and_data(tmp_path: Path) -> None:
    solution_dir = tmp_path / "blade_coa"
    solution_dir.mkdir()
    solution_dir.joinpath("solution.yaml").write_text(
        "\n".join(
            [
                "id: blade_coa",
                "name: Blade COA",
                "manifest_version: 3",
                "version: 0.1.0",
                "layout_type: blade-coa",
                "roles:",
                "  - default",
                "data:",
                "  navigation:",
                "    source: solution",
                "    path: workspace-nav.json",
                "  integrations:",
                "    frontend-jp:",
                "      base_url: http://localhost:3200/",
            ]
        ),
        encoding="utf-8",
    )
    role_dir = solution_dir / "roles" / "default"
    role_dir.mkdir(parents=True)
    role_dir.joinpath("role.yaml").write_text(
        "id: default\nname: Default\nversion: 0.1.0\n",
        encoding="utf-8",
    )

    registry = SolutionRegistry()
    registry.scan(tmp_path)
    solution = registry.get("blade_coa")

    assert solution.layout_type == "blade-coa"
    assert solution.data is not None
    assert solution.data["navigation"]["path"] == "workspace-nav.json"
