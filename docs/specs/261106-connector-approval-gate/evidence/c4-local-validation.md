# C4 重复决定反馈修复（本地待部署）

## 触发与改动

78 的C4首次批准成功后约1.17秒，客户端用新requestId再次提交旧rev1；BA正确返回409，但PA把它变为500，并在所有异常上显示“只有所有者本人可决定”。卡片已succeeded却保留红字。真实证据见 [C4决定/提供方核对](c4-sent-and-conflict.json)。

- 点击后禁用选择按钮并显示正在保存；首次成功响应直接带回已持久化的卡片，界面立即使用该修订，不等待下一次时间线轮询才移除按钮。
- PA保留冲突、非本人、卡片不存在的错误类型；409后只读取该卡最新状态。批准已被记录、执行中、成功，或同一拒绝已记录时，不误报保存失败；相反的既有决定提示已被处理。权限拒绝才提示本人登录，网络未知不伪装成身份错误。
- 共享React卡片及其Web/扩展/嵌入ChatPanel入口使用同一冲突反馈判定。没有新增审批状态或放宽后端的修订、内容摘要、本人校验。

## 失败回归先行

- `pnpm --dir web/packages/agent-react exec vitest run tests/action-approvals.test.tsx tests/pa-action-approval.test.tsx`：修复前7失败/3通过；修复后10通过。覆盖loading/禁用、成功后立即更新、409后approved/executing/succeeded不显示错误、相反决定、403及网络错误、时间线新终态清错、共享宿主409刷新。
- `pnpm --dir apps/personal-agent exec tsx --test tests/action-approvals.test.ts`：新增真实PA router + SQLite存储用例修复前失败（CONFLICT被转为INTERNAL_SERVER_ERROR）；修复后通过，包含父账号拒绝与精确卡片刷新。BA接口响应受控，属于路由回归，未冒充78端到端。

修前日志：本机 `/private/tmp/approval-c4-{react-before,router-before}.log`。

## 验证

- PA全量：471通过、0跳过；`pnpm --dir apps/personal-agent test`。
- React全量：984通过、21原有显式跳过（2个性能用例、19个基线录制用例）；`pnpm --dir web/packages/agent-react test`。
- PA与React typecheck、PA生产build、React build:dts通过。
- 共享React受改文件Biome lint、git diff --check通过。
- 语义按钮/加载标记的最终调整后补跑10项相关React用例及PA生产build；没有重复进行78业务操作。

日志：`/private/tmp/approval-c4-{pa-full,react-full,typecheck,react-typecheck,pa-build,react-dts,lint,react-after}.log`。

## I1–I5与消费方

I1/I2：决定不新造runner输入，不修改运行/等待/恢复流程；409读取不重提交决定。I3/I4：修复同一持久审批在实时快照、刷新快照到达前的错误反馈；PA真实存储投影/重启测试仍通过。I5：提交继续绑定原card message、approval id、revision/digest，读取精确approval；不把其他卡结果当本卡成功。

PA使用自己的tRPC传输；共享React入口经ChatPanel供内置Web、扩展与嵌入使用，覆盖其409刷新回归。BA、Python、数据库schema及迁移未改，无新增Python热路径或PG验证需求。

78测试5/4期间不部署、不重启PA、不改线上数据；部署后仍需真人核对C4反馈与既有主链路。本地测试和构建不代替这一步。
