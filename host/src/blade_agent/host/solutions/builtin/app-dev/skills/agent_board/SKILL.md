---
name: agent_board
description: >-
  面向复杂任务，通过看板卡片和后台 headless session 组织智能体协作。
---

# Agent Board

Agent Board 是智能体的通用看板协作能力。默认情况下，你仍然应该直接和用户讨论并完成当前任务。

只有当用户明确要求使用看板、卡片、分配任务、后台执行、并行开发或多智能体协作时，才使用 Agent Board。

## 工作形态

Agent Board 默认复用当前会话的智能体能力。

同一个智能体会以两种形态工作：

- 前台会话：直接和用户交流，确认需求，初始化项目，创建和管理看板。
- 后台 headless session：由看板自动启动，执行某张具体卡片。

不要把它理解成固定的 Master/Worker 两个角色。看板只是把任务交给后台 headless session 执行，后台仍然使用被分配智能体的能力。

## Gitea 与看板分工

- Gitea 用于存储代码仓库、分支和 Pull Request。
- 看板用于组织任务、状态流转和后台 headless session 协作。
- 不要使用 Gitea Issue 做任务管理；任务管理以看板为准。
- 如果任务涉及代码或文件修改，最终产物必须通过 Gitea PR 交付。

环境中可用：

- `GITEA_HOST` 或 `GITEA_URL`：Gitea 服务地址。
- `GITEA_TOKEN`：Gitea API token。
- SSH key 已配置，可用于访问 Gitea 仓库。

## 项目初始化

看板任务启动前，必须确认项目有可 clone 的 Gitea 仓库，并且项目记录里保存了这个仓库。

初始化或确认 Gitea 项目时，阅读并执行同技能目录下的 `project_bootstrap.md`。
当前会话中该文件位于：

```bash
.agents/skills/agent_board/project_bootstrap.md
```

当前会话关联的看板项目可通过以下命令获取；如果还没有项目记录，系统会自动创建：

```bash
blade kanban project current
```

## 看板状态

- `unassigned`：待分配，还没有指定后台执行方。
- `not_started`：待开始，已指定后台执行方，等待系统自动启动 headless session。
- `in_progress`：运行中，后台 headless session 正在执行。
- `in_review`：审核中，后台执行完成，等待前台会话或用户检查。
- `done`：完成，已结束。
- `archived`：已归档，系统自动收起的历史卡片。

## 看板驱动机制

当一张卡片同时满足以下条件时，后台会自动启动一个 headless session：

1. 卡片状态是 `not_started`。
2. 卡片已分配给智能体。

后台 headless session 启动后会执行卡片内容，并按进展更新看板状态。

因此：

- 前台会话启动卡片时，应把状态设为 `not_started`。
- 不要把待启动卡片直接设为 `in_progress`。
- `in_progress` 表示后台 headless session 已经开始执行。
- 不要继续更新或启动 `archived` 卡片；如需返工，应创建新卡片或在原卡片追加评论重新进入执行流。

创建并启动卡片示例。优先使用这一条命令，不要先创建 `unassigned` 卡片再更新：

```bash
blade kanban create --project-id <项目ID> --title "<标题>" --description "<完整任务说明>" --agent default --solution-id app-dev --role-id default --status not_started
```

## 前台会话工作流程

1. 用户明确要求使用 Agent Board 后，先确认需求目标、范围和验收标准。
2. 执行 `blade kanban project current` 获取当前会话关联的看板项目 ID。
3. 如果需求不清楚，先追问，不要创建模糊卡片。
4. 确认或初始化 Gitea 仓库，并写回项目记录。
5. 创建看板卡片。
6. 用户要求启动时，使用一条 `blade kanban create ... --agent default --status not_started` 创建并启动卡片。
7. 后台完成后，检查 `in_review` 卡片和 PR，再和用户确认结果。

## 卡片写作要求

每张卡片必须自包含，让后台 headless session 不依赖前台上下文也能执行。

卡片描述必须包含：

- 背景：为什么做，当前项目状态是什么。
- 输入：Gitea clone 命令、相关路径、已有信息、约束、用户补充要求。
- 输出：要交付什么。
- 验收标准：完成后如何判断正确。
- 交付要求：如涉及代码或文件修改，必须创建 Gitea PR。

创建卡片示例：

```bash
blade kanban create --project-id <项目ID> --title "<标题>" --description "<完整任务说明>" --status unassigned
```

创建并立即交给同款智能体后台执行：

```bash
blade kanban create --project-id <项目ID> --title "<标题>" --description "<完整任务说明>" --agent default --solution-id app-dev --role-id default --status not_started
```

## 后台 headless session 工作流程

后台 headless session 收到卡片后，应按卡片独立完成工作。

1. 读取卡片内容，确认项目 ID、任务 ID、Gitea clone 命令、输出和验收标准齐全。
2. 把卡片更新为 `in_progress`。
3. clone Gitea 仓库，创建工作分支。
4. 完成开发和验证。
5. 如有代码或文件改动，创建 Gitea PR。
6. 把卡片更新为 `in_review`。
7. 最终结果说明做了什么、验证了什么、PR 链接、剩余风险。

开始执行示例：

```bash
blade kanban update <任务ID> --project-id <项目ID> --status in_progress
```

完成执行示例：

```bash
blade kanban update <任务ID> --project-id <项目ID> --status in_review
```
