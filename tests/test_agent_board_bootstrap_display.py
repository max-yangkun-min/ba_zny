from __future__ import annotations

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.server.routes._agent_board_messages import (
    ProjectBootstrapOrigin,
    build_project_initial_message,
)
from blade_agent.server.routes._git_url import git_repo_folder_name


def _project(*, description: str) -> AgentBoardProject:
    return AgentBoardProject(
        id=8,
        user_id="u1",
        name="航母打击规划",
        description=description,
        workspace_path="/root/projects/p-8",
        create_mode="blank",
        status="pending",
        created_at="2026-07-17T00:00:00Z",
        updated_at="2026-07-17T00:00:00Z",
    )


def test_project_initial_message_contains_only_user_input() -> None:
    message = build_project_initial_message(
        _project(description="用模板创建\n智能规划系统"),
        uploaded_files=["requirements.md"],
    )

    assert message == "用模板创建\n智能规划系统\n\n已上传资料：\n- ./requirements.md"
    assert "应用开发工作台" not in message
    assert "仓库初始化" not in message


def test_project_initial_message_has_no_factory_private_prompt() -> None:
    message = build_project_initial_message(
        _project(description="基于模板开发智能规划系统")
    )

    assert message == "基于模板开发智能规划系统"
    assert "app-dev/default" not in message
    assert "project_id" not in message
    assert "blade ui" not in message
    assert "start-app" not in message


def test_template_initial_message_names_template_and_points_to_workspace() -> None:
    message = build_project_initial_message(
        _project(description="这是模板的宣传摘要"),
        has_include=True,
        template_name="智能排班",
    )

    assert message == (
        "用户选择了“智能排班”模板，相关代码已经复制到工作区。"
        "请先查看工作区中的现有代码。"
    )
    assert "宣传摘要" not in message
    assert "已导入项目文件" not in message


def test_template_initial_message_includes_original_requirement() -> None:
    message = build_project_initial_message(
        _project(description="这是模板的宣传摘要"),
        has_include=True,
        template_name="智能排班",
        original_requirement="做一个支持夜班规则的护士排班系统。",
    )

    assert message == (
        "用户选择了“智能排班”模板，相关代码已经复制到工作区。"
        "请先查看工作区中的现有代码。\n\n"
        "用户的原始需求如下：\n"
        "做一个支持夜班规则的护士排班系统。"
    )


def test_git_import_bootstrap_reports_completed_clone() -> None:
    project = _project(description="")
    git_url = "https://example.com/blade-agent.git"

    message = build_project_initial_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url=git_url,
    )

    assert message == (
        "Git 项目已克隆完成\n\n"
        f"Git 地址：{git_url}\n工作目录：{project.workspace_path}"
    )


def test_git_import_bootstrap_redacts_url_credentials() -> None:
    project = _project(description="")
    git_url = (
        "https://alice:secret@example.com/org/repo.git"
        "?access_token=query-secret#private"
    )

    message = build_project_initial_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url=git_url,
    )

    assert "alice" not in message
    assert "secret" not in message
    assert "https://example.com/org/repo.git" in message


def test_git_import_folder_name_uses_only_url_path() -> None:
    assert (
        git_repo_folder_name(
            "https://example.com/org/repo.git?access_token=secret#private"
        )
        == "repo"
    )


def test_local_import_bootstrap_reports_opened_folder() -> None:
    project = _project(description="")

    message = build_project_initial_message(
        project,
        origin=ProjectBootstrapOrigin.LOCAL,
    )

    assert message == (
        "已打开本地项目文件夹\n\n"
        f"工作目录：{project.workspace_path}"
    )


def test_uploaded_folder_bootstrap_treats_files_as_existing_project() -> None:
    project = _project(description="")

    message = build_project_initial_message(
        project,
        uploaded_files=["src/main.ts", "package.json"],
        origin=ProjectBootstrapOrigin.UPLOAD,
    )

    assert message == (
        "本地项目文件夹已上传完成\n\n"
        f"工作目录：{project.workspace_path}\n"
        "请先查看工作区中的现有代码，并在此基础上继续开发。\n\n"
        "已上传的项目文件：\n"
        "- ./src/main.ts\n"
        "- ./package.json"
    )
    assert "已上传资料" not in message


def test_import_messages_include_project_description() -> None:
    project = _project(description="修复登录页并运行回归测试")

    git_message = build_project_initial_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url="https://example.com/blade-agent.git",
    )
    local_message = build_project_initial_message(
        project,
        origin=ProjectBootstrapOrigin.LOCAL,
    )

    assert git_message.endswith("\n\n修复登录页并运行回归测试")
    assert local_message.endswith("\n\n修复登录页并运行回归测试")
