# Run 终态以数据推进：runner 写唯一终态事实，结算方按 CAS 认领

关联 #2201。本文只解决"一次 run 结束后，谁负责把它写进业务表"这一件事，
不迁 agent_board、不改 Socket 协议、不改会话历史格式。

## 1. 问题

Go runner 已经是执行的唯一所有者，也在写唯一的终态记录
（`RunHandle.AppendEnd` → `session.jsonl` 的 `run_end`）。但这个"唯一"只存在于文件里：

| 事实 | 写入方 | 存在形式 | 读取方 |
| --- | --- | --- | --- |
| run 已结束 | **Go runner（唯一）** | `session.jsonl` 的 `run_end` 行 | Python 每秒轮询、Go 的投影 |
| 有人在等这次 run | Python | `session_run_waiters.state='waiting'` | Go 的 `finalization.go` |
| 业务结算完成 | Python | 业务表 + `waiters.state='settled'` | 前端 |

于是握手是这样完成的：

```
Go 跑完 → 写 session.jsonl 的 run_end
       → consumer 消费到该行，查 session_run_waiters
       → waited > 0 则 return nil（我知道结束了，但我不记录这个结论）
Python → OwnedRunSettlements._terminal() 每秒 read 一次 session.jsonl 尾部
       → 看到 run_end 才承认"结束了" → 写业务表
```

后果都是"读不到代码就看不出来"的：

1. **终态结论没有落库。** Go 有能力把"这次 run 结束了、结果是什么"写进 DB，
   却只写了文件；DB 里能证明结束的只有 `waiters.state`，而它是**等待方**写的。
2. **必须有一个固定进程持有等待协程。** `OwnedRunSettlements.tasks` 是进程内 dict，
   所以必须有一个 daemon worker；另一个实例、另一个 worker 都不知道谁在等。
3. **恢复语义是粗暴的。** `interrupt_waited_runs()` 在启动时把未 settled 的全标
   `interrupted` 并规定"永不允许成功"，因为重启后读不到可信终态。这条规则是为了
   绕开"终态不在 DB"的缺陷，而不是业务需要。
4. **每个业务消费方都要重复实现这套握手。** agent_board、scheduled_tasks、
   operations_analytics、extension_chat 各写一份，各自持有进程内状态。

这与"把 runner 拆出来是为了靠数据推进、多进程同时消费"的初衷相反：
**执行搬走了，事实的发布方式没搬。**

## 2. 决定

**终态由 runner 写一次，写进数据库；结算方靠扫描 + 认领，不靠进程内等待。**

`session.jsonl` 的 `run_end` 保留不变（见 §2.1），两者是同一事实的两个投影：

| | `session.jsonl` 的 `run_end` | DB `session_run_terminals` |
| --- | --- | --- |
| 用途 | 会话内容自洽：回放、导出、压缩、历史加载 | 系统推进状态：结算、清理、恢复 |
| 写入方 | Go runner（唯一） | Go runner（唯一，同一个收尾流程） |
| 读取方 | 用户侧投影、历史加载器 | 结算方、清理任务、恢复流程 |
| 一致性要求 | 内容完整、可重放 | 可结算（终态 + 结构化结果齐全） |
| 可否重建 | 可以（从历史重算） | **不可以**，是推进凭据 |
| 保留期 | 与会话同在 | 结算完成且清理完成后可归档 |

### 2.1 为什么文件那份保留

`session.jsonl` 是"重放这段会话"的完整单元，run 边界属于它。DB 那份是"让系统推进"
用的凭据，两者的读频率、生命周期和失败处理都不同。项目已有的先例是流式与历史作为
同一事实的两个投影；这里沿用同一处理，不引入第二套业务语义。

反过来"只留 DB"会让回放/压缩/导出都依赖 DB 的可用性，把一条已经在 Go 里稳定的
路径重新耦合回服务端。

### 2.2 写入顺序与原子性

**DB 行先提交，再收尾。** 不能写成"文件写成功顺手插一行"——那样文件成功、DB 未插入，
结算方永远等不到。

顺序：

```
1. 落 run_end（文件，已 synced）        ← 已有，AppendEnd
2. INSERT session_run_terminals        ← 新增；以 (session_id, run_id) 为主键，幂等
3. 释放历史锁、写租约、发布事件        ← 已有
```

`session_run_terminals` 的插入必须能在崩溃后重做：consumer 消费到 `run_end` 时若发现
缺行则补写（见 §3.2），因为第 1 步与第 2 步之间进程可以死。**补写是幂等的**（主键冲突即忽略），
所以不需要分布式事务。

## 3. 实现

### 3.1 表

```sql
CREATE TABLE IF NOT EXISTS session_run_terminals (
    session_id  TEXT NOT NULL,
    run_id      TEXT NOT NULL,
    status      TEXT NOT NULL,          -- completed | failed | interrupted | waiting_for_input
    finish_reason TEXT NOT NULL DEFAULT '',
    log_seq     BIGINT NOT NULL,        -- 对应的 run_end 行，便于对账
    terminated_at TEXT NOT NULL,
    PRIMARY KEY (session_id, run_id)
);
CREATE INDEX IF NOT EXISTS session_run_terminals_status ON session_run_terminals(status, terminated_at);
```

与既有表一样由 `consumer.EnsureSchema` 创建，**不写 Alembic 迁移**（Go 侧不拥有迁移链，
表结构与现有 `session_run_waiters` / `session_pending_finalization` 同一模式：两边都建同构
建表语句）。SQLite 与 PostgreSQL 双后端。

**最小充分原则**：这张表只存"结束与否 + 状态"。结构化结果、分支 tip、计划快照等仍在
`session_pending_finalization.payload` 里（已存在，已按 `(session_id, run_id)` 主键落库）。
这样新增表的写入不会被大字段拖慢，也不用重写 finalization 的存储。

### 3.2 写入点

runner 侧（`ba/internal/runner`）：`RunHandle.AppendEnd` 写文件成功后，在同一调用里插入
终态行。失败只记日志、不阻断 run 结束——因为它可以通过 §3.3 的补写路径修好。

consumer 侧（`ba/internal/runner/consumer`）：`apply()` 处理 `run_end` 时先
`INSERT ... ON CONFLICT DO NOTHING`，再走现有 `enqueueFinalization`。这一步保证
"runner 写失败"和"进程在两步之间死掉"都会被自然补齐，因为 consumer 本来就要消费每一行
`run_end`。

### 3.3 结算方改为扫描 + CAS 认领

`session_run_waiters` 保留（仍有 `owner` 与 `state`），但**不再是"等待"语义，而是"认领"语义**：

```sql
-- 认领：只有一个进程能赢
UPDATE session_run_waiters
   SET state = 'claimed', claimed_by = ?, claimed_at = ?, lease_until = ?
 WHERE session_id = ? AND run_id = ? AND state = 'waiting'
RETURNING owner;
```

结算成功后 `state='settled'`；租约过期（进程死了）则允许被重新认领。

**新增列**：`claimed_by`、`claimed_at`、`lease_until`。由 `EnsureSchema` 建表语句带上，
对已存在的部署用 `ALTER TABLE ... ADD COLUMN`（同样走 EnsureSchema 的幂等路径）。

### 3.4 等待变成扫描

结算方不再需要"挂一个协程等文件"。改为：

- 每个业务消费方（board / scheduler / analytics / extension）在自己的轮询里查
  "我有 `state='waiting'` 或 `lease_until < now()` 且 `session_run_terminals` 已有行的记录"。
- 查到就 CAS 认领，然后结算。
- 结算逻辑本身不变（`settle_business(conn, owner, ticket)` 里的分支照旧）。

对 agent_board 而言，这意味着 `_background_sessions` 与 `_owned_run_settlements`
**都不再是结算的前提**：任何进程都可以接手未结算的看板 run。

### 3.5 删除 `interrupted` 的"重启即失败"

现在启动时把未 settled 的标 `interrupted` 且永不允许成功，理由是"重启后拿不到可信终态"。
有了 `session_run_terminals` 之后：

- 终态在 DB 里，重启后重读即可，不需要"宁可错判失败"。
- `interrupted` 仍保留，但只表示**runner 自己报告的**中断（进程被杀、任务被打断），
  它来自 runner 的 `outcome.Status`，不再由 Python 启动流程伪造。

`interrupt_waited_runs()` 的行为改为：只清理**租约过期的认领**，不批量改写状态。

## 4. 验收

必须证明"任意进程在任意时刻被杀，结算要么已完成、要么可被接手"，且不出现重复结算。

| 用例 | 期望 |
| --- | --- |
| runner 写完 run_end 后、插入终态行前被杀 | consumer 补写终态行；结算正常发生一次 |
| 结算进程在 CAS 认领后、提交业务事务前被杀 | 租约过期后另一进程接手；业务表只被写一次 |
| 两个进程同时扫描到同一未结算 run | 只有一个认领成功；另一个跳过 |
| 无 waiter 的普通对话 | 与今天完全一致：Go 自己收尾，不产生终态行以外的新行为 |
| 有 waiter 的看板任务 | 结算、清理、`emit_board_task_changed`、`notify_origin_session` 全部发生一次 |
| 缩容到 1 个进程 / 扩容到 3 个进程 | 未结算的 run 都能被任意存活进程接手 |
| SQLite 与真实 PostgreSQL | 各跑一遍；PG 上验证 CAS 与 `lease_until` 的并发行为 |

差分要求：同一段会话在改动前后，**历史文件内容逐字节一致**，前端投影与
`session:subscribe` 结果一致。新增表只影响推进路径，不改任何对外响应。

性能要求：本轮不新增热路径 IO。终态行是每个 run 一次插入，扫描是既有轮询里的一个
额外查询（按 `(status, terminated_at)` 索引）。Python 侧要移除的是每秒一次的文件轮询
（`OwnedRunSettlements._terminal`），净效果是减少 IO。

## 5. 迁移顺序

1. **落表与写入**（无行为变化）：`session_run_terminals` + runner 写入 + consumer 补写。
   此步不改变任何结算路径，可独立验证"每个 run 都恰好有一行终态"。
2. **认领列与 CAS**：加 `claimed_by/claimed_at/lease_until`，实现认领接口，但结算仍走
   现有路径。验证"认领互斥"。
3. **切结算方**：agent_board 先切（它是消费方里最独立的一个），再切 scheduler、
   analytics、extension_chat。
4. **删旧机制**：`OwnedRunSettlements` 的 `_terminal()` 轮询、`_recovered_owner_cleanup`
   与 `interrupt_waited_runs` 的批量改写、`finalization.go` 的 `waited > 0` 跳过判断。

第 4 步之后 `session_run_waiters` 只剩认领语义，`daemon worker 是单点` 的收益清单里
可以划掉"结算等待协程"这一项。

## 6. 本设计不做什么

- 不迁移 agent_board 的路由。它在这里只是第一个消费方，A 片仍按 #2201 单独切。
- 不改 `session_pending_finalization` 的 payload 结构，不重新设计 finalization。
- 不改 `session.jsonl` 的 `run_end` 行格式，不改历史、投影、导出、压缩。
- 不引入新的基础设施依赖：只用现有数据库。
- 不给 `session_run_waiters` 之外的其它表加状态机；不改 Socket 协议与 SDK 行为。
- 不处理跨集群/多地域；本轮目标是单集群多实例。
- 不把 `session_run_waiters` 改名为 `session_run_claims`。名字确实不再准确，但改名要动
  Go 的两处 SQL 与四个 Python 消费方的读写，收益只有可读性；等第 4 步删干净旧语义后再议。
- 不为"清理完成"再引入一个状态。`state='settled'` 仍然只表示**业务表已写**；清理
  （停后台任务、删 worktree、发通知）保持现有的幂等重试语义，不假装它能被判定终态。
