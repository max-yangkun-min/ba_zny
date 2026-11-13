**复审结论：上轮 P1、P2 均已修复；本轮审查范围内未发现新增可达 P1，目前无已知未修复 P1。**

- **合并来源丢失已修复。** [action-origins.ts:10](../../../../apps/personal-agent/server/action-origins.ts:10) 的 `inputIds` 展开实际 source 命令及其全部 `mergedCommandIds`，委派不再遗漏非首条未知来源。
- **原生回答来源丢失已修复。** [questions.ts:53](../../../../apps/personal-agent/server/questions.ts:53) 从原始问题元数据解析精确 commandId，随 activityId 返回并持久保存为 `questionCommandId`；ActionOrigins 按 owner、conversation 核验后继承该输入及合并来源，没有恢复全 main 历史作为 parents。
- history 仍保留 private/unresolved 影响；当前 places 仅来自本 request 的 causal parents。ask 仍无条件要求确认。

实际证据：

- 本轮独立用当前源码和内存 SQLite 复现，worker 与原生 answer 的 parents 均为 `[push, schedule]`。
- 已核对失败→通过回归、PA461、Go 全量通过日志，以及 PG16 迁移和并发来源/private/审批日志。
- 已检查跨层测试源码及通过日志：`trusted-current` 原处调用 1 次，跨处及私读后生成确认卡、不增加调用；`merged-unknown` 保持 unresolved，三次操作均出卡、提供方调用为 0。

证据边界：跨层测试使用测试身份 verifier、SW catalog/provider fixture，并预置队列记录验证 attestation；**未覆盖真实 runner/model 消费、live SW 提供方及最终送达，不构成 live E2E 验收。**

本轮仅只读审查，未编辑、访问 78 或执行 `hc send`。
