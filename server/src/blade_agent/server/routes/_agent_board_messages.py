"""Message builders for Agent Board routes."""

from __future__ import annotations

from blade_agent.host.agent_board.models import AgentBoardProject, AgentBoardTask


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
) -> str:
    upload_note = ""
    formatted_uploads = _format_uploaded_files(uploaded_files)
    if formatted_uploads:
        upload_note = (
            "\n用户创建项目时上传的文件已保存在项目目录，并已复制到本初始化会话工作区：\n"
            f"{formatted_uploads}\n"
            "这些资料是项目需求的一部分；bootstrap 阶段不要读取，"
            "仓库初始化完成后、拆分任务前再阅读它们。\n\n"
        )
    if has_include:
        upload_note += (
            "\n用户导入的项目文件已经由后端提交到本地 Git 仓库的初始 commit。\n\n"
        )
    return (
        "本项目刚刚创建。当前会话已使用 app-dev/default 角色启动，"
        "本地 agent_board skill 已可用。\n\n"
        f"- project_id: {project.id}\n"
        f"- 项目名称: {project.name}\n"
        f"- 项目描述: {(project.description or '').strip() or '未填写'}\n"
        f"- 本地代码源: file:///root/projects/.repos/p-{project.id}.git\n\n"
        f"{upload_note}"
        "平台已在当前会话工作区准备好项目仓库并检出 main；"
        "不要再执行 clone、git init 或仓库 bootstrap。\n\n"
        "按 app-dev 角色提示继续。工作区已有模板或应用时，"
        "先启动并用 `blade ui` 展示给用户，不要先写 PRD、功能清单或拆分看板。\n"
    )


def build_project_bootstrap_display_message(
    project: AgentBoardProject,
    uploaded_files: list[str] | None = None,
    has_include: bool = False,
) -> str:
    formatted_uploads = _format_uploaded_files(uploaded_files)
    parts = [(project.description or "").strip() or project.name.strip()]
    if formatted_uploads:
        parts.append(f"已上传资料：\n{formatted_uploads}")
    if has_include:
        parts.append("已导入项目文件")
    return "\n\n".join(part for part in parts if part)


def build_headless_message(
    project: AgentBoardProject, task: AgentBoardTask, comment: str | None = None
) -> str:
    clone_url = f"file:///root/projects/.repos/p-{project.id}.git"
    base = (
        f"请完成以下任务：\n\n"
        f"- 项目 ID: {project.id}\n"
        f"- 任务 ID: {task.id}\n"
        f"- 任务标题: {task.title}\n"
        f"- 任务描述: {task.description}\n"
        f"- 本地代码源: {clone_url}\n"
        f"- 任务分支: task/{task.id}\n"
    )
    if comment:
        base += f"\n用户追加说明：\n{comment}\n"
    return (
        base
        + "\n启动后第一步必须读取 `<available_skills>` 中 agent_board 的 path。\n"
        + "按该 Skill 的后台 headless session 工作流程执行，并先运行："
        + f"`blade kanban update {task.id} --project-id {project.id} --status running`。\n"
        + f"平台已准备好仓库并检出 `task/{task.id}`；"
        + "不要再 clone、git init 或自行创建其他分支。"
        + f"提交后执行 `git push origin HEAD:task/{task.id}`，不要直接更新 main。\n"
        + "完成后必须调用 submit_result：summary 字段填写结果摘要，outputs 字段填写交付物列表。"
        + '文本交付物使用 {"type":"text","content":"..."}；没有交付物时填写空数组；'
        + "如果无法完成，不要伪造结果，在 err_msg 说明失败原因。\n"
    )
