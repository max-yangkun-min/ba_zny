# 空闲历史排空不打开仅有控制命令的会话

关联：#3976。本文记录 2026-10-26 preview-app 排查、修复边界与验收证据。

## 根因和现场证据

日志不是独立 runner 输出，也不是无法定位的依赖输出。BA 容器运行 `/usr/local/bin/ba`；`RunnerMaintenanceDriver.repeat` 用格式串 `runner %s failed; retrying: %v` 输出日志，所以直接搜索完整字符串找不到。`tick` 每 5 秒执行 `RunnerMaintenance.DrainIdle` 和 `DetectOrphans`，合并两者错误。

只读检查 preview-app 的 SQLite 和 Redis，得到：

| 会话 | 数据库 | 目录 | 待处理命令 |
| --- | --- | --- | --- |
| `2026-1022-0708-jatuvmyz` | 无记录 | 只有 `.blade`，无 `workspace` | 一条 `StopRun`，stream ID `1792652944900-0` |
| `2026-1022-0416-s6y2qx23` | 无记录 | 只有 `.blade`，无 `workspace` | 一条 `StopRun`，stream ID `1792645463897-0` |
| `2026-1015-1444-yyfyvlzc` | `interrupted` | 当前目录布局 | 一条 `StopRun`，历史终态为 `user_stop` |

当时数据库中 `running` 会话为 0，因此这两条旧目录错误来自空闲命令排空，而非孤儿恢复。`PendingCommandSessions` 只检查 stream 非空；`HistoryWrites.DrainIdle` 立即打开历史；目录检查返回 `ErrLegacySessionLayout`。实际上 `StopRun` 由执行者处理，历史排空本来就不会消费它。每次 tick 都重新遇到相同数据。

这不证明两个目录原本属于旧格式会话：已删除会话的残留目录也会触发同一个错误。无需为其恢复旧格式兼容。

比较 beta.49 与 beta.50 的 `command_scan.go`、`history_writes.go`、`runner_lifecycle.go` 和 Unix 目录检查代码没有差异，因此该触发逻辑在 beta.49 已存在；未取得 beta.49 的运行日志，不能断言当时已报错。

## 设计和边界

在共享 `HistoryWrites.DrainIdle` 中，复用 `ReadCommandsAfter` 分页读取及 `historyCommand` 判定。只有存在 `AppendRecord` 或 `Truncate` 时才打开历史，并继续在锁内重新读取、应用和确认命令。预读不是所有权或成功证明，不改变现有锁和写入契约。

没有历史命令时直接返回；控制命令、会话目录、数据库均保持原样。真正的历史命令仍必须通过目录检查，错误不能被吞掉。维护批处理错误补充阶段和会话 ID，保持 `%w` 错误链。

覆盖调用方：后台维护、`awaitHistoryWrite` 和 `RewindRunnerSession` 共用这条逻辑；后两者仍检查持久历史中的命令回执。直接 `Submit`、`Open` 和运行中命令消费不变。没有公开 API、SDK、历史/流式事件形状变化，没有新配置。代价是每次尝试排空前增加命令预读；找到第一条历史命令即停止预读，分页上限沿用已有实现。

## 验收证据

现场任务证据并非容器健康：BA 容器启动于 `2026-10-26T12:16:23Z`，重复报错期间，下列持久历史和数据库状态均为 `completed`：

| 会话 | run ID | 历史终态时间（UTC） | log_seq |
| --- | --- | --- | --- |
| `2026-1019-0949-fl5p7iaf` | `run_6b4b831e6397f0eb9c6040f90e0a15ba` | 12:23:42 | 3302 |
| `2026-1023-0943-gfguurgx` | `ex_b44f25bfbb07` | 12:31:45 | 305 |
| `2026-1009-0921-gpjw8ao6` | `ex_bcba612897dc` | 12:32:02 | 3820 |
| `2026-1016-1737-1sluyaab` | `ex_539ace184c1f` | 12:32:31 | 2577 |

代码循环原本就会继续处理其他会话；现场证据确认无关任务确实完成，不能把日志错误解释成所有任务停摆。

新增回归 `TestRunnerMaintenanceRetainedControlsDoNotBlockOtherSessions` 复现无数据库行、仅 `.blade` 和 `StopRun` 的数据，验证：不打开退役历史、不清队列；另一个会话第二页的历史命令被写入；恢复请求经真实 `loop.Engine` 执行并投影为 `interrupted`；给退役会话增加真正的历史命令后仍返回可识别且包含会话 ID 的错误。既有测试继续覆盖忙锁、幂等和截断回执。

本地通过：`cd ba && go test ./internal/runner ./internal/server -run 'Test(HistoryWrites|RunnerMaintenance|RunnerOrphan|Rewind)' -count=1`、`go vet ./internal/runner ./internal/server`。

本次不部署、不迁移、不恢复旧会话、不清空队列，不处理残留控制命令的生命周期。现场仅做只读检查，修复后线上日志消失需后续正式版本部署验证。
