from __future__ import annotations

from blade_agent.host.agent_board.models import AgentBoardProject
from blade_agent.host.projections._history_dispatch import (
    _project_bootstrap_display_content,
)
from blade_agent.server.routes._agent_board_messages import (
    build_project_bootstrap_display_message,
    build_project_bootstrap_message,
)


def _project(*, description: str) -> AgentBoardProject:
    return AgentBoardProject(
        id=8,
        user_id="u1",
        name="航母打击规划",
        description=description,
        dir_path="/root/projects/p-8",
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


def test_bootstrap_message_uses_current_skill_and_first_outcome_guidance() -> None:
    message = build_project_bootstrap_message(
        _project(description="基于模板开发智能规划系统")
    )

    assert "blade skill use" not in message
    assert "平台已在当前会话工作区准备好项目仓库并检出 main" in message
    assert "bootstrap_project.sh" not in message
    assert "先启动并用 `blade ui` 展示" in message
    assert "不要先写 PRD、功能清单或拆分看板" in message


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
