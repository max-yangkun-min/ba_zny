# 首次持锁扫描即投递可恢复运行

基线 main `864fc38b0d60`，承接 #3830，追踪 #3832。运行历史已经保存恢复请求，且维护入口已取得唯一历史写锁时，原实现仍在进程内观察两分钟才投递恢复；维护实例重建会重新计时。

## 决策与边界

借鉴 [Vercel orphaned-step 恢复](https://github.com/vercel/workflow/blob/6455bebd7dbc18e08fce5e3dede6df6ac4d7d7ff/packages/world-local/src/orphaned-steps.ts#L30-L56) 的原则：执行权和持久记录已经足以支持安全恢复时，不再额外固定等待。BA 不是单进程运行，因此不照搬其进程启动时间判断，继续使用文件锁和现有 StartClaim。

1. 取得历史写锁、刷新历史投影并发现有效恢复请求后，首次扫描立即提交原 run_id 的恢复；维护入口不执行模型/工具，不提前写业务终态。
2. 当前维护实例按 run_id 和恢复请求的历史 log_seq 合并成功投递，两分钟后允许补投。历史推进或维护实例重建时立即重新投递。这个内存观察仅节省重复投递，不是执行权或持久正确性的依据。
3. 投递失败不登记成功。下一 tick 即可重试；不假定 Redis 报错意味着请求没有写入，重复投递由现有领取检查收敛。
4. 活跃持锁运行不能被扫描接管。真正执行前仍检查文件锁、日志序号、运行身份、租约和配额；计划交接、陈旧投递和重复投递不绕过原规则。
5. 无有效恢复请求的既有中断兜底保留两分钟观察语义。本期不新增历史兼容分支，不改变其行为。

## 覆盖面与实现

`RunnerMaintenance.DetectOrphans` 由内部 HTTP tick 与 Go 服务周期 tick 共享；它们持同一维护互斥锁。所有公开聊天、SDK、后台业务运行均依据相同持久历史接受恢复。恢复记录与终态继续由原 runner 写入，流式及历史投影沿用现有通道。Python、公共协议、SDK、部署配置和工具执行策略均不改。

在现有 orphanObservation 中记录成功投递对应的 log_seq；有效请求先走立即投递/合并逻辑，原两分钟观察只用于无有效请求的中断兜底。更新维护注册注释，避免将该观察描述成所有恢复的前置条件。

不新增无进展停放生命周期，不自动重放外部工具，不修改模型切换、#3797 队列/PA 状态或手动压缩恢复契约，不部署、不发版。下一 tick 表示维护已激活且依赖可用时的首次扫描，不承诺固定的端到端恢复秒数；旧租约的存活检查仍会影响实际领取时间。

## 验收

- 有效继续/停止/等待历史首次扫描即排入恢复，不提前中断原业务运行；新维护实例首次扫描仍能投递。
- 相同前缀的重复扫描合并；两分钟后可补投；新前缀立即投递；失败投递下一 tick 重试。
- 内部 HTTP tick 接线与直接调用一致。
- 真实子进程持锁时不恢复；SIGKILL 后首次扫描投递，实际 Engine.Run 控制恢复及重复投递仅生成一个终态，文件锁释放。
- 保留无恢复请求的原观察/清理保护测试，运行相关 server/runner/history/gateway 回归与 race；现有 Lean/TLA+ 不变量继续验证。

## 本地验收记录

- 修复前 `TestRunnerOrphanSubmitsDurableRecoveryWithoutInterruptingTask` 首次扫描返回 0，定向回归失败；修复后首次扫描返回 1。
- `go test ./internal/server -run '^TestRunnerOrphan|^TestRunnerMaintenance' -race -count=10 -timeout=120s` 通过（32.844s）。涵盖继续/停止/等待、丢失投递补发、历史推进、维护重建、发送失败和回包丢失、HTTP tick、真实 SIGKILL 与重复投递收敛。
- 后补的 `TestRunnerOrphanRecoveryStillChecksLeaseAndQuota` 另经 `-race -count=10` 通过（2.953s）；执行权受阻时不写终态，解除阻塞后重用原 claim 完成恢复。
- `GOWORK=off go test ./... -count=1 -timeout=240s` 全部通过（runner/loop 138.440s，server 30.477s，socketiogateway 6.140s）。补充租约/配额测试后单独再跑完整 server，通过（19.253s）。开发许可证测试与 `go vet ./...` 通过。
- 现有 Lean 决策清单、TLA+ 两个正确模型与七个负对照通过；未修改模型，也不将新的维护时延性质宣称为已有模型证明。

测试使用本地临时历史文件、SQLite、miniredis 和真实子进程。SIGKILL 场景显式删除旧 heartbeat 以模拟 TTL 已过，不等待实际租约时长；没有生产、跨主机或真实模型/沙盒现场验证。
