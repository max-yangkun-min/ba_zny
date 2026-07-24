# 软件工厂灵活工作区技术设计

## 架构概览

系统将路径状态分为两个作用域：

```mermaid
flowchart LR
  S[独立 Session] -->|唯一可变值| SM[Session.workspace_path]
  SM --> C[聊天与工具消费者]
  S -->|blade project create| P[Project]
  P -->|唯一固定值| PW[Project.workspace_path]
  PW --> C
  PW --> B[看板调度]
  B -->|共享目录| L[WorkspaceLease]
  B -->|干净 Git| W[临时 worktree]
```

`SessionManager.sandbox_workspace_for_session()` 成为 Host 内的统一读取入口。Server 在初始化 AgentBoardStore 后向 SessionManager 注册 Project workspace resolver；resolver 命中时优先返回 Project 值，否则读取 Session Meta。

Project 的 `workspace_path` 存储 runtime 可见的规范绝对路径。Sandbox 通过既有 `/root` 与用户 Home 映射解析，daemon 保留 daemon 返回的原生路径，并只在绑定的 daemon 上执行。

## 数据模型

### Session

`sessions` 新增：

```text
workspace_path TEXT NULL
```

新 Session 创建完成并确定 runtime 后写入默认路径。Project Session 查询工作区时忽略此列并读取 Project；关联 Project 成功后清空此列，避免双重真相。

### Project

`agent_board_project`：

```text
workspace_path TEXT NOT NULL
```

移除运行语义中的 `dir_path`、`code_source` 和隐藏版本库地址。既有 `create_mode` 只作为创建入口来源信息保留，不参与工作目录或 Git 策略判断。Project 创建后不提供 workspace_path 更新接口。

### Task 执行信息

任务增加可空执行交接字段：

```text
execution_json TEXT NULL
```

JSON 只保存本次运行事实：

- shared_workspace：workspace_path、serial_reason、changes_already_applied
- git_worktree：runtime 命名空间中的 repo_root、worktree_root、workspace_path，以及 branch、target_branch、base_sha、head_sha、short_id、repo_identity 稳定哈希、commit_count、diffstat

不建立 ChangeRevision 表或对象。

## 状态目录

```text
Server session state/
├── meta/history/events/compaction
└── solution + skill snapshots

runtime Home/
├── ~/.blade/runtime/<session-id>/
│   ├── bg_tasks/
│   ├── bg_logs/
│   └── skills/
├── ~/.blade/worktrees/<project-id>/<short-id>/
├── ~/智能助手工作空间/<session-id>/
└── ~/projects/<human-readable-name>/
```

现有 `session_root/workspace/.agent` 运行文件迁到 `~/.blade/runtime/<session-id>` 对应 host 路径。内置 Skill 继续全局只读挂载；会话 Skill 的事实源留 Server，运行副本物化到 runtime state。

## 动态工作目录

`ToolCallContext` 增加 cwd resolver。agent loop 在审批与执行每个工具调用前创建当前上下文，避免同一轮内持有旧 cwd。

```mermaid
sequenceDiagram
  participant A as 智能体
  participant L as agent loop
  participant M as SessionManager
  participant T as 工具
  A->>L: CD(path, copy)
  L->>M: current workspace
  L->>T: call with current cwd
  T->>M: 原子更新 workspace_path
  T-->>L: workspace_changed
  A->>L: Bash/Read/Write
  L->>M: 重新读取 workspace
  L->>T: call with new cwd
```

顶级 CD 使用 Host provider，负责：

1. 判断 Session 是否已经关联 Project；
2. 在当前 runtime 验证目标；
3. 可选无覆盖复制；
4. 提交 Session workspace_path；
5. 持久化并发出 workspace_change。

复制事务先扫描冲突，再记录本次创建的文件/目录；异常时只回滚本次创建项。`~/.blade` 是唯一硬性排除根，不建立更大的保留目录策略。

## Project 创建与导入

### 普通会话升级

CLI 新增 `blade project create <path>`，调用携带 Session token 的 REST API：

```text
POST /api/agent-board/projects/from-session
{ "path": "/root/projects/customer-portal" }
```

Server 根据当前 Session 生成项目名称建议；相同路径原地登记，不同路径创建并复制。数据库写入、Session 关联和路径切换组成一个应用事务；目录操作失败或数据库失败时回滚本次目标。

### 本地目录导入

```text
POST /api/agent-board/projects/import-local
{ "workspace_path": "...", "name": "..." }
```

目录选择由当前 runtime/daemon 完成。平台验证目录后原地登记，并创建首个 app-dev Session。

### Git 导入

```text
POST /api/agent-board/projects/import-git
{ "repo_url": "...", "parent_path": "...", "name": "..." }
```

服务端根据 URL 计算仓库目录名并返回 preview；执行时在当前 runtime 运行 `git clone`。只有 clone 成功后才创建 Project 与 Session；失败只删除本次新建的目标。

软件工厂首页直接发送改为普通 `/api/sessions` 创建 app-dev Session，不调用 Project API。

## Workspace Change 协议

历史事件：

```json
{
  "kind": "workspace_change",
  "loop_name": "root",
  "data": {
    "from": "/root/a",
    "to": "/root/b",
    "copy_current_files": true,
    "source": "tool:CD",
    "tool_call_id": "call_x",
    "project_id": null,
    "project_name": null,
    "files_copied": 12
  }
}
```

Python ProjectionBuilder 与 TypeScript history/stream builder 同时支持该事件，生成 `system_notification` block。Socket patch 仍携带 `workspace_changed`，用于刷新目录树、watcher 和目录标识。

## 看板调度

### 能力检查

按顺序执行：

1. `git rev-parse --show-toplevel`
2. `git rev-parse --verify HEAD`
3. `git symbolic-ref --short HEAD`
4. `git status --porcelain --untracked-files=all`

任何一步不满足 worktree 条件即返回明确 `serial_reason`。只在符合条件后创建 8 位 Base32 ID 和任务分支。

### 共享目录

`WorkspaceLeaseRegistry` 是进程内按 `(runtime_binding, normalized_workspace_path)` 建立的异步锁。看板任务持有整个 headless run；项目主聊天通过 ChatOrchestrator 的同一 resolver 进入锁。BgBash 不占用锁。

### Git worktree

`TaskWorkspaceManager` 负责短时 Git 管理动作：

```mermaid
sequenceDiagram
  participant P as 平台
  participant T as 看板智能体
  participant M as 主智能体
  participant G as Git
  P->>G: worktree add -b task branch
  P->>T: task_workspace
  T->>G: 修改、测试、commit
  T->>P: submit_result
  P->>G: 检查 clean 并读取交接字段
  P->>G: worktree remove + prune
  P-->>M: child_completed(TaskResult + Git handoff)
  M->>G: 标准 Git 检查与整合
```

worktree 目录由平台创建和清理，任务分支由主智能体处理。创建/清理使用每个 repo_identity 的短时 RepoAdminLock。

## submit_result 校验

`SubmitResultToolProvider` 接受可选异步 validator。validator 返回错误时 ToolResult 标记 `is_error=true`，agent loop 因 terminal tool 失败而不结束；看板智能体可 commit 后重试。验证成功才形成 terminal payload。

## 删除与失败恢复

- Session/Project 成功创建后，Workspace 视为用户文件，平台正常删除流程不删除它。
- Project 删除停止任务、回收已登记 worktree、删除关联平台状态与数据库记录。
- from-session/Git import 的失败事务只回滚本次新建的目标。
- 服务启动扫描未完成 task execution 登记：有效任务可恢复，无主 worktree 经 `git worktree list` 交叉确认后回收。

## API 与前端改造

- Project REST DTO 使用 `workspace_path`。
- 移除 changes/Revision API、路由、页面与导航。
- Project Git 页面直接读写 Workspace Git，不调用隐藏 repository。
- 软件工厂首页 ChatInput 增加一个“导入”按钮，弹窗中选择本地目录或 Git。
- workspace_change 通知在 MessageList 中持久显示，并驱动项目/文件树 query 失效。
- 所有新增请求使用 `apiFetch` / `apiFetchResponse`。

## 测试策略

### 单元测试

- Session/Project workspace resolver 与数据库持久化。
- CD 必填参数、Project 拒绝、无复制切换、隐藏文件复制、冲突与回滚。
- ToolCallContext 同轮动态 cwd；Bash cwd_reset_note 保留。
- Project 原地登记、复制创建、失败回滚、不自动 Git。
- Git 状态分类、short ID、子目录映射、worktree 创建/交接/清理。
- submit_result 未提交修改拒绝且运行继续。
- Project/Session 删除不删除 Workspace。
- Python/TypeScript workspace_change 历史与流式投影一致。

### 集成测试

- 本地目录导入与 Git 导入 API。
- 软件工厂首页直接发送只创建 Session。
- 主会话收到准确 origin task handoff。
- clean Git 并行与 dirty Git 串行。

### 回归检查

- `uv run pytest` 相关 Python suites。
- `cd cli && make test`。
- `cd web && pnpm lint && pnpm typecheck`。
- Factory V3 路径的浏览器端到端验证。

## 安全与可信环境边界

系统运行于可信内网，智能体本来就能在绑定 runtime 中执行 Bash。本改造只保持现有租户、runtime 和鉴权边界，并阻止把 `~/.blade` 当作 Workspace；不额外防御智能体故意绕过约定，也不引入 ownership、provider 切换或路径审批状态机。
