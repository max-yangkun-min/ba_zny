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
    is_daemon: bool | None = None,
    daemon_os: str | None = None,
    runtime_home: str | None = None,
    path_namespace: str | None = None,
) -> str:
    if not cwd:
        return ""
    if path_namespace is not None:
        is_daemon = path_namespace == "native"
    if is_daemon is None:
        is_daemon = (
            not cwd.startswith("$HOME/")
            and not cwd.startswith("/root/")
            and not cwd.startswith("/root")
        )
    if (
        daemon_os is None
        and is_daemon
        and len(cwd) >= 3
        and cwd[1] == ":"
        and cwd[2] in ("/", "\\")
    ):
        daemon_os = "windows"
    if is_daemon and daemon_os == "windows":
        env_desc = (
            "命令在本地 Windows 运行时执行，使用 PowerShell。\n"
            "请使用 PowerShell 语法而非 bash 语法（如 `Get-ChildItem` 替代 `ls`，`Get-Content` 替代 `cat`）。\n"
            "路径使用 Windows 格式（如 `C:\\Users\\...`）。"
        )
    elif is_daemon:
        env_desc = "Bash 命令在本地 daemon 运行时执行。"
        if runtime_home:
            env_desc += f"\n`$HOME` 的绝对路径为 `{runtime_home}`。"
    else:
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
