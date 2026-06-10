from pathlib import Path

from blade_agent.services.vibe_coding import copy_template_into_workspace


def test_copy_template_into_workspace_ignores_generated_dependency_dirs(tmp_path: Path) -> None:
    source = tmp_path / "template"
    source.mkdir()
    (source / "frontend").mkdir()
    (source / "frontend" / "src").mkdir(parents=True)
    (source / "frontend" / "src" / "main.tsx").write_text("export {}\n", encoding="utf-8")
    (source / "frontend" / "node_modules").mkdir()
    (source / "frontend" / "node_modules" / "big-package.js").write_text("ignored\n", encoding="utf-8")
    (source / "frontend" / "dist").mkdir()
    (source / "frontend" / "dist" / "bundle.js").write_text("ignored\n", encoding="utf-8")
    (source / "backend").mkdir()
    (source / "backend" / ".venv").mkdir()
    (source / "backend" / ".venv" / "python").write_text("ignored\n", encoding="utf-8")
    (source / "backend" / "app.py").write_text("print('ok')\n", encoding="utf-8")

    workspace = tmp_path / "workspace"
    workspace.mkdir()

    copy_template_into_workspace(source, workspace)

    assert (workspace / "frontend" / "src" / "main.tsx").is_file()
    assert (workspace / "backend" / "app.py").is_file()
    assert not (workspace / "frontend" / "node_modules").exists()
    assert not (workspace / "frontend" / "dist").exists()
    assert not (workspace / "backend" / ".venv").exists()
