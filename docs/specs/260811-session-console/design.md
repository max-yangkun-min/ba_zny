# 技术设计

## 架构概览

会话控制台是一层**薄读写面**，架在现有会话/编排设施之上，不新增会话生命周期状态机、不新增会话级持久态。核心思路：

- **读**：在现有 `engine.list_sessions` 查询之上，加一层"运行态富化"——把 DB 的粗粒度 `status` 与内存权威 `_running_tasks`（及 daemon 在线态）合并成派生 `run_state`，并 join `agent_board_session` 得到 `source`。
- **写**：停止/复活各一个 REST 接口，内部**复用**既有停止链路（`engine.stop`）与看板恢复链路（`recover_task_runs` / `plan_task_run_recovery`），只是把它们从"WebSocket / daemon 重连"入口扩展出"REST 手动"入口。

```mermaid
flowchart TB
  subgraph Web[会话控制台页 /sessions（轻量，REST 轮询）]
    L[列表轮询 3-5s] --> API
    S[停止按钮] --> API
    R[复活按钮] --> API
  end
  API[BladeClient / apiFetch] --> BE

  subgraph BE[server 路由层]
    LC[GET /api/sessions/console]
    ST[POST /api/sessions/:id/stop]
    RS[POST /api/sessions/:id/resume]
  end

  LC --> ENR[运行态富化\nrun_state + source]
  ENR --> IDX[(SessionIndex\nengine.list_sessions)]
  ENR --> ORC[ChatOrchestrator._running_tasks]
  ENR --> DR[DaemonRegistry.is_online]
  ENR --> ABS[(agent_board_session)]

  ST --> STOPCORE[shared stop_session()]
  STOPCORE --> ENGSTOP[engine.stop → task.cancel]
  STOPCORE -.cluster/daemon.-> PROXY[owner 进程代理]

  RS --> RESUMECORE{source == board_task?}
  RESUMECORE -- yes --> ABREC[看板恢复路径\nplan_task_run_recovery=RESUME]
  RESUMECORE -- no --> CHATRESUME[reconcile stale → 重启 loop\n注入"从历史继续"]
```

## 权限模型

- 复用现有 `user_admin` 表 + `_require_admin`（`routes/admin_env.py`）。不新增角色概念。
- 三个接口统一从 `Depends(get_current_auth)` 拿 `auth`，再判是否 admin（`user_db.ensure_admin_from_env_or_bootstrap(...)`）。
- 跨用户是**平台安全不变量**，服务端强制：
  - 列表 `target_user_id`：非 admin 传非本人 → 403；admin 可传任意 user_id 或 `all`。
  - 停止/复活：`session.user_id == caller` 或 caller 是 admin，否则 403。复用 `sessions.py` 现有 `_get_owned_session` 的所有权校验，扩展出"admin 放行"分支。
- 非 admin 响应继续走 `_session_to_dict` 的 `is_owner` 脱敏，不泄露他人 `user_id`。

## 数据 / 派生态

不新增表、不新增列。`run_state` 与 `source` 都是**响应期派生**：

### run_state 计算（服务端单一实现）

放在 `sessions_helpers.py` 一个纯函数 `derive_run_state(info, *, is_live)`：

| DB status | is_live（内存/daemon 判定） | run_state |
|---|---|---|
| running / created | True | `live` |
| running / created | False | `stale`（僵尸，可恢复）|
| interrupted | — | `interrupted` |
| waiting_for_input | — | `waiting` |
| completed | — | `completed` |
| failed | — | `failed` |

`is_live` 来源（按优先级）：

1. **本进程**：`engine` 暴露的 `has_running_chat(session_id)`（已存在 `_has_running_chat` → `running_tasks.get(id)` 未 done）。
2. **绑定 daemon**：会话在 `session_runtime` 表 `runtime_type="daemon"` 时，用 `DaemonRegistry.is_online(daemon_id)` + 该 daemon 的 `AgentBoardTaskRun.state` 非终态 判定。
3. 离线单机部署（本产品的主部署形态）下只有本进程，(1) 即为权威——这也是把逻辑做薄的前提。

> 说明：`live` 的时长/轮数——时长用 `updated_at`（进入 RUNNING 的时刻）到 now 的差；轮数需 orchestrator 暴露当前 turn（见"需 orchestrator 补的读接口"）。若拿不到实时轮数，退化为只显示时长 + `max_turns` 上限，不阻塞本功能。

### source 计算

批量查 `agent_board_session`（`session_id in (...)` 一次取回），映射 `session_type` → `source`；无记录即 `chat`。避免 N+1。

## API 设计

### 1. `GET /api/sessions/console`

新建**专用只读端点**（而非改造 `GET /sessions`），原因：控制台的富化（run_state / source / 时长轮数 / 跨用户）与侧栏分页列表关注点不同，混进 `GET /sessions` 会给性能敏感的侧栏增负。但**底层查询复用** `engine.list_sessions`（不复制查询逻辑）。

Query 参数：

- `target_user_id: str | None`——admin 专用；非 admin 传非本人 → 403；缺省=本人。admin 传 `all` → 不加 user 过滤（复用 `_build_filters` 中 `user_id=None` 的路径）。
- `run_state: str | None`——按派生态过滤（`live` / `stale` / `interrupted` / …）。注意派生态是响应期计算，`live`/`stale` 无法下推 SQL：先按 DB `status` 粗筛（`live`/`stale` 都来自 `running`/`created`），再在内存富化后按派生态精筛。
- `limit` / `offset`——分页。

响应：`{ items: ConsoleSessionItem[], total, limit, offset }`，`ConsoleSessionItem`：

```
id, intent, source, run_state, status(原始),
user_id, username (仅 admin 视角有值),
created_at, updated_at, elapsed_seconds(live 时),
turns_used / max_turns (可拿到时), runtime_type, daemon_id
```

### 2. `POST /api/sessions/{id}/stop`

- Body 可空；返回 `{status: "stopping" | "not_running"}`，**立即返回**。
- 提取一个共享函数 `stop_session(session_id, *, caller_user_id, is_admin)`，供本 REST 端点与现有 `socketio_handlers.chat:stop` 共同调用——把 `chat:stop` 里 `request_task_session_stop` + `engine.stop` + 置 INTERRUPTED + 广播 `chat:end` + 集群 owner 代理这段逻辑收敛进去。**这是本设计里唯一必须防"各写一份"的点**（对应 coverage-scan 的"改一个入口漏另一个"）。
- 集群/daemon 路由沿用 `_socket_session_route_proxy.chat_stop` 已有能力；REST 端点若发现 session 归属别的节点，同样代理。

### 3. `POST /api/sessions/{id}/resume`

- 前置：`run_state` 必须是 `stale` 或 `interrupted`；若 `live` → 409/拒绝（复用 orchestrator already-running 防护）。
- 分支：
  - `board_task` 会话：调用看板恢复路径。把 `_agent_board_task_runs.py` 里 `RESUME` 分支的"组装 recovery_message + `_start_run_background`"抽成可手动触发的函数（当前只由 daemon 重连 `recover_task_runs` 调用），REST 端点复用它。
  - 其他会话：先把僵尸 `running` 收敛（`_finish_interrupted` 语义 → `interrupted`），再走"注入系统消息重启 loop"——即以一条 `recovery_message`（"服务已恢复，请从当前历史与工作目录继续未完成的工作"）作为新 user/system turn 触发 `engine.chat(...)`，让 `agent_loop` 用持久 history 续跑。
- 返回 `{status: "resumed"}`；实际 loop 在后台跑，前端靠下一轮列表轮询看到 `live`。

### 生成类型 & SDK

- 新端点的响应/入参类型需过 `cd web/packages/agent-client && pnpm gen:types:check`（CI 会跑）。
- 停止/复活/控制台列表若要进 SDK，加在 `agent-client` 的 `SessionsResource`；**调试相关不得进 SDK**（本功能非调试，可进）。前端 `agent/api/sessions.ts` 转发到 `BladeClient.sessions.*`，或用 `apiFetch<T>("/api/...")`。

## 前端设计

- **路由**：新增顶层轻量页 `/sessions`（会话控制台），登录即可访问；不是 Studio 专属（Studio 偏管理）。
- **数据**：`@tanstack/react-query` `useQuery` + `refetchInterval`（3–5s，`refetchIntervalInBackground: false`，页面不可见暂停）。全部经 `sessionsApi`（BladeClient），不用原生 fetch。
- **布局**：一张精简表/列表——意图、来源标签、运行态徽标、时长/轮数、操作（停止/复活）。用户筛选下拉仅 `is_admin` 时渲染（`useAuthStore(s => s.user?.is_admin)`）。
- **判定逻辑不各写一份**：`run_state` 由服务端给，前端只做 badge 文案/颜色映射（纯展示），不在前端重算"是否在跑"。这条同时约束 `apps/web` 与 `agent-react`——本页只做进 `apps/web`，但停止/复活能力若将来 SDK 侧要用，判定仍以服务端派生态为准。
- **弱网**：页面不挂聊天 socket；停止/复活是即时 REST，点击后本地乐观置灰 + 下轮轮询纠正。

## 测试策略

- **host 单测**：`derive_run_state` 全表映射；stale 判定（DB running 但无 task）；`source` 派生（无 agent_board_session → chat；各 session_type 映射）。用 `tmp_path` DB，注入假的 `has_running_chat`。
- **停止共享函数**：owner/admin/他人 三种权限；running / not-running（幂等）；确认 `chat:stop` 与 REST 走同一函数（断言调用同一实现，防回归各写一份）。
- **复活**：普通会话僵尸恢复重启 loop（用零延迟注入的 fake loop 断言注入了 recovery_message 且置 live）；board_task 走看板恢复路径（mock `plan_task_run_recovery`）；live 会话拒绝重入。
- **权限 e2e**：非 admin 传他人 `target_user_id` → 403；admin 跨用户列表含他人 user_id/username；非 admin 响应脱敏。
- **流式 vs 历史一致性**：复活后事件序列两通道一致（本仓库返工最多的一类，必测）。
- 并行约定：默认离线、`tmp_path`、无固定端口、无长 sleep（用 fake clock / 条件轮询）。

## 安全考虑

- 跨用户读/写严格 `_require_admin` 服务端守卫，前端 `is_admin` 仅控件级，不作边界。
- 停止/复活对不属于自己的会话，非 admin 一律 403，且不通过响应差异泄露会话是否存在（对齐现有 `_get_owned_session` 的 404/403 语义）。
- 复活注入的 recovery_message 是**系统可信内容**，但被恢复会话的历史与工作目录仍是不可信输入，沙盒/租户隔离继续适用——复活不放宽任何执行边界。
- 不新增版本校验、不新增环境变量、不落新表——符合兼容性与部署不变量。

## 覆盖面自查结论（编码前）

- **谁调用停止/恢复**：REST（新）+ Socket.IO `chat:stop`（旧）+ daemon 重连自动恢复（旧）——停止收敛到共享函数；恢复的 board_task 复用看板路径，避免三入口三套。
- **谁消费列表**：控制台页（新）；生成 REST 类型 `gen:types:check`；不进调试 SDK 限制（本功能非调试）。
- **输入形态**：会话 `status` 六态 × `is_live` 真假 × `source` 三类 × runtime（本进程 / daemon / sandbox）× 权限（owner / admin / 他人）。每种形态结论要么"支持"要么"明确报错（403/409）"。
- **时序**：停止后立即返回不等清理；复活时 already-running 防重入；页面卸载暂停轮询；同会话并发停止/复活幂等；集群 owner 代理。
