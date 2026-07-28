"""Message builders for Agent Board routes."""

from __future__ import annotations

from enum import StrEnum

from blade_agent.host.agent_board.models import AgentBoardProject, AgentBoardTask
from ._git_url import display_git_url


class ProjectBootstrapOrigin(StrEnum):
    NEW = "new"
    LOCAL = "local"
    GIT = "git"


def _format_uploaded_files(uploaded_files: list[str] | None) -> str:
    if not uploaded_files:
        return ""
    visible = uploaded_files[:20]
    lines = "\n".join(f"- ./{path}" for path in visible)
    if len(uploaded_files) > len(visible):
        lines += f"\n- ……另有 {len(uploaded_files) - len(visible)} 个文件"
    return lines


def build_project_bootstrap_message(
    project: AgentBoardProject,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
    git_url: str = "",
) -> str:
    git_url = display_git_url(git_url)
    upload_note = ""
    formatted_uploads = _format_uploaded_files(uploaded_files)
    if formatted_uploads:
        upload_note = (
            "\n用户创建项目时上传的文件已保存在当前项目工作目录：\n"
            f"{formatted_uploads}\n"
            "这些资料是项目需求的一部分；bootstrap 阶段不要读取，"
            "仓库初始化完成后、拆分任务前再阅读它们。\n\n"
        )
    if has_include:
        upload_note += "\n用户导入的项目文件已经放在当前项目工作目录。\n\n"
    if origin == ProjectBootstrapOrigin.GIT:
        origin_note = (
            "平台已经完成 Git clone，当前工作目录就是克隆后的仓库；"
            "不要再次 clone，也不要重新创建项目目录。\n"
            f"- Git 地址: {git_url}\n"
        )
        git_note = (
            "平台只完成了 clone，没有修改仓库内容；请先读取现有代码和 Git 状态，"
            "再决定后续开发操作。\n\n"
        )
    elif origin == ProjectBootstrapOrigin.LOCAL:
        origin_note = (
            "用户已经选择现有本地文件夹作为项目，平台没有复制或修改其中的文件。\n"
        )
        git_note = (
            "请先读取现场和 Git 状态，再决定是否需要普通 Git 操作。\n\n"
        )
    else:
        origin_note = "本项目刚刚创建。\n"
        git_note = (
            "平台没有创建或修改 Git 仓库；"
            "请先读取现场，再决定是否需要普通 Git 操作。\n\n"
        )
    return (
        f"{origin_note}"
        "当前会话已使用 app-dev/default 角色启动。\n\n"
        f"- project_id: {project.id}\n"
        f"- 项目名称: {project.name}\n"
        f"- 项目描述: {(project.description or '').strip() or '未填写'}\n"
        f"- 当前工作目录: {project.workspace_path}\n\n"
        f"{upload_note}"
        "当前会话直接使用项目工作目录。"
        f"{git_note}"
        "按 app-dev 角色提示继续。工作区已有可继续的应用时，先启动并用 `blade ui` 展示，"
        "不要重新询问新应用的开始方式；目录为空或没有可继续的应用时，读取 `start-app`。\n"
    )


def build_project_bootstrap_display_message(
    project: AgentBoardProject,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
    git_url: str = "",
) -> str:
    git_url = display_git_url(git_url)
    formatted_uploads = _format_uploaded_files(uploaded_files)
    if origin == ProjectBootstrapOrigin.GIT:
        parts = [
            "Git 项目已克隆完成",
            f"Git 地址：{git_url}\n工作目录：{project.workspace_path}",
        ]
    elif origin == ProjectBootstrapOrigin.LOCAL:
        parts = [
            "已打开本地项目文件夹",
            f"工作目录：{project.workspace_path}",
        ]
    else:
        parts = [(project.description or "").strip() or project.name.strip()]
    if formatted_uploads:
        parts.append(f"已上传资料：\n{formatted_uploads}")
    if has_include:
        parts.append("已导入项目文件")
    return "\n\n".join(part for part in parts if part)


def build_headless_message(
    project: AgentBoardProject, task: AgentBoardTask, comment: str | None = None
) -> str:
    base = (
        f"请完成以下任务：\n\n"
        f"- 项目 ID: {project.id}\n"
        f"- 任务 ID: {task.id}\n"
        f"- 任务标题: {task.title}\n"
        f"- 任务描述: {task.description}\n"
    )
    if comment:
        base += f"\n用户追加说明：\n{comment}\n"
    return (
        base
        + "\n这是已经明确委派的独立后台任务，直接完成任务描述，不重新发起新应用流程、"
        + "需求访谈、项目登记或其他任务委派。\n"
        + "平台已准备好本任务的默认工作目录；项目文件读写和 Git 命令使用默认工作目录"
        + "或相对路径，不要显式传入项目原始目录或其他工作区的绝对路径。"
        + "如果当前目录是 Git worktree，完成修改和验证后先用标准 Git 提交本任务改动；"
        + "不需要 push。\n"
        + "完成后必须调用 submit_result：summary 字段填写结果摘要，outputs 字段填写交付物列表。"
        + '文本交付物使用 {"type":"text","content":"..."}；没有交付物时填写空数组；'
        + "如果无法完成，不要伪造结果，在 err_msg 说明失败原因。\n"
    )
