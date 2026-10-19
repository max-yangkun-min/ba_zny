# 技术设计

## 架构概览

两个独立问题，同一组入口：

1. **死锁**：`from-session` 目前由 Python 业务进程直接向 runner 持有的历史追加 `workspace_change`，branch_tip 是 Python 的陈旧缓存，被 Go 的 `stale_target` 校验拒绝；而写入是同步等待 runner，runner 又正卡在这次工具调用上，于是互等。
2. **身份错位**：普通对话没有 `app-dev` 身份，创建成功后既不升级技能也不进工厂壳。

```mermaid
flowchart LR
  A[智能体调用 platform:project/create] --> B{会话是否 app-dev}
  B -- 否，未同意 --> C[返回需要升级的结果]
  C --> D[智能体用 AskUserQuestion 询问]
  D -- 同意 --> E[带同意标记重试]
  D -- 拒绝 --> F[停止，如实告知]
  E --> G[from-session 建项目]
  B -- 是 --> G
  G --> H[替换会话 Solution 为 app-dev]
  H --> I[runner 按当前 branch_tip 追加 workspace_change]
  I --> J[前端进入项目壳]
```

## 死锁修复：工作区变更记录归 runner

**落点**：`ba/internal/runner/tools/platform.go` 的 `platformRun` 与 Python `agent_board.py` 的 `create_project_from_session`。

- `from-session` 仍然负责建项目、关联会话、搬迁/复制工作区、清空独立 `workspace_path`、转移端口租约，并在失败时回滚；但它**不再**调用 `manager.history_store(session_id).append(...)`。
- 接口响应体增加一个 `workspace_change` 字段（`from/to/copy_current_files/source/project_id/project_name/files_copied`），它就是 runner 要追加的记录数据。
- `platformRun` 在 `project` 分支解析响应的 `workspace_change`，构造 `loop.ToolResult{Metadata:{"workspace_changed":true,"workspace_change":change}, AppendRecords:[{Kind:"workspace_change", Extra:{"data": change}}]}`，并**移除**当前的直接 `d.cwdState.CommitWorkspace(...)`。
- 之后由既有链路接管：`commitToolRecords` 追加记录（`requires_confirmation=true`）→ `server.CommitWorkspaceChange` 服务端更新 `workspace_path` → `ApplyCommitted` 用记录里的 `to` 更新 CWD。这与 `dispatch.go:78` 的既有约定一致。

**为什么这样能消死锁**：追加发生在 runner 自己的 run 内，用的是 runner 内存里的 `ActiveBranch`，天然等于当前尖端；且不再有「Python 同步等 runner、runner 等 Python」的环。`CommitWorkspaceChange` 由 runner 在 append 之后调用，此时 runner 本身在推进，不存在互等。

**超时**：`deps.py` 注册的 `request_sync(..., timeout=None)` 改为有限值，避免任何未来的写入路径再次无限挂起。超时要能被识别为「写入未确认」，不得静默成功。

**幂等**：`from-session` 已用 `store.get_by_session() is not None → 409` 挡住重复创建；`CommitWorkspaceChange` 已有「record 已存在则跳过」语义（`applyHistoryWrite` 先按 `command_id` 查重）。保持不动。

## 同意与升级

### 工具层

`platform:project/create` 增加可选参数 `upgrade_solution`（布尔，默认 `false`）。Go 侧把它放进请求体。

### 服务端 `from-session`

在既有前置校验之后、复制工作区之前增加分流：

- 会话 `solution_id == app-dev`：走既有路径（含自动关联的项目）。此时 `upgrade_solution` 无意义，忽略。
- 会话非 `app-dev` 且 `upgrade_solution != true`：返回 `409`，`detail` 明确说明「当前会话还不是软件工厂会话，需要用户确认后升级」，并给出可判定的机器可读标记（响应体带 `code: "solution_upgrade_required"`），供智能体区分于其他 409。
- 会话非 `app-dev` 且 `upgrade_solution == true`：先建项目、关联、搬迁工作区（与既有逻辑一致），成功后调用 `engine.replace_session_solution_snapshot(session_id, app-dev 内置 Solution, solution_identity=BuiltinSolutionRef("app-dev"), biz_role_id="default", preserve_user_skills=True)` 完成身份替换；任一步失败走既有回滚，并额外恢复原 Solution 与技能快照。
- 聊天分组会话：保持既有 `409`，不进入升级。

### 身份替换

复用 `Engine.replace_session_solution_snapshot`（Studio reset 已在用同一条路径）。`app-dev` 是内置方案，`source_ref = BuiltinSolutionRef("app-dev")`，技能从镜像内置目录物化到会话技能目录，`preserve_user_skills=True` 保留用户自建技能。替换与建项目在同一 `persist_session_project` 事务性块内，失败一起回滚。

### 前端

普通对话的 `ChatRouteBridge` 目前对 `general_chat` 直接短路，不消费项目归属。升级成功时服务端广播 `session:updated`（含 `project_id`）与 `workspace:changed`；前端在收到带 `project_id` 的 `session:updated` 后，通过会话详情重新解析 `solution_id`，若已变为 `app-dev` 则走既有 `getSolutionSessionRoute` 进工厂壳。不新增事件类型，复用现有 `session:updated`。

### 智能体侧

`project-management` Skill 增加一段：普通对话中需要创建项目时，先用 `AskUserQuestion` 询问是否升级为软件工厂项目；同意则带 `upgrade_solution=true` 重试，拒绝则停止。`platform:project/create` 的目录描述改为与实现一致（目标必须是尚不存在的新目录，或明确说明支持注册已有目录——按实现选后者不成立，故描述改为「新目录」）。

## 测试策略

- Go：`platformRun` 对 `project` 域返回 `AppendRecords`（`workspace_change`）且不再直接 `CommitWorkspace`；`platformtools.Validate` 接受 `upgrade_solution`。
- Python：`from-session` 对非 app-dev 且未同意返回 `solution_upgrade_required`；同意后身份变为 `app-dev` 且技能快照替换；失败回滚后身份与会话历史保持原样；重复请求幂等。
- 前端：`session:updated` 带 `project_id` 且会话 `solution_id` 变为 `app-dev` 时进入工厂壳；历史通道与流式通道结果一致。
- 回归：`tests/test_flexible_workspace.py` 既有的项目创建用例全部保持通过（改的是记录归属，不是可见结果）。

## 安全考虑

- 升级身份仍受会话归属校验（`user_id`）与聊天分组限制保护。
- 升级只允许到内置 `app-dev`，不接受调用方指定任意 solution。
- 工作区变更记录由 runner 追加，服务端继续做 `update_workspace_path` 的所有权校验。
