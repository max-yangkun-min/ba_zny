# 验证记录

实现基线：main `f980c4cae`。旧 PR #4007 关闭，新实现从 main 新建分支，无 cherry-pick 旧批次整理代码。

## 已通过

- PA：`pnpm --filter @agent/personal-agent build`；`pnpm --filter @agent/personal-agent test`，244 项通过。
- SDK：`pnpm --filter @blade-hq/agent-client test -- tests/tool-provider.test.ts tests/agent-session.test.ts tests/replay-stop.test.ts tests/headless-stop-ack.test.ts`。该脚本实际运行全部默认 SDK 测试：707 项通过，2 项原有跳过。
- 提交钩子的全 workspace typecheck（包含内置 Web、扩展、SDK、React、Vue、PA、桌面和交易应用），以及 `pnpm api:check` 均通过。
- `cd ba && go test ./internal/runner/... ./internal/server ./internal/host/sessionmcp` 全部通过；`go build ./cmd/...` 通过。
- `cd web && pnpm lint` 无错误，11 个既有警告；`git diff --check` 通过。

## 关键证据

- `tests/ledger.test.ts` 覆盖一句要求两个 worker、早于发送 ACK 的调用、交错返回、新要求独立活动、文件隔离、跨活动追加同 task、按执行提取历史步骤、重启读取、精确停止、内部回执保持 pending、零工具聊天、标题失败、原生回答来源、跨执行动作 requestId 重用、收尾中断后的持久化重试、工具上下文不能渗入独立后台事件。
- `ba/internal/server/app_tools_test.go` 在复用连接中验证执行来源逐调用传递，下一次无来源调用不会残留前次 metadata；runner 持久化测试验证消息保存 input_run_id。
- 公共 SDK 用例验证 ProviderTool 收到 runtime metadata、stop(executionId) 发送指定 chat_run_id；默认 stop() 和聊天一致性回归保持通过。
- 本地生产构建 + 临时 SQLite 夹具，通过 Chrome 验证：顶部问卷进度与已完成无人机活动独立；原活动只显示自己的报告和两个 worker；任务要求可展开；选择步骤后工具详情默认在“···”中折叠。临时页面、进程和脚本已清理。

## 实际范围与未验证项

浏览器证据使用本地夹具，不代表真实模型端到端验收；没有修改生产数据，没有部署、打 tag 或发布。旧活动不回填归属，也不会自动修复历史错误附件。列表沿用最近 100 条上限，移除 display 对普通工作的额外整理；保留 main #4017 的直接观察和关联行动真实结果回流。

本次同时修改 BA 来源传递与 PA 消费，正式交付应使用包含这些变更的 BA 和 PA；没有增加版本拒绝或握手校验。

同步 main 370efb501 后，PA 全量 244 项通过；目标行动用例补齐运行时来源与冻结代次，验证追加不取消旧执行、旧结果仍回原行动。

Review 修复：目录查询在完整账本中先过滤再分页（列表快照仍限 100 条）；持久化并回传 run_end.error，主助手失败也显示正式错误；旧终态快照不能释放新追加执行的来源。补充停止与目标回流的原子回滚，事务状态由 Store 自己维护，不依赖 Node 24 才提供的 DatabaseSync.isTransaction，维持既有 Node 22 最低运行范围。

显式停止 worker 仍等待对应 run_end，先持久化已执行 description 步骤再释放连接；未投递答案直接取消，已投递原生回答按实际执行收尾。同步 #4020 的共享文件预览后完成上述验证。
