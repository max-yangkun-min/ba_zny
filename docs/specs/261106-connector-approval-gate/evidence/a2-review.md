结论：**发现 1 个 P2 测试缺陷；未发现本次生产代码修改中有证据支持的 P1/P2。** 已读根 CLAUDE 和 PA AGENTS。

- **[P2] 新增附件前拒绝测试会先被参数校验挡住。** [approval-email-execution.test.ts:31](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/tests/approval-email-execution.test.ts:31) 的 `requestId: 'email-1'` 只有 7 个字符，[第 75 行](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/tests/approval-email-execution.test.ts:75) 将它传入真实工具 handler；而 [tools.ts:20](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/server/tools.ts:20) 要求至少 8 个字符。因此测试拿到的是 Zod 错误，第 78 行的配置错误断言会失败，也没有执行到新增配置检查。已用当前安装的 Zod 做只读验证，确认该参数不合法。应改用合法 requestId。

生产代码方面，附件读取前的配置拒绝、冻结 From 的身份比较，以及用精确 run 来源替代事务中的 `ledger.bind`，静态检查均符合本次修复方向。

仍缺少以下验收证据：

- [测试第 96 行](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/tests/approval-email-execution.test.ts:96) 只检查回执字符串包含 request/execution；没有设置同 execution 下不同 request 的干扰记录，也未覆盖 worker 原委派者归属，不能证明“精确原请求归属”。
- [测试第 123 行](/Users/4paradigm/github/blade-agent-wt/connector-approval-gate/apps/personal-agent/tests/approval-email-execution.test.ts:123) 仅重新打开 Store 读取卡片，没有重建 Engine 后再次同步，未验证重启后回执仍唯一且原 run 不被重消费。
- BA 审批 API 和邮件提供方均为 mock；“下一条输入”也仅验证创建 command，未穿过真实 SDK、BA 持久存储、runner 和 PA 时间线。**这些是局部回归测试，不能认定 E2E 通过。**

未运行会创建临时文件的完整测试；未改代码、未操作 78、未发信。
