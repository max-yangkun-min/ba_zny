发现 **1 项 P1、1 项 P2**，当前仍有已知 P1。

1. **[P1] 合并输入委派时丢失非首条未知来源。**
   [action-origins.ts:13](../../../../apps/personal-agent/server/action-origins.ts:13) 只继承 `ledger.source.commandId`，没有继承该输入的 `mergedCommandIds`；其他输入已被标为 `merged`，也进不了第 32 行仅选择 `sent` 的 history。

   **触发链：** 可信托管 push 与无原处证明的定时输入合并 → main 登记两条来源 → main 委派 worker → worker 只继承首条 push → 未知输入的 `unresolved` 丢失，可以借 push 的目标取得 allow 原处豁免。

   **实际证据：** 用当前 `mergeBackgroundInputs`、`ActionOrigins` 源码和内存 SQLite 复现：main 注册 `[push, schedule]`，worker 仅注册 `[push, child]`；`schedule` 是 `external` 且无 places。
   **最小修复：** 将同一实际消费输入包含的全部合并来源传给 worker，不能只继承合并头。

2. **[P2] 原生回答失去提问对应的 causal parents。**
   [questions.ts:177](../../../../apps/personal-agent/server/questions.ts:177) 从用户请求创建 answer，没有当前 ALS source；删除 answer 原有继承逻辑后，它被登记成无 parents、无 places 的 external。恢复后的工具又通过 `bindAnswer` 归到该 answer。

   **触发链：** 外部任务中询问业务细节 → 本人回答 → 继续委派原处回复 → 原始来源仅在 history，当前来源变成 unresolved，原本允许的回复被额外确认或拒绝。

   **实际证据：** 当前 `ActionOrigins` 加内存 SQLite 输出为：
   `{"kind":"external","parents":[],"history":["original"]}`。
   **最小修复：** 按持久问题身份继承对应输入来源，不恢复“整个 main 历史都是 parents”。

已核实 history 仍参与 private/unresolved 和私读标记继承；p2p 匹配保留 connection/app 校验，group 发件人不能借此取得私聊豁免；显示名不参与执行判定。

已读取 PA459、SDK751、React976 通过日志及 Go 四包通过日志。本轮独立复现仅覆盖来源链局部，**不是 runner/provider E2E**；最新 PG 追加改动的执行证据未核实。

当前只读权限无法创建 `/private/tmp/approval-source-review.md`，报告完整列于上方。已尝试 `hc send t1r`，但 core 启动被权限拒绝，**摘要未送达**。未编辑代码、提交或访问 78。
