from __future__ import annotations

from pathlib import Path

import yaml


APP_DEV = Path("host/src/blade_agent/host/solutions/builtin/app-dev")
APP_DEV_PAGE = Path("web/apps/web/src/components/studio/app-dev/AppDevPage.tsx")
CLI_COMMANDS = Path("cli/internal/cmd")


def test_app_dev_role_registers_skill_driven_application_flow() -> None:
    role = yaml.safe_load(
        (APP_DEV / "roles/default/role.yaml").read_text(encoding="utf-8")
    )

    assert role["local_skills"] == [
        "start-app",
        "project-management",
        "agent_board",
        "product-design",
        "functional-test",
        "deploy",
    ]
    assert role["imported_skills"] == []


def test_app_dev_has_no_unreferenced_local_skills() -> None:
    skill_dirs = {path.name for path in (APP_DEV / "skills").iterdir() if path.is_dir()}

    assert skill_dirs == {
        "agent_board",
        "start-app",
        "project-management",
        "product-design",
        "functional-test",
        "deploy",
    }


def test_app_dev_new_flow_skills_have_distinct_responsibilities() -> None:
    start_app = (APP_DEV / "skills/start-app/SKILL.md").read_text(encoding="utf-8")
    project_management = (
        APP_DEV / "skills/project-management/SKILL.md"
    ).read_text(
        encoding="utf-8"
    )
    agent_board = (APP_DEV / "skills/agent_board/SKILL.md").read_text(
        encoding="utf-8"
    )

    assert "快速看效果" in start_app
    assert "先梳理需求" in start_app
    assert "没有表达上述偏好" in start_app
    assert "交互契约" in start_app
    assert "选择只描述业务体验" in start_app
    assert "product-design" in start_app
    assert "functional-test" in start_app
    assert "project-management" in start_app
    assert "agent_board" in start_app
    assert "blade task" not in start_app

    assert "blade project create" in project_management
    assert "禁止原地保存" in project_management
    assert "当前 Workspace 不能作为目标项目路径" in project_management
    assert "Session ID" in project_management
    assert "缺失时只创建父目录" in project_management
    assert "从新 Workspace 重启并复验" in project_management
    assert "原地登记当前成果" not in start_app
    assert "Kanban CLI" in project_management
    assert "不调用" in project_management
    assert "blade kanban" not in project_management
    assert "快速看效果" not in project_management

    assert "blade kanban project current" in agent_board
    assert "blade kanban create" in agent_board
    assert "blade kanban update" in agent_board
    assert "blade kanban stop" in agent_board
    assert "--agent default" in agent_board
    assert '--human "<负责人>"' in agent_board
    assert "--status todo" not in agent_board
    assert "blade task" not in agent_board
    assert "不要调用 `blade kanban start`" in agent_board
    assert "保存项目" in agent_board
    assert "不负责" in agent_board


def test_agent_board_reuses_existing_kanban_cli() -> None:
    root = (CLI_COMMANDS / "root.go").read_text(encoding="utf-8")

    assert not (CLI_COMMANDS / "task.go").exists()
    assert not (CLI_COMMANDS / "task_test.go").exists()
    assert "newTaskCmd" not in root
    assert "newKanbanCmd" in root


def test_app_dev_functional_test_skill_requires_business_evidence() -> None:
    content = (APP_DEV / "skills/functional-test/SKILL.md").read_text(encoding="utf-8")

    assert "命令返回成功都不是通过证据" in content
    assert "正常路径" in content
    assert "关键异常路径" in content
    assert "测试数据" in content
    assert "回归" in content


def test_app_dev_keeps_workflow_out_of_role_prompt() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")
    page = APP_DEV_PAGE.read_text(encoding="utf-8")

    assert not (APP_DEV / "_templates").exists()
    assert "FACTORY_TEMPLATES" not in page
    assert "start-app" in prompt
    assert "functional-test" in prompt
    assert "blade hub template materialize" not in prompt
    assert "blade task" not in prompt
    assert "chrome " not in prompt
    assert "Context, not control" not in prompt
    assert "后端状态机" not in prompt


def test_app_dev_role_routes_existing_apps_without_restarting_new_app_flow() -> None:
    prompt = (APP_DEV / "roles/default/AGENTS.md.j2").read_text(encoding="utf-8")

    assert "现有应用" in prompt
    assert "不重新" in prompt
    assert "start-app" in prompt
    assert "functional-test" in prompt


def test_factory_entry_exposes_three_business_sources() -> None:
    page = APP_DEV_PAGE.read_text(encoding="utf-8")

    assert 'inputLabel="描述你想要的软件"' in page
    assert "从文件夹创建" in page
    assert "从 Git 地址创建" in page
    assert 'setWorkspaceImportMode("local")' in page
    assert 'setWorkspaceImportMode("git")' in page


def test_product_design_and_functional_test_keep_their_stage_boundaries() -> None:
    product_design = (APP_DEV / "skills/product-design/SKILL.md").read_text(
        encoding="utf-8"
    )
    functional_test = (APP_DEV / "skills/functional-test/SKILL.md").read_text(
        encoding="utf-8"
    )

    assert "2～4" in product_design
    assert "产品决策预算" in product_design
    assert "合理假设" in product_design
    assert "整个阶段只提出" in product_design
    assert "首版范围" in product_design
    assert "明确不做" in product_design
    assert "start-app" in product_design
    assert "browser" in functional_test
    assert "正常路径" in functional_test
    assert "关键异常路径" in functional_test
    assert "未通过" in functional_test
