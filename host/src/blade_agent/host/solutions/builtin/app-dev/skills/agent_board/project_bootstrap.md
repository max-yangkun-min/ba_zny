# Agent Board Project Bootstrap

目标：用最少工具调用，让当前项目具备可被后台智能体 clone、开发和提交站内变更的本地 Git 代码源。

## Fast Path

已知项目 ID 时，只执行一条命令：

```bash
bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id <project_id>
```

该命令在后端一次性完成：

- 创建或确认本地 bare Git 代码源；
- 初始化默认分支；
- 安装 main 非快进保护和任务分支命名检查；
- 返回更新后的项目记录和下一步提示。

不要自行创建另一个远端或把认证信息写进 Git 配置；bootstrap 脚本已经包含初始化和校验。

## 缺少项目 ID

只调用一次：

```bash
blade kanban project current
```

然后用输出里的 Project ID 执行 bootstrap 脚本。

## 成功标准

项目只有在 bootstrap 脚本成功且输出包含 `Local Git` 与 `Main SHA` 时，才算可交给后台卡片执行。

需要启动后台卡片时，用 skill 脚本一条命令创建并启动；不要让 `blade kanban` 自身耦合 app-dev：

```bash
bash .agents/skills/agent_board/scripts/start_app_dev_task.sh create --project-id <project_id> --title "<title>" --description "<self-contained task>"
```

## 失败处理

- 本地代码源不可访问：停止并说明 project id 与路径。
- hooks 或 main 初始化失败：停止并说明项目尚不能用于后台协作。
- bootstrap 脚本未成功前，不要创建需要改代码的后台卡片。
