---
name: agent_board
description: >-
  在已有首份成果或可运行基线后，面向复杂应用开发、后台执行和多智能体协作，通过看板卡片与 headless session 持续交付。
---

# Agent Board

Agent Board 是首份成果之后的后台协作能力。它用于把用户已经能够体验的方向持续实现成完整应用，不负责用空仓库、任务列表或 PR 代替首份成果。

## 前置条件

只有同时满足以下条件时才进入 Agent Board：

- 项目已经有与用户目标相关的可运行模板、交互 HTML 或现有应用作为唯一基线。
- 用户已经看过成果，或者明确要求基于该基线继续完整开发。
- 后续工作确实适合拆成多个可独立验收的任务或需要后台持续执行。

前置条件不满足时，回到前台会话先完成并展示首份成果，不要初始化 Gitea 或创建卡片。

## 何时主动使用

满足前置条件后，出现任一情况就优先使用 Agent Board：

- 需求包含多个页面、模块、角色、数据流或验收项。
- 任务可以拆成独立后台卡片，前台只需验收 review/PR。
- 用户要求后台执行、并行开发、分配任务、卡片或多智能体协作。

很小的单点修改、一次性答疑、只需前台马上完成的工作，可以不使用。

## 最少工具调用流程

### 1. 获取项目 ID

如果创建项目消息里已有项目 ID，直接使用它；否则只调用一次：

```bash
blade kanban project current
```

### 2. 一跳初始化仓库

立即执行同目录指南里的 fast path，不要手动 curl Gitea，也不要先 update 再 get：

```bash
bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id <project_id>
```

如果创建项目时导入了 `.include` 目录：

```bash
bash .agents/skills/agent_board/scripts/bootstrap_project.sh --project-id <project_id> --include <.include_path>
```

详细规则见：

```bash
.agents/skills/agent_board/project_bootstrap.md
```

### 3. 创建并启动后台卡片

app-dev / 软件工厂卡片不要依赖 `blade kanban` 的专用快捷参数；使用本 skill 提供的脚本，一条命令完成“分配给默认 app-dev 智能体 + todo 启动”：

```bash
bash .agents/skills/agent_board/scripts/start_app_dev_task.sh create --project-id <project_id> --title "<标题>" --description "<自包含任务说明>"
```

脚本内部只组合通用看板参数：

```bash
blade kanban create --agent default --solution-id app-dev --role-id default --status todo ...
```

如果卡片已存在，使用一条命令交给 app-dev 后台：

```bash
bash .agents/skills/agent_board/scripts/start_app_dev_task.sh update --project-id <project_id> --task-id <task_id>
```

后台启动后，前台不要继续代替后台实现卡片内容；前台负责跟踪 review 状态、检查 PR，并在任务完成后更新和展示同一份项目成果。PR 链接是研发记录，不是面向业务用户的最终交付。

## Gitea 与看板分工

- Gitea 用于代码仓库、分支和 Pull Request。
- 看板用于任务组织、状态流转和后台 headless session。
- 不要使用 Gitea Issue 管理任务。
- 涉及代码或文件修改的卡片，最终必须通过 Gitea PR 交付。

## 状态语义

- `todo`：待办；若已分配给智能体，系统会自动启动后台 headless session。
- `running`：后台正在执行。
- `review`：后台完成，等待前台或用户检查。
- `done`：已完成。
- `archive`：历史卡片，不要继续启动；返工请新建卡片或追加说明后重新进入执行流。

前台启动卡片时设为 `todo`，不要直接设为 `running`。

## 卡片写作要求

卡片必须自包含，让后台不依赖前台上下文也能执行。描述至少包含：

- 背景：为什么做、当前项目状态。
- 输入：Gitea repo/clone 信息、相关路径、约束、用户要求。
- 输出：要交付什么。
- 验收标准：如何判断正确。
- 交付要求：代码/文件改动必须创建 Gitea PR。

推荐描述模板：

```text
背景：...
输入：项目仓库 <owner/name 或 clone URL>；相关路径 ...；约束 ...
输出：...
验收标准：...
交付要求：完成验证后创建 PR，并把卡片更新到 review。
```

## 后台 headless session 工作流

后台收到卡片后：

1. 读取卡片，确认项目 ID、任务 ID、repo、输出和验收标准齐全。
2. 将卡片更新为 `running`。
3. clone Gitea 仓库并创建工作分支。
4. 完成开发和验证。
5. 有改动则创建 Gitea PR。
6. 将卡片更新为 `review`。
7. 汇报改动、验证、PR 链接、可体验成果和剩余风险。

命令：

```bash
blade kanban update <任务ID> --project-id <project_id> --status running
blade kanban update <任务ID> --project-id <project_id> --status review
```
