# 实施与证据

追踪 [#3826](https://github.com/blade-hq/blade-agent/issues/3826)。本记录冻结本地实现与验收；PR、CI 和 review 的当前状态以 GitHub 为准。

- [x] 有效进展超时与结束帧收敛。`75d9ebd70`：注释、空 choices、usage 不能延长有效进展期限；结束帧后有界等待尾部 usage。
- [x] 目标窗口预算与主动分块。`a7e6b59dc`、`2c09aacd7`：系统/工具/输出预留、单条超长内容、完整摘要后使用、正常输出策略保留。
- [x] 运行恢复与共享模型视图。`0453c7b62`：父子并发、暂停子任务、摘要中再切换、迟到响应、投影缓存、真实 SIGKILL、重复投递、未知工具、已完成子任务、停止与问题优先、恢复轮次预算。
- [x] 即时选择与服务接线。`0d8be3214`：SDK、共享输入框、Socket.IO、模型失败任务接续、运行环境重新加密、公开历史去除恢复输入、后台唤醒及 orphan 扫描。
- [x] Lean、TLA+、负对照和 CI。证明范围及复现方式见 [规则检查](../../../ba/internal/runner/verification/README.md)。Go 的历史决策映射与 Lean 导出的 8 行表对照。

## 可复核验证

| 验证 | 结果与边界 |
| --- | --- |
| `cd ba && go test ./internal/runner/... ./internal/server ./internal/socketiogateway -count=1 -timeout=240s` | 全部受影响 Go 包回归；真实文件锁、Redis 协议测试服务、Socket.IO 和 HTTP。模型与业务工具使用受控故障夹具，未连接生产。 |
| `go test ./internal/runner/loop ./internal/runner/compaction -race -run 'Test(CrashRecovery\|RecoveryAfterSIGKILL\|LiveSelection\|StopReleasesOwner\|FitRequest)' -count=1 -timeout=30s` | 恢复、取消、模型切换和窗口适配的竞态检测通过。 |
| `go vet ./internal/runner/... ./internal/server ./internal/socketiogateway` | 通过。 |
| `uv run pytest -q -n 4 --dist loadfile --timeout=30 tests/test_internal_runner.py tests/test_runner_request_validation.py tests/test_runner_lifecycle.py` | 默认离线集合 87 passed / 19 skipped；另跑 Socket 订阅契约与新增模型接口，64 passed。跳过依赖进程/服务的 Python 用例不算已验证。 |
| `pnpm --filter @blade-hq/agent-client test` / `pnpm --filter @blade-hq/agent-react test` | 两个包全量通过；新增 SDK 选择、错误反馈、共享选择器保存期间禁止重复操作与失败回滚。 |
| 全 workspace `pnpm -r typecheck` | 内置 Web、扩展、嵌入式 SDK、PA 等消费者类型检查通过。 |
| `pnpm api:check` / `pnpm --filter @blade-hq/agent-client gen:types:check` | 公共 API 报告与 Socket.IO schema 冷生成通过。 |
| `uv run ruff check ...` / 修改 TS 文件的 `biome check` | 通过；提交钩子完成 Python 原生扩展编译检查。 |
| `scripts/check_runtime_model.py --tlc-jar ... --lean ...` | Lean 规则通过；TLC 19,537 状态、5,824 不同状态、深度 18，无反例。四个移除保护的负对照均找到预期反例。 |

## 最终取舍与未验证边界

- 沿用原有“无历史 owner 持续两分钟”的 orphan 观察窗口，之后自动投递恢复；并不承诺进程退出后立即恢复。未准入任务仍按原有投递机制重领。
- 恢复请求和运行环境密文保存在私有 `run_start`；公开历史不暴露它们。不回填没有恢复输入的旧历史，旧记录维持原中断处理。
- 运行内的窗口投影只缓存于内存，原文始终保留；崩溃后可重新摘要。估算与 provider 的 tokenizer 不等价，仍保留有限溢出缩减。
- 外部工具结果不明时只补不确定性上下文，不自动重发；这不等于工具已撤销，也不承诺任意外部副作用恰好一次。
- 无生产部署、真实付费模型和真实沙盒现场；没有把 mock 模型、组件测试或形式化模型表述为生产端到端验收。
- PA 队列状态与独立上游额度故障分别由 #3797、#3621 跟踪，本期不据此关闭这些 issue。

PR review 后补充：工作流中间步骤不能提交整体成功、恢复钩子不丢失、已校验最终结果不再生成；并行子任务先等待用户，再接续未完成的其他子任务。对应 `recovery_contract_test.go` 与 `TestCrashRecoveryWaitsForAnswerThenResumesUnfinishedSibling`。
