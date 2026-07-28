# 技术设计

## 设计结论

看板只保留三层职责：

- `AgentBoardTask`：业务委派和验收状态。
- `AgentBoardTaskRun`：一次智能体执行的持久生命周期。
- `Session`：该次执行的对话、工具和后台进程现场。

`TaskEvent` 只记录审计和用户可见输出，不参与调度、停止或恢复判断。

```mermaid
flowchart LR
    T[Task<br/>负责人、todo/running/review/done] -->|active_run_id| R[TaskRun<br/>代次、控制状态、Session、Workspace]
    R -->|session_id| S[Session<br/>agent loop、工具、后台进程]
    R --> E[TaskEvent<br/>审计与输出]
```

## 状态模型

### Task 业务状态

```mermaid
stateDiagram-v2
    [*] --> todo: 创建或分配
    todo --> running: 当前 TaskRun 真正进入 agent loop
    todo --> review: 启动失败或启动前停止
    running --> review: 成功、失败或停止
    review --> todo: 发起返工并创建新 TaskRun
    review --> done: 验收通过
    done --> archive: 自动归档
```

### TaskRun 控制状态

```mermaid
stateDiagram-v2
    [*] --> queued: 原子创建执行代次
    queued --> starting: 某个服务实例领取
    starting --> running: Session、Workspace、Solution 均已就绪
    queued --> stopping: 来源 Session 停止
    starting --> stopping: 来源 Session 停止
    running --> stopping: 来源 Session 停止
    starting --> failed: 启动失败
    running --> succeeded: 有效提交结果
    running --> failed: 执行失败
    stopping --> stopped: 执行边界确认停止
```

TaskRun 的 `(task_id, generation)` 唯一。Task 的 `active_run_id` 指向当前代次，所有前向状态更新都用
TaskRun 状态和 `active_run_id` 作条件更新。旧 worker 即使晚到，也不能覆盖新代次的 Task 投影。

## 自动启动

创建智能体任务或把人类任务分配给智能体时：

1. Task 固定写为 `todo`；
2. 创建 `queued` TaskRun，并写入 `active_run_id`；
3. 异步调度器用原子更新把它领取为 `starting`；
4. 每个 TaskRun 创建全新的 headless Session；
5. 准备 Workspace、运行环境和 Solution；
6. 原子把 TaskRun 与 Task 分别改为 `running`；
7. 进入 agent loop。

创建人类任务时不创建 TaskRun，也不创建 Session。

## 返工

返工不是复用旧 Session 继续聊天，而是创建 `generation + 1` 的新 TaskRun 和新 Session。上一轮
Workspace 交接信息可复用，以便重开或继续保留的 worktree；上一轮 Session 历史和控制状态不会进入
新一轮。

## 停止

```http
POST /api/agent-board/projects/{project_id}/board-tasks/{task_id}/stop

{
  "requester_session_id": "<当前来源 Session>"
}
```

停止操作必须满足：

- 认证用户拥有项目；
- requester Session 属于项目；
- requester Session 等于 Task/TaskRun 固化的 `origin_session_id`；
- 当前存在非终态 TaskRun。

平台先原子地把 TaskRun 改为 `stopping`，从而阻断成功、失败和进入运行态等晚到更新；随后取消调度、
停止 agent loop 和派生后台进程，最终收敛为 `stopped`。Task 投影进入 `review`，Session 进入
`interrupted`，Workspace 保留。

## 恢复与多实例

启动恢复只查询非终态 TaskRun，不扫描 `todo + agent`：

- `queued`：重新调度；
- `starting` 且未绑定 Session：退回 `queued` 再调度；
- `starting/running` 且 Session 已为 `completed/failed`：先对账并收敛 TaskRun，禁止重复执行；
- `starting/running` 且 Session 未终态并属于当前服务：恢复后台执行；
- `stopping`：继续完成停止；
- 属于其他服务实例的 Session：由其所有者恢复。

单个项目运行环境不可用时只暂缓该项目，不中断同批其他 TaskRun；daemon 重新连接后，只重试绑定到
该 daemon 的暂缓执行。已有本地后台协程的 TaskRun 不重复恢复。

恢复实现先把 TaskRun 状态、Session 是否存在及其状态、本地协程、服务归属、daemon 过滤和运行
环境可用性归并为纯决策，再执行唯一动作；决策矩阵必须用参数化测试穷举，禁止依赖路由循环中的
分支先后隐式表达状态机。

创建、改派和返工沿用 Session 路由，将执行放在来源 Session 所属服务；停止则按 TaskRun 的
Session 路由。数据库中的 TaskRun 负责跨实例唯一领取，进程内任务表只用于取消本实例协程，不承担
持久一致性。

## 数据库

新增 `agent_board_task_run`：

| 字段 | 说明 |
| --- | --- |
| `id` | 执行代次 ID |
| `task_id/project_id` | 所属任务和项目 |
| `generation` | 任务内递增代次 |
| `state` | `queued/starting/running/stopping/succeeded/failed/stopped` |
| `instruction` | 本轮返工说明 |
| `session_id` | 本轮独立 Session |
| `solution_id/biz_role_id` | 派发时固化的执行身份 |
| `origin_session_id` | 有权停止的来源 Session |
| `execution_json` | Workspace/worktree 交接 |
| `error` | 终态错误 |

Task 增加 `active_run_id`。为保持现有 API，`session_id` 和 `execution_json` 暂时作为当前 TaskRun
的只读投影保留；只有 TaskRun 存储层可以更新它们。TaskEvent 增加 `run_id`，展示当前轮结果时直接
按运行代次过滤。TaskRun 通过外键归属 Task，TaskEvent 通过外键归属 TaskRun；`active_run_id`
是避免双向外键循环的当前代次指针，由创建事务和状态条件更新维护。

SQLite 通过本地补列兼容已有开发库；PostgreSQL 使用正式 Alembic 迁移。

## CLI

```bash
blade kanban create --project-id <id> --title "<标题>" \
  --description "<说明>" --agent default

blade kanban create --project-id <id> --title "<标题>" \
  --description "<说明>" --human "<负责人>"

blade kanban stop <task-id> --project-id <id>
```

`create` 必须二选一指定 `--agent` 或 `--human`，不接受初始状态。`stop` 自动读取
`BLADE_SESSION_ID`。`update --status` 继续服务于人类任务和智能体任务验收。

## 前端

- 新任务只从待办列创建；
- 智能体任务不允许人工拖拽执行状态；
- Web 看板只展示智能体执行状态；来源主智能体通过带 Session 身份的 CLI 停止自己派发的任务；
- 停止、失败和成功由当前 TaskRun 的事件投影显示；
- 人类任务保留通用负责人和状态交互。

## 测试策略

- 存储层：唯一领取、状态 CAS、停止权限、晚到 worker 隔离、新执行代次。
- 协调层：创建即排队、准备完成后才运行、停止全链路、恢复各非终态。
- API/CLI：agent/human 互斥创建、固定 `todo`、来源 Session 停止。
- Schema：SQLite 表和列、Alembic PostgreSQL 迁移、FK 与唯一约束。
- 回归：Workspace/worktree、结果通知、Session 路由、前端类型和 CLI 全量测试。

## 安全与边界

- 停止只授予派发该任务的来源 Session。
- 停止不删除 Task、Session、分支或未提交修改。
- TaskEvent 不能触发执行；伪造日志不会改变控制状态。
- 客户端不能指定 TaskRun 状态、Session 或 Workspace。
- 不为未合并的旧实现保留兼容分支。
