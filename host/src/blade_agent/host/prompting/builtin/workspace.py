"""Workspace formatting used by the runtime Context contribution."""

from __future__ import annotations

_WORKSPACE_TREE_REMINDER_TEMPLATE = """\
<system-reminder>
# 工作区目录结构
以下是当前工作区的目录结构（深度 2），由系统自动生成，可能与你的当前任务无关，仅供你了解工作区已有哪些内容时参考：

{tree}
</system-reminder>"""


def build_cwd_info(
    cwd: str | None,
    *,
    bash_enabled: bool = True,
) -> str:
    if not cwd:
        return ""
    if not bash_enabled:
        return (
            f"<workspace-info>\n"
            f"当前工作目录: {cwd}\n"
            f"文件操作工具（Read、Ls、Grep 等）的相对路径基于当前工作目录解析"
            f"（如 `./subdir/file.md`）；也可以直接使用当前运行环境可访问的绝对路径。\n"
            f"</workspace-info>"
        )
    env_desc = "Bash 命令在 Docker 沙盒内执行，`$HOME` 的绝对路径为 `/root`。"
    return (
        f"<workspace-info>\n"
        f"当前工作目录: {cwd}\n"
        f"{env_desc}\n"
        f"文件操作工具（Read、Write、Edit、Ls、Grep 等）的相对路径基于当前工作目录解析"
        f"（如 `./subdir/file.md`）；也可以直接使用当前运行环境可访问的绝对路径。\n"
        f"每次 Bash 调用在独立 shell 中执行：`cd`、`export`、shell 函数定义等只在当次命令有效，下次调用会重置到工作目录。"
        f"若需在特定子目录执行命令，请通过 Bash 的 `cwd` 参数传入绝对路径。\n"
        f"</workspace-info>"
    )


def build_workspace_tree_reminder(tree_text: str | None) -> str:
    if not tree_text or not tree_text.strip():
        return ""
    return _WORKSPACE_TREE_REMINDER_TEMPLATE.format(tree=tree_text.strip())
