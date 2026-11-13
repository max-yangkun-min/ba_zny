# Independent adversarial review (2026-11-09)

Read-only Codex gpt-6.1-sol / medium / fast; logical reviewer session 01a1be3b-e84e-7a01-98fe-8459e8919043, hc space spb04dde537377a88a48ee3c37352c1742. No remote access, no business sends.

## Initial review

只读审查 `5142128..b9f5792c7`，发现 **2 项 P1、1 项 P2**。

1. **[P1] 委托 JWT 可通过 SDK 授权升级为可批准凭证。**
   [sdk_auth.py:193](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/server/src/blade_agent/server/routes/sdk_auth.py:193) 仅按 token 前缀区分用途，未检查已验证身份的 `act`/service 属性。有效的委托用户 JWT 会被归为 `backend`，经过 authorize → token 后，封装的是用户 PAT，原委托身份随之丢失。[action_origins.go:34](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/ba/internal/server/action_origins.go:34) 随即接受该凭证登记本人来源、批准动作，绕过 Go 直接鉴权对委托身份的限制。
   **最小修复：** 签发 backend 用途前核验真实本人身份；委托身份不得取得批准权，授权码和换票过程保留该限制。本轮对实际分类函数做了内存验证，委托 JWT 确实返回 `backend`；未调用外部认证服务。

2. **[P1] ask 私读获批执行后，没有持久登记私读影响。**
   [approvals.go:200](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/ba/internal/host/actiongate/approvals.go:200) 在生成 pending 后直接返回，未执行 `markPrivate`；批准后的 [action_gate.go:98](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/ba/internal/host/sessionmcp/action_gate.go:98) 又直接放行，同样跳过标记。
   触发链为：外部飞书请求 → 私人读取操作设为 ask → 所有者仅批准读取 → 读取结果通过 PA 回执进入模型 → 后续向原群发送时，来源仍显示 `Private=false`，allow 原处回复可免确认。**批准读取因此意外放开了后续外发。**
   **最小修复：** 获批私读执行时，在结果曝光前持久标记原 session 及来源继承链，覆盖审批执行路径。

3. **[P2] 切换回本人账号会丢失已验证登录标记。**
   新增的 [store.ts:391](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/server/store.ts:391) 将 `sourceVerified` 默认设为 false，但 [accounts.ts:72](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/server/accounts.ts:72) 切换账号时仍只传两个参数。本人正常登录 → 切到子账号 → 返回本人账号后，新的 cookie 仍为未验证：审批按钮被拒绝，文字确认失效，普通本人输入也不再登记为 owner 来源，必须重新登录。
   **最小修复：** 保留原登录 actor 的已验证证明；返回该 actor 本人账号时恢复使用，子账号继续禁止代批。

未修改文件、未操作 78、未调用外部账号或发送业务消息。现有测试日志不能替代真实 runner、提供方及 PA 时间线 E2E，本轮也未完成该验收。



## Source-boundary re-review

复核当前 `104ce0683`：**此前 2P1+P2 已被 acfc2c033 修复，但仍有两项可达 P1。**

此前修复已核对源码与回归日志：委托/service 身份不能经 SDK 换票取得 backend 权限；获批私读在数据曝光前登记影响；账号往返切换保留已验证 actor，子账号仍不能代批。`362434c52` 的引用回答绑定，以及混合目标、无目标祖先的拒绝逻辑也已成立。

1. **[P1] 普通 webhook 自报的目标仍会获得“可信原处”豁免。**
   [push.ts:20](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/server/push.ts:20) 只对 managed token 校验连接身份；普通推送地址接受调用方填写的 `platform/connection_id/app_id/chat_id`，随后原样入库。[action-origins.ts:31](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/server/action-origins.ts:31) 不区分两类入口，将这些字段统一注册为 `places`。

   **触发链：** 普通 webhook 接入方填写目标连接及群 B → 事件进入 PA 并委派 → 无私读时向 B 调用 allow 发信 → 所有 places 一致且 `Unresolved=false`，直接获得原处豁免。调用方只被授权推送事件，却能自行声明外发许可范围。`104ce0683` 仅检查 places 是否为空，挡不住这种非空但未经核验的来源。

   **最小修复：** 持久区分经平台核验的来源目标与普通 webhook 自报引用；后者只用于展示，不能授予原处豁免。

2. **[P1] 旧历史补记遗漏了通过正式入口导入的会话历史。**
   [prepared.go:23](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/ba/internal/host/actiongate/prepared.go:23) 只在存在旧 `queued_chat_messages` 行时登记未知历史。但正式 `/api/sessions/import` 经 [导入实现:681](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/server/src/blade_agent/server/routes/_session_import_export.py:681) 导入 JSONL 历史，不恢复对应队列行或来源绑定；runner 随后确实将该历史交给模型。

   **触发链：** 导入含外部指令或私人结果的会话 → 本人在 Web 发送“继续” → 首条 prepared 输入登记为 owner，旧历史检查找不到旧队列行 → 来源解析得到 `External=false/Private=false` → 历史驱动的 allow 外发无需确认。现有 legacy 回归预先插入了旧队列行，未覆盖此入口。

   **最小修复：** 在历史导入边界登记未知来源及保守私读影响，确保首次继续执行继承它；不能仅凭队列记录推断全部可见历史已核验。

**结论：仍有上述两项已知 P1；未新增有把握的 P2。** 本轮只读检查源码和既有日志，未修改文件、操作 78 或发送业务消息；不代表真实 E2E 验收通过。



## Final scoped re-review

**这两条 P1 在当前工作区均已修妥；限定本轮范围，未发现修改引入的新 P1。**

- **普通 webhook：** 入口仅在 managed 身份校验通过后写入可信标记，并覆盖 raw 中伪造的标记；来源快照要求整批事件均可信才生成 `places`。普通引用仍保留展示，managed 来源正常保留。
- **历史导入：** Go 在持有历史 writer 锁期间，先登记并绑定 `external/private` 未知来源，再导入历史；登记失败即停止。后续来源解析继承该标记，不再依赖旧 queue 行。

已核对失败回归及当前日志：入口相关 57 项、PA 全量 457 项通过；导入专项 SQLite/PG 均通过。**整体 Go 检查尚不能称为通过**：`approval-import-green.log` 存在测试夹具重复添加 `user_id` 的失败。

本轮未修改文件、访问 78 或发送消息；未做真实 E2E。

## Verification after the final reviewer snapshot

The final reviewer read an intermediate Go failure while tests were running. The duplicate-column issue was confined to the shared fixture, moved into the import-only fixture, and the affected suite then passed. Final BA binary build uses ./cmd/ba. Evidence below is from completed commands, not the stale intermediate build log.

### approval-import-green.log

```text
ok  	github.com/blade-hq/blade-agent/ba/internal/server	26.137s
ok  	github.com/blade-hq/blade-agent/ba/internal/host/actiongate	0.298s
ok  	github.com/blade-hq/blade-agent/ba/internal/db	1.003s
```

### approval-import-pg.log

```text
=== RUN   TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows
=== RUN   TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows/postgres=false
=== RUN   TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows/postgres=true
--- PASS: TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows (0.25s)
    --- PASS: TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows/postgres=false (0.05s)
    --- PASS: TestRunnerImportedHistoryRetainsUnknownSourceWithoutQueueRows/postgres=true (0.20s)
PASS
ok  	github.com/blade-hq/blade-agent/ba/internal/server	1.198s
```

### approval-78-copy-migration.log

```text
INFO  [alembic.runtime.migration] Context impl SQLiteImpl.
INFO  [alembic.runtime.migration] Will assume transactional DDL.
INFO  [alembic.runtime.migration] Running upgrade 4a7d0e3f6b91 -> 7d84b9a2c031, Trusted action provenance; never infer owner authority from model text.
INFO  [alembic.runtime.migration] Running upgrade 7d84b9a2c031 -> b82c16f0d933, Frozen owner approvals and durable delivery facts.
backup-copy head b82c16f0d933
integrity ok
approval tables [('action_approval_events',), ('action_origins',), ('connector_approvals',), ('input_origin_bindings',)]
```
