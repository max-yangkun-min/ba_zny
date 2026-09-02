"""Message builders for Agent Board routes."""

from __future__ import annotations

from enum import StrEnum

from blade_agent.host.agent_board.models import AgentBoardProject, AgentBoardTask
from ._git_url import display_git_url


class ProjectBootstrapOrigin(StrEnum):
    NEW = "new"
    LOCAL = "local"
    UPLOAD = "upload"
    GIT = "git"


def _format_uploaded_files(uploaded_files: list[str] | None) -> str:
    if not uploaded_files:
        return ""
    visible = uploaded_files[:20]
    lines = "\n".join(f"- ./{path}" for path in visible)
    if len(uploaded_files) > len(visible):
        lines += f"\n- ……另有 {len(uploaded_files) - len(visible)} 个文件"
    return lines


def build_project_initial_message(
    project: AgentBoardProject,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
    origin: ProjectBootstrapOrigin = ProjectBootstrapOrigin.NEW,
    git_url: str = "",
    template_name: str = "",
    original_requirement: str = "",
) -> str:
    git_url = display_git_url(git_url)
    formatted_uploads = _format_uploaded_files(uploaded_files)
    description = (project.description or "").strip()
    template_name = template_name.strip()
    original_requirement = original_requirement.strip()
    if template_name:
        parts = [
            f"用户选择了“{template_name}”模板，相关代码已经复制到工作区。"
            "请先查看工作区中的现有代码。"
        ]
        if original_requirement:
            parts.append(f"用户的原始需求如下：\n{original_requirement}")
    elif origin == ProjectBootstrapOrigin.GIT:
        parts = [
            "Git 项目已克隆完成",
            f"Git 地址：{git_url}\n工作目录：{project.workspace_path}",
        ]
    elif origin == ProjectBootstrapOrigin.LOCAL:
        parts = [
            "已打开本地项目文件夹",
            f"工作目录：{project.workspace_path}",
        ]
    elif origin == ProjectBootstrapOrigin.UPLOAD:
        parts = [
            "本地项目文件夹已上传完成",
            f"工作目录：{project.workspace_path}\n"
            "请先查看工作区中的现有代码，并在此基础上继续开发。",
        ]
    else:
        parts = [original_requirement or description or project.name.strip()]
    if not template_name and origin != ProjectBootstrapOrigin.NEW and description:
        parts.append(description)
    if formatted_uploads:
        label = (
            "已上传的项目文件"
            if origin == ProjectBootstrapOrigin.UPLOAD
            else "已上传资料"
        )
        parts.append(f"{label}：\n{formatted_uploads}")
    if has_include and not template_name:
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
