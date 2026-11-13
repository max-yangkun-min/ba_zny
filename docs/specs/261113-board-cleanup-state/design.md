# 看板清理状态：#4479 三个缺口的收口

关联 #2201 #4479。

## 1. 背景

#4495 把看板结算改成业务行的条件更新，用 `cleaned_at`（NULL / 有值）表示「结算了、清理没做」。
Codex review 提出的三个缺口经核对全部成立，而它们的共同点是：**`cleaned_at` 一个时间戳表达
不了三种不同的状态**。

| 情况 | `cleaned_at IS NULL` 能否表达 |
| --- | --- |
| 结算了，清理从没跑过 | ✅ |
| 清理跑到一半崩了 | ❌ 同上 |
| 清理该跑，但会话已进入新一轮 | ❌ 同上 |
| 全部完成 | ✅ |

三者混在一起，扫描器只能「全部重试」或「全部不重试」，两个方向都出错：重试会删掉用户新一轮
的产出，不重试会让后台进程一直挂着。

## 2. 三个缺口与对应改法

### 缺口一：恢复清理缺少执行栅栏

清理会停掉会话的后台任务、删掉工作树——对会话里**现在**的东西都是破坏性的。恢复路径手里
只有 session id，分不清「会话后来又跑了一轮」和「这个 run 仍然是会话里最后一件事」。

`AgentBoardTaskRun` 一直没有存 runner 的 run id，所以没有可比较的对象。新增
`runner_run_id`：投递前写入，此后不再改写。

判据落在 `session_run_terminals` 上。它是 `session.jsonl` 的投影，每条终态行带 `log_seq`：
同会话里存在 `log_seq` 更大、`run_id` 不同的行，就说明这个 run 之后还有新的一轮。

栅栏不成立时不抛异常重试，而是记 `blocked`——重试会在下次启动时再删一次。

**取不到判据时放行**：`runner_run_id` 为空（改动前的历史行）、自己的终态行不存在、表不存在
（早于 #4454 的部署）。这些情况下「无法判断」不该变成「永不清理」，那会让所有清理都卡在一个
和安全性无关的理由上。

### 缺口二：活体清理失败后不重试

原来唯一的扫描入口是应用启动。`_settle_run` 里清理抛异常（停后台任务超时、工作区临时故障）
时，行是终态、`cleaned_at` 仍 NULL，但没有任何东西会再回来。

现在清理失败把行交回 `pending`，扫描器（以及结算派发器）会再次认领它。

### 缺口三：副作用先于完成标记

`sync_task_runtime_events` / `emit_board_task_changed` / `notify_origin_session` 若在记
`cleaned_at` 之后失败，行已标记完成、启动恢复只挑未完成的，这些副作用就永久丢失。

顺序改为：清理 → 副作用 → 记完成。记录完成是最后一步，也是唯一一处写 `cleaned_at`。

仅调整顺序还不够：进程可能在「清理完成、副作用未发」之间死掉，行停在 `pending`。所以恢复路径
也必须重放副作用，否则下次扫描做完清理就直接记完成，那些事件照样永久丢失。两条路径共用
`_publish_settled_run_effects`，避免它们对「事件发没发」产生分歧。

## 3. 状态与认领

```
pending  结算了，待清理（从未开始，或上次失败）  → 扫描器立即认领
running  有进程正在清理（cleanup_lease_until）    → 仅租约过期后可接手
blocked  不能清理：会话已进入新一轮               → 不再重试，需要人工
done     清理与副作用都完成                       → 终止，cleaned_at 记录时间
```

认领用条件更新，与结算同一套手法：

```sql
UPDATE agent_board_task_run
   SET cleanup_state='running', cleanup_lease_until=:deadline,
       cleanup_attempts=cleanup_attempts+1
 WHERE id=:id AND state IN (终态)
   AND (cleanup_state='pending'
        OR (cleanup_state='running' AND lease_until < now))
RETURNING ...
```

影响 0 行即别人已认领。这是「两个 worker 同时扫描不会都去删同一个工作区」的唯一保证——扫描
本身不提供互斥。

**活体路径也要认领。** 结算后清理的那个进程本来就知道只有自己在做，但它之后写的状态
（done / blocked / pending）是扫描器读的：不认领就写，等于让一个租约已过期、已被别人接手的
worker 覆盖接手者的状态。认领返回的 `cleanup_lease_until` 是令牌，释放与完成都带上它，只有
仍持有该租约的 worker 才能写。

租约 180 秒：比清理内部 30 秒的停止超时留足余量，又不至于让一个被杀掉的进程长期占住会话。

`cleanup_attempts` 记录被认领的次数，供重试策略和排查使用。

## 4. 验收

| 场景 | 期望 |
| --- | --- |
| 结算后无人认领 | `pending`，扫描器认领 |
| 两个扫描器同时看到同一行 | 条件更新只有一个命中 |
| 清理进程被杀，租约过期 | 可被接手，`attempts` 递增 |
| 清理进程还活着 | 其他扫描器不动它 |
| 会话已进入新一轮 | 记 `blocked`，不执行破坏性操作 |
| 该 run 仍是会话最后一轮 | 正常清理 |
| 清理抛异常 | 交回 `pending`，可立即重试 |
| 副作用失败 | 不记完成，保留可重试 |
| 非终态 run | 不可认领 |
| 迁移前已清理的行 | 迁移时置为 `done` |

## 5. 本设计不做什么

- 不迁看板任务路由到 Go。
- 不改 scheduler / analytics / extension_chat 的结算。
- 不改 Socket 协议、`session.jsonl` 格式、对外响应。
- `blocked` 的人工出口（UI 或运维命令）不在本片，目前只能通过数据修复。
- `session_run_terminals` 只用于栅栏，不替代 `session.jsonl` 作为会话内容的真相。
