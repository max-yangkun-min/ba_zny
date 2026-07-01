# Agent Board Project Bootstrap

目标：用最少工具调用，让当前项目具备可被后台智能体 clone、开发、提交 PR 的 Gitea 仓库。

## Fast Path

已知项目 ID 时，只执行一条命令：

```bash
bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id <project_id>
```

如果项目创建消息提到导入文件在 `.include` 目录，加 `--include`，让后端在初始化仓库时一次性提交这些文件：

```bash
bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id <project_id> --include <.include_path>
```

该命令在后端一次性完成：

- 创建或确认 Gitea 仓库；
- 如传入 `--include`，把目录内容提交到初始仓库；
- 初始化默认分支；
- 设置默认分支保护，禁用直接 push 和 force push；
- 把最终 `owner/name` 仓库写回 Agent Board 项目；
- 返回更新后的项目记录和下一步提示。

不要先手动 curl Gitea。不要默认执行 `project update` + `project get`；bootstrap 脚本已经包含写入和校验。

## 缺少项目 ID

只调用一次：

```bash
blade kanban project current
```

然后用输出里的 Project ID 执行 bootstrap 脚本。

## 成功标准

项目只有在 bootstrap 脚本成功且输出包含非空 `Gitea Repo` 时，才算可交给后台卡片执行。

如果当前会话只负责项目初始化，bootstrap 脚本成功后立即停止：不要创建/编辑/读取项目文件，不要实现应用代码，不要启动服务，不要创建卡片。只用一句话回复项目已就绪，并包含最终 Gitea Repo。

普通 app-dev 对话中，bootstrap 脚本后用 skill 脚本一条命令创建并启动后台卡片；不要让 `blade kanban` 自身耦合 app-dev：

```bash
bash .agents/skills/agent_board/scripts/start_app_dev_task.sh create --project-id <project_id> --title "<title>" --description "<self-contained task>"
```

## 失败处理

- 缺少 `GITEA_URL` 或 `GITEA_TOKEN`：停止并说明运行环境缺少 Gitea 配置。
- 分支保护失败：停止并说明项目尚不能用于后台协作。
- 已配置仓库但仓库不存在：停止并让用户选择清空 repo 绑定或绑定另一个 repo。
- bootstrap 脚本未成功前，不要创建需要改代码的后台卡片。
