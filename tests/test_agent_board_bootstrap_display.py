from __future__ import annotations

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.host.projections._history_dispatch import (
    _project_bootstrap_display_content,
)
from blade_agent.server.routes._agent_board_messages import (
    ProjectBootstrapOrigin,
    build_project_bootstrap_display_message,
    build_project_bootstrap_message,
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


def test_bootstrap_display_contains_only_user_input() -> None:
    display = build_project_bootstrap_display_message(
        _project(description="用模板创建\n智能规划系统"),
        uploaded_files=["requirements.md"],
    )

    assert display == "用模板创建\n智能规划系统\n\n已上传资料：\n- ./requirements.md"
    assert "应用开发工作台" not in display
    assert "仓库初始化" not in display


def test_bootstrap_message_routes_existing_and_empty_workspaces() -> None:
    message = build_project_bootstrap_message(
        _project(description="基于模板开发智能规划系统")
    )

    assert "blade skill use" not in message
    assert "平台没有创建或修改 Git 仓库" in message
    assert "bootstrap_project.sh" not in message
    assert "先启动并用 `blade ui` 展示" in message
    assert "不要重新询问新应用的开始方式" in message
    assert "目录为空或没有可继续的应用时，读取 `start-app`" in message


def test_git_import_bootstrap_reports_completed_clone() -> None:
    project = _project(description="")
    git_url = "https://example.com/blade-agent.git"

    display = build_project_bootstrap_display_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url=git_url,
    )
    message = build_project_bootstrap_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url=git_url,
    )

    assert display == (
        "Git 项目已克隆完成\n\n"
        f"Git 地址：{git_url}\n工作目录：{project.workspace_path}"
    )
    assert "平台已经完成 Git clone" in message
    assert "不要再次 clone" in message
    assert git_url in message
    assert "平台没有创建或修改 Git 仓库" not in message


def test_git_import_bootstrap_redacts_url_credentials() -> None:
    project = _project(description="")
    git_url = (
        "https://alice:secret@example.com/org/repo.git"
        "?access_token=query-secret#private"
    )

    display = build_project_bootstrap_display_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url=git_url,
    )
    message = build_project_bootstrap_message(
        project,
        origin=ProjectBootstrapOrigin.GIT,
        git_url=git_url,
    )

    assert "alice" not in display
    assert "secret" not in display
    assert "alice" not in message
    assert "secret" not in message
    assert "https://example.com/org/repo.git" in display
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

    display = build_project_bootstrap_display_message(
        project,
        origin=ProjectBootstrapOrigin.LOCAL,
    )
    message = build_project_bootstrap_message(
        project,
        origin=ProjectBootstrapOrigin.LOCAL,
    )

    assert display == (
        "已打开本地项目文件夹\n\n"
        f"工作目录：{project.workspace_path}"
    )
    assert "用户已经选择现有本地文件夹作为项目" in message


def test_legacy_bootstrap_history_projects_back_to_user_input() -> None:
    legacy = """\
本项目刚刚创建，已进入应用开发工作台。

- 项目 ID：8
- 项目名称：航母打击规划
- 项目描述：连接 http://example.com
  并生成规划
- 代码仓库：正在初始化

- 已上传资料：
- ./需求说明.md
- 已导入项目文件，将随仓库初始化一并提交
我会先完成项目仓库初始化。
"""

    assert _project_bootstrap_display_content(legacy) == (
        "连接 http://example.com\n并生成规划"
        "\n\n已上传资料：\n- ./需求说明.md"
        "\n\n已导入项目文件"
    )


def test_internal_bootstrap_history_projects_back_to_user_input() -> None:
    internal = """\
本项目刚刚创建。当前会话已使用 app-dev/default 角色启动。

- project_id: 8
- 项目名称: 航母打击规划
- 项目描述: 分析上传资料并生成规划
- 本地代码源: file:///root/projects/.repos/p-8.git

第一步必须直接执行 `blade skill use agent_board`。
项目仓库初始化必须使用一条命令完成：`bootstrap_project.sh`。
"""

    assert _project_bootstrap_display_content(internal) == "分析上传资料并生成规划"
