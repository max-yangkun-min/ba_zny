from __future__ import annotations

from pathlib import Path

import yaml


APP_DEV = Path("host/src/blade_agent/host/solutions/builtin/app-dev")
APP_DEV_PAGE = Path("web/apps/web/src/components/studio/app-dev/AppDevPage.tsx")


def test_app_dev_role_keeps_workflow_and_product_design_skills() -> None:
    role = yaml.safe_load(
        (APP_DEV / "roles/default/role.yaml").read_text(encoding="utf-8")
    )

    assert role["local_skills"] == ["agent_board", "product-design"]
    assert role["imported_skills"] == []


def test_app_dev_has_no_unreferenced_local_skills() -> None:
    skill_dirs = {path.name for path in (APP_DEV / "skills").iterdir() if path.is_dir()}

    assert skill_dirs == {"agent_board", "product-design"}


def test_app_dev_uses_hub_templates_only() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")
    page = APP_DEV_PAGE.read_text(encoding="utf-8")

    assert not (APP_DEV / "_templates").exists()
    assert "FACTORY_TEMPLATES" not in page
    assert "blade hub template list" in prompt
    assert "blade hub template inspect" in prompt
    assert "blade hub template materialize" in prompt


def test_app_dev_requires_showing_first_outcome_without_confirmation() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")

    assert "只有把成果实际展示到用户当前界面，首份成果才算完成" in prompt
    assert "不要询问用户“是否要打开/预览”" in prompt
    assert "blade ui --html <文件> --preview" in prompt
    assert "不要为了展示单个 HTML 额外启动 HTTP 服务" in prompt
