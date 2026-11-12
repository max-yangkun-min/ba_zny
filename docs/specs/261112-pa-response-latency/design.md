# PA 响应延迟与 BA 历史结算查询治理

关联 #4415（BA `RunResult` 大历史重复解码）与 #4433（PA SQLite 热路径索引、`events` 膨胀、快照 N+1 与后台结算循环空转）。同时守住 #4132 主链路不变量 I1–I5。

## 问题与根因

PA 服务运行在单线程 Node.js 进程上，数据库使用同步 `node:sqlite`；每一次未走索引的全表扫描、无变化的同步 `UPDATE`，或大体积 JSON 响应解析都会直接阻塞 HTTP 与 SSE 主事件循环。线上预览环境与大历史会话实测暴露出两层叠加瓶颈：

### 1. BA 会话终态与消息读取放大（#4415、#4433）

1. **`GET /api/sessions/{session_id}/runs/{run_id}` 全量解码主历史**：`HistoryHandler.RunResult` 原先走 `FileHistoryLoader.LoadRoot -> ReadRootHistoryAt`，每次轮询都读取整份 `session.jsonl`、逐行 `json.Unmarshal` 为 `sessions.Entry`，并打开物化所有轮次的 `tool-results/*`。在约 32MB 主历史样本上单次耗时约 655ms，占 BA CPU 采样 61.7%（#4415）。
2. **`GET /api/sessions/{session_id}/messages` 无过滤且提前全量物化**：PA 在 `Engine.readDeliveryHistory`、`QuestionBridge`（问题来源与 `executionId` 核对）和 `tools.ts`（`ask_user_answer` 兜底归属）中只需要指定 `input_run_id` 或 `tool_call_id` 关联条目，却每次拉取并物化完整活跃分支与全部历史 `tool-results/*`。

### 2. PA SQLite 查询计划与后台 3 秒结算循环放大（#4433）

1. **热路径缺少索引与 SQL 过滤下推**：
   - `commands` 缺少 `(conversation_id, status, created_at)`、活跃状态部分索引、投递错误部分索引，以及 `(owner, kind, json_extract(payload, '$.messageId'))` 表达式索引；发送消息幂等去重与后台派发/结算均触发全表扫描。
   - `activity_runs`、`conversations`、`debug_records`、`work_records` 缺少热路径复合索引；`Engine.dispatch` 的 `OR` 条件使优化器放弃索引。
   - `Store.snapshot` 先查出当前 owner 全部未归档会话及所有消息，再在内存按 `conversationId` / `role` 过滤；`Engine.snapshot` 随后对每个会话逐条查询 `commands`（N+1）。
   - `events` 表仅承担单调 `sequence` 分配与短期 SSE 断线重连补发，但从未清理旧行，表体积随运行时间单调增长。
2. **后台循环重复执行与未收口状态**：
   - `Engine.process()` 单轮无任何派发或结算推进时仍无条件执行第二次 `settleLedger()`。
   - 会话进入 `waiting_for_input` 后，`activity_runs.status` 保持 `running` 以等待后续回答，但 `settleLedger` 每 3 秒仍重新请求 `/messages` 并写入重复 `conversation` 事件。
   - 停止任务时仅收口 `pending/sending/sent`，漏掉已被 steer 合流的 `steered` 命令；已处于 `stopped` 的任务若残留 `sending/sent/steered` 命令也无法自愈，导致后台持续轮询。
   - `Ledger.consume` 与 `DeliveryRecovery.clear` 在状态未变时仍执行同步 SQLite `UPDATE`。
   - `sendPrepared` 后立即触发的首轮 `settleLedger` 若早于 runner 写入 `run_start`，会给命令打上 3 秒 `queue_pending` 退避（`result_unknown`）；随后流式/回执已绑定 `execution_id` 时，残留退避窗口仍把终态结算推迟到下一轮退避到期。
3. **预存参数绑定缺陷**：`goal-recovery.ts` 将可选的 `continuation.checkedAt` / `actionId` 原样传给 `node:sqlite` 预编译语句，`undefined` 触发 `ERR_INVALID_ARG_TYPE`。

## 不变量

本方案严格保持 #4132 I1–I5：

- **I1（输入必达且重试不重复消费）**：`commands_owner_kind_message` 表达式索引只加速同一谓词，不改变 `requestId` / `messageId` 幂等判定；未绑定 `execution_id` 且处于 `result_unknown` 的请求仍走 `getRequestEvidence` 核对。
- **I2（运行、提问与恢复期间后续输入可继续）**：`waiting_for_input` 仅跳过已记录暂停态的重复 `/messages` 拉取与事件广播，`activity_runs` 仍维持可继续状态；新答案或后续输入到达时照常推进。
- **I3（工具路由及持久发布可用）**：`/messages?input_run_id=` 与 `/messages?tool_call_id=` 在活跃分支 + 注解上精确筛选后再按需物化匹配条目的 `tool-results/*`，不漏掉恢复回答 `ask_user_answer` 与源 `tool_calls` 条目。
- **I4（实时、历史与恢复对终态一致）**：`ReadRunResultAt` 仍以持久 `session.jsonl` 中最新的 `kind == "run_end"` 记录为唯一权威来源，不用内存标记、idle 或 stop ACK 替代持久终态。
- **I5（结果按持久请求、执行与问题身份归属）**：`execution_id` 首次绑定时清理发送前残留的瞬态 `queue_pending` 错误，但一旦进入真实 `result_unknown` 核对失败仍保留退避；`events` 裁剪保留每个 `(owner, kind)` 的最大 `sequence` 行，保证重启前后单调序号永不回退。

## 设计方案

### 1. BA `ReadRunResultAt` 固定分块倒序扫描（#4415）

新增 `ba/internal/host/sessions/run_result.go` 的 `ReadRunResultAt(workspace, sessionID, runID)`，并通过 `runResultLoader` 接入 `HistoryHandler.RunResult`：

- 通过 `withSessionHistoryOpenAt` 复用现有的目录安全打开（`O_NOFOLLOW`、现代工作区布局检查、不存在返回 `404`、旧布局返回 `410`）。
- 按 `64KB` 固定窗口从 `session.jsonl` 文件尾部倒序 `ReadAt`：
  - 兼容活跃写入端崩溃留下的末尾半截 UTF-8 字符（仅忽略最后一个 `\n` 之后尚未提交的不完整后缀；已提交行若出现非法 UTF-8 仍报错）。
  - 对跨分块超长行先定位起止偏移再单次读取，避免逐块前置拼接产生 $O(K^2)$ 拷贝。
  - 在调用 `decodeHistoryLine`（`json.Unmarshal`）前用字节级预筛同时检查 `"run_end"`（含低位 ASCII `\u005/\u006/\u007` 转义兼容，排除 Go 默认 HTML 转义 `\u003c/\u003e/\u0026` 假阳性）与目标 `runID`。
  - 不打开 `subagents/*` 与 `tool-results/*`。32MB 主历史且目标 `run_id` 仍在运行的最坏场景下，单次调用堆分配控制在百 KB 量级（实测 `< 512KB/call`），已完成 `run_id` 命中尾部块即可立即返回。

### 2. BA `/messages` 延迟物化与精确过滤（#4433）

- 新增 `sessions.ReadRootUnmaterializedAt` 与 `sessions.MaterializeRootEntriesAt`：先构建活跃分支并完成查询过滤，仅对最终保留的条目物化外部 `tool-results/*`。
- `GET /api/sessions/{session_id}/messages` 新增可选查询参数（1–128 字符校验，非法返回 `400`）：
  - `input_run_id`：保留活跃分支与注解中 `input_run_id` 或 `run_id` 匹配的条目（覆盖同次恢复链上的 `ask_user_answer`）。
  - `tool_call_id`：保留消息体引用该 `tool_call_id` 的条目，以及同执行链或 `data` 中关联该 `tool_call_id` 的条目。
- 未传过滤参数时返回结果与原行为完全一致，不影响内置 Web、扩展与第三方 SDK 既有调用方。
- PA 侧 `Engine.readDeliveryHistory`（并在单轮 `settleLedger` 内按 `executionId` 去重复用）、`QuestionBridge` 与 `tools.ts` 全部传入对应过滤参数。

### 3. PA SQLite 索引、快照下推与 `events` 有界保留（#4433）

- **索引补齐**：
  - `store.ts`：`commands_conversation_status`、`commands_active_status`、`commands_delivery_error`、`commands_owner_kind_message`（`ON commands(owner, kind, json_extract(payload, '$.messageId'))`）、`debug_assistant_conversation`，以及列迁移完成后创建的 `conversations_owner_active`、`conversations_role_active`。
  - `ledger.ts`：`activity_run_conversation_status`、`activity_run_dispatch`、`activity_run_unreported_task`。
  - `work-store.ts`：`work_record_kind_sequence`。
- **查询重写**：
  - `Store.snapshot(owner, options)` 将 `conversationId` 与 `role` 下推到 `conversations` SQL 查询，并仅拉取目标会话集合的 `messages`。
  - `Engine.snapshot` 改为单条批量查询聚合活跃会话的未完成 `commands`，消除会话级 N+1。
  - `Engine.dispatch` 将 `OR` 拆为两条命中索引的 `UNION` 分支。
- **`events` 保序裁剪**：`Store.pruneEvents` 按 owner 保留最新 500 条事件，并额外保留该 owner 下每个 `kind` 的 `MAX(sequence)` 行；启动时与每写入 256 条事件触发一次裁剪，确保表行数有界且 `MAX(sequence) + 1` 永不回退。

### 4. PA 结算与停止状态收口（#4433）

- `Engine.process` 仅在首轮 `settleLedger` 或任务/目标派发产生实际变化时才执行补充 `settleLedger`。
- 停止任务时将 `pending/sending/sent/steered` 统一收口为 `cancelled`，并对已 `stopped` 任务下残留的未终态命令做幂等自愈清理。
- `settleLedger` 对已登记为 `waiting_for_input`（`questions.waiting(conversation_id) === execution_id`）的运行跳过重复 `/messages` 拉取与 `store.event` 写入。
- `Ledger.consume` 在 `execution_id` 已绑定、非 `pending` 且无前置未合流命令时直接短路返回，不写无变化 `UPDATE`；首次绑定 `execution_id` 时清掉发送阶段残留的瞬态错误提示。`DeliveryRecovery.clear` 在无内存错误记录且数据库 `error IS NULL` 时跳过 `UPDATE`。
- `settleLedger` 在 `command.execution_id` 已确定且非真实 `result_unknown` 核对失败时不再受发送前 `queue_pending` 退避窗口阻塞。
- `goal-recovery.ts` 对可选字段统一空值合并（`checkedAt ?? ''`、`actionId ?? null`）。

## 本方案不做什么

- 不引入内存态 `run_end` 缓存或用 runner 空闲态/stop ACK 替代 `session.jsonl` 持久终态。
- 不改动 #2103 涉及的 `GET /turns` 全量投影分页机制，也不修改 Socket.IO / SDK 公开事件协议。
- 不处理 #4432 独立跟踪的会话恢复嵌套事务观测问题，也不变更外发审批策略（#4341）。

## 验证证据

- Go 单测与 32MB 大历史分配测试：`cd ba && go test -v -run 'TestReadRunResultAt' ./internal/host/sessions && go test ./internal/host/sessions/... && go test -run 'Test.*History|TestRunResult|TestMessages|TestTurns|TestRequestEvidence' ./internal/server/... && GOOS=windows go test -c ./internal/host/sessions -o /dev/null`
- PA 构建、类型检查与全部 554 项单测（含 `EXPLAIN QUERY PLAN`、`events` 裁剪、`waiting_for_input` 幂等、`steered` 停止收口）：`cd web && pnpm --filter @agent/personal-agent build && pnpm --filter @agent/personal-agent test`
- 跨 PA SQLite ↔ SDK ↔ Go BA ↔ runner 真实主链路验收（6 项全绿）：`uv run pytest -q -s -n 0 --run-process tests/test_pa_wait_real_path.py`
