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

- 当前 Session 已经关联 Project。若 `lazy_tool_run` 的 `platform:kanban/project_current` 表明没有项目，先交还主智能体
  核对入口和平台的自动项目关联；只有确认是未关联的旧/直连入口且存在历史草稿时，才由主智能体读取
  `project-management` 执行补救。不要在这里兼任项目创建。
- 当前 Workspace 已经有与用户目标相关的模板、交互 HTML、现有应用或其他可检查成果。
- 用户已经看过成果，或明确要求基于现有内容继续完整开发。
- 工作能独立完成并验收，而且主智能体需要继续处理其他事项或并行明显有价值。

小型单点修改、一次性答疑和前台马上能完成的工作无需创建看板任务。

## 创建任务

先用 `lazy_tool_inspect`（`tool="platform:kanban/project_current"`）查看参数，再通过 `lazy_tool_run` 读取当前项目：

```json
{"tool":"platform:kanban/project_current","arguments":{}}
```

示例中的数字替换为实际项目号和任务号。每张卡片必须自包含，描述至少说明背景、输入、约束、输出和验收标准。首次调用其他工具时分别用 `lazy_tool_inspect` 获取对应完整标识的参数。使用平台工具创建并
委派任务：

```json
{"tool":"platform:kanban/create","arguments":{"project_id":123,"title":"<标题>","description":"<自包含任务说明>","assignee_type":"agent","assignee_name":"default"}}
```

如果任务需要未来由人类负责人处理：

```json
{"tool":"platform:kanban/create","arguments":{"project_id":123,"title":"<标题>","description":"<自包含任务说明>","assignee_type":"user","assignee_name":"<负责人 username>"}}
```

两类任务创建时都由平台初始化为 `todo`。分配给智能体后会自动调度，后台真正开始执行时平台
自动改为 `running`；分配给人类则保持 `todo`。创建时不要传状态，也不要调用额外的启动命令。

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

后台智能体完成工作后，平台会自动通知主智能体，因此主智能体不需要用 sleep 之类的方式反复
轮询等待后台任务结束。

后台完成后，平台只把 TaskResult 和交接信息发给派发任务的主智能体：

- 共享 Workspace：信息会说明修改已经直接落地以及采用串行模式的原因。
- Git worktree：信息会包含仓库身份、任务分支、目标分支、起止提交、提交数量和 diffstat；临时 worktree 已清理，任务分支仍保留。

主智能体使用普通 Bash/Git 检查现场，并自行决定 merge、rebase、cherry-pick 或删除任务分支。无需让用户执行技术性的“接受修改”操作。

先检查真实文件、Git 现场和测试证据。验收通过后才标记业务完成：

```json
{"tool":"platform:kanban/update","arguments":{"task_id":456,"project_id":123,"status":"done"}}
```

验收不通过时写清失败证据和期望结果，使用现有评论/返工能力；若当前工具没有合适入口，可重新
创建一项说明清楚的任务。不要额外启动任务，创建后由平台自动调度。

如果任务已经没有价值、方向发生变化、与其他任务冲突，或继续执行可能造成损失，主智能体可以
停止当前 Session 自己派发的智能体任务：

```json
{"tool":"platform:kanban/stop","arguments":{"task_id":456,"project_id":123}}
```

停止不是暂停，也不会回滚已经产生的文件修改。停止后先检查保留的现场，再决定返工、接受部分
成果或结束处理。不能停止其他 Session 派发的任务。

## 状态语义

- `todo`：尚未开始；智能体任务会自动调度，人类任务等待负责人处理。
- `running`：后台已经真正开始执行。
- `review`：后台已交付，等待主智能体检查。
- `done`：业务上已经完成。
- `archive`：历史卡片。

这些状态是平台运行事实和进度投影，不是智能体启动协议。平台根据真实后台 Session 维护智能体
任务的 `running/review`；主智能体只在实际验收通过后设置 `done`。
