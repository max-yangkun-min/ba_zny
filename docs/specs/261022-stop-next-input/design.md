# 停止当前执行后处理下一条输入

关联 #3855；基线 283874a02。独立于 PA steer 的 #3849 / PR #3851。

## 产品决定

“停止”只结束当前执行；已有待执行消息按顺序自动开始，无需再点“继续执行”。真实执行失败仍暂停，已有显式暂停不被自动解除。定向停止旧 run 不影响新 run。

本地 Codex 源码参考：95273b84fb，`codex-rs/tui/src/chatwidget/input_flow.rs::maybe_send_next_queued_input` 在无运行时逐条提交；`input_restore.rs::on_interrupted_turn` 与 `tests/review_mode.rs::manual_interrupt_restores_pending_steers_before_queued_messages` 表明该版本手动中断将未确认输入恢复到编辑器。本项自动下一条来自用户明确的产品要求，不声称照搬该版本手动中断行为。

## 实现

Go `chatRuntime.stop` 不再暂停会话队列；停止目标仍包括当前准备中的输入、已 Claim 尚未写入 run_start 的当前输入、当前运行和手动压缩。Claim 保证每个会话只有一个 claimed 输入，后续 pending 输入不属于停止目标。指定 run 的停止保持只针对该 run。

`WithRunnerQueueSettlement` 在 interrupted 时仍结算消费回执、将未消费的 delivering 还原为 pending，但只在 failed 时暂停。现有 dispatcher 等当前运行终结、持锁释放后按 position Claim 下一条；保留原 item/request ID，消费回执先于新运行准入。不新增生命周期、状态位或 SDK 端的重复调度。

## 验证与范围

受控回归覆盖 A 执行中、B/C 排队：停止 A，结算 interrupted 后无需 resume 即派发 B；C 仍 pending，重复扫描不重复派发。检查 stop 命令不涉及后续 execution ID，定向旧 run 保持隔离；failed 与 interrupted 的结算矩阵分别验证。

SDK、Web、扩展与嵌入宿主共用 chat:stop，不需各自调度；Python 不改动，event loop 无新增负担。停止准备中的输入复用既有取消回归。

不改 PA steer、已保存输入立即发送、数据库 schema、部署或版本；不迁移已存在的暂停队列。

验证记录：`go test ./internal/server -count=1` 与 `go vet ./internal/server` 通过；针对 A/B/C 顺序、定向停止、准备中停止和终态结算的回归通过。尚未部署 preview。
