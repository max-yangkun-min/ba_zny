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
    include_flag = ""
    if has_include:
        include_dir = f"{project.dir_path}/.include"
        include_flag = f" --include {include_dir}"
        upload_note += (
            f"\n用户导入了项目文件，已解压到 `{include_dir}`。"
            "bootstrap 脚本需要带上 `--include` 参数，将这些文件提交到仓库初始 commit。\n\n"
        )
    next_steps = (
        "仓库初始化成功后，按角色提示词「软件工厂项目初始化会话」的约定继续："
        "项目有需求（描述或上传资料）就先用 prd_design_guide 产出需求文档与分级设计"
        "并提交推送到仓库，再按功能清单拆分需求并启动后台卡片；"
        "没有就先询问用户这个项目要做什么。\n"
    )
    return (
        "本项目刚刚创建。当前会话已使用 app-dev/default 角色启动，"
        "本地 agent_board skill 已可用。\n\n"
        f"- project_id: {project.id}\n"
        f"- 项目名称: {project.name}\n"
        f"- 项目描述: {(project.description or '').strip() or '未填写'}\n"
        f"- 当前 Gitea repo: {project.gitea_repo or '未配置'}\n\n"
        f"{upload_note}"
        "第一步必须直接执行 `blade skill use agent_board`；不要先执行 `blade skill search`、"
        "不要查看 `blade kanban --help`，也不要 WebSearch。读取该 skill 后，按其中的"
        "项目初始化说明执行。\n\n"
        "项目仓库初始化必须使用一条命令完成："
        f"`bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id {project.id}{include_flag}`。"
        "该脚本会创建或确认 Gitea 仓库、保护主分支并写回项目记录。\n\n"
        f"{next_steps}"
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


def _gitea_clone_url(gitea_repo: str) -> str:
    repo = gitea_repo.strip()
    if not repo:
        return ""
    if repo.startswith(("http://", "https://", "ssh://", "git@")):
        return repo if repo.endswith(".git") else f"{repo}.git"
    return f"${{GITEA_URL:-$GITEA_HOST}}/{repo.removesuffix('.git')}.git"


def build_headless_message(
    project: AgentBoardProject, task: AgentBoardTask, comment: str | None = None
) -> str:
    clone_url = _gitea_clone_url(project.gitea_repo)
    base = (
        f"请完成以下任务：\n\n"
        f"- 项目 ID: {project.id}\n"
        f"- 任务 ID: {task.id}\n"
        f"- 任务标题: {task.title}\n"
        f"- 任务描述: {task.description}\n"
        f"- Gitea 仓库: {project.gitea_repo or '未配置'}\n"
        f"- 克隆命令: {f'git clone {clone_url}' if clone_url else '如果任务需要代码仓库，请先确认项目仓库已配置'}\n"
    )
    if comment:
        base += f"\n用户追加说明：\n{comment}\n"
    return (
        base
        + "\n启动后第一步必须读取 `<available_skills>` 中 agent_board 的 path。\n"
        + "按该 Skill 的后台 headless session 工作流程执行，并先运行："
        + f"`blade kanban update {task.id} --project-id {project.id} --status running`。\n"
        + "如果这是代码任务，Gitea 连接信息通过环境变量 $GITEA_URL（服务器地址）和 $GIT_ACCESS_TOKEN 或 $GITEA_TOKEN（认证令牌）获取。\n"
        + "完成后必须调用 submit_result：summary 字段填写结果摘要，outputs 字段填写交付物列表。"
        + "outputs 目前只允许两类：文本使用 {\"type\":\"text\",\"content\":\"...\"}；"
        + "Gitea PR 使用 {\"type\":\"gitea_pr\",\"url\":\"完整 PR 链接\"}。没有交付物时填写空数组；"
        + "如果无法完成，不要伪造结果，在 err_msg 说明失败原因。\n"
    )
