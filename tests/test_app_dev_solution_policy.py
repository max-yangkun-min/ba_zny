from __future__ import annotations

from pathlib import Path

import yaml


APP_DEV = Path("host/src/blade_agent/host/solutions/builtin/app-dev")
APP_DEV_PAGE = Path("web/apps/web/src/components/studio/app-dev/AppDevPage.tsx")


def test_app_dev_role_keeps_workflow_and_product_design_skills() -> None:
    role = yaml.safe_load(
        (APP_DEV / "roles/default/role.yaml").read_text(encoding="utf-8")
    )

    assert role["local_skills"] == ["agent_board", "product-design", "functional-test", "deploy"]
    assert role["imported_skills"] == []


def test_app_dev_has_no_unreferenced_local_skills() -> None:
    skill_dirs = {path.name for path in (APP_DEV / "skills").iterdir() if path.is_dir()}

    assert skill_dirs == {"agent_board", "product-design", "functional-test", "deploy"}


def test_app_dev_functional_test_skill_requires_business_evidence() -> None:
    content = (APP_DEV / "skills/functional-test/SKILL.md").read_text(encoding="utf-8")

    assert "命令成功不等于用例通过" in content
    assert "正常路径" in content
    assert "关键异常路径" in content
    assert "测试数据" in content
    assert "回归" in content


def test_app_dev_uses_hub_templates_only() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")
    page = APP_DEV_PAGE.read_text(encoding="utf-8")

    assert not (APP_DEV / "_templates").exists()
    assert "FACTORY_TEMPLATES" not in page
    assert "blade hub template list" in prompt
    assert "blade hub template materialize <template-id> ." in prompt


def test_app_dev_requires_showing_first_outcome_without_confirmation() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")

    assert "成果需要用 `blade ui` 展示到用户当前界面" in prompt
    assert "不要先询问是否预览" in prompt
    assert "blade ui --html <文件> --preview" in prompt
    assert "不需要额外启动 HTTP 服务" in prompt


def test_app_dev_starts_user_named_template_before_requirements_work() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")

    assert "blade hub template list" in prompt
    assert "blade hub template materialize <template-id> ." in prompt
    assert "执行 `pnpm install`、启动应用并用 `blade ui` 展示" in prompt
    assert "不要停留在模板说明或 `inspect`" in prompt
    assert "第一优先级是尽快启动一个与用户目标相关的可运行页面" in prompt
    assert "作为首个连续动作链" in prompt
    assert "不要再次遍历项目或阅读大文件" in prompt
    assert "先展示，再根据用户反馈持续修改并重新展示" in prompt
