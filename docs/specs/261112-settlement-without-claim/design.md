# 结算不再需要"权"：用业务状态自身的条件更新去重

关联 #2201。本文取代 [261112-run-terminal-facts](../261112-run-terminal-facts/design.md)
§3.3 的"认领 + 租约"方案——那套机制服务的是一个不该存在的中间概念。

## 1. 结论先行

`session_run_waiters` 的认领列（`claimed_by` / `claimed_at` / `lease_until`）**不需要，
不要加**。前一片短暂加过又撤掉了。

"这次 run 结束了吗"由 `session_run_terminals` 回答（已落库）。"结算做了没有"
由**业务状态自身**回答：一次带条件的 UPDATE，影响 0 行就是别人已经结算过。

```sql
UPDATE agent_board_task_run
   SET state = 'succeeded', ...
 WHERE id = ? AND state IN ('starting', 'running');
```

这一条同时完成三件事：认领（只有一个 UPDATE 命中）、去重（影响 0 行即已处理）、
终态写入。不需要提前登记，不需要租约，不需要进程内协程，也不需要额外状态机。

## 2. 为什么结算权是多余的概念

把链路拆到不可再分的事实，只有三条：

1. 一次 run 结束了，有结果。
2. 业务关心这个结果。
3. 业务状态必须从非终态变成终态。

"结算权"不在这三条里。它是因为**执行方和结算代码分属两个所有者**才需要的交接协议：

$$\text{结算机制复杂度} \propto \text{跨越的所有权边界数量}$$

现在的边界有三条：

| 边界 | 为什么存在 |
| --- | --- |
| Go ↔ Python | 执行在 Go，结算代码是产品业务，在 Python |
| runner ↔ gateway | 进程分离 |
| 单实例 ↔ 多实例 | 进程内 dict 不是共享事实 |

第三条边界是**问题的放大器，不是问题的来源**。它不是靠加 CAS、加租约解决的，
而是靠**把去重依据挪进业务状态**解决的——一旦去重靠条件 UPDATE，它天然跨进程。

## 3. 需求只有三条

| 约束 | 说明 | 现在的做法 | 本文的做法 |
| --- | --- | --- | --- |
| C1 必达 | 不能因为崩溃让业务状态永远停在进行中 | 启动时批量改写 + 协程 | **状态一直在库里，任何进程随时可扫** |
| C2 恰好一次 | 不能写两遍 | 三态 + 进程内 dict 去重 | **条件 UPDATE 影响行数** |
| C3 正确 | 必须基于真实结果 | 轮询文件确认终态 | **读 `session_run_terminals`** |

C1 在新方案下不是"投递必达"，而是"**状态持久，谁看到谁做**"。一次 run
崩了没跑完，`task_run.state` 停在 `running` 是**正确状态**——那次 run 确实没完成。

## 4. 实现

### 4.1 终态事实（已实现）

`session_run_terminals(session_id, run_id, status, finish_reason, log_seq,
terminated_at)` 由 event consumer 在消费 `run_end` 的同一事务里写入。主键保证
重复消费不产生第二行、不改写第一个结论。

这是 Python 能"消费运行结束状态"的入口，不需要 Go 主动调用任何 Python 接口。

### 4.2 结算判据

看板任务的结算条件是：

```sql
task.active_run_id = run.id
AND run.state IN ('starting', 'running', 'stopping')     -- 业务非终态
AND EXISTS (SELECT 1 FROM session_run_terminals t
            WHERE t.session_id = run.session_id AND t.run_id = run.run_id)
```

命中即有活要干。结算完之后 `run.state` 是终态，条件自然不再命中——**这就是全部
的幂等来源**，不需要额外的"已结算"标记。

### 4.3 执行

任意 worker 扫到候选后，对每个候选做一次终态更新：

```python
updated = store.finish_task_run_in_transaction(
    conn, run_id, state=target, description=..., error=...,
    expected_states=NONTERMINAL,      # 条件更新
)
if updated is None:
    return          # 别人赢过了，不碰副作用
```

只有 `updated is not None` 的执行者才做副作用（删 worktree、发通知）。副作用本身
仍然可重试，但它们被**限流到一次**，因为它们挂在成功的条件更新后面。

### 4.4 推进

没有协程等待，改成两条触发：

- **事件**：consumer 写入终态行后，发一条 `runner:run-terminal` 信号（Redis 或
  进程内）让扫描提前跑；丢了也只是慢一点。
- **轮询**：定时扫一遍候选，兜住信号丢失、消费滞后、进程重启。

扫描是 `SELECT ... WHERE state IN (非终态)`，带索引，不读文件。

## 5. 要删掉的东西

| 位置 | 删什么 | 理由 |
| --- | --- | --- |
| `session_run_waiters` | `claimed_by` / `claimed_at` / `lease_until` | 认领由条件 UPDATE 完成 |
| `runner_lifecycle.OwnedRunSettlements` | `tasks` 字典、`settle()` 的 5 秒等待、`_terminal()` 轮询 | 没有"等"，只有"扫到就做" |
| `runner_lifecycle.interrupt_waited_runs` | 启动时批量改 `interrupted` | 终态在库里，重读即可，不需要伪造失败 |
| `RunnerLifecycle._recovered_owner_cleanup` | `owner.startswith("board:")` 分支 | 结算不再按 owner 分派 |
| `_agent_board_task_runs` | `_waiter_ticket` / `_has_registered_waiter` / `_guarded_board_cleanup` 里读 `_owned_run_settlements` 的私有属性 | 判据换成"业务状态条件更新" |

`session_run_waiters` 表是否整体删除取决于其余三个消费方（scheduler / analytics /
extension_chat）的迁移进度。本片**只迁看板**，表保留给它们，但看板不再写、不再读。

## 6. 与"结算做成 API"的对比

考虑过让 Go 直接调用 `POST /internal/settle`。否决理由：

| | 消费状态（本文） | Go 调 API |
| --- | --- | --- |
| Python 挂了 | 状态还在，恢复后继续 | 这次调用的状态丢了 |
| Go 重启 | 无影响 | 要记住哪些还没调成功 |
| 通信失败 | 下次扫描自然重来 | 需要重试 + 幂等，仍然要标记 |
| 新增失败面 | 无 | 一条跨语言调用链 |

**API 方案仍然是"消费状态"的超集**：它把持久的、可恢复的状态换成了易失的调用，
再靠重试和幂等把可靠性补回来，最后需要的去重标记和本文一样。

## 7. 验收

| 用例 | 期望 |
| --- | --- |
| 一次正常跑完的看板任务 | 结算恰好一次，状态变成 `succeeded`，清理执行一次 |
| 两个 worker 同时扫到同一 run | 条件 UPDATE 只有一个影响 1 行，另一个跳过且不碰副作用 |
| 结算进程在 UPDATE 后、清理前崩溃 | 状态已是终态，重启后清理重试，业务表不再写 |
| 结算进程在 UPDATE 前崩溃 | 状态仍非终态，下次扫描重新结算 |
| run 还没结束 | 终态行不存在，扫描不命中，状态保持 `running` |
| 服务重启时有未结算的 run 且 run 已结束 | 重读终态行后正常结算，**不再伪造 `interrupted`** |
| 缩容 3 → 1、扩容 1 → 3 | 未结算的 run 被任意存活进程接手 |
| SQLite / 真实 PostgreSQL | 各跑一遍；PG 上验证条件 UPDATE 的并发互斥 |

不改历史文件、不改对外响应、不改 Socket 协议。前端看到的 `task_run.state` 序列一致。

## 8. 本设计不做什么

- 不迁 scheduler / analytics / extension_chat 三个消费方的结算。它们仍用
  `session_run_waiters` 的现有语义，本片不动它们。
- 不删 `session_run_waiters` 表本身，只让看板不再使用。
- 不改 `session_pending_finalization`（那是记忆整理，与结算无关）。
- 不做 outbox 表。副作用挂在条件更新之后，重试靠扫描，不需要独立的待办表。
