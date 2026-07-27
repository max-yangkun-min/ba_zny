---
name: agent_board
description: >-
  已有项目中的明确工作适合后台执行或多智能体协作时使用；负责任务委派、结果验收和返工安排，
  不负责保存项目、维护目录或创建新应用。
---

# Agent Board

看板用于已有项目中的后台协作。它不负责保存项目、移动目录、维护项目说明，也不负责用空仓库、
任务清单或技术流程代替用户能直接体验的成果。

## 何时使用

满足以下条件后再使用：

- 当前 Session 已经关联 Project。若 `blade kanban project current` 表明没有项目，把
  “需要先建立项目”交还主智能体，由主智能体读取 `project-management`；不要在这里兼任项目创建。
- 当前 Workspace 已经有与用户目标相关的模板、交互 HTML、现有应用或其他可检查成果。
- 用户已经看过成果，或明确要求基于现有内容继续完整开发。
- 工作能独立完成并验收，而且主智能体需要继续处理其他事项或并行明显有价值。

小型单点修改、一次性答疑和前台马上能完成的工作无需创建看板任务。

## 创建任务

先读取当前项目：

```bash
blade kanban project current
```

每张卡片必须自包含，描述至少说明背景、输入、约束、输出和验收标准。使用一条现有命令创建并
委派任务：

```bash
blade kanban create --project-id <project_id> \
  --title "<标题>" \
  --description "<自包含任务说明>" \
  --agent default \
  --solution-id app-dev \
  --role-id default \
  --status todo
```

项目不一定是 Git 仓库。平台会根据任务启动时的真实现场自动选择：

- 干净、已有提交且位于明确分支的 Git 仓库：为任务创建临时 worktree，允许并行。
- 非 Git、没有提交、detached HEAD 或有未提交修改：直接使用项目 Workspace，并与主聊天和其他共享任务串行。

不要要求用户选择模式，也不要自行创建平台内部仓库。

## 后台智能体

平台已经把后台智能体放到正确的任务 Workspace：

1. 读取卡片并完成开发与验证。
2. 如果当前目录是任务 Git worktree，使用标准 Git 提交全部任务修改；不要 push。
3. 如果当前目录是共享 Workspace，修改已经直接落在项目中，无需为了交付而强行初始化 Git。
4. 调用 `submit_result`，如平台提示仍有未提交修改，先处理并再次提交结果。

不要自行 clone、创建另一个 worktree、切换 Project Workspace，或调用 Revision/apply/discard 类平台流程。

## 主智能体

后台完成后，平台只把 TaskResult 和交接信息发给派发任务的主智能体：

- 共享 Workspace：信息会说明修改已经直接落地以及采用串行模式的原因。
- Git worktree：信息会包含仓库身份、任务分支、目标分支、起止提交、提交数量和 diffstat；临时 worktree 已清理，任务分支仍保留。

主智能体使用普通 Bash/Git 检查现场，并自行决定 merge、rebase、cherry-pick 或删除任务分支。无需让用户执行技术性的“接受修改”操作。

先检查真实文件、Git 现场和测试证据。验收通过后才标记业务完成：

```bash
blade kanban update <task-id> --project-id <project_id> --status done
```

验收不通过时写清失败证据和期望结果，使用现有评论/返工能力；若当前 CLI 没有合适入口，可重新
创建一项说明清楚的任务。不要为了命令对称新增 CLI，也不要调用 `blade kanban start`。

## 状态语义

- `todo`：待办；分配给智能体后平台自动启动。
- `running`：后台正在执行。
- `review`：后台已交付，等待主智能体检查。
- `done`：业务上已经完成。
- `archive`：历史卡片。

这些状态是平台运行事实和进度投影，不是要求用户或主智能体手工推进的工作流。平台根据真实
后台 Session 维护 `running/review`；主智能体只在实际验收通过后设置 `done`。
